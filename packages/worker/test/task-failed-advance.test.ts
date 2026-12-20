import type { Job } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_KEYS, TASK_JOB_NAMES, configService, logger } from '@haive/shared';
import { processTaskJob } from '../src/queues/task-queue.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';

/** A failed task and one step row, behind a db that answers the reads an advance starts with and
 *  records every write it is sent. The first step read is the other-active guard's, the second the
 *  advance's own row. */
const h = vi.hoisted(() => {
  const state = {
    taskStatus: 'failed',
    rowStatus: 'failed',
    reads: 0,
    writes: [] as string[],
  };
  /** What the transaction that reopens the task reads of it: its type, repository and status. */
  const taskRow = () => [{ type: 'workflow', repositoryId: null, status: state.taskStatus }];
  const tx = {
    query: {
      tasks: { findFirst: async () => taskRow()[0] },
      taskClaims: { findFirst: async () => undefined },
    },
    execute: async () => undefined,
    select: () => ({
      from: () => ({
        where: () => Object.assign(Promise.resolve(taskRow()), { limit: async () => taskRow() }),
      }),
    }),
    update: () => {
      state.writes.push('update');
      throw new Error('an advance kept out writes nothing');
    },
    insert: () => {
      state.writes.push('insert');
      throw new Error('an advance kept out writes nothing');
    },
  };
  const db = {
    transaction: async (fn: (handle: typeof tx) => unknown) => fn(tx),
    query: {
      taskClaims: { findFirst: async () => undefined },
      tasks: {
        findFirst: async () => ({
          id: 'task-1',
          userId: 'user-1',
          type: 'workflow',
          repositoryId: 'repo-1',
          status: state.taskStatus,
          orchestrationEpoch: 5,
          metadata: null,
          cliProviderId: null,
          ignoreSavedStepClis: false,
          executionPath: null,
          currentStepId: 'failed-advance-step',
          currentRound: 0,
        }),
      },
      repositories: { findFirst: async () => ({ storagePath: '/tmp/repo', localPath: null }) },
      taskTypeDefinitions: { findFirst: async () => undefined },
    },
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () =>
            state.reads++ === 0 ? [] : [{ id: 'ts-1', status: state.rowStatus, round: 0 }],
        }),
      }),
    }),
    update: () => {
      state.writes.push('update');
      throw new Error('an advance kept out writes nothing');
    },
    insert: () => {
      state.writes.push('insert');
      throw new Error('an advance kept out writes nothing');
    },
  };
  return { state, db };
});

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));

stepRegistry.register({
  metadata: {
    id: 'failed-advance-step',
    workflowType: 'workflow',
    index: 0,
    title: 'failed advance step',
    description: 'a step whose pass failed it',
    requiresCli: false,
  },
  async detect() {
    return {};
  },
  async apply() {
    return {};
  },
} as StepDefinition);

function advanceJob(extra: Record<string, unknown> = {}): Job {
  return {
    id: 'job-1',
    name: TASK_JOB_NAMES.ADVANCE_STEP,
    data: {
      taskId: 'task-1',
      userId: 'user-1',
      stepId: 'failed-advance-step',
      round: 0,
      epoch: 5,
      ...extra,
    },
    timestamp: Date.now(),
    moveToDelayed: vi.fn(async () => undefined),
  } as unknown as Job;
}

describe('an advance queued before its task failed', () => {
  beforeEach(() => {
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
    h.state.reads = 0;
    h.state.writes = [];
  });

  it('is dropped once the pass it was deferred behind failed the step', async () => {
    h.state.rowStatus = 'failed';
    await processTaskJob(advanceJob(), 'tok');
    expect(h.state.reads).toBe(2);
    expect(h.state.writes).toEqual([]);
  });

  it('is dropped when that pass threw and left the step parked', async () => {
    h.state.rowStatus = 'waiting_cli';
    await processTaskJob(advanceJob(), 'tok');
    expect(h.state.writes).toEqual([]);
  });

  it('is dropped when it lands on a form still parked but carries no answer', async () => {
    h.state.rowStatus = 'waiting_form';
    await processTaskJob(advanceJob(), 'tok');
    expect(h.state.writes).toEqual([]);
  });

  it('lets an answer submitted to that form through, as before', async () => {
    h.state.rowStatus = 'waiting_form';
    // Past the guard the advance goes on to the step's own work, which this db does not serve.
    await processTaskJob(advanceJob({ formValues: { answer: 'yes' } }), 'tok').catch(() => {});
    expect(h.state.writes).not.toEqual([]);
  });
});

describe('an answer to a form still parked, while the system is held', () => {
  const answer = () => advanceJob({ formValues: { answer: 'yes' } });
  /** The cached copy says `normal`: only the stored state, read past the cache, can hold. */
  const stored = (state: string) => {
    vi.spyOn(configService, 'get').mockResolvedValue('normal');
    return vi.spyOn(configService, 'getFresh').mockClear().mockResolvedValue(state);
  };

  beforeEach(() => {
    h.state.taskStatus = 'failed';
    h.state.rowStatus = 'waiting_form';
    h.state.reads = 0;
    h.state.writes = [];
  });

  it('is let through to a failed task while the system is normal', async () => {
    stored('normal');
    await processTaskJob(answer(), 'tok').catch(() => {});
    expect(h.state.writes).not.toEqual([]);
  });

  it.each(['draining', 'maintenance'])(
    'is dropped by a failed task, which keeps it unwritten, while the system is %s',
    async (state) => {
      const read = stored(state);
      const outcome = await processTaskJob(answer(), 'tok').then(
        () => 'dropped',
        () => 'ran',
      );
      expect(outcome).toBe('dropped');
      expect(h.state.writes).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(CONFIG_KEYS.MAINTENANCE_STATE);
    },
  );

  it.each(['waiting_user', 'running'])(
    'is still let through to a %s task while the system drains',
    async (taskStatus) => {
      stored('draining');
      h.state.taskStatus = taskStatus;
      await processTaskJob(answer(), 'tok').catch(() => {});
      expect(h.state.writes).not.toEqual([]);
    },
  );
});

describe('an answer to a form still parked, when the system turns held after the early check', () => {
  const answer = () => advanceJob({ formValues: { answer: 'yes' } });
  /** The first read, the early check's, says normal; the next says `state`. */
  const turnsHeld = (state: string) => {
    vi.spyOn(configService, 'get').mockResolvedValue('normal');
    return vi
      .spyOn(configService, 'getFresh')
      .mockClear()
      .mockResolvedValueOnce('normal')
      .mockResolvedValue(state);
  };

  beforeEach(() => {
    h.state.taskStatus = 'failed';
    h.state.rowStatus = 'waiting_form';
    h.state.reads = 0;
    h.state.writes = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(['draining', 'maintenance'])(
    'is dropped by the transaction that would reopen the failed task, as at the early check, while the system is %s',
    async (state) => {
      const read = turnsHeld(state);
      const info = vi.spyOn(logger, 'info');

      await expect(processTaskJob(answer(), 'tok')).resolves.toBeUndefined();

      expect(h.state.writes).toEqual([]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task-1',
          stepId: 'failed-advance-step',
          newWorkHeld: true,
        }),
        'advance-step skipped: the task failed and nothing has reopened it',
      );
    },
  );

  it('reopens the task when the system is still normal under it', async () => {
    vi.spyOn(configService, 'get').mockResolvedValue('normal');
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');

    await processTaskJob(answer(), 'tok').catch(() => {});

    expect(h.state.writes).not.toEqual([]);
  });
});

describe('an answer to a form still parked, when the stored state cannot be read', () => {
  const answer = () => advanceJob({ formValues: { answer: 'yes' } });
  /** The reads in order: the early check's first, then the transaction that reopens the task. */
  const reads = (...outcomes: (string | Error)[]) => {
    vi.spyOn(configService, 'get').mockResolvedValue('normal');
    const read = vi.spyOn(configService, 'getFresh').mockClear().mockResolvedValue('normal');
    for (const outcome of outcomes) {
      if (outcome instanceof Error) read.mockRejectedValueOnce(outcome);
      else read.mockResolvedValueOnce(outcome);
    }
    return read;
  };

  beforeEach(() => {
    h.state.taskStatus = 'failed';
    h.state.rowStatus = 'waiting_form';
    h.state.reads = 0;
    h.state.writes = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it('defers on an unreadable early check and preserves the answer', async () => {
    reads(new Error('redis went away'), 'normal');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const pending = answer();
    await expect(processTaskJob(pending, 'tok')).rejects.toMatchObject({ name: 'DelayedError' });

    expect(pending.moveToDelayed).toHaveBeenCalledTimes(1);
    expect(h.state.writes).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task-1', err: expect.any(Error) }),
      expect.any(String),
    );
  });

  it('defers rather than dropping the answer when the transaction that reopens the task cannot read it', async () => {
    reads('normal', new Error('redis went away'));

    await expect(processTaskJob(answer(), 'tok')).rejects.toMatchObject({
      name: 'DelayedError',
    });
  });
});
