import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { randomBytes } from 'node:crypto';
const h = vi.hoisted(() => ({
  classify: vi.fn(),
  rebuild: vi.fn(),
  resolve: vi.fn(),
  writeEvent: vi.fn(),
  recent: vi.fn(),
  lock: vi.fn(),
  add: vi.fn(),
  close: vi.fn(),
  worker: vi.fn(),
  on: vi.fn(),
  desktop: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  task: vi.fn(),
  receipt: vi.fn(),
  ensure: vi.fn(),
  repoStatus: { value: 'ready' },
  repoFail: { value: undefined as Error | undefined },
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ error: h.error, info: h.info, warn: h.warn, debug: vi.fn() }) },
}));
vi.mock('bullmq', () => ({
  Queue: class {
    add = h.add;
    close = h.close;
  },
  Worker: class {
    constructor(_queue: string, run: unknown, options: unknown) {
      h.worker(run, options);
    }
    on = h.on;
  },
}));
vi.mock('../redis.js', () => ({ getBullRedis: () => ({}) }));
vi.mock('../db.js', () => ({
  getDb: () => ({
    transaction: (run: (tx: unknown) => Promise<void>) =>
      run({
        select: () => ({ from: () => ({ where: () => ({ for: h.lock }) }) }),
        query: { taskEvents: { findFirst: h.recent } },
        insert: () => ({ values: h.writeEvent }),
      }),
    insert: () => ({ values: h.writeEvent }),
    query: {
      tasks: { findFirst: h.task },
      taskEvents: { findFirst: h.receipt },
      repositories: {
        findFirst: async () => {
          if (h.repoFail.value) throw h.repoFail.value;
          return { storagePath: '/repos/user/repo', status: h.repoStatus.value };
        },
      },
    },
  }),
}));
vi.mock('../step-engine/steps/workflow/_app-runtime.js', () => ({
  classifyRuntime: h.classify,
  ensureAppServing: h.ensure,
}));
vi.mock('../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/ddev-runner.js')>()),
  rebuildDdevRunner: h.rebuild,
  resolveDdevRestore: h.resolve,
}));
vi.mock('../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/app-runner.js')>()),
  startBrowserDesktop: h.desktop,
  appRunnerAccessUrls: async () => [],
  appRunnerExec: async () => ({ exitCode: 0 }),
}));
vi.mock('./safe-processor.js', () => ({ safeProcessor: (fn: unknown) => fn }));
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { interactiveCheckouts } from '../repo/interactive-checkout.js';
import { rebuildDdevForTask, startRuntimeEnsureWorker } from './runtime-ensure-queue.js';
const payload = { taskId: 'task', userId: 'owner' };
beforeEach(() => {
  vi.clearAllMocks();
  h.repoStatus.value = 'ready';
  h.repoFail.value = undefined;
  h.ensure.mockResolvedValue(null);
  h.task.mockResolvedValue({ repositoryId: 'repo' });
  h.classify.mockResolvedValue({ mode: 'ddev', repoSubpath: 'user/repo' });
  h.rebuild.mockImplementation(async (_task, _workspace, _user, enqueue) => {
    await enqueue();
    return { removed: true };
  });
  h.add.mockResolvedValue({});
  h.close.mockResolvedValue(undefined);
});
it('dispatches owner recovery without enqueuing a rebuild or starting a runtime', async () => {
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0] as (job: unknown) => Promise<unknown>;
  const restore = { ...payload, action: 'restore', taskStatus: 'failed', eventId: 'event' };
  h.resolve.mockResolvedValueOnce('restored');
  await expect(
    run({ name: 'resolve-restore', data: { ...payload, restore } }),
  ).resolves.toMatchObject({ ok: true, restoreOutcome: 'restored' });
  expect(h.resolve).toHaveBeenCalledWith(restore, 'user/repo', expect.any(Function));
  await expect(
    run({
      name: 'resolve-restore',
      data: { ...payload, restore: { ...restore, userId: 'other' } },
    }),
  ).resolves.toMatchObject({ ok: false, restoreRefusal: { reason: 'stale_restore' } });
  expect(h.resolve).toHaveBeenCalledOnce();
  expect(h.rebuild).not.toHaveBeenCalled();
  expect(h.ensure).not.toHaveBeenCalled();
  expect(h.add).not.toHaveBeenCalled();
});
it('dispatches the dedicated rebuild job and enqueues ordinary ensure without joining an older ensure', async () => {
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0] as (job: unknown) => Promise<unknown>;
  await expect(run({ name: 'rebuild-ddev', data: payload })).resolves.toEqual({
    ok: true,
    mode: 'ddev',
    url: null,
    removed: true,
  });
  expect(h.rebuild).toHaveBeenCalledWith('task', 'user/repo', 'owner', expect.any(Function));
  expect(h.add).toHaveBeenCalledWith(
    'ensure-runtime',
    { ...payload, needsDesktop: false },
    {
      jobId: expect.stringMatching(/^ensure-rebuild-task-[0-9a-f-]+$/),
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.info).not.toHaveBeenCalled();
});
it('carries the already absent runner outcome through the job result', async () => {
  h.rebuild.mockImplementationOnce(async (_task, _workspace, _user, enqueue) => {
    await enqueue();
    return { removed: false };
  });
  await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({ ok: true, removed: false });
  expect(h.add).toHaveBeenCalledOnce();
});
it.each([
  ['busy', true],
  ['foreign-runner', false],
  ['workspace-mismatch', false],
] as const)('returns a %s refusal without enqueueing', async (reason, retryable) => {
  const { DdevRebuildRefusedError } = await import('../sandbox/ddev-runner.js');
  h.rebuild.mockRejectedValue(
    new DdevRebuildRefusedError({ reason, message: 'refused', retryable }),
  );
  await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({
    ok: false,
    rebuildRefusal: { reason, message: 'refused', retryable },
  });
  expect(h.add).not.toHaveBeenCalled();
  expect(h.info).toHaveBeenCalledExactlyOnceWith(
    { taskId: 'task', reason },
    'DDEV rebuild refused',
  );
  expect(h.error).not.toHaveBeenCalled();
});
it.each(['missing workspace', 'non-DDEV runtime'])(
  'refuses a %s without removal',
  async (source) => {
    if (source === 'missing workspace') h.task.mockResolvedValueOnce(undefined);
    else h.classify.mockResolvedValue({ mode: 'app-runner' });
    await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({
      ok: false,
      rebuildRefusal: {
        reason: 'no-ddev',
        retryable: false,
        message: expect.stringMatching(/DDEV/),
      },
    });
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.info).toHaveBeenCalledExactlyOnceWith(
      { taskId: 'task', reason: 'no-ddev' },
      'DDEV rebuild refused',
    );
    expect(h.error).not.toHaveBeenCalled();
  },
);
it.each([
  [new Error('runner removal refused'), 'runner removal refused'],
  [
    Object.assign(new Error('Command failed: private invocation'), {
      cmd: 'private invocation',
      stderr: 'failed at /srv/private/file',
    }),
    'failed at [path]',
  ],
  [Object.assign(new Error('private query'), { params: ['secret'] }), 'Database operation failed'],
] as const)('T986U-6 reports a safe rebuild reason for %s', async (err, reason) => {
  h.rebuild.mockRejectedValueOnce(err);
  const result = await rebuildDdevForTask(payload);
  expect(result.rebuildFailure?.message).toContain(reason);
  expect(result.rebuildFailure?.message).not.toMatch(/private|secret/);
  expect(h.error).toHaveBeenCalledWith(
    { taskId: 'task', cause: { name: 'Error' } },
    'DDEV rebuild failed',
  );
});

it.each(['ensure-runtime', 'navigate-mailpit'])(
  'T986U round 2 records finished %s boot failures only',
  async (name) => {
    const run = runner();
    const job = { id: 'job', name, data: payload };
    const [, failed] = h.on.mock.calls.find(([event]) => event === 'failed')!;
    for (const err of [
      new CheckoutUnavailableError(),
      Object.assign(new Error('held lock'), { retryable: true }),
      Object.assign(new Error('private query'), { params: ['secret'] }),
    ]) {
      h.ensure.mockRejectedValueOnce(err);
      await expect(run(job)).rejects.toBe(err);
      await failed(job, err);
      expect(h.writeEvent).not.toHaveBeenCalled();
    }
    h.ensure.mockRejectedValueOnce(new Error('cannot start /srv/private/file'));
    await expect(run(job)).resolves.toMatchObject({
      bootFailure: { message: 'cannot start [path]' },
    });
    expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task',
      eventType: 'runtime.ensure.failed',
      payload: { jobId: 'job', message: 'cannot start [path]' },
    });
  },
);

it('T986U-R3 records a job failure thrown after the boot, before the transport wrapper', async () => {
  const job = { id: 'job', name: 'bogus-job', data: payload };
  await expect(runner()(job)).rejects.toThrow(/Unknown runtime-ensure job/);
  expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task',
    eventType: 'runtime.ensure.failed',
    payload: { jobId: 'job', message: expect.stringContaining('Unknown runtime-ensure job') },
  });
  // The failed listener sees only the transport-safe error, so it records nothing itself.
  const [, failed] = h.on.mock.calls.find(([event]) => event === 'failed')!;
  await failed(
    { id: 'later', name: 'ensure-runtime', data: payload },
    new Error('Database operation failed'),
  );
  expect(h.writeEvent).toHaveBeenCalledOnce();
});

it('T986U-R3 names a rebuild failure apart from a boot failure with the same reason', async () => {
  h.rebuild.mockRejectedValueOnce(new Error('boot exited'));
  await runner()({ id: 'job', name: 'rebuild-ddev', data: payload });
  expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task',
    eventType: 'runtime.ensure.failed',
    payload: { jobId: 'job', message: 'DDEV rebuild failed. boot exited' },
  });
});

it('T986U round 2 suppresses the same boot failure for one minute per task and message', async () => {
  const run = runner();
  h.ensure.mockRejectedValue(new Error('boot exited'));
  const job = { name: 'ensure-runtime', data: payload };
  await run({ ...job, id: 'first' });
  h.recent.mockResolvedValueOnce({ id: 'recent' });
  await run({ ...job, id: 'repeat' });
  await run({ ...job, id: 'later' });
  expect(h.writeEvent.mock.calls.map(([event]) => event.payload.jobId)).toEqual(['first', 'later']);
  expect(h.lock).toHaveBeenCalledWith('no key update');
  const query = new PgDialect().sqlToQuery(h.recent.mock.calls[1]![0].where);
  expect(query.params).toEqual(['task', 'runtime.ensure.failed', 'boot exited']);
  expect(query.sql).toMatch(/payload.*->>\s*'message'/);
  expect(query.sql).toMatch(/created_at.*>.*interval '1 minute'/);
});

it('T986U-6 handles a failed Activity write without losing the boot result', async () => {
  h.writeEvent.mockRejectedValueOnce(Object.assign(new Error('private query'), { code: '08006' }));
  h.ensure.mockRejectedValueOnce(new Error('boot exited'));
  await expect(
    runner()({ id: 'job', name: 'ensure-runtime', data: payload }),
  ).resolves.toMatchObject({
    bootFailure: { message: 'boot exited' },
  });
  expect(h.warn).toHaveBeenLastCalledWith(
    { taskId: 'task', jobId: 'job', cause: { name: 'Error', code: '08006' } },
    'Could not record runtime-ensure failure',
  );
});

it('T986U round 2 keeps the scrubbed rebuild failure after the API stops waiting', async () => {
  h.rebuild.mockRejectedValueOnce(new Error('cannot remove /srv/private/file'));
  const result = await runner()({ id: 'job', name: 'rebuild-ddev', data: payload });
  expect(result).toMatchObject({
    rebuildFailure: { message: expect.stringContaining('cannot remove [path]') },
  });
  expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task',
    eventType: 'runtime.ensure.failed',
    payload: { jobId: 'job', message: expect.stringContaining('cannot remove [path]') },
  });
  expect(JSON.stringify(h.writeEvent.mock.calls)).not.toContain('private');
});

it('T986U round 2 records a rebuild job failure outside the rebuild itself', async () => {
  const err = Object.assign(new Error('private query'), { params: ['secret'] });
  h.task.mockRejectedValueOnce(err);
  const job = { id: 'job', name: 'rebuild-ddev', data: payload };
  await expect(runner()(job)).rejects.toBe(err);
  const [, failed] = h.on.mock.calls.find(([event]) => event === 'failed')!;
  await failed(job, err);
  expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task',
    eventType: 'runtime.ensure.failed',
    payload: { jobId: 'job', message: expect.stringContaining('Database operation failed') },
  });
  expect(JSON.stringify(h.writeEvent.mock.calls)).not.toMatch(/secret|private/);
});

it('T986U round 2 leaves a refused rebuild out of failures', async () => {
  h.repoStatus.value = 'cloning';
  await expect(runner()({ id: 'job', name: 'rebuild-ddev', data: payload })).resolves.toEqual(
    refusedRebuild,
  );
  expect(h.writeEvent).not.toHaveBeenCalled();
});

it.each(['rm', 'audit-insert', 'enqueue', 'context'] as const)(
  'returns a typed failure and logs an error when %s fails',
  async (source) => {
    const error = Object.assign(new Error(`${source} failed with private details`), {
      params: ['secret'],
    });
    if (source === 'enqueue') h.add.mockRejectedValueOnce(error);
    else if (source === 'context') h.classify.mockRejectedValueOnce(error);
    else h.rebuild.mockRejectedValueOnce(error);
    await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({
      ok: false,
      rebuildFailure: { message: expect.stringContaining('Database operation failed') },
    });
    expect(h.error).toHaveBeenCalledWith(
      { taskId: 'task', cause: { name: 'Error' } },
      'DDEV rebuild failed',
    );
    expect(h.info).not.toHaveBeenCalled();
    if (source === 'enqueue') expect(h.close).toHaveBeenCalledOnce();
  },
);

it('never coalesces a later rebuild recovery into an earlier rebuild’s finishing ensure', async () => {
  await rebuildDdevForTask(payload);
  await rebuildDdevForTask(payload);
  const ids = h.add.mock.calls.map((call) => call[2].jobId);
  expect(new Set(ids).size).toBe(2);
});

it('returns an unknown probe as a retryable refusal', async () => {
  const { RunnerProbeError } = await import('../sandbox/runner-probe.js');
  h.rebuild.mockRejectedValueOnce(new RunnerProbeError('runner', new Error('timeout')));
  await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({
    ok: false,
    rebuildRefusal: { reason: 'probe-unknown', retryable: true },
  });
  expect(h.add).not.toHaveBeenCalled();
  expect(h.info).toHaveBeenCalledExactlyOnceWith(
    { taskId: 'task', reason: 'probe-unknown' },
    'DDEV rebuild refused',
  );
  expect(h.error).not.toHaveBeenCalled();
});

const pinnedJobs = ['ensure-runtime', 'navigate-mailpit', 'rebuild-ddev'];
const rejectedJobs = ['ensure-runtime', 'navigate-mailpit'];
const refusedRebuild = {
  ok: false,
  url: null,
  mode: 'none',
  rebuildRefusal: {
    reason: 'checkout-unavailable',
    message: new CheckoutUnavailableError().message,
    retryable: true,
  },
};
const runner = () => {
  startRuntimeEnsureWorker();
  return h.worker.mock.calls[0]![0] as (job: unknown) => Promise<unknown>;
};
it('forwards desktop demand and treats a legacy ensure as VNC', async () => {
  const run = runner();
  h.ensure.mockResolvedValue({ mode: 'app-runner', url: 'http://localhost:3000', handle: {} });
  await expect(
    run({ name: 'ensure-runtime', data: { ...payload, needsDesktop: false } }),
  ).resolves.toMatchObject({ ok: false });
  expect(h.desktop).not.toHaveBeenCalled();
  await expect(run({ name: 'ensure-runtime', data: payload })).resolves.toMatchObject({ ok: true });
  expect(h.desktop).toHaveBeenCalledOnce();
});

it('limits concurrent ensures to three by default', () => {
  startRuntimeEnsureWorker();
  expect(h.worker.mock.calls[0]![1].concurrency).toBe(3);
  startRuntimeEnsureWorker(2);
  expect(h.worker.mock.calls[1]![1].concurrency).toBe(2);
});

it.each(rejectedJobs)(
  '%s rejects with checkout_unavailable while the repository is cloning',
  async (name) => {
    h.repoStatus.value = 'cloning';
    await expect(runner()({ name, data: payload })).rejects.toMatchObject({
      code: 'checkout_unavailable',
    });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.classify).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
  },
);
const expectRefused = async () => {
  await expect(runner()({ name: 'rebuild-ddev', data: payload })).resolves.toEqual(refusedRebuild);
  expect(h.rebuild).not.toHaveBeenCalled();
  expect(h.classify).not.toHaveBeenCalled();
  expect(h.ensure).not.toHaveBeenCalled();
  expect(h.info).toHaveBeenCalledExactlyOnceWith(
    { taskId: 'task', reason: 'checkout-unavailable' },
    'DDEV rebuild refused',
  );
};
it('rebuild-ddev resolves a typed refusal while the repository is cloning', async () => {
  h.repoStatus.value = 'cloning';
  await expectRefused();
});
it('rebuild-ddev resolves a typed refusal while the process barrier is suspended', async () => {
  const release = await interactiveCheckouts.suspend('repo', async () => {});
  try {
    await expectRefused();
  } finally {
    release();
  }
});
it('rebuildDdevForTask refuses, not fails, when its own first read finds the checkout unavailable', async () => {
  h.repoStatus.value = 'cloning';
  await expect(rebuildDdevForTask(payload)).resolves.toEqual(refusedRebuild);
  expect(h.classify).not.toHaveBeenCalled();
  expect(h.rebuild).not.toHaveBeenCalled();
  expect(h.info).toHaveBeenCalledExactlyOnceWith(
    { taskId: 'task', reason: 'checkout-unavailable' },
    'DDEV rebuild refused',
  );
  expect(h.error).not.toHaveBeenCalled();
});
it('rebuildDdevForTask refuses the same when classifying the runtime finds it unavailable', async () => {
  h.classify.mockRejectedValueOnce(new CheckoutUnavailableError());
  await expect(rebuildDdevForTask(payload)).resolves.toEqual(refusedRebuild);
  expect(h.rebuild).not.toHaveBeenCalled();
  expect(h.add).not.toHaveBeenCalled();
  expect(h.error).not.toHaveBeenCalled();
});
it('rebuildDdevForTask reports a finished failure once the rebuild has started', async () => {
  h.rebuild.mockRejectedValueOnce(new CheckoutUnavailableError());
  await expect(rebuildDdevForTask(payload)).resolves.toMatchObject({
    ok: false,
    mode: 'ddev',
    rebuildFailure: { message: expect.stringContaining(new CheckoutUnavailableError().message) },
  });
  expect(h.rebuild).toHaveBeenCalledOnce();
  expect(h.error).toHaveBeenCalledOnce();
  expect(h.info).not.toHaveBeenCalled();
});
it('rebuild-ddev still rejects when the durable read fails for an unknown reason', async () => {
  h.repoFail.value = new Error('boom');
  await expect(runner()({ name: 'rebuild-ddev', data: payload })).rejects.toThrow('boom');
  expect(h.rebuild).not.toHaveBeenCalled();
});

it.each(pinnedJobs)('%s dispatches when the repository is ready', async (name) => {
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0] as (job: unknown) => Promise<unknown>;
  await run({ name, data: payload });
  expect(name === 'rebuild-ddev' ? h.rebuild : h.ensure).toHaveBeenCalled();
});

describe('the ensure job reports runtime progress on the job', () => {
  async function runEnsure(updateProgress: (message: string) => Promise<void>) {
    h.ensure.mockImplementation(async (ctx: { emitProgress?: (m: string) => Promise<void> }) => {
      void ctx.emitProgress?.('Booting the app 3s');
      return null;
    });
    startRuntimeEnsureWorker();
    const run = h.worker.mock.calls[0]![0] as (job: unknown) => Promise<unknown>;
    return run({ name: 'ensure-runtime', data: payload, updateProgress });
  }

  it('marks a heartbeat so a sibling job with live progress takes precedence', async () => {
    const updateProgress = vi.fn();
    h.ensure.mockImplementationOnce(async ({ emitProgress }) => {
      await emitProgress('Starting containers…', 'heartbeat');
      return null;
    });
    await runner()({ name: 'ensure-runtime', data: payload, updateProgress });
    expect(updateProgress).toHaveBeenCalledWith({ heartbeat: 'Starting containers…' });
  });

  it('T986-66 publishes the Mailpit boot heartbeat and live line', async () => {
    const updateProgress = vi.fn();
    h.ensure.mockImplementationOnce(async ({ emitProgress }) => {
      await emitProgress?.('Starting containers…', 'heartbeat');
      await emitProgress?.('Creating web container');
      return null;
    });
    await runner()({ name: 'navigate-mailpit', data: payload, updateProgress });
    expect(updateProgress.mock.calls).toEqual([
      [{ heartbeat: 'Starting containers…' }],
      ['Creating web container'],
    ]);
  });

  it('T986-66 reports the rebuild before recovery is queued', async () => {
    const updateProgress = vi.fn();
    await runner()({ name: 'rebuild-ddev', data: payload, updateProgress });
    expect(updateProgress).toHaveBeenCalledWith(expect.stringMatching(/rebuild/i));
    expect(updateProgress).toHaveBeenCalledBefore(h.add);
  });

  it('writes the progress line to the job', async () => {
    const updateProgress = vi.fn(async () => {});
    await expect(runEnsure(updateProgress)).resolves.toMatchObject({ ok: false });
    expect(updateProgress).toHaveBeenCalledWith('Booting the app 3s');
  });

  it('keeps the job alive when the progress write is refused', async () => {
    const updateProgress = vi.fn(async () => {
      throw new Error('redis gone');
    });
    await expect(runEnsure(updateProgress)).resolves.toMatchObject({ ok: false });
    expect(updateProgress).toHaveBeenCalled();
  });
});

// Only a command exit is a failed restore command; the other codes say what stopped it.
it.each([
  [1, /restore command failed/i],
  ['restore_unverified', /restore ran, but the database is still empty/i],
  [undefined, /could not confirm the database type and version/i],
  ['restore_lock_unconfirmed', /stopped before running the DDEV snapshot restore/i],
  ['snapshot_preparation_failed', /stopped before running the DDEV snapshot restore/i],
  ['database_not_empty_or_unknown', /stopped before running the DDEV snapshot restore/i],
  ['backup_override_io_failed', /stopped before running the DDEV snapshot restore/i],
] as const)(
  'reports a restore failure coded %s without exposing runner output',
  async (code, wording) => {
    const { DdevSnapshotRestoreError } = await import('../sandbox/ddev-runner.js');
    startRuntimeEnsureWorker();
    const run = h.worker.mock.calls[0]![0];
    const restore = { ...payload, action: 'restore', eventId: 'event' };
    const output = randomBytes(8).toString('hex');
    h.resolve.mockRejectedValueOnce(new DdevSnapshotRestoreError(output, code));
    const result = await run({ name: 'resolve-restore', data: { ...payload, restore } });
    expect(result.restoreRefusal).toMatchObject({
      reason: 'restore_failed',
      retryable: true,
      message: expect.stringMatching(wording),
    });
    expect(result.restoreRefusal.message).not.toContain(output);
  },
);

it('discards an ended rename without a workspace or runtime lookup', async () => {
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0];
  const restore = {
    ...payload,
    action: 'discard_rename',
    taskStatus: 'cancelled',
    eventId: 'event',
  };
  h.resolve.mockResolvedValueOnce('discard_rename');
  await expect(
    run({ name: 'resolve-restore', data: { ...payload, restore } }),
  ).resolves.toMatchObject({
    ok: true,
    restoreOutcome: 'discard_rename',
  });
  expect(h.classify).not.toHaveBeenCalled();
  expect(h.resolve).toHaveBeenCalledWith(restore, null, expect.any(Function));
});

it('returns a retryable refusal when discard meets an executing restore', async () => {
  const { DdevRestoreRefused } = await import('../sandbox/ddev-runner.js');
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0];
  const restore = { ...payload, action: 'discard_rename', taskStatus: 'failed', eventId: 'event' };
  h.resolve.mockRejectedValueOnce(new DdevRestoreRefused('busy', 'Restore running'));
  await expect(
    run({ name: 'resolve-restore', data: { ...payload, restore } }),
  ).resolves.toMatchObject({
    ok: false,
    restoreRefusal: { reason: 'busy', retryable: true },
  });
});

it.each(['cancelled', 'completed', 'failed'])(
  'discards without observing the runner on an error checkout (%s)',
  async (taskStatus) => {
    h.repoStatus.value = 'error';
    const restore = { ...payload, action: 'discard_rename', taskStatus, eventId: 'event' };
    h.resolve.mockImplementationOnce(async (_choice, _subpath, check) => {
      await check();
      return 'discard_rename';
    });
    await expect(
      runner()({ name: 'resolve-restore', data: { ...payload, restore } }),
    ).resolves.toMatchObject({ ok: true, restoreOutcome: 'discard_rename' });
    expect(h.resolve).toHaveBeenCalledExactlyOnceWith(restore, null, expect.any(Function));
    expect(h.classify).not.toHaveBeenCalled();
  },
);

it('still requires checkout admission for Restore and observes a ready checkout for Discard', async () => {
  const run = runner();
  const resolve = (action: string) =>
    run({
      name: 'resolve-restore',
      data: { ...payload, restore: { ...payload, taskStatus: 'failed', eventId: 'event', action } },
    });
  h.repoStatus.value = 'error';
  await expect(resolve('restore')).resolves.toMatchObject({
    ok: false,
    restoreRefusal: { reason: 'checkout-unavailable', retryable: true },
  });
  expect(h.resolve).not.toHaveBeenCalled();
  h.repoStatus.value = 'ready';
  h.resolve.mockResolvedValueOnce('discard_rename');
  await expect(resolve('discard_rename')).resolves.toMatchObject({ ok: true });
  expect(h.resolve).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: 'discard_rename' }),
    'user/repo',
    expect.any(Function),
  );
});

it('dispatches Keep to the owner’s current DDEV workspace', async () => {
  startRuntimeEnsureWorker();
  const run = h.worker.mock.calls[0]![0];
  const restore = { ...payload, action: 'keep_live', taskStatus: 'failed', eventId: 'event' };
  h.resolve.mockResolvedValueOnce('keep_live');
  await expect(
    run({ name: 'resolve-restore', data: { ...payload, restore } }),
  ).resolves.toMatchObject({
    ok: true,
    restoreOutcome: 'keep_live',
  });
  expect(h.resolve).toHaveBeenCalledWith(restore, expect.any(String), expect.any(Function));
});

describe('resolve-restore task events', () => {
  const restore = { ...payload, action: 'keep_live', eventId: 'attempt', obligationId: 'original' };
  const job = { name: 'resolve-restore', data: { ...payload, restore } };
  const event = {
    taskId: 'task',
    eventType: 'ddev.database.restore_resolution',
    payload: { action: 'keep_live', restoreEventId: 'attempt', obligationId: 'original' },
  };

  it('records a late snapshot refusal without runner output or a settlement receipt', async () => {
    const { DdevRestoreRefused } = await import('../sandbox/ddev-runner.js');
    h.resolve.mockRejectedValueOnce(new DdevRestoreRefused('snapshot_failed', 'private output'));
    await expect(runner()(job)).resolves.toMatchObject({
      restoreRefusal: { reason: 'snapshot_failed' },
    });
    expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
      ...event,
      payload: { ...event.payload, reason: 'snapshot_failed', retryable: true },
    });
  });

  // A job queued before obligation ids travelled names only its receipt.
  it('records an older job under the obligation its receipt names', async () => {
    h.resolve.mockResolvedValueOnce('keep_live');
    h.receipt.mockResolvedValueOnce({ payload: { snapshot: 'saved', obligationId: 'original' } });
    const { obligationId: _omitted, ...legacy } = restore;
    await runner()({ ...job, data: { ...payload, restore: legacy } });
    expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
      ...event,
      payload: { ...event.payload, outcome: 'keep_live' },
    });
  });

  it('falls back to the receipt id when an older job’s receipt cannot be read', async () => {
    h.resolve.mockResolvedValueOnce('keep_live');
    h.receipt.mockRejectedValueOnce(new Error('private database details'));
    const { obligationId: _omitted, ...legacy } = restore;
    await runner()({ ...job, data: { ...payload, restore: legacy } });
    expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
      ...event,
      payload: { ...event.payload, obligationId: 'attempt', outcome: 'keep_live' },
    });
  });

  it('records a successful resolution before completing the job', async () => {
    h.resolve.mockResolvedValueOnce('keep_live');
    await expect(runner()(job)).resolves.toMatchObject({ restoreOutcome: 'keep_live' });
    expect(h.writeEvent).toHaveBeenCalledExactlyOnceWith({
      ...event,
      payload: { ...event.payload, outcome: 'keep_live' },
    });
  });

  it('records a refusal even if the workspace lookup throws', async () => {
    h.task.mockRejectedValueOnce(
      Object.assign(new Error('private database details'), { code: '08006' }),
    );
    await expect(runner()(job)).resolves.toMatchObject({
      restoreRefusal: { reason: 'restore_failed' },
    });
    expect(h.warn).toHaveBeenCalledWith(
      { taskId: 'task', cause: { name: 'Error', code: '08006' } },
      'DDEV recovery failed',
    );
    expect(h.writeEvent).toHaveBeenCalledWith({
      ...event,
      payload: { ...event.payload, reason: 'restore_failed', retryable: true },
    });
  });

  it('returns a committed Keep when writing its history fails', async () => {
    h.resolve.mockResolvedValueOnce('keep_live');
    class DrizzleQueryError extends Error {
      params = ['private value'];
      query = 'insert into task_events values ($1)';
    }
    h.writeEvent.mockRejectedValueOnce(
      new DrizzleQueryError('private database details', {
        cause: Object.assign(new Error('private driver details'), { code: '23503' }),
      }),
    );
    await expect(runner()(job)).resolves.toMatchObject({ ok: true, restoreOutcome: 'keep_live' });
    expect(h.resolve).toHaveBeenCalledOnce();
    expect(h.error).toHaveBeenCalledExactlyOnceWith(
      {
        taskId: 'task',
        restoreEventId: 'attempt',
        obligationId: 'original',
        cause: { name: 'DrizzleQueryError', code: '23503' },
      },
      'Failed to record DDEV restore resolution',
    );
  });

  it('returns the refusal when writing its history fails', async () => {
    h.classify.mockResolvedValueOnce({ mode: 'none' });
    h.writeEvent.mockRejectedValueOnce(new Error('private database details'));
    await expect(runner()(job)).resolves.toMatchObject({
      ok: false,
      restoreRefusal: { reason: 'no-ddev', retryable: true },
    });
    expect(h.error).toHaveBeenCalledExactlyOnceWith(
      {
        taskId: 'task',
        restoreEventId: 'attempt',
        obligationId: 'original',
        reason: 'no-ddev',
        cause: { name: 'Error' },
      },
      'Failed to record DDEV restore resolution',
    );
  });
});
