import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Queue, Worker, type QueueOptions, type WorkerOptions } from 'bullmq';
import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import {
  CLI_EXEC_JOB_NAMES,
  createBullRedisConnection,
  type CliExecJobPayload,
} from '@haive/shared';

const h = vi.hoisted(() => ({
  realQueue: undefined as Queue | undefined,
  jobs: new Map<string, { data: CliExecJobPayload }>(),
  adds: [] as { payload: CliExecJobPayload; opts: Record<string, unknown> }[],
  unreadable: false,
  refuse: false,
  beforeRead: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../src/queues/cli-exec/_shared.js', async (original) => ({
  ...(await original<object>()),
  getCliExecQueue: () =>
    h.realQueue ?? {
      getJobs: async () => {
        await h.beforeRead?.();
        if (h.unreadable) throw new Error('queue unreadable');
        return [...h.jobs.values()];
      },
      add: async (name: string, payload: CliExecJobPayload, opts: Record<string, unknown>) => {
        expect(name).toBe(CLI_EXEC_JOB_NAMES.INVOKE);
        if (h.refuse) throw new Error('enqueue refused');
        const id = opts.jobId as string;
        if (!h.jobs.has(id)) {
          h.adds.push({ payload, opts });
          h.jobs.set(id, { data: payload });
        }
      },
    },
}));
vi.mock('../src/sandbox/sandbox-kill.js', async (original) => ({
  ...(await original<object>()),
  listCliSandboxesForTask: async () => [],
}));

const url = process.env.STEP_SUMMARY_REDRIVE_TEST_URL;
const redisUrl = process.env.STEP_SUMMARY_REDRIVE_TEST_REDIS_URL;
if (url && new URL(url).pathname !== '/step_summary_redrive_test')
  throw new Error('Use step_summary_redrive_test only');
const TYPE = 'summary_redrive_control';
const staleMs = 300_000;
const old = () => new Date(Date.now() - 2 * staleMs);

// Set scratch storage before loading modules that capture its storage root.
let recovery: typeof import('../src/queues/step-summary-redrive.js');
let scratch: typeof import('../src/repo/scratch-workspace.js');
let db: Database;
let root: string;
const owner = randomUUID();
let provider: string;
let boot: (db: Database) => Promise<void>;
const sweep = (maxAttempts = 3) =>
  recovery.redriveStepSummaries(db, undefined, { staleMs, maxAttempts });
const run = (id: string) =>
  db.query.cliInvocations.findFirst({ where: eq(schema.cliInvocations.id, id) });

async function seed(
  over: Partial<typeof schema.cliInvocations.$inferInsert> = {},
  taskOver: Partial<typeof schema.tasks.$inferInsert> = {},
) {
  const [task] = await db
    .insert(schema.tasks)
    .values({
      userId: owner,
      type: TYPE,
      title: 'summary fixture',
      status: 'completed',
      ...taskOver,
    })
    .returning();
  const [step] = await db
    .insert(schema.taskSteps)
    .values({
      taskId: task!.id,
      stepId: 'fixture-step',
      stepIndex: 0,
      title: 'Fixture',
      status: 'done',
      endedAt: new Date(Date.now() - 3 * staleMs),
    })
    .returning();
  const [inv] = await db
    .insert(schema.cliInvocations)
    .values({
      taskId: task!.id,
      taskStepId: null,
      summaryForStepId: step!.id,
      cliProviderId: provider,
      mode: 'cli',
      prompt: 'Summarize this stored reply.',
      effort: { level: 'low', source: 'step' },
      createdAt: old(),
      ...over,
    })
    .returning();
  return { task: task!, step: step!, inv: inv! };
}

describe.skipIf(!url)('unstarted summary recovery on PostgreSQL', () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'summary-redrive-'));
    process.env.REPO_STORAGE_ROOT = root;
    scratch = await import('../src/repo/scratch-workspace.js');
    recovery = await import('../src/queues/step-summary-redrive.js');
    const { DATA_MIGRATIONS } = await import('../src/data-migrations.js');
    boot = DATA_MIGRATIONS.find((m) => m.id === 'reconcileUnenqueuedStepSummaries')!.run;
    db = createDatabase(url!);
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
    await db
      .insert(schema.taskTypeDefinitions)
      .values({ slug: TYPE, displayName: TYPE, runListStrategy: 'static', source: 'test' })
      .onConflictDoNothing();
    provider = (
      await db
        .insert(schema.cliProviders)
        .values({ userId: owner, name: 'codex', label: 'fixture', authMode: 'subscription' })
        .returning()
    )[0]!.id;
  });
  beforeEach(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, owner));
    h.realQueue = undefined;
    h.jobs.clear();
    h.adds.length = 0;
    h.unreadable = false;
    h.refuse = false;
    h.beforeRead = undefined;
  });
  afterAll(async () => {
    if (db) {
      await db.delete(schema.users).where(eq(schema.users.id, owner));
      await db.delete(schema.taskTypeDefinitions).where(eq(schema.taskTypeDefinitions.slug, TYPE));
      await db.$client.end({ timeout: 5 });
    }
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.REPO_STORAGE_ROOT;
  });

  it('S1: re-enqueues a missing summary once with an idempotent invocation/attempt job id', async () => {
    const { task, step, inv } = await seed();
    expect(recovery?.SUMMARY_REDRIVE_MAX).toBe(3);
    expect(await sweep()).toBe(1);
    expect(h.adds).toHaveLength(1);
    expect(h.adds[0]!.opts).toMatchObject({ jobId: `step-summary-${inv.id}-1`, attempts: 2 });
    expect(h.adds[0]!.payload).toMatchObject({
      invocationId: inv.id,
      taskId: task.id,
      taskStepId: null,
      userId: owner,
      cliProviderId: provider,
      kind: 'cli',
      toolProfile: 'none',
      purpose: 'step_summary',
      summaryForStepId: step.id,
      summaryForStepEndedAt: step.endedAt!.toISOString(),
      timeoutMs: 60_000,
    });
    expect(JSON.stringify(h.adds[0]!.payload.spec)).toContain(inv.prompt);
    expect(await sweep()).toBe(0);
    expect(h.adds).toHaveLength(1);
    expect((await run(inv.id))!.endedAt).toBeNull();
  });

  it.each(['queued', 'started', 'ended', 'superseded', 'step-linked', 'fresh'] as const)(
    'S2: leaves %s invocations alone',
    async (state) => {
      const { step, inv } = await seed();
      const patch =
        state === 'started'
          ? { startedAt: old() }
          : state === 'ended'
            ? { endedAt: old() }
            : state === 'superseded'
              ? { supersededAt: old() }
              : state === 'step-linked'
                ? { taskStepId: step.id }
                : state === 'fresh'
                  ? { createdAt: new Date() }
                  : {};
      if (Object.keys(patch).length)
        await db
          .update(schema.cliInvocations)
          .set(patch)
          .where(eq(schema.cliInvocations.id, inv.id));
      if (state === 'queued')
        h.jobs.set('original', { data: { invocationId: inv.id } as CliExecJobPayload });
      const before = await run(inv.id);
      expect(await sweep()).toBe(0);
      expect(await run(inv.id)).toEqual(before);
      expect(h.adds).toEqual([]);
    },
  );

  it('S3: an active budget hold survives sweeps and boot until Resume clears it', async () => {
    const { task, inv } = await seed({}, { status: 'running', budgetParkedAt: old() });
    expect(await sweep()).toBe(0);
    await boot(db);
    expect((await run(inv.id))!.endedAt).toBeNull();
    expect(h.adds).toEqual([]);
    await db.update(schema.tasks).set({ budgetParkedAt: null }).where(eq(schema.tasks.id, task.id));
    expect(await sweep()).toBe(1);
  });

  it('S4: the bound ends a failed summary once and releases its real scratch directory', async () => {
    const { task, inv } = await seed();
    const dir = await scratch.ensureTaskScratchWorkspace(owner, task.id);
    expect(await sweep(1)).toBe(1);
    h.jobs.clear();
    await db
      .update(schema.taskEvents)
      .set({ createdAt: old() })
      .where(eq(schema.taskEvents.taskId, task.id));
    expect(await sweep(1)).toBe(0);
    const ended = (await run(inv.id))!;
    expect(ended.exitCode).toBe(-1);
    expect(ended.endedAt).not.toBeNull();
    expect(ended.errorMessage).toContain('re-dispatch limit');
    await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await sweep(1);
    expect((await run(inv.id))!.endedAt).toEqual(ended.endedAt);
    expect(h.adds).toHaveLength(1);
  });

  it('S5: boot preserves and recovers a row the sweep would recover', async () => {
    const { inv } = await seed();
    await boot(db);
    expect((await run(inv.id))!.endedAt).toBeNull();
    expect(h.adds).toHaveLength(1);
  });

  it('S6: unreadable queues preserve rows and spend no attempt', async () => {
    const { inv } = await seed();
    h.unreadable = true;
    expect(await sweep()).toBe(0);
    expect((await run(inv.id))!.endedAt).toBeNull();
    expect(await db.select().from(schema.taskEvents)).toEqual([]);
  });

  it('S7: repeated enqueue refusals are paced and bounded across sweeps', async () => {
    const { task, inv } = await seed();
    h.refuse = true;
    await sweep(1);
    expect((await run(inv.id))!.endedAt).toBeNull();
    await sweep(1);
    expect((await run(inv.id))!.endedAt).toBeNull();
    await db
      .update(schema.taskEvents)
      .set({ createdAt: old() })
      .where(eq(schema.taskEvents.taskId, task.id));
    await sweep(1);
    expect((await run(inv.id))!.exitCode).toBe(-1);
  });

  it.each(['started', 'ended', 'superseded', 'budget'] as const)(
    'S8: rechecks %s after the queue snapshot',
    async (state) => {
      const { task, inv } = await seed();
      h.beforeRead = async () => {
        if (state === 'budget')
          await db
            .update(schema.tasks)
            .set({ status: 'running', budgetParkedAt: new Date() })
            .where(eq(schema.tasks.id, task.id));
        else
          await db
            .update(schema.cliInvocations)
            .set(
              state === 'started'
                ? { startedAt: new Date() }
                : state === 'ended'
                  ? { endedAt: new Date() }
                  : { supersededAt: new Date() },
            )
            .where(eq(schema.cliInvocations.id, inv.id));
      };
      expect(await sweep()).toBe(0);
      expect(h.adds).toEqual([]);
    },
  );

  it('S9: concurrent sweeps claim one attempt', async () => {
    await seed();
    expect((await Promise.all([sweep(), sweep()])).reduce((a, b) => a + b, 0)).toBe(1);
    expect(h.adds).toHaveLength(1);
  });

  it('S10: a replacement step attempt never receives the old summary', async () => {
    const { step, inv } = await seed();
    await db
      .update(schema.taskSteps)
      .set({ endedAt: new Date() })
      .where(eq(schema.taskSteps.id, step.id));
    expect(await sweep()).toBe(0);
    expect(h.adds).toEqual([]);
    expect((await run(inv.id))!.endedAt).not.toBeNull();
  });
  it('S11: recovers a real BullMQ job exhausted before start; duplicate adds are a no-op', async () => {
    if (!redisUrl)
      throw new Error('STEP_SUMMARY_REDRIVE_TEST_REDIS_URL is required with the gated database');
    const { inv } = await seed();
    const connection = createBullRedisConnection(redisUrl);
    const queueName = `summary-redrive-${randomUUID()}`;
    const queue = new Queue(queueName, { connection } as QueueOptions);
    const workerConnection = createBullRedisConnection(redisUrl);
    let worker: Worker<unknown, never> | undefined;
    h.realQueue = queue;
    try {
      await queue.add(
        CLI_EXEC_JOB_NAMES.INVOKE,
        { invocationId: inv.id },
        { jobId: 'original', attempts: 2 },
      );
      worker = new Worker(
        queueName,
        async () => {
          throw new Error('refused before invocation start');
        },
        { connection: workerConnection } as WorkerOptions,
      );
      // The first event spends one attempt; the second is exhaustion. No clock sleep.
      await once(worker, 'failed');
      await once(worker, 'failed');
      await worker.close();
      worker = undefined;
      expect((await queue.getJob('original'))!.attemptsMade).toBe(2);
      expect((await run(inv.id))!.startedAt).toBeNull();
      expect(await sweep()).toBe(1);
      const restored = await queue.getJob(`step-summary-${inv.id}-1`);
      expect(restored).toBeDefined();
      await recovery.defaultSummaryRedriveDeps.enqueue(restored!.data, restored!.id!);
      expect(await queue.getJobCounts('waiting', 'prioritized')).toMatchObject({
        waiting: 1,
        prioritized: 0,
      });
      expect(await sweep()).toBe(0);
      expect((await run(inv.id))!.endedAt).toBeNull();
    } finally {
      await worker?.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
      h.realQueue = undefined;
    }
  });
  it('S12: recomputes recorded usage and holds a summary before a missing budget latch is repaired', async () => {
    const { task, inv } = await seed({}, { status: 'running', budgetTokenLimit: 5 });
    await db
      .insert(schema.cliInvocations)
      .values({
        taskId: task.id,
        cliProviderId: provider,
        mode: 'cli',
        prompt: 'previous paid run',
        startedAt: old(),
        endedAt: old(),
        tokenUsage: { inputTokens: 6, outputTokens: 0, totalTokens: 6 },
      });
    expect(await sweep()).toBe(0);
    expect(h.adds).toEqual([]);
    expect((await run(inv.id))!.endedAt).toBeNull();
    const latest = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, task.id) });
    expect(latest!.budgetParkedAt).not.toBeNull();
  });

  it.each(['completed', 'cancelled'] as const)(
    'S13: keeps the existing terminal budget exemption for %s summaries',
    async (status) => {
      await seed({}, { status, budgetParkedAt: old(), budgetTokenLimit: 0 });
      expect(await sweep()).toBe(1);
    },
  );

  it('S14: repeated boots keep the recovery cooldown even when its newly queued job disappeared', async () => {
    const { inv } = await seed();
    await boot(db);
    h.jobs.clear();
    await boot(db);
    expect(h.adds).toHaveLength(1);
    expect((await run(inv.id))!.endedAt).toBeNull();
  });
});
