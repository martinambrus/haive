import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { installId, logger } from '@haive/shared';
import { withBaseRunner } from './browser-base-runner.js';
import { replayName } from './replay-identity.js';
import { removeReplay, shutdownReplays, sweepReplaysAtBoot } from './replay-sweep.js';

const run = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  execFile: run,
}));

const taskId = randomUUID();
const attempt = '12345678';
const id = 'a'.repeat(64);
const row = (target: string, owner = installId(), token = attempt) =>
  JSON.stringify([
    target,
    'running',
    owner,
    taskId,
    token,
    String(Date.now() + 60_000),
    replayName(taskId, token),
  ]);

it('reaps an unexpired replay with an attached exec at boot', async () => {
  const busy = vi.fn(async () => true);
  const remove = vi.fn(async () => {});
  const list = async () => [row(id), row('b'.repeat(64), 'foreign')].join('\n');
  expect(await sweepReplaysAtBoot({ list, busy, remove })).toBe(1);
  expect(remove.mock.calls).toEqual([[id]]);
  expect(busy).not.toHaveBeenCalled();
});

it('logs the class and code of a deferred cleanup, never its message', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const failure = Object.assign(new Error('docker said /private/path'), { code: 'EBUSY' });
    const remove = vi.fn(async () => {
      throw failure;
    });
    expect(await sweepReplaysAtBoot({ list: async () => row(id), busy: vi.fn(), remove })).toBe(0);
    const [fields, message] = warn.mock.calls.at(-1)!;
    expect(message).toBe('Replay cleanup deferred to the next sweep');
    expect(fields).toMatchObject({ id, cause: { name: 'Error', code: 'EBUSY' } });
    expect(JSON.stringify(fields)).not.toContain('/private/path');
  } finally {
    warn.mockRestore();
  }
});

it('aborts active replays on shutdown and counts only owned, confirmed removals within budget', async () => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const entered = Promise.withResolvers<void>();
  const orphan = 'c'.repeat(64);
  const stalled = 'd'.repeat(64);
  const listing = [
    row(id),
    row('b'.repeat(64), 'foreign', '22222222'),
    row(orphan, installId(), '33333333'),
    row(stalled, installId(), '44444444'),
    row('e'.repeat(12), installId(), '55555555'),
  ].join('\n');
  run.mockImplementation((_cmd, args, _opts, done) => {
    if (args.includes(stalled)) return;
    done(null, { stdout: args[0] === 'ps' ? listing : '' });
  });
  const release = vi.fn();
  const input = {
    taskId,
    attempt,
    expires: Date.now() + 60_000,
    image: 'image',
    signal: parent.signal,
  };
  const io = {
    reserve: async () => ({
      caps: { cpus: 1, memoryMb: 4096, pidsLimit: 8192 },
      weightMb: 2560,
      release,
    }),
    create: async () => id,
    start: async () => {},
    close: () => new Promise<never>(() => {}),
    remove: removeReplay,
  };
  const work = withBaseRunner(
    input,
    async () => {
      entered.resolve();
      return new Promise<never>(() => {});
    },
    io,
  ).catch((error: Error) => error.name);
  try {
    await entered.promise;
    const count = shutdownReplays(5);
    const settled = vi.fn();
    void count.then(settled);
    await vi.advanceTimersByTimeAsync(4);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await count).toBe(2);
    expect(await work).toBe('AbortError');
    expect(run.mock.calls.find(([, args]) => args.includes(stalled))?.[2].signal.aborted).toBe(
      true,
    );
    expect(release).toHaveBeenCalledOnce();
    expect(
      run.mock.calls
        .filter(([, args]) => args[0] === 'rm')
        .map(([, args]) => args)
        .sort(),
    ).toEqual([id, orphan, stalled].map((target) => ['rm', '-f', '-v', target]));
    await expect(withBaseRunner(input, async () => true, io)).rejects.toThrow();
  } finally {
    parent.abort();
    await work;
    vi.useRealTimers();
  }
});
