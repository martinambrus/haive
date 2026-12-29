import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DelayedError } from 'bullmq';
import { CLI_EXEC_JOB_NAMES, cliAuthVolumeName } from '@haive/shared';

vi.mock('../../sandbox/cli-auth-lock.js', () => ({
  waitForCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
const pool = new Map<string, string>();
const fakeRedis = {
  hset: async (_k: string, f: string, v: string) => void pool.set(f, v),
  hdel: async (_k: string, ...fields: string[]) => void fields.forEach((f) => pool.delete(f)),
  eval: async (_script: string, _n: number, _k: string, ...a: (string | number)[]) => {
    const [now, expiry, , cap] = a.map(Number) as [number, number, number, number];
    const field = String(a[2]);
    let live = 0;
    for (const [f, v] of [...pool]) {
      if (Number(v) > now) live += 1;
      else pool.delete(f);
    }
    if (!pool.has(field) && live >= cap) return [0, live];
    pool.set(field, String(expiry));
    return [1, live];
  },
};

let processor!: (job: unknown, token?: string) => Promise<unknown>;
const findInvocation = vi.fn();
const update = vi.fn();
const holderReserve = vi.fn();
const writes = vi.fn();
vi.mock('../../repo/scratch-workspace.js', async (original) => ({
  ...(await original<object>()),
  cleanupTaskScratchWorkspace: async () => {},
}));

vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Worker: class {
    constructor(_queue: string, fn: typeof processor) {
      processor = fn;
    }
    on() {}
  },
}));
vi.mock('../../redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../redis.js')>()),
  getRedis: () => fakeRedis,
  getBullRedis: () => ({}),
}));
vi.mock('../../db.js', () => ({
  getDb: () => ({
    query: {
      codexTerminalAuth: { findFirst: async () => undefined },
      cliInvocations: { findFirst: findInvocation, findMany: async () => [] },
      tasks: { findFirst: async () => undefined },
    },
    update: (...args: unknown[]) => {
      update(...args);
      return {
        set: (patch: unknown) => {
          writes(patch);
          return { where: () => ({ returning: async () => [] }) };
        },
      };
    },
    select: () => ({ from: () => ({ where: async () => [{ n: 0 }] }) }),
  }),
}));
const pauseCheck = vi.fn(async (_taskId: string): Promise<boolean> => false);
vi.mock('../../orchestrator/pause.js', () => ({
  PAUSE_POLL_MS: 30_000,
  resolvePause: (_db: unknown, taskId: string) => pauseCheck(taskId),
}));
vi.mock('../../sandbox/runtime-admission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sandbox/runtime-admission.js')>()),
  resolveAgentConcurrency: async () => 2,
}));
vi.mock('./agent-reserve.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agent-reserve.js')>()),
  enforceRuntimeHolderReserve: holderReserve,
}));

const runners = await import('../../sandbox/runner-activity.js');
const { startCliExecWorker } = await import('./handlers.js');

const invokeJob = {
  name: CLI_EXEC_JOB_NAMES.INVOKE,
  id: '7',
  data: { taskId: 't', invocationId: 'inv-7' },
  moveToDelayed: vi.fn(async () => undefined),
};
const invokeFields = () => [...pool.keys()].filter((f) => f.startsWith('invoke:'));

beforeEach(async () => {
  pool.clear();
  findInvocation.mockReset();
  update.mockReset();
  holderReserve.mockReset();
  pauseCheck.mockReset();
  pauseCheck.mockImplementation(async () => false);
  await startCliExecWorker();
});

describe('the INVOKE slot is held for the whole processor run', () => {
  it('holds it while handleCliExecJob runs and frees it on a normal return', async () => {
    findInvocation.mockImplementation(async () => {
      expect(invokeFields()).toEqual(['invoke:7:tok']);
      return undefined;
    });
    await processor(invokeJob, 'tok');
    expect(findInvocation).toHaveBeenCalledTimes(1);
    expect(invokeFields()).toEqual([]);
  });

  it('frees it when handleCliExecJob throws', async () => {
    findInvocation.mockRejectedValue(new Error('db down'));
    await expect(processor(invokeJob, 'tok')).rejects.toThrow('db down');
    expect(invokeFields()).toEqual([]);
  });

  it('frees it when a later gate defers the job', async () => {
    holderReserve.mockRejectedValue(new DelayedError());
    await expect(processor(invokeJob, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(findInvocation).not.toHaveBeenCalled();
    expect(invokeFields()).toEqual([]);
  });

  it('holds no slot for a job the lane gate defers', async () => {
    pool.set('lease:a', String(Date.now() + 60_000));
    pool.set('lease:b', String(Date.now() + 60_000));
    await expect(processor(invokeJob, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(findInvocation).not.toHaveBeenCalled();
    expect(invokeFields()).toEqual([]);
  });
});

describe('runner replacement at INVOKE pickup', () => {
  it.each(['endedAt', 'supersededAt'])(
    'skips a row with %s before waiting or writing',
    async (field) => {
      findInvocation.mockResolvedValueOnce({ id: 'inv-7', [field]: new Date() });
      const wait = vi.spyOn(runners, 'whileTaskRunnersBusy');
      const job = { ...invokeJob, moveToDelayed: vi.fn() };
      try {
        await processor(job, 'tok');
        expect(findInvocation).toHaveBeenCalledOnce();
        expect(wait).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(invokeFields()).toEqual([]);
      } finally {
        wait.mockRestore();
      }
    },
  );

  it('ignores legacy runner metadata on redelivery and reaches normal budget admission', async () => {
    const restores = await import('../../repo/database-restore.js');
    const read = vi.spyOn(restores, 'owedDatabaseRestore').mockResolvedValue(null);
    findInvocation.mockResolvedValue({
      id: 'inv-7',
      task: { status: 'running', budgetParkedAt: new Date() },
    });
    const job = {
      ...invokeJob,
      data: { ...invokeJob.data, waitedForRunner: true },
      moveToDelayed: vi.fn(),
    };
    try {
      await expect(processor(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(read).not.toHaveBeenCalled();
      expect(findInvocation).toHaveBeenCalledTimes(2);
      expect(job.moveToDelayed).toHaveBeenCalledOnce();
      expect(invokeFields()).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it('propagates a runner error from the invocation read', async () => {
    const failure = new runners.RunnerWaitError('nested wait failed');
    findInvocation.mockRejectedValueOnce(failure);
    const job = { ...invokeJob, moveToDelayed: vi.fn(), updateData: vi.fn() };
    await expect(processor(job, 'tok')).rejects.toBe(failure);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(invokeFields()).toEqual([]);
  });

  it('propagates other wait errors without delaying the job', async () => {
    findInvocation.mockResolvedValueOnce({ id: 'inv-7', task: { status: 'running' } });
    const failure = new Error('unexpected wait failure');
    const wait = vi.spyOn(runners, 'whileTaskRunnersBusy').mockRejectedValueOnce(failure);
    const job = { ...invokeJob, moveToDelayed: vi.fn() };
    try {
      await expect(processor(job, 'tok')).rejects.toBe(failure);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(invokeFields()).toEqual([]);
    } finally {
      wait.mockRestore();
    }
  });
});

describe('slots go in activation order', () => {
  it('gives the last slot to the job activated first, however long its pause check takes', async () => {
    pool.set('lease:a', String(Date.now() + 60_000));
    let unblock!: (paused: boolean) => void;
    pauseCheck.mockImplementation((taskId: string) =>
      taskId === 'first' ? new Promise<boolean>((r) => (unblock = r)) : Promise.resolve(false),
    );
    const job = (id: string, taskId: string) => ({
      ...invokeJob,
      id,
      data: { taskId, invocationId: `inv-${id}` },
      moveToDelayed: vi.fn(async () => undefined),
    });
    const first = processor(job('1', 'first'), 'tok');
    const second = processor(job('2', 'second'), 'tok');
    await expect(second).rejects.toBeInstanceOf(DelayedError);
    await vi.waitFor(() => expect(pauseCheck).toHaveBeenCalledWith('first'));
    unblock(false);
    await first;
    expect(findInvocation).toHaveBeenCalledTimes(1);
    expect(invokeFields()).toEqual([]);
  });

  it('frees the slot of a job its pause gate defers', async () => {
    pauseCheck.mockImplementation(async () => true);
    await expect(processor(invokeJob, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(invokeFields()).toEqual([]);
  });
});

describe('a refused job waits briefly for a slot a turned-away holder frees', () => {
  it('takes the slot a paused job releases instead of deferring', async () => {
    pool.set('lease:a', String(Date.now() + 60_000));
    let unblock!: (paused: boolean) => void;
    pauseCheck.mockImplementation((taskId: string) =>
      taskId === 'paused' ? new Promise<boolean>((r) => (unblock = r)) : Promise.resolve(false),
    );
    const job = (id: string, taskId: string) => ({
      ...invokeJob,
      id,
      data: { taskId, invocationId: `inv-${id}` },
      moveToDelayed: vi.fn(async () => undefined),
    });
    const paused = processor(job('1', 'paused'), 'tok');
    const live = job('2', 'live');
    const running = processor(live, 'tok');
    await vi.waitFor(() => expect(pauseCheck).toHaveBeenCalledWith('paused'));
    unblock(true);
    await expect(paused).rejects.toBeInstanceOf(DelayedError);
    await running;
    expect(live.moveToDelayed).not.toHaveBeenCalled();
    expect(findInvocation).toHaveBeenCalledTimes(1);
  });

  it('still defers when the pool stays full past the retry window', async () => {
    pool.set('lease:a', String(Date.now() + 60_000));
    pool.set('lease:b', String(Date.now() + 60_000));
    const job = { ...invokeJob, moveToDelayed: vi.fn(async () => undefined) };
    const started = Date.now();
    await expect(processor(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });
});

it('releases the acquired lane when budget admission defers a summary', async () => {
  findInvocation.mockResolvedValue({
    id: 'inv-7',
    task: { status: 'running', budgetParkedAt: new Date() },
  });
  await expect(
    processor({ ...invokeJob, data: { ...invokeJob.data, purpose: 'step_summary' } }, 'tok'),
  ).rejects.toBeInstanceOf(DelayedError);
  expect(invokeFields()).toEqual([]);
});

it.each([0, 93])(
  'defers a busy Codex pickup (exit %i) for 30 s and releases the lane',
  async (exitCode) => {
    const { defaultDockerRunner } = await import('../../sandbox/docker-runner.js');
    const exists = vi.spyOn(defaultDockerRunner, 'volumeExists').mockResolvedValue(true);
    const run = vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
      exitCode,
      stdout: exitCode === 0 ? 'wait 600\n' : '',
      stderr: '',
      durationMs: 1,
      timedOut: false,
    });
    const taskId = '12345678-abcd-0000-0000-000000000000';
    const data = {
      ...invokeJob.data,
      taskId,
      cliProviderId: 'other-provider-row',
      timeoutMs: 900_000,
      spec: {},
    };
    const job = { ...invokeJob, data, moveToDelayed: vi.fn(async () => undefined) };
    findInvocation.mockResolvedValue({
      id: data.invocationId,
      cliProvider: { name: 'codex', userId: 'owner', authMode: 'subscription', isolateAuth: false },
      task: { status: 'running', budgetParkedAt: null },
    });
    writes.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(processor(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(job.moveToDelayed).toHaveBeenCalledWith(Date.now() + 30_000, 'tok');
      expect(invokeFields()).toEqual([]);
      expect(writes.mock.calls).toEqual([
        [
          {
            statusMessage: expect.stringMatching(
              exitCode === 0
                ? /another Codex run.*login.*finish.*login.*renew/i
                : /checking.*credentials/i,
            ),
          },
        ],
      ]);
      expect(run).toHaveBeenCalledTimes(exitCode === 0 ? 2 : 1);
      expect(run.mock.calls[0]?.[0]).toMatchObject({
        user: 'root',
        mounts: [{ source: cliAuthVolumeName('owner', 'codex', 0) }],
      });
    } finally {
      vi.useRealTimers();
      exists.mockRestore();
      run.mockRestore();
    }
  },
);

it('T994a D3 pauses the Codex wait when the pause gate takes over', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const job = {
      ...invokeJob,
      data: {
        ...invokeJob.data,
        codexLoginDeferredAt: Date.now() - 30_000,
        codexLoginWaitedMs: 60_000,
      },
      updateData: vi.fn(),
    };
    pauseCheck.mockResolvedValue(true);
    await expect(processor(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(job.updateData).toHaveBeenCalledExactlyOnceWith({
      ...invokeJob.data,
      codexLoginWaitedMs: 90_000,
    });
    expect(invokeFields()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('T994a D3 clears a wait total left by another gate on admission', async () => {
  // A job paused by another gate carries only the folded total, with no open stamp.
  const { defaultDockerRunner } = await import('../../sandbox/docker-runner.js');
  const exists = vi.spyOn(defaultDockerRunner, 'volumeExists').mockResolvedValue(false);
  const data = { ...invokeJob.data, purpose: 'step_summary', spec: {} };
  const job = {
    ...invokeJob,
    data: { ...data, codexLoginWaitedMs: 600_000 },
    updateData: vi.fn(),
  };
  const row = {
    id: data.invocationId,
    cliProvider: { name: 'codex', userId: 'owner', authMode: 'subscription', isolateAuth: false },
    task: { status: 'running', budgetParkedAt: null },
  };
  findInvocation.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
  try {
    await processor(job, 'tok');
    expect(job.updateData).toHaveBeenCalledExactlyOnceWith(data);
  } finally {
    exists.mockRestore();
  }
});

it('T994a D3 clears both parts of the Codex wait on admission', async () => {
  const { defaultDockerRunner } = await import('../../sandbox/docker-runner.js');
  const exists = vi.spyOn(defaultDockerRunner, 'volumeExists').mockResolvedValue(false);
  const run = vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
    exitCode: 93,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
  });
  const data = { ...invokeJob.data, purpose: 'step_summary', spec: {} };
  const job = {
    ...invokeJob,
    data: { ...data, codexLoginDeferredAt: Date.now() - 600_000, codexLoginWaitedMs: 600_000 },
    updateData: vi.fn(),
  };
  const row = {
    id: data.invocationId,
    cliProvider: { name: 'codex', userId: 'owner', authMode: 'subscription', isolateAuth: false },
    task: { status: 'running', budgetParkedAt: null },
  };
  findInvocation.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
  try {
    await processor(job, 'tok');
    expect(job.updateData).toHaveBeenCalledExactlyOnceWith(data);

    // A new contention gets its own deadline, even after the old one expired.
    pauseCheck.mockResolvedValue(false);
    exists.mockResolvedValue(true);
    findInvocation.mockResolvedValue(row);
    const retry = { ...job, data: job.updateData.mock.calls[0]![0], moveToDelayed: vi.fn() };
    vi.useFakeTimers({ toFake: ['Date'] });
    await expect(processor(retry, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(job.updateData).toHaveBeenLastCalledWith({ ...data, codexLoginDeferredAt: Date.now() });
    expect(retry.moveToDelayed).toHaveBeenCalledWith(Date.now() + 30_000, 'tok');
  } finally {
    vi.useRealTimers();
    run.mockRestore();
    exists.mockRestore();
  }
});
