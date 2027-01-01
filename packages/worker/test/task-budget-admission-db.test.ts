import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import {
  configService,
  TASK_JOB_NAMES,
  type CliExecJobPayload,
  type WorkflowType,
} from '@haive/shared';
import { loadTaskBudgetUsage, reconcileTaskBudget } from '@haive/shared/stats-server';
import { handleCliExecJob } from '../src/queues/cli-exec/handlers.js';
import { processTaskJob } from '../src/queues/task-queue.js';
import * as budgetReconciliation from '@haive/shared/stats-server';
import { resolvePause } from '../src/orchestrator/pause.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  execute: vi.fn(),
  detect: vi.fn(async () => ({})),
  adds: [] as { name: string; data: Record<string, unknown>; opts: Record<string, unknown> }[],
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues/cli-exec/exec-core.js', async (original) => ({
  ...(await original<object>()),
  executeByKind: h.execute,
}));
vi.mock('../src/queues/cli-exec/resolvers.js', async (original) => ({
  ...(await original<object>()),
  resolveProviderNameForPayload: async () => 'codex',
  resumeStepIfLinked: async () => {},
}));
vi.mock('../src/secrets/user-git-identity.js', () => ({ resolveGitEnv: async () => ({}) }));
vi.mock('../src/queues/cli-exec/invocation-cost.js', () => ({
  resolveInvocationCost: async () => ({ costUsd: 1, billable: false, source: 'computed' }),
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (original) => ({
  ...(await original<object>()),
  publishCliExit: async () => {},
}));
vi.mock('../src/queues/cli-park-timing.js', async (original) => ({
  ...(await original<object>()),
  foldCliParkOnResume: async () => {},
  markCliParkBegin: async () => {},
}));
vi.mock('../src/repo/scratch-workspace.js', async (original) => ({
  ...(await original<object>()),
  cleanupTaskScratchWorkspace: async () => false,
}));
vi.mock('../src/redis.js', async (original) => ({
  ...(await original<object>()),
  getBullRedis: () => ({}),
  getRedis: () => ({ scan: async () => ['0', []], del: async () => 0 }),
}));
vi.mock('bullmq', async (original) => ({
  ...(await original<object>()),
  Queue: class {
    async add(name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) {
      h.adds.push({ name, data, opts: opts ?? {} });
    }
  },
}));

const url = process.env.TASK_BUDGET_ADMISSION_TEST_URL;
if (url && new URL(url).pathname !== '/task_budget_admission_test')
  throw new Error('Use task_budget_admission_test only');
const TYPE = 'budget_admission_control';
const STEP = 'budget-control-step';
const ok = {
  exitCode: 0,
  rawOutput: 'paid reply',
  parsedOutput: {},
  errorMessage: null,
  tokenUsage: { inputTokens: 6, outputTokens: 0, totalTokens: 6 },
};
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(!url)('budget admission and reconciliation on PostgreSQL', () => {
  let db: Database;
  const owner = randomUUID();
  let provider: string;
  let repositoryId: string;
  beforeAll(async () => {
    db = createDatabase(url!);
    h.db = db;
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
    repositoryId = (
      await db
        .insert(schema.repositories)
        .values({
          userId: owner,
          name: 'budget-fixture',
          source: 'local_path',
          localPath: tmpdir(),
          storagePath: tmpdir(),
          status: 'ready',
        })
        .returning()
    )[0]!.id;
    provider = (
      await db
        .insert(schema.cliProviders)
        .values({ userId: owner, name: 'codex', label: 'fixture', authMode: 'subscription' })
        .returning()
    )[0]!.id;
    await db
      .insert(schema.taskTypeDefinitions)
      .values({ slug: TYPE, displayName: TYPE, runListStrategy: 'static', source: 'test' })
      .onConflictDoNothing();
    stepRegistry.override({
      metadata: {
        id: STEP,
        workflowType: TYPE as WorkflowType,
        index: 0,
        title: 'Budget control',
        description: 'fixture',
        requiresCli: false,
      },
      detect: h.detect,
      form: () => null,
      apply: async () => ({}),
    } as StepDefinition);
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    vi.spyOn(configService, 'getNumber').mockImplementation(
      async (_key, fallback) => fallback ?? 0,
    );
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
  });
  it('deduplicates unreadable hold events across redelivery and starts a new episode after admission', async () => {
    const { id: taskId } = await task();
    const invocationId = randomUUID();
    const job = {
      data: {} as Record<string, unknown>,
      updateData: async (data: Record<string, unknown>) => {
        job.data = data;
      },
    };
    const reconciliation = vi.spyOn(budgetReconciliation, 'reconcileTaskBudget');
    try {
      reconciliation.mockRejectedValue(new Error('usage unavailable'));
      expect(await resolvePause(db, taskId, invocationId, job)).toBe('budget_unreadable');
      const firstId = job.data.budgetUnreadableEventId;
      expect(firstId).toBeTypeOf('string');
      job.data = JSON.parse(JSON.stringify(job.data));
      expect(await resolvePause(db, taskId, invocationId, job)).toBe('budget_unreadable');
      const events = () =>
        db.query.taskEvents.findMany({ where: eq(schema.taskEvents.taskId, taskId) });
      expect(await events()).toHaveLength(1);
      expect((await events())[0]).toMatchObject({
        id: firstId,
        eventType: 'task.budget_unreadable',
        payload: { version: 1, invocationId, error: 'usage unavailable' },
      });
      reconciliation.mockResolvedValue(false);
      expect(await resolvePause(db, taskId, invocationId, job)).toBeNull();
      expect(job.data.budgetUnreadableEventId).toBeUndefined();
      reconciliation.mockRejectedValue(new Error('usage unavailable again'));
      expect(await resolvePause(db, taskId, invocationId, job)).toBe('budget_unreadable');
      expect(await events()).toHaveLength(2);
    } finally {
      reconciliation.mockRestore();
    }
  });
  beforeEach(() => {
    h.execute.mockReset().mockResolvedValue(ok);
    h.detect.mockClear();
    h.adds.length = 0;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (db) {
      await db.delete(schema.users).where(eq(schema.users.id, owner));
      await db.delete(schema.taskTypeDefinitions).where(eq(schema.taskTypeDefinitions.slug, TYPE));
      await db.$client.end({ timeout: 5 });
    }
  });
  const task = async (over: Partial<typeof schema.tasks.$inferInsert> = {}) =>
    (
      await db
        .insert(schema.tasks)
        .values({
          userId: owner,
          repositoryId,
          type: TYPE,
          title: 'budget',
          status: 'running',
          currentStepId: STEP,
          currentRound: 0,
          runListSnapshot: [STEP],
          ...over,
        })
        .returning()
    )[0]!;
  const invocation = async (
    taskId: string,
    over: Partial<typeof schema.cliInvocations.$inferInsert> = {},
  ) =>
    (
      await db
        .insert(schema.cliInvocations)
        .values({ taskId, cliProviderId: provider, prompt: 'fixture', mode: 'cli', ...over })
        .returning()
    )[0]!;
  const payload = (
    taskId: string,
    invocationId: string,
    over: Partial<CliExecJobPayload> = {},
  ): CliExecJobPayload => ({
    taskId,
    invocationId,
    taskStepId: null,
    userId: owner,
    cliProviderId: null,
    kind: 'cli',
    spec: {},
    ...over,
  });
  const paid = async (taskId: string) =>
    invocation(taskId, {
      startedAt: new Date(),
      endedAt: new Date(),
      tokenUsage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
      cost: {
        costUsd: 1,
        billable: false,
        source: 'computed',
        currency: 'USD',
        modelKey: null,
        priceRowId: null,
        rates: null,
        cacheTtl: '5m',
        unpricedBuckets: [],
      },
    });
  const readTask = (id: string) => db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) });
  const readRun = (id: string) =>
    db.query.cliInvocations.findFirst({ where: eq(schema.cliInvocations.id, id) });

  it.each([{ budgetTokenLimit: 10 }, { budgetCostLimitUsd: '1' }])(
    'parks a fresh step at equality (%j)',
    async (limits) => {
      const t = await task(limits);
      await paid(t.id);
      await processTaskJob({
        name: TASK_JOB_NAMES.ADVANCE_STEP,
        data: { taskId: t.id, userId: owner, stepId: STEP, round: 0, epoch: t.orchestrationEpoch },
        id: randomUUID(),
        timestamp: Date.now(),
      } as Parameters<typeof processTaskJob>[0]);
      expect(h.detect).not.toHaveBeenCalled();
      const row = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.taskId, t.id) });
      expect(row).toMatchObject({ status: 'pending', waitingStartedAt: expect.any(Date) });
      expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
      expect(
        h.adds.some((j) => j.name === TASK_JOB_NAMES.ADVANCE_STEP && Number(j.opts.delay) > 0),
      ).toBe(true);
    },
  );

  it('START routes an over-budget first step into the same park chain', async () => {
    const t = await task({ status: 'queued', budgetTokenLimit: 10 });
    await paid(t.id);
    await processTaskJob({
      name: TASK_JOB_NAMES.START,
      data: { taskId: t.id, userId: owner },
      id: randomUUID(),
      timestamp: Date.now(),
    } as Parameters<typeof processTaskJob>[0]);
    expect(h.detect).not.toHaveBeenCalled();
    expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
    expect(h.adds.some((j) => j.name === TASK_JOB_NAMES.ADVANCE_STEP)).toBe(true);
  });

  it.each(['cli', 'subagent_native', 'subagent_sequential', 'agent_mining', 'summary'] as const)(
    'delays an unstarted %s with reservations and outcome untouched',
    async (kind) => {
      const t = await task({ budgetTokenLimit: 10 });
      await paid(t.id);
      const run = await invocation(t.id);
      const moveToDelayed = vi.fn(async () => {});
      const p = payload(t.id, run.id, kind === 'summary' ? { purpose: 'step_summary' } : { kind });
      await expect(
        handleCliExecJob(db, p, undefined, {
          job: { id: 'control', moveToDelayed },
          token: 'token',
        }),
      ).rejects.toMatchObject({ name: 'DelayedError' });
      expect(moveToDelayed).toHaveBeenCalledOnce();
      expect(h.execute).not.toHaveBeenCalled();
      expect(await readRun(run.id)).toMatchObject({
        startedAt: null,
        endedAt: null,
        supersededAt: null,
        exitCode: null,
      });
    },
  );

  it('two calls admitted below the limit finish and record an overshoot', async () => {
    const t = await task({ budgetTokenLimit: 10 });
    const a = await invocation(t.id),
      b = await invocation(t.id);
    const entered = barrier(),
      finish = barrier();
    let count = 0;
    h.execute.mockImplementation(async () => {
      if (++count === 2) entered.release();
      await finish.promise;
      return ok;
    });
    const first = handleCliExecJob(db, payload(t.id, a.id));
    const second = handleCliExecJob(db, payload(t.id, b.id));
    await entered.promise;
    expect((await readRun(a.id))?.startedAt).toBeInstanceOf(Date);
    expect((await readRun(b.id))?.startedAt).toBeInstanceOf(Date);
    finish.release();
    await Promise.all([first, second]);
    expect(await readRun(a.id)).toMatchObject({ exitCode: 0, tokenUsage: ok.tokenUsage });
    expect(await readRun(b.id)).toMatchObject({ exitCode: 0, tokenUsage: ok.tokenUsage });
    expect(await loadTaskBudgetUsage(db, t.id)).toMatchObject({
      totalTokens: 12,
      costUsd: '2',
      inFlightCount: 0,
    });
    expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
    const events = await db.query.taskEvents.findMany({
      where: eq(schema.taskEvents.taskId, t.id),
    });
    expect(events.filter((e) => e.eventType === 'task.budget_parked')).toHaveLength(1);
  });

  it('CAS refuses the check-to-start race after the latch commits', async () => {
    const t = await task({ budgetTokenLimit: 10 });
    const run = await invocation(t.id);
    const ready = barrier(),
      proceed = barrier();
    const original = db.update.bind(db);
    const seam = Object.create(db) as Database;
    seam.update = ((table: unknown) => {
      const builder = original(table as typeof schema.cliInvocations);
      if (table !== schema.cliInvocations) return builder;
      return {
        set: (patch: Record<string, unknown>) => {
          const set = builder.set(patch);
          return {
            where: (condition: Parameters<typeof set.where>[0]) => {
              const query = set.where(condition);
              if (!('startedAt' in patch)) return query;
              return {
                returning: async (fields: Parameters<typeof query.returning>[0]) => {
                  ready.release();
                  await proceed.promise;
                  return query.returning(fields);
                },
              };
            },
          };
        },
      };
    }) as Database['update'];
    const moveToDelayed = vi.fn(async () => {});
    const execution = handleCliExecJob(seam, payload(t.id, run.id), undefined, {
      job: { id: 'cas', moveToDelayed },
      token: 'tok',
    }).catch((error) => error);
    await ready.promise;
    await db
      .update(schema.tasks)
      .set({ budgetParkedAt: new Date() })
      .where(eq(schema.tasks.id, t.id));
    proceed.release();
    expect(await execution).toMatchObject({ name: 'DelayedError' });
    expect(h.execute).not.toHaveBeenCalled();
    expect(moveToDelayed).toHaveBeenCalledOnce();
    expect((await readRun(run.id))?.startedAt).toBeNull();
  });

  it('failed reconciliation cannot change a committed success; admission repairs it', async () => {
    const t = await task({ budgetTokenLimit: 6 });
    const run = await invocation(t.id);
    const seam = Object.create(db) as Database;
    seam.transaction = ((callback: (tx: unknown) => Promise<unknown>) =>
      db.transaction(async (tx) => {
        const bookkeeping = Object.create(tx) as typeof tx;
        bookkeeping.insert = ((table: unknown) => {
          if (table === schema.taskEvents) throw new Error('bookkeeping event unavailable');
          return tx.insert(table as typeof schema.taskEvents);
        }) as typeof tx.insert;
        return callback(bookkeeping);
      })) as Database['transaction'];
    expect(await handleCliExecJob(seam, payload(t.id, run.id))).toMatchObject({ exitCode: 0 });
    expect(await readRun(run.id)).toMatchObject({ exitCode: 0, tokenUsage: ok.tokenUsage });
    expect((await readTask(t.id))?.budgetParkedAt).toBeNull();
    const next = await invocation(t.id);
    await expect(handleCliExecJob(db, payload(t.id, next.id))).rejects.toThrow('budget');
    expect(h.execute).toHaveBeenCalledOnce();
    expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
  });

  it('reconciliation after failure records the observed usage without rewriting the failure', async () => {
    const t = await task({ budgetTokenLimit: 6 });
    const run = await invocation(t.id);
    const failure = new Error('execution failed');
    h.execute.mockImplementation(async () => {
      await db
        .update(schema.cliInvocations)
        .set({ tokenUsage: ok.tokenUsage })
        .where(eq(schema.cliInvocations.id, run.id));
      throw failure;
    });
    await expect(handleCliExecJob(db, payload(t.id, run.id))).rejects.toBe(failure);
    expect(await readRun(run.id)).toMatchObject({
      exitCode: -1,
      tokenUsage: ok.tokenUsage,
      errorMessage: failure.message,
    });
    expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
  });

  it('still publishes final usage after Stop has stamped ended_at early', async () => {
    const t = await task({ budgetTokenLimit: 6 });
    const run = await invocation(t.id);
    const entered = barrier(),
      finish = barrier();
    h.execute.mockImplementation(async () => {
      entered.release();
      await finish.promise;
      return ok;
    });
    const execution = handleCliExecJob(db, payload(t.id, run.id));
    await entered.promise;
    await db
      .update(schema.cliInvocations)
      .set({ endedAt: new Date() })
      .where(eq(schema.cliInvocations.id, run.id));
    expect(await loadTaskBudgetUsage(db, t.id)).toMatchObject({
      usageMissing: 1,
      inFlightCount: 0,
    });
    finish.release();
    await execution;
    expect(await readRun(run.id)).toMatchObject({ exitCode: 0, tokenUsage: ok.tokenUsage });
    expect((await readTask(t.id))?.budgetParkedAt).toBeInstanceOf(Date);
  });

  it.each([
    [
      { budgetTokenLimit: 10, budgetCostLimitUsd: null },
      { budgetTokenLimit: 11, budgetCostLimitUsd: null },
    ],
    [
      { budgetTokenLimit: null, budgetCostLimitUsd: '1' },
      { budgetTokenLimit: null, budgetCostLimitUsd: '2' },
    ],
  ])('re-evaluates a limit raised after observing equality (%j)', async (limits, raised) => {
    const t = await task(limits);
    await paid(t.id);
    const seam = Object.create(db) as Database;
    const beforeSwap = vi.fn(async () => {
      await db
        .update(schema.tasks)
        .set({
          budgetTokenLimit: raised.budgetTokenLimit,
          budgetCostLimitUsd: raised.budgetCostLimitUsd,
        })
        .where(eq(schema.tasks.id, t.id));
    });
    seam.transaction = (async (callback: Parameters<Database['transaction']>[0]) => {
      // Usage was read with the old limits; commit the owner's raise before the latch UPDATE.
      await beforeSwap();
      return db.transaction(callback);
    }) as Database['transaction'];
    expect(await reconcileTaskBudget(seam, t.id)).toBe(false);
    expect(beforeSwap).toHaveBeenCalledOnce();
    expect((await readTask(t.id))?.budgetParkedAt).toBeNull();
    expect(
      (await db.query.taskEvents.findMany({ where: eq(schema.taskEvents.taskId, t.id) })).filter(
        (e) => e.eventType === 'task.budget_parked',
      ),
    ).toEqual([]);
  });

  it('throws when repeated limit edits exhaust the admission re-read attempts', async () => {
    const t = await task({ budgetTokenLimit: 10 });
    await paid(t.id);
    const seam = Object.create(db) as Database;
    let swaps = 0;
    seam.transaction = (async (callback: Parameters<Database['transaction']>[0]) => {
      // Both limits are exceeded; every swap loses to a different current limit.
      await db
        .update(schema.tasks)
        .set({ budgetTokenLimit: ++swaps % 2 ? 9 : 10 })
        .where(eq(schema.tasks.id, t.id));
      return db.transaction(callback);
    }) as Database['transaction'];
    await expect(reconcileTaskBudget(seam, t.id, null, undefined, 2)).rejects.toThrow(
      'Task budget changed repeatedly during admission',
    );
    expect(swaps).toBe(2);
    expect((await readTask(t.id))?.budgetParkedAt).toBeNull();
    expect(
      (await db.query.taskEvents.findMany({ where: eq(schema.taskEvents.taskId, t.id) })).filter(
        (e) => e.eventType === 'task.budget_parked',
      ),
    ).toEqual([]);
  });

  it('running usage can reach a token limit while coverage remains non-partial', async () => {
    const t = await task({ budgetTokenLimit: 6 });
    await invocation(t.id, { startedAt: new Date(), tokenUsage: ok.tokenUsage });
    expect(await loadTaskBudgetUsage(db, t.id)).toMatchObject({
      partial: false,
      inFlightCount: 1,
      costUsd: '0',
    });
    expect(await reconcileTaskBudget(db, t.id)).toBe(true);
  });
});
