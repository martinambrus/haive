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
  CONFIG_KEYS,
  configService,
  createBullRedisConnection,
  type CliExecJobPayload,
} from '@haive/shared';
import { fairPriority } from '@haive/shared/fair-priority';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';

const h = vi.hoisted(() => ({
  realQueue: undefined as Queue | undefined,
  jobs: new Map<string, { data: CliExecJobPayload }>(),
  adds: [] as { payload: CliExecJobPayload; opts: Record<string, unknown> }[],
  unreadable: false,
  refuse: false,
  beforeRead: undefined as (() => Promise<void>) | undefined,
  sandboxes: undefined as ((invocationId: string) => Promise<string[] | null>) | undefined,
  afterReconcile: undefined as ((held: boolean) => Promise<void>) | undefined,
  sandboxRuns: [] as {
    spec: { args: string[]; stdinPrompt?: string };
    options: { invocationId?: string; taskId?: string };
  }[],
  sandboxStdout: '',
  preparation: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('@haive/shared/stats-server', async (original) => {
  const real = await original<typeof import('@haive/shared/stats-server')>();
  return {
    ...real,
    reconcileTaskBudget: async (...args: Parameters<typeof real.reconcileTaskBudget>) => {
      const held = await real.reconcileTaskBudget(...args);
      await h.afterReconcile?.(held);
      return held;
    },
  };
});
// The edges of the real job handler: docker, the Redis stream, git identity and auth sync.
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<object>()),
  runInSandbox: async (
    spec: { args: string[]; stdinPrompt?: string; onStdoutChunk?: (chunk: string) => void },
    options: { invocationId?: string; taskId?: string },
  ) => {
    h.sandboxRuns.push({ spec, options });
    spec.onStdoutChunk?.(h.sandboxStdout);
    return {
      exitCode: 0,
      stdout: h.sandboxStdout,
      stderr: '',
      durationMs: 1,
      timedOut: false,
      resolvedCommand: 'codex',
      wrapperId: null,
    };
  },
}));
vi.mock('../src/queues/cli-exec/resolvers.js', async (original) => ({
  ...(await original<object>()),
  loadProviderRuntimeConfig: async () => ({
    wrapperContent: null,
    sandboxImage: null,
    networkPolicy: null,
    egressDomains: [],
  }),
  resolveAuthMounts: async () => [],
}));
vi.mock('../src/queues/cli-exec/app-reach.js', async (original) => ({
  ...(await original<object>()),
  resolveAppReach: async () => null,
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (original) => ({
  ...(await original<object>()),
  publishCliChunk: async () => {},
  publishCliExit: async () => {},
  wrapStreamCallback: (_id: unknown, _stream: unknown, inner?: (chunk: string) => void) => inner,
}));
// Runs after the handler's start compare-and-swap and before it creates a sandbox.
vi.mock('../src/secrets/user-git-identity.js', () => ({
  resolveGitEnv: async () => {
    await h.preparation?.();
    return {};
  },
}));
vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  syncRefreshedAuthToUserVolumes: async () => null,
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: async () => ({ removed: [], failed: [] }),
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
  listSandboxesForInvocation: async (invocationId: string) =>
    h.sandboxes ? h.sandboxes(invocationId) : [],
}));
vi.mock('../src/repo/scratch-workspace.js', async (original) => {
  const real = await original<typeof import('../src/repo/scratch-workspace.js')>();
  return { ...real, cleanupTaskScratchWorkspace: vi.fn(real.cleanupTaskScratchWorkspace) };
});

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
    vi.restoreAllMocks();
    vi.mocked(scratch.cleanupTaskScratchWorkspace).mockClear();
    vi.spyOn(configService, 'getBoolean').mockImplementation(async (key, fallback) =>
      key === CONFIG_KEYS.FAIR_SCHEDULING_ENABLED ? true : (fallback ?? false),
    );
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, owner));
    h.realQueue = undefined;
    h.jobs.clear();
    h.adds.length = 0;
    h.unreadable = false;
    h.refuse = false;
    h.beforeRead = undefined;
    h.sandboxes = undefined;
    h.afterReconcile = undefined;
    h.sandboxRuns.length = 0;
    h.sandboxStdout = '';
    h.preparation = undefined;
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
          ? { startedAt: new Date() }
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
      await recovery.defaultSummaryRedriveDeps.enqueue(restored!.data, restored!.id!, db);
      expect(await queue.getJobCounts('waiting', 'prioritized')).toMatchObject({
        waiting: 0,
        prioritized: 1,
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
    await db.insert(schema.cliInvocations).values({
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

  it.each([true, false])(
    'S15: recovers with fresh enqueue parity (fair scheduling %s)',
    async (enabled) => {
      vi.spyOn(configService, 'getBoolean').mockResolvedValue(enabled);
      const { enqueueCliInvocation } = await import('../src/queues/cli-invocation-jobs.js');
      await seed({}, { voteScore: 2 });
      expect(await sweep()).toBe(1);
      const restored = h.adds[0]!;
      expect(restored.opts.priority).toBe(
        enabled ? fairPriority({ rank: 1, tiebreak: 1, score: 2 }) : undefined,
      );
      await enqueueCliInvocation(db, restored.payload, 'fresh-summary');
      const { jobId: _recoveryId, ...recoveryOpts } = restored.opts;
      const { jobId: _freshId, ...freshOpts } = h.adds[1]!.opts;
      expect(recoveryOpts).toEqual(freshOpts);
    },
  );

  it('S16: preserves fresh summary isolation, rule stamps and sandbox toolchain metadata', async () => {
    const { resolveDispatch } = await import('../src/orchestrator/dispatcher.js');
    const storedProvider = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider),
    }))!;
    const plan = resolveDispatch({
      providers: [storedProvider],
      input: { kind: 'prompt', prompt: 'Summarize this stored reply.', capabilities: [] },
      invokeOpts: { disableTools: true, effortLevel: 'low' },
      toolProfile: 'none',
      agentIsolation: true,
      agentRulesInjection: true,
      skipAgentRules: true,
      sandboxToolchain: {
        [provider]: { imageId: `sha256:${'a'.repeat(64)}`, php: 'absent' },
      },
    });
    expect(plan.invocation?.kind).toBe('cli');
    const fresh = plan.invocation!.spec as CliCommandSpec;
    expect(fresh.maskAgentDefinitions).toBe(true);
    expect(fresh.agentRules?.reason).toBe('opt-out');
    expect(fresh.houseRules).toBeUndefined(); // The recap explicitly opts out.
    expect(fresh.sandboxToolchain).toBeDefined();
    const { task, inv } = await seed({ prompt: plan.effectivePrompt! });
    const { reserveStepSummary, summaryDispatchMetadata } =
      await import('../src/step-engine/step-summary-dispatch.js');
    const metadata = summaryDispatchMetadata(fresh);
    await db.delete(schema.cliInvocations).where(eq(schema.cliInvocations.id, inv.id));
    expect(await reserveStepSummary(db, inv, fresh)).toEqual({ id: inv.id });
    const snapshot = await db.query.taskEvents.findFirst({
      where: eq(schema.taskEvents.taskId, task.id),
    });
    expect(snapshot!.payload).toMatchObject({
      version: 1,
      invocationId: inv.id,
      spec: JSON.parse(JSON.stringify(metadata)),
    });
    expect(await sweep()).toBe(1);
    const restored = h.adds[0]!.payload.spec as CliCommandSpec;
    for (const key of Object.keys(metadata) as Array<keyof typeof metadata>)
      expect(restored[key], key).toEqual(fresh[key]);
    expect(restored.stdinPrompt).toEqual(fresh.stdinPrompt);
    expect(restored.args).toEqual(fresh.args);
  });

  it('S19: a dispatch-metadata failure rolls back the summary reservation', async () => {
    const { task, step } = await seed();
    const { reserveStepSummary } = await import('../src/step-engine/step-summary-dispatch.js');
    const id = randomUUID();
    const spec = {
      get maskAgentDefinitions() {
        throw new Error('metadata unavailable');
      },
    } as CliCommandSpec;
    await expect(
      reserveStepSummary(
        db,
        {
          id,
          taskId: task.id,
          taskStepId: null,
          summaryForStepId: step.id,
          cliProviderId: provider,
          mode: 'cli',
          prompt: 'fixture',
        },
        spec,
      ),
    ).rejects.toThrow('metadata unavailable');
    expect(await run(id)).toBeUndefined();
    expect(
      await db.query.taskEvents.findMany({ where: eq(schema.taskEvents.taskId, task.id) }),
    ).toEqual([]);
  });

  it.each(['deleted', 'disabled'] as const)(
    'S17: a permanently %s provider spends paced claims, ends at the bound and frees scratch',
    async (state) => {
      const [unusable] = await db
        .insert(schema.cliProviders)
        .values({
          userId: owner,
          name: 'codex',
          label: state,
          authMode: 'subscription',
        })
        .returning();
      const { task, inv } = await seed({ cliProviderId: unusable!.id });
      const dir = await scratch.ensureTaskScratchWorkspace(owner, task.id);
      if (state === 'deleted') {
        await db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, unusable!.id));
        expect((await run(inv.id))!.cliProviderId).toBeNull();
      } else {
        await db
          .update(schema.cliProviders)
          .set({ enabled: false })
          .where(eq(schema.cliProviders.id, unusable!.id));
      }
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(await sweep(2)).toBe(0);
        const events = await db.query.taskEvents.findMany({
          where: eq(schema.taskEvents.taskId, task.id),
        });
        expect(events).toHaveLength(attempt);
        expect(events.map((event) => event.payload)).toContainEqual({
          version: 1,
          invocationId: inv.id,
          attempt,
        });
        expect((await run(inv.id))!.endedAt).toBeNull();
        expect(await sweep(2)).toBe(0); // Cooldown spends no second claim.
        expect(
          await db.query.taskEvents.findMany({
            where: eq(schema.taskEvents.taskId, task.id),
          }),
        ).toHaveLength(attempt);
        await db
          .update(schema.taskEvents)
          .set({ createdAt: old() })
          .where(eq(schema.taskEvents.taskId, task.id));
      }
      expect(await sweep(2)).toBe(0);
      const ended = (await run(inv.id))!;
      expect(ended.exitCode).toBe(-1);
      expect(ended.endedAt).not.toBeNull();
      expect(ended.errorMessage).toContain('re-dispatch limit');
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(scratch.cleanupTaskScratchWorkspace).toHaveBeenCalledTimes(1);
      await sweep(2);
      expect((await run(inv.id))!.endedAt).toEqual(ended.endedAt);
      expect(scratch.cleanupTaskScratchWorkspace).toHaveBeenCalledTimes(1);
      expect(h.adds).toEqual([]);
    },
  );

  it.each(['failed', 'dead'] as const)(
    'S18: a %s task ends its summary once and releases its scratch hold',
    async (state) => {
      const { task, inv } = await seed(
        {},
        state === 'failed' ? { status: 'failed' } : { status: 'running', deadAt: old() },
      );
      const dir = await scratch.ensureTaskScratchWorkspace(owner, task.id);
      expect(await sweep()).toBe(0);
      const ended = (await run(inv.id))!;
      expect(ended.exitCode).toBe(-1);
      expect(ended.endedAt).not.toBeNull();
      expect(ended.errorMessage).toContain('task no longer permits execution');
      expect(scratch.cleanupTaskScratchWorkspace).toHaveBeenCalledTimes(1);
      await sweep();
      expect((await run(inv.id))!.endedAt).toEqual(ended.endedAt);
      expect(scratch.cleanupTaskScratchWorkspace).toHaveBeenCalledTimes(1);
      expect(h.adds).toEqual([]);
      // Failed/dead tasks keep recovery files. Once cancelled, the ended summary no longer pins them.
      await expect(access(dir)).resolves.toBeUndefined();
      await db
        .update(schema.tasks)
        .set({ status: 'cancelled' })
        .where(eq(schema.tasks.id, task.id));
      expect(await scratch.cleanupTaskScratchWorkspace(db, task.id)).toBe(true);
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  const LOST = 'Step summary run lost its queue job after it started';

  it.each(['sweep', 'boot'] as const)(
    'S20: the %s ends a started summary whose job and sandbox are gone, once',
    async (via) => {
      const { task, inv } = await seed({ startedAt: old() });
      const dir = await scratch.ensureTaskScratchWorkspace(owner, task.id);
      const recover = async () => {
        if (via === 'boot') await boot(db);
        else expect(await sweep()).toBe(0);
      };
      await recover();
      const ended = (await run(inv.id))!;
      expect(ended.endedAt).not.toBeNull();
      expect(ended.exitCode).toBe(-1);
      expect(ended.errorMessage).toBe(LOST);
      expect(ended.supersededAt).toBeNull();
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      await recover();
      expect(await run(inv.id)).toEqual(ended);
      expect(scratch.cleanupTaskScratchWorkspace).toHaveBeenCalledTimes(1);
      expect(h.adds).toEqual([]);
      expect(await db.select().from(schema.taskEvents)).toEqual([]);
    },
  );

  it.each([
    'queued',
    'queue-unreadable',
    'sandbox-listed',
    'listing-unknown',
    'recent',
    'step-linked',
    'restarted',
  ] as const)('S21: leaves a started summary alone when %s', async (state) => {
    const { step, inv } = await seed({ startedAt: state === 'recent' ? new Date() : old() });
    if (state === 'step-linked')
      await db
        .update(schema.cliInvocations)
        .set({ taskStepId: step.id })
        .where(eq(schema.cliInvocations.id, inv.id));
    if (state === 'queued')
      h.jobs.set('original', { data: { invocationId: inv.id } as CliExecJobPayload });
    if (state === 'queue-unreadable') h.unreadable = true;
    if (state === 'sandbox-listed') h.sandboxes = async () => ['c0ffee'];
    if (state === 'listing-unknown') h.sandboxes = async () => null;
    if (state === 'restarted')
      h.sandboxes = async () => {
        await db
          .update(schema.cliInvocations)
          .set({ startedAt: new Date() })
          .where(eq(schema.cliInvocations.id, inv.id));
        return [];
      };
    expect(await sweep()).toBe(0);
    const after = (await run(inv.id))!;
    expect(after.endedAt).toBeNull();
    expect(after.exitCode).toBeNull();
    expect(after.errorMessage).toBeNull();
    expect(scratch.cleanupTaskScratchWorkspace).not.toHaveBeenCalled();
    expect(h.adds).toEqual([]);
  });

  it('S22: ends a summary whose real BullMQ job failed for good after it started', async () => {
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
          await db
            .update(schema.cliInvocations)
            .set({ startedAt: old() })
            .where(eq(schema.cliInvocations.id, inv.id));
          throw new Error('threw after invocation start');
        },
        { connection: workerConnection } as WorkerOptions,
      );
      await once(worker, 'failed');
      await once(worker, 'failed');
      await worker.close();
      worker = undefined;
      expect(await (await queue.getJob('original'))!.getState()).toBe('failed');
      expect(await sweep()).toBe(0);
      const ended = (await run(inv.id))!;
      expect(ended.exitCode).toBe(-1);
      expect(ended.errorMessage).toBe(LOST);
      expect(await queue.getJobCounts('waiting', 'prioritized')).toMatchObject({
        waiting: 0,
        prioritized: 0,
      });
    } finally {
      await worker?.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await connection.quit();
      await workerConnection.quit();
      h.realQueue = undefined;
    }
  });

  it('S23: recaps turned off for the task supersede the unstarted summary without an attempt', async () => {
    const { task, inv } = await seed({}, { summaryLlmEnabled: false });
    const dir = await scratch.ensureTaskScratchWorkspace(owner, task.id);
    expect(await sweep()).toBe(0);
    const ended = (await run(inv.id))!;
    expect(ended.endedAt).not.toBeNull();
    expect(ended.supersededAt).not.toBeNull();
    expect(ended.exitCode).toBe(-1);
    expect(ended.errorMessage).toBe('Step summaries were turned off for this task before recovery');
    expect(h.adds).toEqual([]);
    expect(await db.select().from(schema.taskEvents)).toEqual([]);
    await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('S24: a budget latch written after the pre-claim check still holds the summary', async () => {
    const { task, inv } = await seed({}, { status: 'running' });
    const checks: boolean[] = [];
    h.afterReconcile = async (held) => {
      checks.push(held);
      await db
        .update(schema.tasks)
        .set({ budgetParkedAt: new Date() })
        .where(eq(schema.tasks.id, task.id));
    };
    expect(await sweep()).toBe(0);
    expect(checks).toEqual([false]);
    expect(h.adds).toEqual([]);
    expect(await db.select().from(schema.taskEvents)).toEqual([]);
    expect((await run(inv.id))!.endedAt).toBeNull();
  });

  const codexReply = (text: string) =>
    [
      { type: 'item.completed', item: { type: 'agent_message', text } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ]
      .map((event) => `${JSON.stringify(event)}\n`)
      .join('');
  /** A payload as a worker gets it: through the queue's JSON. */
  const queuedPayload = (): CliExecJobPayload => JSON.parse(JSON.stringify(h.adds[0]!.payload));
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };

  it('S25: a recovered payload writes the step summary through the real job handler', async () => {
    const { handleCliExecJob } = await import('../src/queues/cli-exec/handlers.js');
    const { task, step, inv } = await seed();
    expect(await sweep()).toBe(1);
    const recap = 'The fixture step replied.';
    h.sandboxStdout = codexReply(recap);
    await handleCliExecJob(db, queuedPayload());
    const done = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, step.id) });
    expect(done!.summary).toBe(recap);
    const ended = (await run(inv.id))!;
    expect(ended.endedAt).not.toBeNull();
    expect(ended.exitCode).toBe(0);
    expect(h.sandboxRuns).toHaveLength(1);
    const [{ spec, options }] = h.sandboxRuns as [(typeof h.sandboxRuns)[number]];
    expect(options).toMatchObject({ invocationId: inv.id, taskId: task.id });
    expect(`${spec.stdinPrompt ?? ''} ${spec.args.join(' ')}`).toContain(inv.prompt);
  });

  it('S26: keeps a started summary this worker is still preparing though Redis lost its job', async () => {
    const { handleCliExecJob } = await import('../src/queues/cli-exec/handlers.js');
    const { createUnlessSuperseded } = await import('../src/sandbox/cli-sandbox-fence.js');
    const { task, step, inv } = await seed();
    expect(await sweep()).toBe(1);
    h.sandboxStdout = codexReply('Prepared past the sweep.');
    const [preparing, resume] = [gate(), gate()];
    h.preparation = async () => {
      preparing.open();
      await resume.opened;
    };
    const running = handleCliExecJob(db, queuedPayload());
    try {
      await preparing.opened;
      // Redis lost the job, and preparation (an image build) has outlasted the sweep's age limit.
      h.jobs.clear();
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: old() })
        .where(eq(schema.cliInvocations.id, inv.id));
      expect(await sweep()).toBe(0);
      // The create the handler makes once it is prepared.
      const create = async () => 'created';
      expect(
        await createUnlessSuperseded(db, { taskId: task.id, invocationId: inv.id }, create),
      ).toBe('created');
      expect((await run(inv.id))!.endedAt).toBeNull();
    } finally {
      resume.open();
      await running;
    }
    const done = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, step.id) });
    expect(done!.summary).toBe('Prepared past the sweep.');
    expect((await run(inv.id))!.exitCode).toBe(0);
  });

  it('S27: does not re-dispatch an unstarted summary this worker holds though Redis lost its job', async () => {
    const { handleCliExecJob } = await import('../src/queues/cli-exec/handlers.js');
    const { withRunnersFenced } = await import('../src/sandbox/runner-activity.js');
    const { task, step, inv } = await seed();
    expect(await sweep()).toBe(1);
    h.sandboxStdout = codexReply('Ran once.');
    let running: ReturnType<typeof handleCliExecJob> | undefined;
    // A runner reap decision parks the handler before it reads the row, so before its start.
    await withRunnersFenced(task.id, async () => {
      running = handleCliExecJob(db, queuedPayload());
      h.jobs.clear();
      expect(await recovery.redriveStepSummaries(db, undefined, { staleMs, retryDelayMs: 0 })).toBe(
        0,
      );
      expect((await run(inv.id))!.startedAt).toBeNull();
    });
    await running;
    expect(h.adds).toHaveLength(1);
    expect(h.sandboxRuns).toHaveLength(1);
    const done = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, step.id) });
    expect(done!.summary).toBe('Ran once.');
  });

  it('S28: ends the row a real handler left started by throwing before its execution', async () => {
    const { handleCliExecJob } = await import('../src/queues/cli-exec/handlers.js');
    const { inv } = await seed();
    expect(await sweep()).toBe(1);
    h.preparation = async () => {
      throw new Error('git identity unreadable');
    };
    await expect(handleCliExecJob(db, queuedPayload())).rejects.toThrow('git identity unreadable');
    // As when the job is lost between its attempts: the row started and unended, the hold released.
    h.jobs.clear();
    expect((await run(inv.id))!.endedAt).toBeNull();
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: old() })
      .where(eq(schema.cliInvocations.id, inv.id));
    expect(await sweep()).toBe(0);
    expect((await run(inv.id))!.errorMessage).toBe(LOST);
  });

  it('S30: records the failure itself on the last attempt, leaving the sweep nothing to end', async () => {
    const { handleCliExecJob } = await import('../src/queues/cli-exec/handlers.js');
    const { inv } = await seed();
    expect(await sweep()).toBe(1);
    h.preparation = async () => {
      throw new Error('git identity unreadable');
    };
    const job = {
      id: 'job',
      attemptsMade: 1,
      opts: { attempts: 2 },
      moveToDelayed: async () => {},
    };
    await handleCliExecJob(db, queuedPayload(), undefined, { job, token: 'token' });
    const ended = (await run(inv.id))!;
    expect(ended.exitCode).toBe(-1);
    expect(ended.errorMessage).toContain('git identity unreadable');
    expect(await sweep()).toBe(0);
    expect((await run(inv.id))!.errorMessage).toBe(ended.errorMessage);
  });

  it('S29: stays held until the last of two overlapping passes ends', async () => {
    const jobs = await import('../src/queues/cli-invocation-jobs.js');
    const passes = [gate(), gate()].map((pass) => ({
      ...pass,
      done: jobs.whileInvocationHeld('overlap', () => pass.opened),
    }));
    for (const [index, pass] of passes.entries()) {
      expect(jobs.invocationHeld('overlap'), `before pass ${index} ends`).toBe(true);
      pass.open();
      await pass.done;
    }
    expect(jobs.invocationHeld('overlap')).toBe(false);
  });
});
