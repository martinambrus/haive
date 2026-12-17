import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';
const h = vi.hoisted(() => ({ output: 'PART' }));
vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      pid: undefined,
      kill: vi.fn((signal: string) => {
        if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', 137));
        return true;
      }),
    });
    queueMicrotask(() => child.stdout.emit('data', Buffer.from(h.output)));
    return child;
  },
}));
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
function prepared(spawner: PreparedInvocationSpawner): PreparedInvocation {
  return {
    spec: { command: 'fixture', args: [], env: {} },
    limits: { timeoutMs: 100 },
    supervision: { installId: 'bench_events', killGraceMs: 5 },
    fallbackPolicy: 'forbid',
    sinks: { chunk: async () => {} },
    runtime: {
      image: null,
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner,
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  h.output = 'PART';
});
afterEach(() => vi.useRealTimers());
it.each(['deadline', 'overflow', 'private cancel'] as const)(
  'latches %s when it happens, before client close or a later parent cancellation',
  async (mode) => {
    const parent = new AbortController();
    const childOnly = new AbortController();
    if (mode === 'overflow') h.output = 'OVERFLOW';
    const spawner = Object.assign(
      (async (_spec, options) =>
        spawnAndCollect('docker', ['fixture'], {
          ...options,
          timeoutMs: mode === 'deadline' ? 10 : 80,
          ...(mode === 'overflow' ? { maxOutputBytes: 4 } : {}),
          ...(mode === 'private cancel' ? { signal: childOnly.signal } : {}),
        })) as PreparedInvocationSpawner,
      { capturesRawBytes: true },
    );
    const input = prepared(spawner);
    input.signal = parent.signal;
    const pending = executePreparedInvocation(input);
    await vi.advanceTimersByTimeAsync(mode === 'private cancel' ? 1 : 11);
    if (mode === 'private cancel') childOnly.abort();
    else parent.abort();
    await vi.advanceTimersByTimeAsync(20);
    const out = await pending;
    expect(out.evidence?.termination.cause).toBe(mode === 'private cancel' ? 'cancel' : mode);
    expect(vi.getTimerCount()).toBe(0);
  },
);
const cases = [false, true].flatMap((timedOut) =>
  [undefined, true, false].flatMap((clientClosed) =>
    [0, null, 137].map((exitCode) => ({ timedOut, clientClosed, exitCode })),
  ),
);
it.each(cases)(
  'structural timeout=$timedOut closed=$clientClosed exit=$exitCode ignores error wording',
  async ({ timedOut, clientClosed, exitCode }) => {
    const spawner = Object.assign(
      (async () => ({
        stdout: '',
        stderr: '',
        exitCode,
        timedOut,
        clientClosed,
        durationMs: 1,
        error: 'deadline exceeded',
      })) as PreparedInvocationSpawner,
      { capturesRawBytes: true },
    );
    const out = await executePreparedInvocation(prepared(spawner));
    expect(out.evidence?.termination.cause).toBe(
      timedOut ? 'deadline' : clientClosed === false ? null : 'exit',
    );
    expect(out.evidence?.raw.complete).toBe(clientClosed !== false);
  },
);

it('an earlier timeout remains the effective monotonic deadline when an enclosing deadline is supplied', async () => {
  let now = 0;
  const spawner = Object.assign(
    (async (_spec, options) =>
      new Promise((resolve) => {
        options.signal!.addEventListener(
          'abort',
          () => resolve({ stdout: '', stderr: '', exitCode: null, timedOut: true, durationMs: 1 }),
          { once: true },
        );
      })) as PreparedInvocationSpawner,
    { capturesRawBytes: true },
  );
  const input = prepared(spawner);
  input.limits = { timeoutMs: 10, deadline: { atMs: 100, now: () => now } };
  let settled = false;
  const pending = executePreparedInvocation(input).then((out) => {
    settled = true;
    return out;
  });
  now = 10;
  await vi.advanceTimersByTimeAsync(10);
  const metEarlierBound = settled;
  now = 100;
  await vi.advanceTimersByTimeAsync(90);
  await pending;
  expect(metEarlierBound).toBe(true);
});
