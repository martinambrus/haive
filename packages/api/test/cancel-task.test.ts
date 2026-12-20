import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { schema, type DbTx } from '@haive/database';

/** Recorded shape of fluent drizzle calls. The fake tx below intercepts
 *  select/from/where + update/set/where + insert/values and writes them
 *  here so the test can assert exact call arguments. */
interface Recorded {
  selectArgs: unknown;
  fromArg: unknown;
  whereArg: unknown;
  selectReturn: Array<{ id: string }>;
  updateCalls: Array<{ table: unknown; set: Record<string, unknown>; where: unknown }>;
  insertCalls: Array<{ table: unknown; values: Record<string, unknown> }>;
}

/** `selectReturn` answers the task reads that lock their rows; `unlockedReturn` the reads that do
 *  not, the same rows unless a test says otherwise; `lockedSteps` the step-row batch, one row per
 *  task in `selectReturn` unless a test says otherwise. */
function makeFakeTx(
  selectReturn: Array<{ id: string }> = [],
  unlockedReturn: unknown[] = selectReturn,
  lockedSteps: Array<{ id: string; taskId: string }> = selectReturn.map((t) => ({
    id: `step-of-${t.id}`,
    taskId: t.id,
  })),
): {
  tx: never;
  recorded: Recorded;
} {
  const recorded: Recorded = {
    selectArgs: undefined,
    fromArg: undefined,
    whereArg: undefined,
    selectReturn,
    updateCalls: [],
    insertCalls: [],
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx: any = {
    select: (cols: unknown) => ({
      from: (table: unknown) => ({
        where: (clause: unknown) => {
          if (table === schema.taskSteps)
            return { orderBy: () => ({ for: async () => lockedSteps }) };
          recorded.selectArgs = cols;
          recorded.fromArg = table;
          recorded.whereArg = clause;
          return Object.assign(Promise.resolve(unlockedReturn), {
            orderBy: () => ({ for: async () => selectReturn }),
          });
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (s: Record<string, unknown>) => ({
        where: (w: unknown) => {
          recorded.updateCalls.push({ table, set: s, where: w });
          return Object.assign(Promise.resolve(), {
            returning: async () => lockedSteps.map((row) => ({ id: row.id, claimWaitId: null })),
          });
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: async (v: Record<string, unknown>) => {
        recorded.insertCalls.push({ table, values: v });
      },
    }),
  };
  return { tx: tx as never, recorded };
}

const releases = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  requestTaskClaimRelease: releases,
}));

const queueAdd = vi.fn(async () => undefined);

vi.mock('../src/queues.js', () => ({
  getTaskQueue: () => ({ add: queueAdd }),
}));

const {
  cancelTaskRow,
  cancelTaskIfOpen,
  enqueueCancelJob,
  cancelOpenTasksForRepo,
  collectInternalRagProjectNamesForRepo,
  enqueueRepoRagCleanupJob,
} = await import('../src/lib/cancel-task.js');

beforeEach(() => {
  queueAdd.mockClear();
  releases.mockClear();
});

/** Queue-based tx fake. Each select() chain consumes the next response from
 *  `responses` in FIFO order. Supports both `.where(...)` direct-await and
 *  `.where(...).limit(n)` patterns used by `collectInternalRagProjectNamesForRepo`. */
function makeQueueTx(responses: unknown[][]): { tx: never; consumed: () => number } {
  let idx = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx: any = {
    select: () => ({
      from: () => ({
        where: () => {
          const result = responses[idx] ?? [];
          idx += 1;
          // Return a thenable that also supports .limit chaining.
          const out = {
            then: (onFulfilled: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(result).then(onFulfilled, onRejected),
            limit: () => Promise.resolve(result),
          };
          return out;
        },
      }),
    }),
  };
  return { tx: tx as never, consumed: () => idx };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('cancelTaskRow', () => {
  it('requires a transaction for atomic cancellation and claim supersession', () => {
    expectTypeOf<Parameters<typeof cancelTaskRow>[0]>().toEqualTypeOf<DbTx>();
  });
  it('updates status to cancelled and stamps completedAt + updatedAt', async () => {
    const fixedNow = new Date('2026-05-03T12:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const { tx, recorded } = makeFakeTx();
    await cancelTaskRow(tx, 'task-1', { by: 'user-1' }, ['step-1']);

    expect(recorded.updateCalls).toHaveLength(2);
    expect(recorded.updateCalls[0]?.table).toBe(schema.tasks);
    expect(recorded.updateCalls[0]?.set).toMatchObject({
      status: 'cancelled',
      pausedAt: null,
      completedAt: fixedNow,
      updatedAt: fixedNow,
    });
    // Non-terminal step rows are also flipped to failed so a cancelled task never
    // shows a live step (e.g. a run_app hold parked at waiting_form).
    expect(recorded.updateCalls[1]?.table).toBe(schema.taskSteps);
    expect(recorded.updateCalls[1]?.set).toMatchObject({
      status: 'failed',
      errorMessage: 'Task cancelled',
      contextLeftPercent: null,
      contextTokens: null,
      contextWindowSize: null,
      usageFiveHourPct: null,
      usageSevenDayPct: null,
      usageDailyPct: null,
    });
  });

  it('appends a task.cancelled event with by-user payload', async () => {
    const { tx, recorded } = makeFakeTx();
    await cancelTaskRow(tx, 'task-1', { by: 'user-1' }, ['step-1']);

    expect(recorded.insertCalls).toHaveLength(1);
    expect(recorded.insertCalls[0]?.table).toBe(schema.taskEvents);
    expect(recorded.insertCalls[0]?.values).toMatchObject({
      taskId: 'task-1',
      taskStepId: null,
      eventType: 'task.cancelled',
      payload: { by: 'user-1' },
    });
  });

  it('includes reason in the event payload when provided', async () => {
    const { tx, recorded } = makeFakeTx();
    await cancelTaskRow(tx, 'task-1', { by: 'user-1', reason: 'repository_deleted' }, ['step-1']);

    expect(recorded.insertCalls[0]?.values.payload).toEqual({
      by: 'user-1',
      reason: 'repository_deleted',
    });
  });

  it('runs update before insert (event references the cancelled task)', async () => {
    const { tx } = makeFakeTx();
    const order: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wrappedTx: any = {
      update: (...args: unknown[]) => {
        order.push('update');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (tx as any).update(...args);
      },
      insert: (...args: unknown[]) => {
        order.push('insert');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (tx as any).insert(...args);
      },
    };
    await cancelTaskRow(wrappedTx as never, 'task-1', { by: 'user-1' }, ['step-1']);
    // Two updates (task row, then non-terminal step rows) both precede the insert.
    expect(order).toEqual(['update', 'update', 'insert']);
  });

  it('updates no step row when the caller holds none, and still cancels the task', async () => {
    const { tx, recorded } = makeFakeTx();
    await cancelTaskRow(tx, 'task-1', { by: 'user-1' }, []);

    expect(recorded.updateCalls.map((call) => call.table)).toEqual([schema.tasks]);
    expect(recorded.insertCalls).toHaveLength(1);
  });
});

describe('enqueueCancelJob', () => {
  it('requests a release through the pool getter only in the post-commit enqueue helper', async () => {
    const { tx } = makeFakeTx();
    await cancelTaskRow(tx, 'task-1', { by: 'user-1' }, []);
    expect(releases).not.toHaveBeenCalled();
    await enqueueCancelJob('task-1', 'user-1');
    expect(releases).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'task-1');
  });

  it('adds a haive-task CANCEL job with idempotent retention settings', async () => {
    await enqueueCancelJob('task-1', 'user-1');
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      'cancel-task',
      { taskId: 'task-1', userId: 'user-1' },
      { deduplication: { id: 'cancel-task-1' }, removeOnComplete: 50, removeOnFail: 50 },
    );
  });
});

describe('cancelOpenTasksForRepo', () => {
  it('returns the list of cancelled tasks and calls cancelTaskRow for each', async () => {
    const open = [{ id: 't1' }, { id: 't2' }, { id: 't3' }];
    const { tx, recorded } = makeFakeTx(open);

    const result = await cancelOpenTasksForRepo(tx, 'repo-1', 'user-1');

    expect(result).toEqual(open);
    // Each task → cancelTaskRow → two updates (task row + non-terminal step rows).
    expect(recorded.updateCalls).toHaveLength(6);
    expect(recorded.insertCalls).toHaveLength(3);
    const taskUpdates = recorded.updateCalls.filter((call) => call.table === schema.tasks);
    expect(taskUpdates).toHaveLength(3);
    for (const call of taskUpdates) {
      expect(call.set).toMatchObject({ status: 'cancelled' });
    }
    for (const call of recorded.insertCalls) {
      expect(call.values.payload).toEqual({
        by: 'user-1',
        reason: 'repository_deleted',
      });
    }
  });

  it('hands each task only the step rows locked for it', async () => {
    const open = [{ id: 't1' }, { id: 't2' }];
    // t2 has no row at the batch: its step update is skipped, t1's still runs.
    const { tx, recorded } = makeFakeTx(open, open, [{ id: 's1', taskId: 't1' }]);

    await cancelOpenTasksForRepo(tx, 'repo-1', 'user-1');

    expect(recorded.updateCalls.map((call) => call.table)).toEqual([
      schema.tasks,
      schema.taskSteps,
      schema.tasks,
    ]);
  });

  it('returns empty array and skips writes when no open tasks exist', async () => {
    const { tx, recorded } = makeFakeTx([]);
    const result = await cancelOpenTasksForRepo(tx, 'repo-1', 'user-1');

    expect(result).toEqual([]);
    expect(recorded.updateCalls).toEqual([]);
    expect(recorded.insertCalls).toEqual([]);
  });

  it('reads the id and pause marker under the task lock', async () => {
    const { tx, recorded } = makeFakeTx([{ id: 't1' }]);
    await cancelOpenTasksForRepo(tx, 'repo-1', 'user-1');
    // The locked read also identifies the pause this cancel clears for post-commit auditing.
    expect(recorded.selectArgs).toEqual({ id: schema.tasks.id, pausedAt: schema.tasks.pausedAt });
    expect(recorded.fromArg).toBe(schema.tasks);
  });
});

describe('cancelTaskIfOpen', () => {
  it('cancels a task that is still open and says so', async () => {
    const { tx, recorded } = makeFakeTx([{ id: 'task-1' }]);

    const result = await cancelTaskIfOpen(tx, 'task-1', { by: 'user-1' });

    expect(result).toEqual({ cancelled: true });
    expect(recorded.updateCalls.map((call) => call.table)).toEqual([
      schema.tasks,
      schema.taskSteps,
    ]);
    expect(recorded.insertCalls).toHaveLength(1);
    expect(recorded.insertCalls[0]?.values).toMatchObject({
      taskId: 'task-1',
      eventType: 'task.cancelled',
      payload: { by: 'user-1' },
    });
  });

  it('writes nothing for a task that ended while it waited, and reports the status it found', async () => {
    const { tx, recorded } = makeFakeTx([], [{ status: 'completed' }]);

    const result = await cancelTaskIfOpen(tx, 'task-1', { by: 'user-1' });

    expect(result).toEqual({ cancelled: false, status: 'completed' });
    expect(recorded.updateCalls).toEqual([]);
    expect(recorded.insertCalls).toEqual([]);
  });

  it('reports no status for a task that is gone, and writes nothing', async () => {
    const { tx, recorded } = makeFakeTx([], []);

    const result = await cancelTaskIfOpen(tx, 'task-1', { by: 'user-1' });

    expect(result).toEqual({ cancelled: false, status: undefined });
    expect(recorded.updateCalls).toEqual([]);
    expect(recorded.insertCalls).toEqual([]);
  });
});

describe('collectInternalRagProjectNamesForRepo', () => {
  it('returns empty array when the repo has no tasks', async () => {
    const { tx } = makeQueueTx([[]]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual([]);
  });

  it('collects the name from the repo mirror when there is no onboarding task', async () => {
    // The shape `importHaiveDataMirror` restores: config on the repository row, no
    // onboarding task anywhere. Before the mirror was read here this returned [], so
    // `enqueueRepoRagCleanupJob` early-returned and the store was never cleaned at all.
    const { tx } = makeQueueTx([[]]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1', {
      onboardingTooling: { schemaVersion: 1, tooling: { ragMode: 'internal' } },
      onboardingEnvironment: {
        schemaVersion: 1,
        envDetectData: { project: { name: 'elmont-rs' } },
        confirmedValues: {},
      },
    });
    expect(names).toEqual(['elmont-rs']);
  });

  it('ignores a mirror whose ragMode is not internal', async () => {
    const { tx } = makeQueueTx([[]]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1', {
      onboardingTooling: { schemaVersion: 1, tooling: { ragMode: 'ddev' } },
      onboardingEnvironment: {
        schemaVersion: 1,
        envDetectData: { project: { name: 'elmont-rs' } },
        confirmedValues: {},
      },
    });
    expect(names).toEqual([]);
  });

  it('unions the mirror name with the task-derived ones rather than replacing them', async () => {
    // A repo re-onboarded under a new project name wrote to two databases; the mirror
    // carries only the current one, so dropping the task scan would orphan the older.
    const { tx } = makeQueueTx([
      [{ id: 't1' }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: { project: { name: 'old-name' } } } }],
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1', {
      onboardingTooling: { schemaVersion: 1, tooling: { ragMode: 'internal' } },
      onboardingEnvironment: {
        schemaVersion: 1,
        envDetectData: { project: { name: 'new-name' } },
        confirmedValues: {},
      },
    });
    expect(names.sort()).toEqual(['new-name', 'old-name']);
  });

  it('returns project names only for tasks with ragMode=internal', async () => {
    // Sequence:
    //   1. select tasks for repo  -> [{id:'t1'},{id:'t2'},{id:'t3'}]
    //   2. select step 04 for t1  -> [{output:{tooling:{ragMode:'internal'}}}]
    //   3. select step 01 for t1  -> [{detectOutput:{data:{project:{name:'Alpha'}}}}]
    //   4. select step 04 for t2  -> [{output:{tooling:{ragMode:'external'}}}]   (skipped)
    //   5. select step 04 for t3  -> [{output:{tooling:{ragMode:'internal'}}}]
    //   6. select step 01 for t3  -> [{detectOutput:{data:{project:{name:'Beta'}}}}]
    const { tx } = makeQueueTx([
      [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: { project: { name: 'Alpha' } } } }],
      [{ output: { tooling: { ragMode: 'external' } } }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: { project: { name: 'Beta' } } } }],
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names.sort()).toEqual(['Alpha', 'Beta']);
  });

  it('skips ddev-mode tasks (Haive does not own that infra)', async () => {
    const { tx } = makeQueueTx([
      [{ id: 't1' }],
      [{ output: { tooling: { ragMode: 'ddev' } } }],
      // No env-detect call expected — function should bail before then.
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual([]);
  });

  it('skips none-mode tasks', async () => {
    const { tx } = makeQueueTx([[{ id: 't1' }], [{ output: { tooling: { ragMode: 'none' } } }]]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual([]);
  });

  it('skips a task whose tooling output is missing or malformed', async () => {
    const { tx } = makeQueueTx([
      [{ id: 't1' }, { id: 't2' }],
      [], // no step 04 row at all -> skip t1
      [{ output: null }], // present but null tooling -> skip t2
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual([]);
  });

  it('dedupes when two internal-mode tasks share a project name', async () => {
    const { tx } = makeQueueTx([
      [{ id: 't1' }, { id: 't2' }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: { project: { name: 'RDApi' } } } }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: { project: { name: 'RDApi' } } } }],
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual(['RDApi']);
  });

  it('skips a task with internal mode but missing project name', async () => {
    const { tx } = makeQueueTx([
      [{ id: 't1' }],
      [{ output: { tooling: { ragMode: 'internal' } } }],
      [{ detectOutput: { data: {} } }], // no project name
    ]);
    const names = await collectInternalRagProjectNamesForRepo(tx, 'repo-1', 'user-1');
    expect(names).toEqual([]);
  });
});

describe('enqueueRepoRagCleanupJob', () => {
  it('does not enqueue when projectNames is empty (no work to do)', async () => {
    await enqueueRepoRagCleanupJob({
      repositoryId: 'repo-1',
      userId: 'user-1',
      projectNames: [],
    });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('enqueues a cleanup-repo-rag job with the full payload', async () => {
    await enqueueRepoRagCleanupJob({
      repositoryId: 'repo-1',
      userId: 'user-1',
      projectNames: ['Alpha', 'Beta'],
    });
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      'cleanup-repo-rag',
      { repositoryId: 'repo-1', userId: 'user-1', projectNames: ['Alpha', 'Beta'] },
      // Retried: the worker body is idempotent (a re-run deletes zero rows and re-decides)
      // and `55006 object_in_use` on the DROP is transient.
      {
        removeOnComplete: 50,
        removeOnFail: 50,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
      },
    );
  });
});
