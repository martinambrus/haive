vi.mock('./checkout-identity.js', () => ({
  CHECKOUT_IDENTITY_LABEL: 'haive.checkout.identity',
  checkoutIdentity: async () => '1:2',
  runnerCheckoutMatches: async () => true,
}));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ run: vi.fn(), acquire: vi.fn(), warn: vi.fn() }));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: mock.run });
  return { ...actual, execFile };
});
vi.mock('../db.js', () => ({
  getDb: () => ({ query: { tasks: { findFirst: async () => null } } }),
}));
vi.mock('./runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight',
  buildResourceLimitArgs: () => [],
  resolveRunnerCaps: async () => null,
  resolveRuntimeWeightMb: async () => 2048,
}));
vi.mock('./runtime-admission.js', async () => {
  const actual =
    await vi.importActual<typeof import('./runtime-admission.js')>('./runtime-admission.js');
  return { ...actual, acquireRuntimeSlot: mock.acquire };
});
// Fixture subpaths name no tree on disk; the mounts have their own tests.
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
}));

vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  return {
    ...shared,
    logger: { ...shared.logger, child: () => ({ warn: mock.warn, info: vi.fn(), debug: vi.fn() }) },
  };
});
import { installId } from '@haive/shared';
import { ensureAppRunnerStarted, killTaskAppRunners } from './app-runner.js';
import { RunnerProbeError } from './runner-probe.js';
import { RuntimeSlotAbortedError } from './runtime-admission.js';

/** A full slot gate: waits until released by the test, rejects the way the real gate does when
 *  the signal it was handed aborts. */
function fullGate(): { admit: () => void; release: ReturnType<typeof vi.fn> } {
  const release = vi.fn();
  let admit!: () => void;
  mock.acquire.mockImplementation(
    (taskId: string, _kind: string, _onWait?: unknown, signal?: AbortSignal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new RuntimeSlotAbortedError(taskId));
        signal?.addEventListener('abort', () => reject(new RuntimeSlotAbortedError(taskId)), {
          once: true,
        });
        admit = () => resolve(release);
      }),
  );
  return { admit: () => admit(), release };
}

/** Settles with the call's outcome, or 'pending' when it has not settled within `ms`. */
async function settled(p: Promise<unknown>, ms = 200): Promise<unknown> {
  const outcome = p.then(
    () => 'resolved',
    (err: unknown) => err,
  );
  const race = Promise.race([outcome, new Promise((r) => setTimeout(() => r('pending'), ms))]);
  await vi.advanceTimersByTimeAsync(ms);
  return race;
}

let args: readonly [string, string, string];
let taskSeq = 0;

beforeEach(() => {
  vi.useFakeTimers();
  args = [`task-${++taskSeq}`, 'ws/sub', 'img:tag'];
  mock.run.mockReset();
  mock.run.mockImplementation(async (_command: string, args: string[]) => {
    if (args[0] === 'ps') return { stdout: '', stderr: '' };
    throw new Error('docker unavailable');
  });
  mock.acquire.mockReset();
});

afterEach(() => vi.useRealTimers());

describe('killTaskAppRunners', () => {
  it('logs a failed app listing and skips removal', async () => {
    mock.warn.mockClear();
    mock.run.mockRejectedValueOnce(new Error('listing failed'));
    await expect(killTaskAppRunners(args[0])).rejects.toBeInstanceOf(RunnerProbeError);
    expect(mock.run).toHaveBeenCalledOnce();
    expect(mock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: args[0] }),
      expect.stringMatching(/list/i),
    );
  });

  it.each([
    ['', 0],
    ['first\n', 1],
  ] as const)('counts confirmed IDs on a failed app batch (%j)', async (stdout, count) => {
    mock.run
      .mockResolvedValueOnce({
        stdout: ['first', 'second'].map((id) => id + '\t' + installId()).join('\n'),
      })
      .mockRejectedValueOnce(Object.assign(new Error('rm failed'), { stdout }))
      .mockResolvedValueOnce({ stdout: 'second\t' + installId() })
      .mockResolvedValueOnce({ stdout: 'running' });
    await expect(killTaskAppRunners(args[0])).rejects.toThrow('rm failed');
    expect(mock.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        removed: count,
        unconfirmedIds: count ? ['second'] : ['first', 'second'],
      }),
      'app runner removal failed',
    );
    expect(mock.run.mock.calls.at(-1)?.[1]).toContain('{{.State}}');
  });
});

describe('ensureAppRunnerStarted cancellation', () => {
  it('reports the full pool and a Docker outage through app boot progress', async () => {
    const onProgress = vi.fn();
    const stop = new AbortController();
    fullGate();
    const boot = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal, onProgress });
    await vi.advanceTimersByTimeAsync(0);
    const wait = mock.acquire.mock.calls[0]![2];
    wait?.(1200, 1500);
    wait?.(0, 0, 'docker_unavailable');
    stop.abort();
    await expect(boot).rejects.toBeInstanceOf(RuntimeSlotAbortedError);
    expect(onProgress.mock.calls).toEqual([
      [expect.stringMatching(/free runtime slot.*1200 MB of 1500 MB/)],
      [expect.stringMatching(/Docker.*list running containers/)],
    ]);
  });

  it('replaces the sizing wait with startup progress when admitted', async () => {
    const onProgress = vi.fn();
    const gate = fullGate();
    const boot = ensureAppRunnerStarted(...args, undefined, { onProgress });
    await vi.advanceTimersByTimeAsync(0);
    mock.acquire.mock.calls[0]![2](0, 0, 'sizing_failed');
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(
      'waiting for the runtime memory budget to be calculated',
    );
    gate.admit();
    expect(await settled(boot)).toEqual(new Error('docker unavailable'));
    expect(onProgress).toHaveBeenLastCalledWith('starting the app runner');
    expect(gate.release).toHaveBeenCalledOnce();
  });

  it('shares boot progress with a joiner, replaying the latest line when it joins', async () => {
    const owner = vi.fn();
    const joined = vi.fn();
    const gate = fullGate();
    const first = ensureAppRunnerStarted(...args, undefined, { onProgress: owner });
    await vi.advanceTimersByTimeAsync(0);
    const wait = mock.acquire.mock.calls[0]![2];
    wait?.(1200, 1500);
    const joiner = ensureAppRunnerStarted(...args, undefined, { onProgress: joined });
    // Both calls reject together, so handle both before the first one settles.
    const outcomes = Promise.allSettled([first, joiner]);
    expect(joined).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/free runtime slot.*1200 MB of 1500 MB/),
    );
    wait?.(0, 0, 'docker_unavailable');
    gate.admit();
    await settled(first);
    expect((await outcomes).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(joined.mock.calls.map(([line]) => line)).toEqual(owner.mock.calls.map(([line]) => line));
    expect(joined).toHaveBeenLastCalledWith('starting the app runner');
  });

  it('hands its signal to the slot gate and rejects when it aborts mid-wait', async () => {
    const gate = fullGate();
    const stop = new AbortController();
    const call = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal });
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    expect(mock.acquire.mock.calls[0]![3]).toBe(stop.signal);
    stop.abort();
    expect(await settled(call)).toBeInstanceOf(RuntimeSlotAbortedError);
    expect(gate.release).not.toHaveBeenCalled();
  });

  it('lets a joiner stop waiting on its own signal while the first call keeps booting', async () => {
    const gate = fullGate();
    const first = ensureAppRunnerStarted(...args);
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    const stop = new AbortController();
    const joiner = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal });
    expect(await settled(joiner)).toBe('pending');
    stop.abort();
    expect(await settled(joiner)).toBeInstanceOf(RuntimeSlotAbortedError);
    expect(mock.acquire).toHaveBeenCalledTimes(1);
    expect(await settled(first)).toBe('pending');
    gate.admit();
    expect(await settled(first)).toEqual(new Error('docker unavailable'));
    expect(gate.release).toHaveBeenCalledTimes(1);
  });

  it('rejects a joiner whose signal was already aborted without touching the first call', async () => {
    const gate = fullGate();
    const first = ensureAppRunnerStarted(...args);
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    const stop = new AbortController();
    stop.abort();
    const joiner = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal });
    expect(await settled(joiner)).toBeInstanceOf(RuntimeSlotAbortedError);
    expect(await settled(first)).toBe('pending');
    gate.admit();
    await settled(first);
  });

  it('boots again for a joiner that did not stop when the first call was stopped', async () => {
    const gate = fullGate();
    const stop = new AbortController();
    const first = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal });
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    const joiner = ensureAppRunnerStarted(...args);
    stop.abort();
    expect(await settled(first)).toBeInstanceOf(RuntimeSlotAbortedError);
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(2));
    expect(await settled(joiner)).toBe('pending');
    gate.admit();
    expect(await settled(joiner)).toEqual(new Error('docker unavailable'));
  });

  it('boots its own runner for a caller asking for another subpath, once the first boot was stopped', async () => {
    const gate = fullGate();
    const stop = new AbortController();
    const first = ensureAppRunnerStarted(...args, undefined, { signal: stop.signal });
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    const other = ensureAppRunnerStarted(args[0], 'ws/other', args[2]);
    // The fake clock can settle both callers before the assertion awaits this one.
    void other.catch(() => {});
    expect(await settled(other)).toBe('pending');
    expect(mock.acquire).toHaveBeenCalledTimes(1);
    stop.abort();
    expect(await settled(first)).toBeInstanceOf(RuntimeSlotAbortedError);
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(2));
    gate.admit();
    expect(await settled(other)).toEqual(new Error('docker unavailable'));
  });

  it('hands a caller for another subpath the first boot failure instead of booting over it', async () => {
    const gate = fullGate();
    const first = ensureAppRunnerStarted(...args);
    await vi.waitFor(() => expect(mock.acquire).toHaveBeenCalledTimes(1));
    const other = ensureAppRunnerStarted(args[0], 'ws/other', args[2]);
    // The fake clock can settle both callers before the assertion awaits this one.
    void other.catch(() => {});
    gate.admit();
    expect(await settled(first)).toEqual(new Error('docker unavailable'));
    expect(await settled(other)).toEqual(new Error('docker unavailable'));
    expect(mock.acquire).toHaveBeenCalledTimes(1);
  });
});
