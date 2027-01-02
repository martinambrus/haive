import { Column, eq, getTableName, is, isNull, SQL, StringChunk } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService, logger, type WorkflowType } from '@haive/shared';
import {
  DEAD_TASK_REVIVE_RETRY_MS,
  reconcileDeadTasks,
  retryHeldRevivals,
  reviveDeadTask,
  reviveDeadTasks,
  type DeadTaskBootDeps,
  type DeadTaskView,
} from '../src/queues/dead-task-boot.js';
import { stepRegistry } from '../src/step-engine/registry.js';

vi.mock('../src/db.js', () => ({
  getDb: vi.fn(() => {
    throw new Error('no database in this test');
  }),
}));

const USER = '00000000-0000-4000-8000-0000000000a1';
const TYPE = 'fnf135_revival_hold';
const A = 'fnf135-hold-a';
const B = 'fnf135-hold-b';
const DEAD_AT = new Date('2026-10-14T08:00:00.000Z');
const FENCE = 'select pg_advisory_xact_lock_shared(hashtextextended($1, 0))';
const READS_STATE = 'reads the state';
const uuid = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;

for (const [stepId, index] of [
  [A, 1],
  [B, 2],
] as const) {
  stepRegistry.register({
    metadata: {
      id: stepId,
      workflowType: TYPE as WorkflowType,
      index,
      title: stepId,
      description: 'dead-task revival hold test stub',
      requiresCli: false,
    },
    async detect() {
      return {};
    },
    form() {
      return { title: stepId, fields: [] };
    },
    async apply() {
      return {};
    },
  });
}

const isText = (chunk: unknown, value: string) =>
  chunk instanceof StringChunk && chunk.value.join('') === value;

// The fake db has no IS NOT DISTINCT FROM, which the revival's write puts on the step id: it is = value, or IS NULL.
function withoutDistinctFrom(node: unknown): unknown {
  if (!is(node, SQL)) return node;
  const [column, operator, value] = node.queryChunks.filter((chunk) => !isText(chunk, ''));
  if (is(column, Column) && isText(operator, ' IS NOT DISTINCT FROM ')) {
    return value === null ? isNull(column) : eq(column, value);
  }
  return new SQL(node.queryChunks.map(withoutDistinctFrom) as SQL['queryChunks']);
}

/** Dead tasks whose run list resolves; `log` lists what each transaction sends, in order. */
function setup(initialState: string | Error = 'normal') {
  const fake = createFakeDb({
    modules: schema.modules,
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
    taskTypeDefinitions: schema.taskTypeDefinitions,
    projectStateConflicts: schema.projectStateConflicts,
    onboardingArtifacts: schema.onboardingArtifacts,
  });
  fake.insert(schema.taskTypeDefinitions, {
    slug: TYPE,
    displayName: TYPE,
    runListStrategy: 'static',
    source: 'test',
  });
  const log: string[] = [];
  const dialect = new PgDialect();
  let state = initialState;
  let failFence = false;
  let failSelects = 0;
  let failUpdates = 0;
  let failEnqueues = 0;
  const db = {
    ...fake.db,
    select: (...args: Parameters<typeof fake.db.select>) => {
      if (failSelects > 0) {
        failSelects -= 1;
        throw new Error('database went away');
      }
      return {
        from: (table: Parameters<ReturnType<typeof fake.db.select>['from']>[0]) => {
          // These admission fixtures have no invocations. Model the empty open-run
          // subquery as IN (NULL); the real-store cleanup controls cover live runs.
          if (table === schema.cliInvocations) return { where: () => [null] };
          return fake.db.select(...args).from(table);
        },
      };
    },
    transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fake.db.transaction((tx) =>
        fn({
          ...tx,
          select: (...args: Parameters<typeof tx.select>) => ({
            from: (table: Parameters<ReturnType<typeof tx.select>['from']>[0]) => {
              const query = tx.select(...args).from(table);
              const lock = query.for.bind(query);
              return Object.assign(query, {
                for: (...rest: Parameters<typeof lock>) => {
                  log.push(`locks ${getTableName(table)}`);
                  return lock(...rest);
                },
              });
            },
          }),
          update: (table: PgTable) => ({
            set: (values: Record<string, unknown>) => ({
              where: (cond: unknown) =>
                tx.update(table).set(values).where(withoutDistinctFrom(cond)),
            }),
          }),
          execute: async (query: Parameters<typeof tx.execute>[0]) => {
            const text = dialect.sqlToQuery(query as never).sql;
            if (!text.startsWith('SET LOCAL ')) log.push(text);
            if (failFence && text === FENCE) throw new Error('connection lost');
            return tx.execute(query);
          },
        }),
      ),
  } as unknown as Database;
  fake.hooks.beforeUpdate = (table) => {
    log.push(`updates ${getTableName(table)}`);
    if (failUpdates > 0) {
      failUpdates -= 1;
      throw new Error('database went away');
    }
  };
  fake.hooks.beforeInsert = (table) => {
    log.push(`inserts ${getTableName(table)}`);
  };
  let gate: Promise<void> | null = null;
  vi.spyOn(configService, 'getFresh').mockImplementation(async () => {
    log.push(READS_STATE);
    await gate;
    if (state instanceof Error) throw state;
    return state;
  });
  const sent: string[] = [];
  const send = async (entry: string) => {
    if (failEnqueues > 0) {
      failEnqueues -= 1;
      throw new Error('redis went away');
    }
    sent.push(entry);
  };
  const deps: DeadTaskBootDeps = {
    enqueueStart: (taskId) => send(`start ${taskId}`),
    enqueueAdvance: (taskId) => send(`advance ${taskId}`),
    redriveRetryDelaysMs: [],
  };
  const dead = (n: number, over: Record<string, unknown> = {}) =>
    fake.insert(schema.tasks, {
      id: uuid(n),
      userId: USER,
      type: TYPE,
      title: `dead ${n}`,
      metadata: { anchorRepositoryId: null },
      status: 'queued',
      orchestrationEpoch: 3,
      currentStepId: null,
      currentRound: 0,
      runListSnapshot: [A, B],
      deadAt: DEAD_AT,
      deadReason: 'a step it names is not registered',
      ...over,
    });
  const task = (n: number) => fake.rows(schema.tasks).find((r) => r.id === uuid(n))!;
  const view = (n: number): DeadTaskView => ({
    id: uuid(n),
    userId: USER,
    epoch: 3,
    currentStepId: null,
    currentRound: 0,
    deadAt: DEAD_AT,
    deadReason: 'a step it names is not registered',
  });
  const untouched = () => {
    expect(
      fake.rows(schema.tasks).every((r) => r.deadAt !== null && r.orchestrationEpoch === 3),
    ).toBe(true);
    expect(fake.rows(schema.taskEvents)).toEqual([]);
    expect(sent).toEqual([]);
  };
  return {
    fake,
    db,
    log,
    sent,
    deps,
    dead,
    task,
    view,
    untouched,
    holdStateReads: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));
      return () => release();
    },
    failFence: () => {
      failFence = true;
    },
    failSelects: (n: number) => {
      failSelects = n;
    },
    failUpdates: (n: number) => {
      failUpdates = n;
    },
    failEnqueues: (n: number) => {
      failEnqueues = n;
    },
    setState: (next: string | Error) => {
      state = next;
    },
    fences: () => log.filter((entry) => entry === FENCE).length,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reviveDeadTask while new work is held', () => {
  it.each(['draining', 'maintenance'])(
    'takes the shared fence, reads the state under it, and writes and queues nothing while the system is %s',
    async (state) => {
      const t = setup(state);
      t.dead(1);

      await expect(reviveDeadTask(t.db, t.view(1), t.deps)).resolves.toBe('held');

      expect(t.log).toEqual([FENCE, READS_STATE]);
      expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      t.untouched();
    },
  );

  it('takes the fence and reads the state before it locks the task row', async () => {
    const t = setup('normal');
    t.dead(1);

    await reviveDeadTask(t.db, t.view(1), t.deps);

    expect(t.log.slice(0, 3)).toEqual([FENCE, READS_STATE, 'locks tasks']);
  });

  it('reports the hold, and writes nothing, when the stored state cannot be read under the fence', async () => {
    const t = setup(new Error('redis went away'));
    t.dead(1);

    await expect(reviveDeadTask(t.db, t.view(1), t.deps)).resolves.toBe('held');

    expect(t.log).toEqual([FENCE, READS_STATE]);
    expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
    t.untouched();
  });

  it('does not call a fence that fails to lock a hold', async () => {
    const t = setup('maintenance');
    t.dead(1);
    t.failFence();

    await expect(reviveDeadTask(t.db, t.view(1), t.deps)).rejects.toThrow('connection lost');

    expect(t.log).toEqual([FENCE]);
    t.untouched();
  });
});

describe('a pass over the dead tasks while new work is held', () => {
  it('holds back every task whose steps resolve, writes nothing, and says so once', async () => {
    const t = setup('maintenance');
    t.dead(1);
    t.dead(2);
    t.dead(3, { runListSnapshot: [A, 'module.fnf135.gone'] });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toEqual({
      revived: 0,
      held: 2,
      failed: 0,
    });

    expect(t.log).toEqual([FENCE, READS_STATE, FENCE, READS_STATE]);
    t.untouched();
    const said = info.mock.calls.filter(
      ([fields]) => (fields as { reason?: string })?.reason === 'new-work',
    );
    expect(said).toHaveLength(2);
    expect(said.map(([fields]) => (fields as { taskId: string }).taskId)).toEqual([
      uuid(1),
      uuid(2),
    ]);
  });

  it('says nothing when nothing is held back', async () => {
    const t = setup('maintenance');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toEqual({
      revived: 0,
      held: 0,
      failed: 0,
    });

    expect(info).not.toHaveBeenCalled();
    expect(t.log).toEqual([]);
  });
});

describe('a pass over the dead tasks whose revival fails', () => {
  it('counts a revival that throws as failed, neither held nor revived, and goes on to the next task', async () => {
    const t = setup('normal');
    t.dead(1);
    t.dead(2);
    t.failUpdates(1);

    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toEqual({
      revived: 1,
      held: 0,
      failed: 1,
    });

    expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
    expect(t.task(2)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
    expect(t.sent).toEqual([`start ${uuid(2)}`]);
  });

  it('counts a revival whose job cannot be queued as failed, with the task dead again at the bumped epoch', async () => {
    const t = setup('normal');
    t.dead(1);
    t.failEnqueues(1);

    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toEqual({
      revived: 0,
      held: 0,
      failed: 1,
    });

    expect(t.task(1)).toMatchObject({
      deadAt: DEAD_AT,
      deadReason: expect.any(String),
      orchestrationEpoch: 4,
    });
    expect(t.sent).toEqual([]);
  });

  it('reports them from the boot pass when it held nothing back', async () => {
    const t = setup('normal');
    t.dead(1);
    t.failUpdates(1);

    await expect(reconcileDeadTasks(t.db, t.deps)).resolves.toMatchObject({
      marked: 0,
      revived: 0,
      held: 0,
      failed: 1,
    });
  });
});

describe('retryHeldRevivals', () => {
  it('backs off while held, and stops once a pass holds nothing back', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    retryHeldRevivals(t.db, t.deps);

    expect(DEAD_TASK_REVIVE_RETRY_MS).toBe(30_000);
    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS - 1);
    expect(t.fences()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.fences()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(2);
    expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
    expect(vi.getTimerCount()).toBe(1);

    t.fake.patch(schema.tasks, uuid(1), { status: 'cancelled' });
    await vi.advanceTimersByTimeAsync(4 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(vi.getTimerCount()).toBe(0);

    t.dead(2);
    await vi.advanceTimersByTimeAsync(4 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(2);
    expect(t.sent).toEqual([]);
  });

  it('goes on after a pass that fails, which is not a pass that held nothing back', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const t = setup('maintenance');
    t.dead(1);
    t.failSelects(1);
    retryHeldRevivals(t.db, t.deps);

    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stops once a pass revives what it held back', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    retryHeldRevivals(t.db, t.deps);

    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
    expect(vi.getTimerCount()).toBe(1);
    t.setState('normal');
    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);

    expect(t.task(1)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
    expect(t.sent).toEqual([`start ${uuid(1)}`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on after a pass whose revival throws, which is not a pass that revived everything', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toMatchObject({ held: 1 });
    t.setState('normal');
    t.failUpdates(1);
    retryHeldRevivals(t.db, t.deps);

    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
    expect(t.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.task(1)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
    expect(t.sent).toEqual([`start ${uuid(1)}`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on after a pass whose job could not be queued, and revives the task it put back dead', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    await expect(reviveDeadTasks(t.db, t.deps)).resolves.toMatchObject({ held: 1 });
    t.setState('normal');
    t.failEnqueues(1);
    retryHeldRevivals(t.db, t.deps);

    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.task(1)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 4 });
    expect(t.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.task(1)).toMatchObject({ deadAt: null, orchestrationEpoch: 5 });
    expect(t.sent).toEqual([`start ${uuid(1)}`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no pass while the last one is still running', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    const release = t.holdStateReads();
    retryHeldRevivals(t.db, t.deps);

    await vi.advanceTimersByTimeAsync(3 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(2);
  });

  it('does not reschedule when stopped during a pass', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    const release = t.holdStateReads();
    const stop = retryHeldRevivals(t.db, t.deps);
    await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(1);
    stop();
    release();
    await vi.advanceTimersByTimeAsync(10 * DEAD_TASK_REVIVE_RETRY_MS);
    expect(t.fences()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs no pass after it is stopped', async () => {
    vi.useFakeTimers();
    const t = setup('maintenance');
    t.dead(1);
    const stop = retryHeldRevivals(t.db, t.deps);

    stop();
    await vi.advanceTimersByTimeAsync(3 * DEAD_TASK_REVIVE_RETRY_MS);

    expect(t.fences()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('dead-task revival admission refusals', () => {
  it.each(['failed', 'running', 'queued'])(
    'keeps retrying a contested %s upgrade until its project-state conflict is answered',
    async (status) => {
      const t = setup();
      const repoId = uuid(8);
      t.fake.insert(schema.repositories, {
        id: repoId,
        userId: USER,
        name: 'repo',
        source: 'blank',
      });
      t.fake.insert(schema.taskTypeDefinitions, {
        slug: 'onboarding_upgrade',
        displayName: 'Upgrade',
        runListStrategy: 'static',
        source: 'test',
      });
      t.dead(1, { type: 'onboarding_upgrade', status, repositoryId: repoId });
      t.dead(2, {
        type: 'onboarding',
        status: 'completed',
        repositoryId: repoId,
        completedAt: new Date(),
        deadAt: null,
      });
      t.fake.insert(schema.projectStateConflicts, {
        id: uuid(9),
        repositoryId: repoId,
        unit: 'project/render.json#projectName',
        resolvedAt: null,
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      expect(await reviveDeadTasks(t.db, t.deps)).toEqual({ revived: 0, held: 1, failed: 0 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: uuid(1), reason: 'contested' }),
        expect.any(String),
      );
      expect(t.task(1).deadAt).toEqual(DEAD_AT);
      expect(t.fake.rows(schema.taskEvents)).toEqual([]);
      vi.useFakeTimers();
      const stop = retryHeldRevivals(t.db, t.deps);
      try {
        await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
        expect(t.task(1).deadAt).toEqual(DEAD_AT);
        expect(t.fake.rows(schema.taskEvents)).toEqual([]);
        expect(vi.getTimerCount()).toBe(1);
        await t.fake.db
          .update(schema.projectStateConflicts)
          .set({ resolvedAt: new Date(), resolution: 'keep_mine' })
          .where(eq(schema.projectStateConflicts.id, uuid(9)));
        await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
        expect(t.task(1)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
        expect(t.fake.rows(schema.taskEvents)).toMatchObject([
          { taskId: uuid(1), eventType: 'task.revived' },
        ]);
        expect(vi.getTimerCount()).toBe(0);
        expect(t.sent).toEqual(status === 'queued' ? [`start ${uuid(1)}`] : []);
      } finally {
        stop();
      }
    },
  );

  it.each(
    (['failed', 'running', 'queued'] as const).flatMap((status) =>
      (
        [
          { reason: 'root-claim', claimKind: 'reset' },
          { reason: 'root-claim', claimKind: 'refresh' },
          { reason: 'live-upgrade', claimKind: null },
          { reason: 'live-onboarding', claimKind: null },
          { reason: 'live-plan-sequence', claimKind: null },
        ] as const
      ).map(({ reason, claimKind }) => ({ status, reason, claimKind })),
    ),
  )(
    'logs and retries the transient $reason ($claimKind) refusal for a $status dead task once it clears',
    async ({ status, reason, claimKind }) => {
      const t = setup();
      const repoId = uuid(8);
      const type = reason === 'live-plan-sequence' ? 'plan_sequence' : 'onboarding';
      t.fake.insert(schema.repositories, {
        id: repoId,
        userId: USER,
        name: 'repo',
        source: 'blank',
        ...(reason === 'root-claim' ? { rootClaimedAt: new Date(), rootClaimKind: claimKind } : {}),
      });
      t.fake.insert(schema.taskTypeDefinitions, {
        slug: type,
        displayName: 'Onboarding',
        runListStrategy: 'static',
        source: 'test',
      });
      t.dead(1, { type, status, repositoryId: repoId });
      if (reason !== 'root-claim')
        t.dead(2, {
          type: reason === 'live-upgrade' ? 'onboarding_upgrade' : type,
          status: 'running',
          repositoryId: repoId,
          deadAt: null,
        });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      expect(await reviveDeadTasks(t.db, t.deps)).toEqual({ revived: 0, held: 1, failed: 0 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: uuid(1), reason }),
        expect.any(String),
      );
      expect(t.task(1).deadAt).toEqual(DEAD_AT);
      vi.useFakeTimers();
      const stop = retryHeldRevivals(t.db, t.deps);
      if (reason === 'root-claim')
        await t.fake.db
          .update(schema.repositories)
          .set({ rootClaimedAt: null })
          .where(eq(schema.repositories.id, repoId));
      else
        await t.fake.db
          .update(schema.tasks)
          .set({ status: 'cancelled' })
          .where(eq(schema.tasks.id, uuid(2)));
      await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
      expect(t.task(1).deadAt).toBeNull();
      expect(t.fake.rows(schema.taskEvents)).toHaveLength(1);
      stop();
    },
  );
  it('logs a deleted repository as permanent without retrying it', async () => {
    const t = setup();
    t.dead(1, { repositoryId: null, metadata: {} });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    expect(await reviveDeadTasks(t.db, t.deps)).toEqual({ revived: 0, held: 0, failed: 0 });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: uuid(1), reason: 'no-repository' }),
      expect.any(String),
    );
    t.untouched();
  });
});

describe('T594 D4a: held revival backoff', () => {
  it('doubles the retry delay up to five minutes and logs a held revival once', async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const t = setup('maintenance');
    t.dead(1);
    const stop = retryHeldRevivals(t.db, t.deps);
    try {
      let expected = 0;
      for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(t.fences()).toBe(expected);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.fences()).toBe(++expected);
      }
      expect(
        info.mock.calls.filter(([fields]) => (fields as { taskId?: string }).taskId === uuid(1)),
      ).toHaveLength(1);
      expect(info.mock.calls).toHaveLength(1);
      t.setState('normal');
      await vi.advanceTimersByTimeAsync(300_000);
      expect(t.task(1).deadAt).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
    }
  });
});

describe('T594 C2: workflow dead revival during rebuild', () => {
  it.each(['running', 'queued'])(
    'keeps a %s workflow dead until the rebuild lease clears',
    async (status) => {
      const t = setup();
      const repositoryId = uuid(8);
      t.fake.insert(schema.repositories, {
        id: repositoryId,
        userId: USER,
        name: 'repo',
        source: 'blank',
        rootClaimedAt: new Date(),
        rootClaimKind: 'rebuild',
      });
      t.fake.insert(schema.taskTypeDefinitions, {
        slug: 'workflow',
        displayName: 'Workflow',
        runListStrategy: 'static',
        source: 'test',
      });
      t.dead(1, { type: 'workflow', status, repositoryId });
      expect(await reviveDeadTasks(t.db, t.deps)).toEqual({ revived: 0, held: 1, failed: 0 });
      expect(t.task(1).deadAt).toEqual(DEAD_AT);
      expect(t.sent).toEqual([]);
      t.fake.patch(schema.repositories, repositoryId, { rootClaimedAt: null });
      expect(await reviveDeadTasks(t.db, t.deps)).toEqual({ revived: 1, held: 0, failed: 0 });
      expect(t.task(1).deadAt).toBeNull();
    },
  );
});

describe('T594 L1: permanent revival diagnostics', () => {
  it.each(['none', 'reset'])('logs %s once across repeated passes', async (reason) => {
    const t = setup();
    const repoId = uuid(8);
    t.fake.insert(schema.repositories, {
      id: repoId,
      userId: USER,
      name: 'repo',
      source: 'blank',
      status: 'ready',
      onboardingResetAt: reason === 'reset' ? new Date() : null,
    });
    t.fake.insert(schema.taskTypeDefinitions, {
      slug: 'onboarding_upgrade',
      displayName: 'Upgrade',
      runListStrategy: 'static',
      source: 'test',
    });
    t.dead(1, { type: 'onboarding_upgrade', repositoryId: repoId });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    await reviveDeadTasks(t.db, t.deps);
    await reviveDeadTasks(t.db, t.deps);
    const refusals = info.mock.calls.filter(
      ([fields, message]) =>
        (fields as { taskId?: string }).taskId === uuid(1) &&
        message === 'dead task revival refused',
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]![0]).toMatchObject({ reason });
    expect(t.task(1).deadAt).toEqual(DEAD_AT);
    expect(t.sent).toEqual([]);
  });
});
