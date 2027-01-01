import * as dagExecutor from '../src/step-engine/dag-executor.js';
import { advanceStep } from '../src/step-engine/step-runner.js';
import { pollLockBarrier } from './support/benchmark-lock-barrier.js';
import {
  selectClaimBatch,
  settleClaimBatch,
  publishClaimBatch,
} from '../src/step-engine/dag-claim-batches.js';
import { resetDagCurrentLevelForRetry } from '@haive/database';
import { CLAIM_PARK_MESSAGE } from '@haive/shared/task-claim-paths';
import * as claimContinuation from '../src/step-engine/task-claim-continuation.js';
import { pauseParkMessage, resolvePause } from '../src/orchestrator/pause.js';
import * as sandboxFence from '../src/sandbox/cli-sandbox-fence.js';
import * as dispatcher from '../src/orchestrator/dispatcher.js';
import * as gitExec from '../src/repo/git-exec.js';
import * as gitMerge from '../src/step-engine/git-merge.js';
import * as leftOpenMerge from '../src/step-engine/left-open-merge.js';
import * as branchRevert from '../src/project-state/branch-revert.js';
import * as dependencyPolicy from '../src/step-engine/steps/workflow/_dependency-policy.js';
import * as gitlinks from '../src/step-engine/steps/workflow/_gitlink-registration.js';
import * as sandboxKill from '../src/sandbox/sandbox-kill.js';
import * as worktreePermissions from '../src/repo/worktree-permissions.js';
import { computeTaskTiming } from '@haive/shared/timing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DelayedError } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createDatabase, lockStepRows, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, ConfigUnavailableError, configService, logger } from '@haive/shared';
import {
  recordTaskClaimRelease,
  setTaskClaimReleaseWake,
  wakeTaskClaimWaiters,
  type ClaimResume,
} from '@haive/shared/task-claims';
import { MERGE_LANDED_EVENT } from '@haive/shared/merge-left-open';
import { parkForClaims, pollClaimPark } from '../src/queues/task-claim-park.js';
import { foldCliParkOnResume, foldOrphanedCliParkOnBoot } from '../src/queues/cli-park-timing.js';
import { redriveStalledTasks } from '../src/queues/stalled-redrive.js';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';
const handoffs = vi.hoisted(() => ({
  db: undefined as unknown,
  jobs: [] as { name: string; data: unknown; options: Record<string, unknown> }[],
}));
vi.mock('../src/db.js', () => ({ getDb: () => handoffs.db }));
vi.mock('../src/redis.js', () => ({ getBullRedis: () => ({}), getRedis: () => ({}) }));
vi.mock('bullmq', async (original) => ({
  ...(await original<typeof import('bullmq')>()),
  Queue: class {
    async add(name: string, data: unknown, options: Record<string, unknown> = {}) {
      handoffs.jobs.push({ name, data, options });
    }
  },
}));

// Cross-package recovery controls load runtime seams without widening worker's tsc root.
const apiControlPath = new URL('../../api/src/lib/task-control.ts', import.meta.url).pathname;
const apiCancelPath = new URL('../../api/src/lib/cancel-task.ts', import.meta.url).pathname;
const apiStepsPath = new URL('../../api/src/routes/tasks/steps.ts', import.meta.url).pathname;
const { supersedeLiveRuns } = await import(apiControlPath);
const { cancelTaskRow } = await import(apiCancelPath);
const { resetRowsForRerun, stepRoutes } = await import(apiStepsPath);
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import {
  providerHoldFor,
  processTaskJob,
  reconcileOrphanedSteps,
  handleResult,
  hasCliWork,
} from '../src/queues/task-queue.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { phase4ValidateStep } from '../src/step-engine/steps/workflow/07b-phase-4-validate.js';
import { codeReviewStep } from '../src/step-engine/steps/workflow/08c-code-review.js';

// No queue, network, Docker or provider is reachable through this fixture.
vi.mock('../../api/src/db.js', () => ({ getDb: () => handoffs.db }));
vi.mock('../../api/src/redis.js', () => ({ getBullRedis: () => ({}) }));
const url = process.env.TASK_CLAIM_PARK_TEST_URL;
if (url && new URL(url).pathname !== '/task_claim_park_test')
  throw new Error('Use a dedicated task_claim_park_test database');

describe.skipIf(!url)('queue-owned claim park (real PostgreSQL, fake dispatch)', () => {
  let db: Database;
  const owner = randomUUID(),
    provider = randomUUID();
  let ctx: StepContext, params: AdvanceStepParams;
  let planner: string, generation: string, repository: string;
  let holders: { taskId: string; claimedAt: string }[];
  let globalPaused = false,
    parkingOff = false;
  let enabled = true,
    configFailed = false,
    incorporated = false;
  const units = [
    { kind: 'dag_issue' as const, key: 'A', description: 'First', estimatedFiles: ['a.ts'] },
    { kind: 'dag_issue' as const, key: 'B', description: 'Second', estimatedFiles: ['b.ts'] },
  ];
  const enqueue = vi.fn(async (_delay?: number) => {});
  const dispatch = vi.fn(async () => {});
  const merge = vi.fn(async () => {
    incorporated = true;
    return { status: 'merged' as const };
  });
  const seams = () => ({
    enqueueAdvance: enqueue,
    pinBase: async () => 'a'.repeat(40),
    contains: async (old: string, next: string) =>
      old === 'a'.repeat(40) && next === 'HEAD' ? incorporated : true,
    resolveMerge: merge,
    prepareRevisit: async (prompt: string) => ({
      providerId: provider,
      prompt,
      effort: null,
      assignedAgentIds: [],
      spec: { prompt },
    }),
  });
  const row = () =>
    db.query.taskSteps
      .findFirst({ where: eq(schema.taskSteps.id, ctx.taskStepId) })
      .then((r) => r!);
  const park = async () => {
    const r = await row();
    return parkForClaims(ctx, r, units);
  };
  const poll = async (extra = {}) =>
    pollClaimPark(ctx, await row(), params, { ...seams(), ...extra });
  const parked = async () =>
    db.query.taskClaimParks
      .findFirst({
        where: and(
          eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
          eq(schema.taskClaimParks.taskStepId, ctx.taskStepId),
        ),
        orderBy: (p, { desc }) => [desc(p.createdAt)],
      })
      .then((p) => p!);
  beforeAll(async () => {
    db = createDatabase(url!);
    handoffs.db = db;
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
    await db
      .insert(schema.cliProviders)
      .values({ id: provider, userId: owner, name: 'codex', label: 'fixture' });
    vi.spyOn(configService, 'getBoolean').mockImplementation(async (key) => {
      if (key === CONFIG_KEYS.GLOBAL_PAUSE) return globalPaused;
      if (configFailed) throw new Error('configuration unavailable');
      if (parkingOff && key === CONFIG_KEYS.CROSS_TASK_PARK_ENABLED) return false;
      return enabled;
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.execute(
      sql`delete from task_claim_releases where holder_task_id in (select id from tasks where user_id = ${owner}::uuid)`,
    );
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    enabled = true;
    globalPaused = false;
    parkingOff = false;
    configFailed = false;
    incorporated = false;
    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    dispatch.mockClear();
    merge.mockClear();
    repository = randomUUID();
    planner = randomUUID();
    generation = randomUUID();
    const taskId = randomUUID(),
      step = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: repository, userId: owner, name: 'fixture', source: 'blank' });
    await db.insert(schema.tasks).values({
      id: taskId,
      userId: owner,
      repositoryId: repository,
      type: 'workflow',
      title: 'waiter',
      status: 'running',
      currentStepId: '06c-dag-execute',
      currentRound: 0,
    });
    await db.insert(schema.taskSteps).values([
      {
        id: planner,
        taskId,
        stepId: '06b-sprint-planning',
        stepIndex: 6.2,
        title: 'plan',
        status: 'done',
        output: {
          mode: 'dag',
          claimAdmission: {
            version: 1,
            planningGeneration: generation,
            sourceGeneration: 0,
            state: 'verified',
            claimWritten: true,
            units: units.map((u) => ({
              kind: u.kind,
              key: u.key,
              files: u.estimatedFiles,
              incomplete: false,
            })),
          },
        },
      },
      {
        id: step,
        taskId,
        stepId: '06c-dag-execute',
        stepIndex: 6.5,
        title: 'execute',
        status: 'running',
        startedAt: new Date(Date.now() - 10_000),
        detectOutput: { retained: true },
        output: { retained: true },
      },
    ]);
    await db.insert(schema.taskSteps).values({
      taskId,
      stepId: '01-worktree-setup',
      stepIndex: 1,
      title: 'setup',
      status: 'done',
      output: { baseBranch: 'main' },
    });
    const planId = randomUUID();
    await db
      .insert(schema.taskDagPlans)
      .values({ id: planId, taskId, taskStepId: planner, mode: 'dag' });
    await db.insert(schema.taskDagIssues).values(
      [...units, { ...units[0]!, key: 'FREE' }].map((u) => ({
        dagPlanId: planId,
        taskId,
        issueKey: u.key,
        title: u.key,
        description: u.description,
        level: 0,
        estimatedFiles: u.estimatedFiles,
        outcome: u.key === 'FREE' ? ('completed' as const) : ('pending' as const),
      })),
    );
    holders = [];
    const waiterTaskId = taskId;
    for (let i = 0; i < 2; i++) {
      const taskId = randomUUID(),
        claimedAt = `2026-12-20 11:00:00.00000${i + 1}`;
      holders.push({ taskId, claimedAt });
      await db.insert(schema.tasks).values({
        id: taskId,
        userId: owner,
        repositoryId: repository,
        type: 'workflow',
        title: 'PRIVATE HOLDER TITLE',
        status: 'completed',
      });
      await db.insert(schema.taskClaimDependencies).values(
        units.map((u) => ({
          waiterTaskId,
          planningGeneration: generation,
          unitKind: u.kind,
          unitKey: u.key,
          repositoryId: repository,
          holderTaskId: taskId,
          holderClaimedAt: claimedAt,
          overlapFiles: u.estimatedFiles,
        })),
      );
    }
    ctx = {
      db,
      taskId,
      taskStepId: step,
      userId: owner,
      repoPath: '/fixture',
      workspacePath: '/fixture',
      sandboxWorkdir: '/workspace',
      cliProviderId: provider,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: logger as unknown as StepContext['logger'],
      signal: new AbortController().signal,
      throwIfCancelled() {},
      emitProgress: async () => {},
    };
    params = {
      ...ctx,
      stepDef: dagExecuteStep,
      providers: [],
      deps: { enqueueCliInvocation: dispatch },
    };
  });
  async function release(i: number) {
    const h = holders[i]!;
    await db.insert(schema.taskClaimReleases).values({
      repositoryId: repository,
      holderTaskId: h.taskId,
      claimedAt: h.claimedAt,
      outcome: 'ended_without_landing',
    });
  }
  async function finish() {
    const journal = (await parked()).resumeState as ClaimResume;
    await db
      .update(schema.cliInvocations)
      .set({
        startedAt: new Date(),
        endedAt: new Date(),
        exitCode: 0,
        rawOutput: JSON.stringify({
          decisions: units.map((u) => ({ unitKey: u.key, action: 'keep' })),
        }),
      })
      .where(eq(schema.cliInvocations.id, journal.revisit.invocationId!));
  }
  /** Ends a holder the way production does: its claim, the landing event when it merged, and the
   * release derived from those. A completed holder with no landing is what `keep` leaves. */
  async function endHolder(i: number, how: 'landed' | 'keep') {
    const h = holders[i]!;
    await db
      .insert(schema.taskClaims)
      .values({ taskId: h.taskId, repositoryId: repository, claimedAt: h.claimedAt });
    if (how === 'landed')
      await db.insert(schema.taskEvents).values({
        taskId: h.taskId,
        eventType: MERGE_LANDED_EVENT,
        payload: {
          claimTenure: h.claimedAt,
          mergeStage: 'feature',
          baseShaBefore: 'c'.repeat(40),
          baseShaAfter: 'b'.repeat(40),
          landedOn: 'main',
          landedAt: new Date().toISOString(),
          repoPath: '/fixture',
          dir: '/fixture',
        },
      });
    expect(await recordTaskClaimRelease(db, h.taskId)).toBe(true);
    expect(
      await db.query.taskClaimReleases.findFirst({
        where: eq(schema.taskClaimReleases.holderTaskId, h.taskId),
      }),
    ).toMatchObject({ outcome: how === 'landed' ? 'landed' : 'ended_without_landing' });
  }
  /** The worker dies mid-park: the queued poll is lost. The stalled sweep re-drives the step and
   * that job goes through the real pickup, which re-arms the park's poll chain. */
  async function restartMidPark(stepId: string) {
    await db
      .update(schema.repositories)
      .set({ storagePath: '/fixture' })
      .where(eq(schema.repositories.id, repository));
    await db
      .update(schema.tasks)
      .set({ cliProviderId: provider, runListSnapshot: [stepId], updatedAt: new Date(0) })
      .where(eq(schema.tasks.id, ctx.taskId));
    await db
      .update(schema.taskSteps)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    handoffs.jobs.length = 0;
    const wake = vi.fn(async (..._job: unknown[]) => {});
    await redriveStalledTasks(
      db,
      {
        enqueueAdvance: wake,
        enqueueStart: async () => {},
        failTask: async () => false,
        queuedTaskJobs: async () => ({ starts: new Set(), steps: new Set() }),
        queuedInvocationIds: async () => new Set(),
        stepHeld: () => false,
        redriveRetryDelaysMs: [],
      },
      { staleMs: 120_000 },
    );
    const mine = wake.mock.calls.filter((job) => job[0] === ctx.taskId);
    expect(mine).toEqual([[ctx.taskId, owner, stepId, 0, 1]]);
    const parkId = (await parked()).id;
    handoffs.jobs.length = 0;
    await processTaskJob({
      name: 'advance-step',
      data: { taskId: ctx.taskId, userId: owner, stepId, round: 0, epoch: 1 },
      opts: {},
      attemptsMade: 0,
    } as Parameters<typeof processTaskJob>[0]);
    expect(handoffs.jobs).toMatchObject([
      { name: 'advance-step', options: { deduplication: { id: `claim-poll-${parkId}-1` } } },
    ]);
    expect((await row()).claimWaitId).toBe(parkId);
    ctx.epoch = 1;
    params = { ...params, epoch: 1 };
  }
  it('writes one fenced identity, retains work and stamps both rows at exactly the same precision', async () => {
    const before = await row();
    const dagBefore = await db
      .select()
      .from(schema.taskDagIssues)
      .where(eq(schema.taskDagIssues.taskId, ctx.taskId));
    expect((await park()).status).toBe('parked');
    expect(
      await db
        .select()
        .from(schema.taskDagIssues)
        .where(eq(schema.taskDagIssues.taskId, ctx.taskId)),
    ).toEqual(dagBefore);
    const p = await parked();
    const s = await row();
    expect(s).toMatchObject({
      status: 'pending',
      claimWaitId: p.id,
      detectOutput: before.detectOutput,
      output: before.output,
      rerunGeneration: before.rerunGeneration,
      startedAt: null,
    });
    const exact = await db.execute(sql`select s.waiting_started_at = p.wait_started_at as same
      from task_steps s join task_claim_parks p on s.claim_wait_id = p.id where s.id = ${s.id}::uuid`);
    expect(exact[0]!.same).toBe(true);
    await poll();
    await poll();
    expect((await row()).waitingStartedAt).toEqual(s.waitingStartedAt);
    expect((await parked()).waitStartedAt).toBe(p.waitStartedAt);
    expect(dispatch).not.toHaveBeenCalled();
  });
  const queueContext = () =>
    ({
      taskId: ctx.taskId,
      userId: owner,
      workflowType: 'workflow',
      repoPath: '/fixture',
      workspacePath: '/fixture',
      cliProviderId: provider,
      ignoreSavedStepClis: false,
      executionPath: null,
      metadata: null,
      orchestrationEpoch: 0,
      currentStepId: '06c-dag-execute',
      currentRound: 0,
      status: 'running',
      completedAt: null,
      runListStrategy: 'static',
      runListSnapshot: ['06c-dag-execute'],
      customSteps: {},
      fixLoop: null,
      deadAt: null,
    }) as Parameters<typeof handleResult>[1];
  it.each(['admission', 'edges'] as const)(
    'fails claim_blocked with units missing from %s',
    async (kind) => {
      stepRegistry.override(dagExecuteStep);
      handoffs.jobs.length = 0;
      if (kind === 'edges')
        await db
          .delete(schema.taskClaimDependencies)
          .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      await handleResult(db, queueContext(), '06c-dag-execute', {
        status: 'claim_blocked',
        row: await row(),
        units: kind === 'admission' ? [{ ...units[0]!, key: 'UNKNOWN' }] : units,
      });
      expect((await row()).status).toBe('failed');
      expect((await row()).errorMessage).toContain('Claim park');
      expect(handoffs.jobs).toHaveLength(0);
    },
  );
  it('fails the step for a malformed deferred unit instead of retrying a raw ZodError', async () => {
    stepRegistry.override(dagExecuteStep);
    handoffs.jobs.length = 0;
    await handleResult(db, queueContext(), '06c-dag-execute', {
      status: 'claim_blocked',
      row: await row(),
      units: [{ ...units[0]!, key: '' }],
    });
    expect(await row()).toMatchObject({
      status: 'failed',
      claimWaitId: null,
      errorMessage: 'Claim park contains a malformed deferred unit',
    });
    expect(handoffs.jobs).toHaveLength(0);
    expect(
      await db.query.taskClaimParks.findFirst({
        where: eq(schema.taskClaimParks.taskStepId, ctx.taskStepId),
      }),
    ).toBeUndefined();
  });
  it('delays a disabled claim_blocked handoff', async () => {
    stepRegistry.override(dagExecuteStep);
    handoffs.jobs.length = 0;
    enabled = false;
    await handleResult(db, queueContext(), '06c-dag-execute', {
      status: 'claim_blocked',
      row: await row(),
      units,
    });
    expect(handoffs.jobs).toHaveLength(1);
    expect(handoffs.jobs[0]!.options.delay).toBe(15_000);
  });
  it('accepts the explicit claim_blocked result through the real queue handoff and schedules an ordinary tick', async () => {
    stepRegistry.override(dagExecuteStep);
    handoffs.jobs.length = 0;
    await handleResult(db, queueContext(), '06c-dag-execute', {
      status: 'claim_blocked',
      row: await row(),
      units,
    });
    expect((await row()).claimWaitId).toBe((await parked()).id);
    expect(handoffs.jobs).toHaveLength(1);
    expect(handoffs.jobs[0]).toMatchObject({
      name: 'advance-step',
      data: { taskId: ctx.taskId, userId: owner, stepId: '06c-dag-execute', round: 0, epoch: 0 },
      options: { delay: 15_000 },
    });
    expect(handoffs.jobs[0]!.options.deduplication).toMatchObject({
      id: expect.stringContaining((await parked()).id),
      keepLastIfActive: true,
    });
  });
  it('retains the work before parking and bills the live pending wait as idle', async () => {
    await park();
    const s = await row();
    const stamp = s.waitingStartedAt!.getTime();
    const timing = computeTaskTiming([s], stamp + 60_000);
    expect(timing.workMs).toBeGreaterThanOrEqual(10_000);
    expect(timing.workMs).toBeLessThan(12_000);
    expect(timing.idleMs).toBeGreaterThanOrEqual(60_000);
  });
  it('a rapid same-plan Retry allocates a fresh millisecond wait identity even with a frozen host clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await park();
      const first = await parked();
      await db.execute(
        sql`update task_claim_parks set wait_started_at = date_trunc('milliseconds', clock_timestamp()) + interval '1 day' where id = ${first.id}::uuid`,
      );
      const later = (await parked()).waitStartedAt;
      await resetStepAndDownstream(db, ctx.taskId, '06c-dag-execute', 0, 0, false, [], null);
      ctx.epoch = 1;
      ctx.rerunGeneration = 1;
      await db
        .update(schema.taskSteps)
        .set({ status: 'running', startedAt: new Date() })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect((await park()).status).toBe('parked');
      const second = await db.query.taskClaimParks.findFirst({
        where: eq(schema.taskClaimParks.id, (await row()).claimWaitId!),
      });
      expect(second!.id).not.toBe(first.id);
      expect(new Date(second!.waitStartedAt + 'Z').getTime()).toBe(
        new Date(later + 'Z').getTime() + 1,
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it('generic CLI pickup and boot recovery cannot clear or restamp claim identity', async () => {
    await park();
    const original = await row();
    const p = await parked();
    await db
      .update(schema.taskSteps)
      .set({ status: 'waiting_cli' })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await foldCliParkOnResume(db, ctx.taskStepId);
    await foldOrphanedCliParkOnBoot(db, ctx.taskStepId);
    expect((await row()).waitingStartedAt).toEqual(original.waitingStartedAt);
    expect((await parked()).waitStartedAt).toBe(p.waitStartedAt);
    await poll();
    expect((await row()).waitingStartedAt).toEqual(original.waitingStartedAt);
  });
  it('release wake targets only the current live waiter and carries no holder identity', async () => {
    await park();
    const holder = holders[0]!;
    await db
      .insert(schema.taskClaims)
      .values({ taskId: holder.taskId, repositoryId: repository, claimedAt: holder.claimedAt });
    const wake = vi.fn(async (_w: unknown) => {
      expect(
        await db.query.taskClaimReleases.findFirst({
          where: eq(schema.taskClaimReleases.holderTaskId, holder.taskId),
        }),
      ).toBeDefined();
    });
    setTaskClaimReleaseWake(wake);
    try {
      expect(await recordTaskClaimRelease(db, holder.taskId)).toBe(true);
    } finally {
      setTaskClaimReleaseWake(undefined);
    }
    expect(wake).toHaveBeenCalledExactlyOnceWith({
      parkId: (await parked()).id,
      taskId: ctx.taskId,
      userId: owner,
      stepId: '06c-dag-execute',
      round: 0,
      epoch: 0,
    });
    expect(JSON.stringify(wake.mock.calls)).not.toContain(holders[0]!.taskId);
    await db.transaction((tx) => supersedeLiveRuns(tx, ctx.taskId, { failTask: true }));
    wake.mockClear();
    await wakeTaskClaimWaiters(db, holders[0]!.taskId, wake);
    expect(wake).not.toHaveBeenCalled();
  });
  it.each(['epoch', 'generation', 'pointer', 'stop', 'dead', 'owner', 'planner'])(
    'refuses a stale park writer: %s',
    async (kind) => {
      const before = await row();
      if (kind === 'generation')
        await db
          .update(schema.taskSteps)
          .set({ rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, before.id));
      else if (kind === 'planner')
        await db
          .update(schema.taskSteps)
          .set({ rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, planner));
      else if (kind === 'owner') ctx = { ...ctx, userId: randomUUID() };
      else
        await db
          .update(schema.tasks)
          .set(
            kind === 'epoch'
              ? { orchestrationEpoch: 1 }
              : kind === 'pointer'
                ? { currentStepId: '07-phase-2-implement' }
                : kind === 'stop'
                  ? { status: 'failed' }
                  : kind === 'dead'
                    ? { deadAt: new Date() }
                    : { userId: randomUUID() },
          )
          .where(eq(schema.tasks.id, ctx.taskId));
      expect((await parkForClaims(ctx, before, units)).status).toBe('superseded');
      expect(
        await db
          .select()
          .from(schema.taskClaimParks)
          .where(eq(schema.taskClaimParks.waiterTaskId, ctx.taskId)),
      ).toEqual([]);
    },
  );
  it('waits for both holders, dispatches once, folds once and wakes only after commit', async () => {
    await park();
    const original = (await parked()).waitStartedAt;
    await release(0);
    await poll();
    expect(dispatch).not.toHaveBeenCalled();
    await release(1);
    await poll();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await parked()).waitStartedAt).toBe(original);
    await finish();
    enqueue.mockClear();
    enqueue.mockImplementation(async () => {
      expect((await row()).claimWaitId).toBeNull();
      expect((await parked()).state).toBe('released');
    });
    expect((await poll()).status).toBe('woken');
    const folded = (await row()).carriedIdleMs;
    expect(folded).toBeGreaterThan(0);
    expect((await row()).waitingStartedAt).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await poll()).status).toBe('superseded');
    expect((await row()).carriedIdleMs).toBe(folded);
  });
  it('switch-off refuses new parks and drains only the named units; unreadable configuration holds', async () => {
    enabled = false;
    expect((await park()).status).toBe('disabled');
    expect(
      await db
        .select()
        .from(schema.taskClaimParks)
        .where(eq(schema.taskClaimParks.waiterTaskId, ctx.taskId)),
    ).toHaveLength(0);
    enabled = true;
    await park();
    const stamp = (await row()).waitingStartedAt;
    configFailed = true;
    expect((await poll()).status).toBe('parked');
    expect((await row()).waitingStartedAt).toEqual(stamp);
    configFailed = false;
    enabled = false;
    expect((await poll()).status).toBe('woken');
    expect((await parked()).state).toBe('bypassed');
    const edges = await db
      .select()
      .from(schema.taskClaimDependencies)
      .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
    expect(
      edges.every(
        (d) => d.state === 'bypassed' && d.resolvedByParkId === edges[0]!.resolvedByParkId,
      ),
    ).toBe(true);
    expect((await row()).claimWaitId).toBeNull();
  });
  it('bypasses only the park subset and retires an already-enqueued revisit on disable', async () => {
    await parkForClaims(ctx, await row(), [units[0]!]);
    await release(0);
    await release(1);
    await poll();
    expect(dispatch).toHaveBeenCalledTimes(1);
    enabled = false;
    expect((await poll()).status).toBe('woken');
    const edges = await db
      .select()
      .from(schema.taskClaimDependencies)
      .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
    expect(edges.filter((d) => d.unitKey === 'A').every((d) => d.state === 'bypassed')).toBe(true);
    expect(
      edges
        .filter((d) => d.unitKey === 'B')
        .every((d) => d.state === 'unresolved' && d.resolvedByParkId === null),
    ).toBe(true);
    const run = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.taskStepId, ctx.taskStepId),
    });
    expect(run!.supersededAt).not.toBeNull();
    expect(run!.consumedAt).not.toBeNull();
  });
  it.each(['unrelated', 'started'] as const)(
    'disable preserves a %s run and ignores a started revisit result',
    async (kind) => {
      await park();
      await release(0);
      await release(1);
      await poll();
      const j = (await parked()).resumeState as ClaimResume;
      if (kind === 'unrelated') {
        await db
          .update(schema.cliInvocations)
          .set({ consumedAt: new Date(), endedAt: new Date() })
          .where(eq(schema.cliInvocations.id, j.revisit.invocationId!));
        const [run] = await db
          .insert(schema.cliInvocations)
          .values({
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            cliProviderId: provider,
            mode: 'cli',
            prompt: 'unrelated pass',
          })
          .returning();
        enabled = false;
        expect((await poll()).status).toBe('woken');
        const after = await db.query.cliInvocations.findFirst({
          where: eq(schema.cliInvocations.id, run!.id),
        });
        expect(after).toMatchObject({ consumedAt: null, supersededAt: null });
      } else {
        await db
          .update(schema.cliInvocations)
          .set({ startedAt: new Date() })
          .where(eq(schema.cliInvocations.id, j.revisit.invocationId!));
        enabled = false;
        expect((await poll()).status).toBe('parked');
        const run = await db.query.cliInvocations.findFirst({
          where: eq(schema.cliInvocations.id, j.revisit.invocationId!),
        });
        // Superseding a live run would make its sandbox poll kill it. Let it end first.
        expect(run).toMatchObject({ supersededAt: null, consumedAt: null, endedAt: null });
        expect((await row()).claimWaitId).not.toBeNull();
        await finish();
        await db
          .update(schema.cliInvocations)
          .set({ rawOutput: '{invalid reply' })
          .where(eq(schema.cliInvocations.id, j.revisit.invocationId!));
        expect((await poll()).status).toBe('woken');
        expect((await parked()).state).toBe('bypassed');
        expect((await row()).claimWaitId).toBeNull();
        expect(((await parked()).resumeState as ClaimResume).applied).toBe(false);
      }
    },
  );
  it('drains a revisit reserved in this poll when disable wins before enqueue', async () => {
    await park();
    await release(0);
    await release(1);
    expect(
      (
        await poll({
          cut: async (stage: string) => {
            if (stage === 'reservation') enabled = false;
          },
        })
      ).status,
    ).toBe('woken');
    const j = (await parked()).resumeState as ClaimResume;
    const run = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, j.revisit.invocationId!),
    });
    expect(run!.supersededAt).not.toBeNull();
    expect(run!.consumedAt).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await parked()).state).toBe('bypassed');
  });
  it('fails an invalid revisit visibly, preserving the park journal for Retry', async () => {
    await park();
    await release(0);
    await release(1);
    await poll();
    const j = (await parked()).resumeState as ClaimResume;
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: new Date(), endedAt: new Date(), exitCode: 0, rawOutput: '{}' })
      .where(eq(schema.cliInvocations.id, j.revisit.invocationId!));
    expect((await poll()).status).toBe('failed');
    expect((await row()).status).toBe('failed');
    expect((await row()).waitingStartedAt).toBeNull();
  });
  it('repairs a lost completion enqueue through the actual overdue-park/handoff redriver', async () => {
    await park();
    await release(0);
    await release(1);
    await poll();
    await finish();
    enqueue.mockRejectedValueOnce(new Error('QUEUE_UNAVAILABLE'));
    await expect(poll()).rejects.toThrow('QUEUE_UNAVAILABLE');
    await db
      .update(schema.taskSteps)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await db
      .update(schema.tasks)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.tasks.id, ctx.taskId));
    const wake = vi.fn(async () => {});
    expect(
      await redriveStalledTasks(
        db,
        {
          enqueueAdvance: wake,
          enqueueStart: async () => {},
          failTask: async () => false,
          queuedTaskJobs: async () => ({ starts: new Set(), steps: new Set() }),
          queuedInvocationIds: async () => new Set(),
          stepHeld: () => false,
          redriveRetryDelaysMs: [],
        },
        { staleMs: 120_000 },
      ),
    ).toBeGreaterThan(0);
    expect(wake).toHaveBeenCalled();
    expect((await row()).claimWaitId).toBeNull();
  });
  it.each(['stop', 'stop-guidance', 'cancel', 'worker-retry', 'api-retry', 'replan'])(
    '%s closes the park and refuses a late release wake',
    async (kind) => {
      await park();
      await release(0);
      await release(1);
      if (kind === 'stop-guidance') {
        await db
          .update(schema.taskSteps)
          .set({ status: 'waiting_form' })
          .where(eq(schema.taskSteps.id, ctx.taskStepId));
        await db
          .update(schema.tasks)
          .set({ status: 'waiting_user' })
          .where(eq(schema.tasks.id, ctx.taskId));
      }
      if (kind === 'worker-retry' || kind === 'replan')
        await resetStepAndDownstream(
          db,
          ctx.taskId,
          kind === 'replan' ? '06b-sprint-planning' : '06c-dag-execute',
          0,
          0,
          false,
          [],
          null,
        );
      else
        await db.transaction(async (tx) => {
          if (kind === 'stop' || kind === 'stop-guidance')
            await supersedeLiveRuns(tx, ctx.taskId, { failTask: true });
          else if (kind === 'cancel') {
            const ids = await lockStepRows(tx, eq(schema.taskSteps.taskId, ctx.taskId));
            await cancelTaskRow(
              tx,
              ctx.taskId,
              { by: 'user' },
              ids.map((r) => r.id),
            );
          } else
            await resetRowsForRerun(tx, ctx.taskId, [await row()], new Date(), {
              executionContract: null,
            });
        });
      expect((await row()).claimWaitId).toBeNull();
      expect((await parked()).state).toBe('superseded');
      expect((await poll()).status).toBe('superseded');
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it.each(['stop', 'retry'] as const)(
    'release versus %s cannot publish or dispatch after reset',
    async (kind) => {
      await park();
      await release(0);
      await release(1);
      const entered = Promise.withResolvers<void>(),
        leave = Promise.withResolvers<void>();
      const ticking = poll({
        prepareRevisit: async (prompt: string) => {
          entered.resolve();
          await leave.promise;
          return {
            providerId: provider,
            prompt,
            effort: null,
            assignedAgentIds: [],
            spec: { prompt },
          };
        },
      });
      await entered.promise;
      try {
        if (kind === 'stop')
          await db.transaction((tx) => supersedeLiveRuns(tx, ctx.taskId, { failTask: true }));
        else await resetStepAndDownstream(db, ctx.taskId, '06c-dag-execute', 0, 0, false, [], null);
      } finally {
        leave.resolve();
      }
      expect((await ticking).status).toBe('superseded');
      expect((await row()).claimWaitId).toBeNull();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it('a held reservation stays retired through the actual stalled pending-park redrive', async () => {
    await park();
    await release(0);
    await release(1);
    await expect(
      poll({
        cut: async (stage: string) => {
          if (stage === 'reservation') throw new Error('CRASH_RESERVED');
        },
      }),
    ).rejects.toThrow('CRASH_RESERVED');
    const changed = async (prompt: string) => ({
      providerId: provider,
      prompt: prompt + ' changed',
      effort: null,
      assignedAgentIds: [],
      spec: { prompt },
    });
    expect((await poll({ prepareRevisit: changed })).status).toBe('parked');
    expect((await row()).status).toBe('pending');
    await db
      .update(schema.taskSteps)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await db
      .update(schema.tasks)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.tasks.id, ctx.taskId));
    const wake = vi.fn(async () => {});
    expect(
      await redriveStalledTasks(
        db,
        {
          enqueueAdvance: wake,
          enqueueStart: async () => {},
          failTask: async () => false,
          queuedTaskJobs: async () => ({ starts: new Set(), steps: new Set() }),
          queuedInvocationIds: async () => new Set(),
          stepHeld: () => false,
          redriveRetryDelaysMs: [],
        },
        { staleMs: 120_000 },
      ),
    ).toBeGreaterThan(0);
    ctx.epoch = (await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
    }))!.orchestrationEpoch;
    expect((await poll({ prepareRevisit: changed })).status).toBe('parked');
    const j = (await parked()).resumeState as ClaimResume;
    expect(j.revisit.holdReason).toContain('prompt');
    const run = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, j.revisit.invocationId!),
    });
    expect(run!.consumedAt).not.toBeNull();
    expect(run!.supersededAt).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each(['stop', 'retry'] as const)(
    'a %s after applied retains committed evidence and refuses the stale wake',
    async (kind) => {
      await park();
      await release(0);
      await release(1);
      await poll();
      await finish();
      enqueue.mockClear();
      const result = await poll({
        cut: async (stage: string) => {
          if (stage !== 'applied') return;
          if (kind === 'stop')
            await db.transaction((tx) => supersedeLiveRuns(tx, ctx.taskId, { failTask: true }));
          else
            await resetStepAndDownstream(db, ctx.taskId, '06c-dag-execute', 0, 0, false, [], null);
        },
      });
      expect(result.status).toBe('superseded');
      expect((await row()).claimWaitId).toBeNull();
      expect((await parked()).state).toBe('released');
      expect(((await parked()).resumeState as ClaimResume).applied).toBe(true);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
  it('switch-off settles a recorded merge before bypassing its dependencies', async () => {
    await park();
    for (const h of holders)
      await db.insert(schema.taskClaimReleases).values({
        repositoryId: repository,
        holderTaskId: h.taskId,
        claimedAt: h.claimedAt,
        outcome: 'landed',
        landedCommit: 'b'.repeat(40),
        landedBase: 'main',
      });
    await expect(
      poll({
        cut: async (stage: string) => {
          if (stage === 'reservation') throw new Error('CRASH_RESERVED');
        },
      }),
    ).rejects.toThrow('CRASH_RESERVED');
    expect(((await parked()).resumeState as ClaimResume).merge.status).toBe('merged');
    enabled = false;
    expect((await poll()).status).toBe('woken');
    expect(((await parked()).resumeState as ClaimResume).merge.status).toBe('merged');
    expect((await parked()).state).toBe('bypassed');
    expect(merge).toHaveBeenCalledTimes(1);
    const runs = await db
      .select()
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.taskStepId, ctx.taskStepId));
    expect(runs.every((r) => r.consumedAt !== null && r.supersededAt !== null)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('real boot recovers an answered claim merge-guidance continuation interrupted mid-run', async () => {
    await readyToMerge();
    const identity = await row();
    const ask = async () => {
      await db
        .update(schema.taskSteps)
        .set({
          status: 'waiting_form',
          formSchema: {
            title: 'Release sync needs guidance',
            submitAction: 'clarify',
            fields: [{ id: 'guidance', type: 'textarea', label: 'Which side?', required: true }],
          },
        })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      return { status: 'conflicted' as const };
    };
    expect((await poll({ resolveMerge: ask })).status).toBe('parked');
    const task = () => db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) });
    expect((await task())!.status).toBe('waiting_user');
    // An unanswered form must keep waiting_user even inside the next continuation.
    await poll({
      resolveMerge: async () => {
        expect((await task())!.status).toBe('waiting_user');
        expect((await row()).status).toBe('waiting_form');
        return { status: 'conflicted' as const };
      },
    });

    // Mount the actual API route with fixture authentication. Its Hono constructor
    // comes through the runtime import above, keeping API sources outside worker tsc.
    const app = new stepRoutes.constructor();
    app.use(
      '*',
      async (c: { set(key: string, value: string): void }, next: () => Promise<void>) => {
        c.set('userId', owner);
        await next();
      },
    );
    app.route('/', stepRoutes);
    const answered = await app.request(`/${ctx.taskId}/steps/06c-dag-execute/clarify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: 'Keep the resolved version' }),
    });
    expect(answered.status).toBe(200);
    expect((await row()).status).toBe('pending');
    expect((await task())!.status).toBe('waiting_user');

    let statusInside: string | undefined;
    const invocationId = randomUUID();
    await expect(
      poll({
        resolveMerge: async () => {
          statusInside = (await task())!.status;
          await db.insert(schema.cliInvocations).values({
            id: invocationId,
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            cliProviderId: provider,
            mode: 'cli',
            prompt: 'Resume merge with the saved guidance',
            startedAt: new Date(),
          });
          throw new Error('CRASH_GUIDANCE_CONTINUATION');
        },
      }),
    ).rejects.toThrow('CRASH_GUIDANCE_CONTINUATION');
    const before = await row();
    expect(before.status).toBe('waiting_cli');
    const journal = (await parked()).resumeState;
    const resume = vi.fn(async () => {});
    await reconcileOrphanedSteps(db, {
      enqueueAdvance: resume,
      queuedInvocationIds: async () => new Set(),
    });
    expect.soft(statusInside).toBe('running');
    expect(resume).toHaveBeenCalledWith(ctx.taskId, owner, '06c-dag-execute', 0, 1);
    expect(await task()).toMatchObject({ status: 'running', orchestrationEpoch: 1 });
    expect(await row()).toMatchObject({
      status: 'waiting_cli',
      claimWaitId: identity.claimWaitId,
      waitingStartedAt: identity.waitingStartedAt,
      rerunGeneration: identity.rerunGeneration,
      detectOutput: identity.detectOutput,
      output: identity.output,
    });
    expect((await parked()).resumeState).toEqual(journal);
    expect(
      (await db.query.cliInvocations.findFirst({
        where: eq(schema.cliInvocations.id, invocationId),
      }))!.endedAt,
    ).not.toBeNull();
  });
  it.each(['failed', 'cancelled'] as const)(
    'a %s task winning before claim continuation pickup is never marked running',
    async (status) => {
      await readyToMerge();
      await db
        .update(schema.tasks)
        .set({ status: 'waiting_user' })
        .where(eq(schema.tasks.id, ctx.taskId));
      const before = await row();
      expect(
        (
          await poll({
            hold: async () => {
              // Stop/Cancel wins after the initial cancellation read, before the
              // pre-continuation transaction takes its task fence.
              await db.update(schema.tasks).set({ status }).where(eq(schema.tasks.id, ctx.taskId));
              return null;
            },
          })
        ).status,
      ).toBe('superseded');
      expect(
        (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }))!.status,
      ).toBe(status);
      expect(await row()).toEqual(before);
      expect(merge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it.each(['stale-generation', 'crash-after-applied'] as const)(
    'real boot reconciles a claim %s without a dangling marker',
    async (kind) => {
      await park();
      if (kind === 'crash-after-applied') {
        await release(0);
        await release(1);
        await poll();
        await finish();
        await expect(
          poll({
            cut: async (stage: string) => {
              if (stage === 'applied') throw new Error('CRASH_APPLIED');
            },
          }),
        ).rejects.toThrow('CRASH_APPLIED');
        expect((await row()).status).toBe('waiting_cli');
      } else {
        await db
          .update(schema.taskSteps)
          .set({ status: 'running', rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, ctx.taskStepId));
      }
      const p = await parked();
      const before = await row();
      const resume = vi.fn(async () => {});
      await reconcileOrphanedSteps(db, {
        enqueueAdvance: resume,
        queuedInvocationIds: async () => new Set(),
      });
      expect(resume.mock.calls.some((args: unknown[]) => args[0] === ctx.taskId)).toBe(true);
      const after = await row();
      expect(after.rerunGeneration).toBe(before.rerunGeneration);
      if (kind === 'stale-generation') {
        expect(after).toMatchObject({
          status: 'pending',
          claimWaitId: null,
          waitingStartedAt: null,
        });
        expect((await parked()).state).toBe('superseded');
      } else {
        expect(after).toMatchObject({
          claimWaitId: p.id,
          waitingStartedAt: before.waitingStartedAt,
        });
        expect((await parked()).state).toBe('released');
        ctx.epoch = (await db.query.tasks.findFirst({
          where: eq(schema.tasks.id, ctx.taskId),
        }))!.orchestrationEpoch;
        expect((await poll()).status).toBe('woken');
        expect((await row()).claimWaitId).toBeNull();
      }
    },
  );
  it.each(['running', 'waiting_cli'] as const)(
    'real boot supersedes an abandoned %s claim park with its timing reset',
    async (status) => {
      await park();
      // Synthetic legacy/corrupt shape: the normal claim fence keeps this task on
      // its parked step. Exercise both production recovery callers nonetheless.
      await db
        .update(schema.taskSteps)
        .set({ status })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      await db
        .update(schema.tasks)
        .set({ currentStepId: '07-phase-2-implement' })
        .where(eq(schema.tasks.id, ctx.taskId));
      const resume = vi.fn(async () => {});
      await reconcileOrphanedSteps(db, {
        enqueueAdvance: resume,
        queuedInvocationIds: async () => new Set(),
      });
      expect(await row()).toMatchObject({
        status: 'pending',
        claimWaitId: null,
        waitingStartedAt: null,
      });
      expect((await parked()).state).toBe('superseded');
      expect(
        await db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }),
      ).toMatchObject({ currentStepId: '07-phase-2-implement', orchestrationEpoch: 0 });
      expect(resume.mock.calls.some((args: unknown[]) => args[0] === ctx.taskId)).toBe(false);
    },
  );
  it('worker Cancel supersedes a marked park in its real step-sweep transaction', async () => {
    await park();
    const stopAfterSweep = vi
      .spyOn(sandboxFence, 'supersedeTaskRuns')
      .mockRejectedValueOnce(new Error('AFTER_CANCEL_SWEEP'));
    try {
      await expect(
        processTaskJob({
          name: 'cancel-task',
          data: { taskId: ctx.taskId, userId: owner },
          opts: {},
          attemptsMade: 0,
        } as Parameters<typeof processTaskJob>[0]),
      ).rejects.toThrow('AFTER_CANCEL_SWEEP');
      expect((await row()).claimWaitId).toBeNull();
      expect((await row()).status).toBe('failed');
      expect((await parked()).state).toBe('superseded');
    } finally {
      stopAfterSweep.mockRestore();
    }
  });
  async function readyToMerge() {
    await park();
    await release(0);
    await release(1);
    await db
      .update(schema.taskClaimReleases)
      .set({ outcome: 'landed', landedCommit: 'b'.repeat(40), landedBase: 'main' })
      .where(eq(schema.taskClaimReleases.repositoryId, repository));
  }
  const claimHold = async () => {
    const pause = await resolvePause(db, ctx.taskId);
    if (pause) return { message: pauseParkMessage(pause), pollMs: 30_000 };
    const provider = await providerHoldFor(db, queueContext(), dagExecuteStep, 0, 0);
    return provider ? { message: provider.message, pollMs: 30_000 } : null;
  };
  it.each(['task', 'global', 'provider'] as const)(
    'a %s hold prevents claim merge and journal writes, then resumes',
    async (kind) => {
      await readyToMerge();
      const before = await parked();
      const stamp = (await row()).waitingStartedAt;
      if (kind === 'task')
        await db
          .update(schema.tasks)
          .set({ pausedAt: new Date() })
          .where(eq(schema.tasks.id, ctx.taskId));
      if (kind === 'global') globalPaused = true;
      if (kind === 'provider')
        await db
          .update(schema.cliProviders)
          .set({ enabled: false })
          .where(eq(schema.cliProviders.id, provider));
      expect((await poll({ hold: claimHold })).status).toBe('parked');
      expect(merge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await parked()).resumeState).toEqual(before.resumeState);
      expect((await row()).waitingStartedAt).toEqual(stamp);
      await db.update(schema.tasks).set({ pausedAt: null }).where(eq(schema.tasks.id, ctx.taskId));
      globalPaused = false;
      await db
        .update(schema.cliProviders)
        .set({ enabled: true })
        .where(eq(schema.cliProviders.id, provider));
      await poll({ hold: claimHold });
      expect(merge).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['pause', 'provider'] as const)(
    'restores claim park copy after a %s hold lifts without a continuation reason',
    async (kind) => {
      await park();
      const stamp = (await row()).waitingStartedAt;
      expect(
        (
          await poll({
            hold: async () => ({
              message: 'Temporary hold',
              pollMs: 30_000,
              providerId: kind === 'provider' ? provider : undefined,
            }),
          })
        ).status,
      ).toBe('parked');
      expect((await row()).statusMessage).toBe('Temporary hold');
      expect((await row()).providerWaitProviderId).toBe(kind === 'provider' ? provider : null);
      expect((await poll()).status).toBe('parked');
      expect((await row()).statusMessage).toBe(CLAIM_PARK_MESSAGE);
      expect((await row()).providerWaitProviderId).toBeNull();
      expect((await row()).waitingStartedAt).toEqual(stamp);
      expect(merge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it('production advance merges a landed holder into the task worktree, not the repository root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claim-park-git-'));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
        { cwd, encoding: 'utf8' },
      ).trim();
    const worktree = join(dir, '.haive/worktrees/waiter');
    const dispatchSpy = vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
      mode: 'cli',
      providerId: provider,
      invocation: { kind: 'cli', spec: { assignedAgentIds: [], command: 'fixture', args: [] } },
    } as never);
    try {
      git(dir, 'init', '-b', 'main');
      writeFileSync(join(dir, 'shared.txt'), 'base\n');
      git(dir, 'add', 'shared.txt');
      git(dir, 'commit', '-m', 'base');
      mkdirSync(join(dir, '.haive/worktrees'), { recursive: true });
      git(dir, 'worktree', 'add', '-b', 'waiter', worktree);
      writeFileSync(join(dir, 'shared.txt'), 'holder\n');
      git(dir, 'commit', '-am', 'holder landing');
      const landed = git(dir, 'rev-parse', 'HEAD');

      stepRegistry.override(dagExecuteStep);
      await db
        .update(schema.repositories)
        .set({ storagePath: dir })
        .where(eq(schema.repositories.id, repository));
      await db
        .update(schema.tasks)
        .set({
          cliProviderId: provider,
          runListSnapshot: ['06c-dag-execute'],
          worktreeBranch: 'waiter',
          worktreePath: worktree,
        })
        .where(eq(schema.tasks.id, ctx.taskId));
      await db
        .update(schema.taskSteps)
        .set({ output: { baseBranch: 'main', branchName: 'waiter', worktreePath: worktree } })
        .where(
          and(
            eq(schema.taskSteps.taskId, ctx.taskId),
            eq(schema.taskSteps.stepId, '01-worktree-setup'),
          ),
        );
      await park();
      await release(0);
      await release(1);
      await db
        .update(schema.taskClaimReleases)
        .set({ outcome: 'landed', landedCommit: landed, landedBase: 'main' })
        .where(eq(schema.taskClaimReleases.repositoryId, repository));

      await processTaskJob({
        name: 'advance-step',
        data: { taskId: ctx.taskId, userId: owner, stepId: '06c-dag-execute', round: 0, epoch: 0 },
        opts: {},
        attemptsMade: 0,
      } as Parameters<typeof processTaskJob>[0]);

      const journal = (await parked()).resumeState as ClaimResume;
      expect(journal.merge).toEqual({ status: 'merged' });
      expect(git(worktree, 'show', 'HEAD:shared.txt')).toBe('holder');
      expect(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('waiter');
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(landed);
      expect(journal.revisit.invocationId).not.toBeNull();
    } finally {
      dispatchSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each(['task', 'global', 'provider'] as const)(
    'production advance retains the claim poll identity across a %s hold and its unheld successor',
    async (kind) => {
      stepRegistry.override(dagExecuteStep);
      await db
        .update(schema.repositories)
        .set({ storagePath: '/fixture' })
        .where(eq(schema.repositories.id, repository));
      await db
        .update(schema.tasks)
        .set({
          cliProviderId: provider,
          runListSnapshot: ['06c-dag-execute'],
        })
        .where(eq(schema.tasks.id, ctx.taskId));
      await park();
      const before = await parked();
      const stamp = (await row()).waitingStartedAt;
      // Observe the real continuation; missing holder releases keep it before Git
      // or dispatch. Only BullMQ's transport is faked by this file's Queue mock.
      const continuation = vi.spyOn(claimContinuation, 'advanceClaimContinuation');
      const tick = () =>
        processTaskJob({
          name: 'advance-step',
          data: {
            taskId: ctx.taskId,
            userId: owner,
            stepId: '06c-dag-execute',
            round: 0,
            epoch: 0,
          },
          opts: {},
          attemptsMade: 0,
        } as Parameters<typeof processTaskJob>[0]);
      const successor = (delay: number) => {
        expect(handoffs.jobs).toHaveLength(1);
        expect(handoffs.jobs[0]).toMatchObject({
          name: 'advance-step',
          data: {
            taskId: ctx.taskId,
            userId: owner,
            stepId: '06c-dag-execute',
            round: 0,
            epoch: 0,
          },
          options: {
            delay,
            deduplication: { id: `claim-poll-${before.id}-0`, keepLastIfActive: true },
          },
        });
      };
      try {
        if (kind === 'task')
          await db
            .update(schema.tasks)
            .set({ pausedAt: new Date() })
            .where(eq(schema.tasks.id, ctx.taskId));
        if (kind === 'global') globalPaused = true;
        if (kind === 'provider')
          await db
            .update(schema.cliProviders)
            .set({ enabled: false })
            .where(eq(schema.cliProviders.id, provider));
        handoffs.jobs.length = 0;
        await tick();
        expect(continuation).not.toHaveBeenCalled();
        expect((await parked()).resumeState).toEqual(before.resumeState);
        expect((await row()).waitingStartedAt).toEqual(stamp);
        expect((await row()).providerWaitProviderId).toBe(kind === 'provider' ? provider : null);
        successor(30_000);

        await db
          .update(schema.tasks)
          .set({ pausedAt: null })
          .where(eq(schema.tasks.id, ctx.taskId));
        globalPaused = false;
        await db
          .update(schema.cliProviders)
          .set({ enabled: true })
          .where(eq(schema.cliProviders.id, provider));
        handoffs.jobs.length = 0;
        await tick();
        expect(continuation).toHaveBeenCalledTimes(1);
        await expect(continuation.mock.results[0]!.value).resolves.toEqual({
          status: 'waiting_releases',
        });
        expect(await row()).toMatchObject({
          claimWaitId: before.id,
          waitingStartedAt: stamp,
          providerWaitProviderId: null,
          statusMessage: CLAIM_PARK_MESSAGE,
        });
        successor(15_000);
      } finally {
        continuation.mockRestore();
        globalPaused = false;
        await db
          .update(schema.tasks)
          .set({ pausedAt: null })
          .where(eq(schema.tasks.id, ctx.taskId));
        await db
          .update(schema.cliProviders)
          .set({ enabled: true })
          .where(eq(schema.cliProviders.id, provider));
      }
    },
  );
  it.each(['stop', 'epoch'] as const)(
    'a %s before the claim poll starts prevents all continuation work',
    async (kind) => {
      await readyToMerge();
      const before = (await parked()).resumeState;
      await db
        .update(schema.tasks)
        .set(kind === 'stop' ? { status: 'failed' } : { orchestrationEpoch: 1 })
        .where(eq(schema.tasks.id, ctx.taskId));
      expect((await poll()).status).toBe('superseded');
      expect(merge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await parked()).resumeState).toEqual(before);
    },
  );
  it.each(['stop', 'epoch'] as const)(
    'a %s interrupts an in-flight claim continuation before its next merge phase',
    async (kind) => {
      await readyToMerge();
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const entered = Promise.withResolvers<StepContext>();
      const resume = Promise.withResolvers<void>();
      let writes = 0;
      const running = poll({
        resolveMerge: async (_state: ClaimResume, live: StepContext) => {
          entered.resolve(live);
          await resume.promise;
          live.throwIfCancelled();
          writes++;
          return { status: 'merged' as const };
        },
      });
      try {
        const live = await entered.promise;
        await db
          .update(schema.tasks)
          .set(kind === 'stop' ? { status: 'failed' } : { orchestrationEpoch: 1 })
          .where(eq(schema.tasks.id, ctx.taskId));
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.waitFor(() => expect(live.signal.aborted).toBe(true));
        resume.resolve();
        expect((await running).status).toBe('superseded');
        expect(writes).toBe(0);
      } finally {
        resume.resolve();
        await running.catch(() => {});
        vi.useRealTimers();
      }
    },
  );
  it('two polls cannot duplicate a reservation or fold/wake a settled park twice', async () => {
    await park();
    await release(0);
    await release(1);
    await Promise.all([poll(), poll()]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await finish();
    enqueue.mockClear();
    await Promise.all([poll(), poll()]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await row()).claimWaitId).toBeNull();
  });
  it.each([true, false])(
    'the leftover claim poll and Proceed advance execute apply once (poll first=%s)',
    async (pollFirst) => {
      stepRegistry.override(dagExecuteStep);
      stepRegistry.override(phase2ImplementStep);
      await db
        .update(schema.repositories)
        .set({ storagePath: '/fixture' })
        .where(eq(schema.repositories.id, repository));
      await db
        .update(schema.tasks)
        .set({
          cliProviderId: provider,
          runListSnapshot: ['06c-dag-execute', '07-phase-2-implement'],
        })
        .where(eq(schema.tasks.id, ctx.taskId));
      handoffs.jobs.length = 0;
      await handleResult(
        db,
        { ...queueContext(), runListSnapshot: ['06c-dag-execute', '07-phase-2-implement'] },
        '06c-dag-execute',
        { status: 'claim_blocked', row: await row(), units },
      );
      const delayed = handoffs.jobs[0]!;
      const parkedId = (await parked()).id;
      expect(delayed.options).toMatchObject({
        delay: 15000,
        deduplication: { id: `claim-poll-${parkedId}-0` },
      });
      const helper = new URL('../../api/src/lib/task-claim-proceed.ts', import.meta.url).pathname;
      const { proceedClaimPark } = await import(helper);
      const { advance } = await proceedClaimPark(db, ctx.taskId, owner, parkedId);
      expect(advance).not.toBeNull();
      const apiAdvance = { name: 'advance-step', data: advance, options: {} };
      let entered!: () => void, release!: () => void;
      const applying = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const finishApply = new Promise<void>((resolve) => {
        release = resolve;
      });
      const apply = vi.fn(async () => {
        entered();
        await finishApply;
        return { counted: true };
      });
      stepRegistry.override({
        metadata: { ...dagExecuteStep.metadata, requiresCli: false },
        detect: async () => ({}),
        form: () => null,
        apply,
      });
      const job = (payload: typeof apiAdvance | typeof delayed) =>
        ({
          name: payload.name,
          data: payload.data,
          opts: payload.options,
          attemptsMade: 0,
          timestamp: Date.now(),
          moveToDelayed: vi.fn(async () => {}),
        }) as unknown as Parameters<typeof processTaskJob>[0];
      const [first, second] = (pollFirst ? [delayed, apiAdvance] : [apiAdvance, delayed]).map(job);
      const running = processTaskJob(first!);
      try {
        await Promise.race([
          applying,
          running.then(() => {
            throw new Error('Production advance exited before apply');
          }),
        ]);
        await expect(processTaskJob(second!, 'fixture-token')).rejects.toBeInstanceOf(DelayedError);
        expect(second!.moveToDelayed).toHaveBeenCalledOnce();
      } finally {
        release();
      }
      try {
        await running;
        await processTaskJob(second!);
        expect(apply).toHaveBeenCalledOnce();
        expect(await row()).toMatchObject({
          status: 'done',
          claimWaitId: null,
          waitingStartedAt: null,
          output: { counted: true },
        });
        expect((await parked()).state).toBe('proceeded');
        expect(
          await db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }),
        ).toMatchObject({
          status: 'running',
          currentStepId: '07-phase-2-implement',
          orchestrationEpoch: 0,
        });
        const events = await db
          .select()
          .from(schema.taskEvents)
          .where(
            and(
              eq(schema.taskEvents.taskStepId, ctx.taskStepId),
              eq(schema.taskEvents.eventType, 'step.done'),
            ),
          );
        expect(events).toHaveLength(1);
      } finally {
        stepRegistry.override(dagExecuteStep);
      }
    },
  );
  it('Proceed settles the park and a stale poll cannot overwrite it; lost enqueue is redriven', async () => {
    await park();
    const stale = await row();
    const id = stale.claimWaitId!;
    const helper = new URL('../../api/src/lib/task-claim-proceed.ts', import.meta.url).pathname;
    const { proceedClaimPark } = await import(helper);
    expect(await proceedClaimPark(db, ctx.taskId, owner, id)).toMatchObject({
      result: { parkId: id, state: 'proceeded' },
    });
    expect(await pollClaimPark(ctx, stale, params, seams())).toEqual({ status: 'superseded' });
    expect(merge).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    await db
      .update(schema.taskSteps)
      .set({ updatedAt: new Date(Date.now() - 600_000) })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await db
      .update(schema.tasks)
      .set({ updatedAt: new Date(0) })
      .where(eq(schema.tasks.id, ctx.taskId));
    const wake = vi.fn(async () => {});
    await redriveStalledTasks(
      db,
      {
        enqueueAdvance: wake,
        enqueueStart: async () => {},
        failTask: async () => false,
        queuedTaskJobs: async () => ({ starts: new Set(), steps: new Set() }),
        queuedInvocationIds: async () => new Set(),
        stepHeld: () => false,
        redriveRetryDelaysMs: [],
      },
      { staleMs: 120_000 },
    );
    expect(wake).toHaveBeenCalled();
    expect(await row()).toMatchObject({
      status: 'pending',
      claimWaitId: null,
      waitingStartedAt: null,
    });
  });
  it.each([true, false])(
    'the actual release poll and Proceed serialize at the PostgreSQL step barrier (release first=%s)',
    async (releaseFirst) => {
      await park();
      await release(0);
      await release(1);
      const stale = await row(),
        id = stale.claimWaitId!;
      const helper = new URL('../../api/src/lib/task-claim-proceed.ts', import.meta.url).pathname;
      const { proceedClaimPark } = await import(helper);
      let unlock!: () => void,
        entered!: () => void,
        held = false;
      const gate = new Promise<void>((r) => {
        unlock = r;
      });
      const acquired = new Promise<void>((r) => {
        entered = r;
      });
      const gatedDb = new Proxy(db, {
        get(target, key) {
          if (key === 'transaction')
            return (work: Parameters<Database['transaction']>[0]) =>
              target.transaction(async (tx) => {
                const result = await work(tx);
                const p = await tx.query.taskClaimParks.findFirst({
                  where: eq(schema.taskClaimParks.id, id),
                });
                if (!held && p?.state === (releaseFirst ? 'resuming' : 'proceeded')) {
                  held = true;
                  entered();
                  await gate;
                }
                return result;
              });
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const gatedCtx = { ...ctx, db: gatedDb };
      const first = releaseFirst
        ? pollClaimPark(gatedCtx, stale, params, seams())
        : proceedClaimPark(gatedDb, ctx.taskId, owner, id);
      await acquired;
      const second = releaseFirst
        ? proceedClaimPark(db, ctx.taskId, owner, id)
        : pollClaimPark(ctx, stale, params, seams());
      // Attach rejection handling before letting the winning transaction commit.
      const outcomes = Promise.allSettled([first, second]);
      try {
        const deadline = performance.now() + 5000;
        let blocked = false;
        while (performance.now() < deadline) {
          const rows = await db.execute(
            sql`select exists(select 1 from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0) as blocked`,
          );
          if (rows[0]?.blocked) {
            blocked = true;
            break;
          }
        }
        expect(blocked).toBe(true);
      } finally {
        unlock();
      }
      const [winner, loser] = await outcomes;
      expect(winner.status).toBe('fulfilled');
      if (releaseFirst) {
        expect(loser).toMatchObject({
          status: 'rejected',
          reason: { code: 'claim_park_resuming' },
        });
        expect((await row()).claimWaitId).toBe(id);
        expect((await parked()).state).toBe('resuming');
      } else {
        expect(loser).toMatchObject({ status: 'fulfilled', value: { status: 'superseded' } });
        expect((await row()).claimWaitId).toBeNull();
        expect((await parked()).state).toBe('proceeded');
        expect(dispatch).not.toHaveBeenCalled();
        expect(merge).not.toHaveBeenCalled();
      }
    },
  );
  async function partialDag() {
    const plan = (await db.query.taskDagPlans.findFirst({
      where: eq(schema.taskDagPlans.taskId, ctx.taskId),
    }))!;
    await db.insert(schema.taskDagLevels).values([
      { dagPlanId: plan.id, level: 0, issueKeys: ['A', 'B', 'FREE'] },
      { dagPlanId: plan.id, level: 1, issueKeys: ['LATER'] },
      { dagPlanId: plan.id, level: 2, issueKeys: ['DEPENDENT'] },
    ]);
    await db.insert(schema.taskDagIssues).values([
      {
        dagPlanId: plan.id,
        taskId: ctx.taskId,
        issueKey: 'LATER',
        title: 'Later independent',
        level: 1,
      },
      {
        dagPlanId: plan.id,
        taskId: ctx.taskId,
        issueKey: 'DEPENDENT',
        title: 'After supplied work',
        level: 2,
        dependsOn: ['B'],
      },
    ]);
    const select = async () =>
      selectClaimBatch(
        db,
        ctx,
        await row(),
        (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, plan.id) }))!,
        await db
          .select()
          .from(schema.taskDagLevels)
          .where(eq(schema.taskDagLevels.dagPlanId, plan.id))
          .orderBy(schema.taskDagLevels.level),
      );
    const settle = async (selection: Awaited<ReturnType<typeof select>>) => {
      if (selection.kind === 'blocked') throw new Error('Expected runnable batch');
      await db
        .update(schema.taskDagIssues)
        .set({ outcome: 'completed', mergeStatus: 'clean', mergedAt: new Date() })
        .where(inArray(schema.taskDagIssues.id, selection.batch.issueIds));
      return settleClaimBatch(db, ctx, await row(), plan, selection.batch, selection.level);
    };
    return { plan, select, settle };
  }
  it('partial DAG persists free batches, parks, syncs both releases, adjusts/drops and completes logical levels', async () => {
    const h = await partialDag();
    const first = await h.select();
    expect(first.kind).toBe('batch');
    if (first.kind === 'blocked') throw new Error('batch');
    const free = await db.query.taskDagIssues.findFirst({
      where: and(
        eq(schema.taskDagIssues.dagPlanId, h.plan.id),
        eq(schema.taskDagIssues.issueKey, 'FREE'),
      ),
    });
    expect(first.batch.issueIds).toEqual([free!.id]);
    expect(await hasCliWork(db, ctx.taskStepId, 0, '06c-dag-execute')).toBe(true);
    expect(await h.select()).toEqual(first); // pre-dispatch restart retains exact batch
    expect(await h.settle(first)).toBe(false);
    const later = await h.select();
    expect(later.kind).toBe('batch');
    if (later.kind === 'blocked') throw new Error('batch');
    expect(later.level.level).toBe(1);
    expect(await h.settle(later)).toBe(true);
    const blocked = await h.select();
    expect(blocked.kind).toBe('blocked');
    if (blocked.kind !== 'blocked') throw new Error('park');
    expect(blocked.units.map((u) => u.key)).toEqual(['A', 'B']);
    expect(await parkForClaims(ctx, await row(), blocked.units)).toMatchObject({
      status: 'parked',
    });
    for (let i = 0; i < holders.length; i++)
      await db.insert(schema.taskClaimReleases).values({
        repositoryId: repository,
        holderTaskId: holders[i]!.taskId,
        claimedAt: holders[i]!.claimedAt,
        outcome: 'landed',
        landedCommit: 'a'.repeat(40),
        landedBase: 'main',
      });
    expect(await poll()).toMatchObject({ status: 'parked' });
    const journal = (await parked()).resumeState as ClaimResume;
    await db
      .update(schema.cliInvocations)
      .set({
        startedAt: new Date(),
        endedAt: new Date(),
        exitCode: 0,
        rawOutput: JSON.stringify({
          decisions: [
            {
              unitKey: 'A',
              action: 'adjust',
              description: 'Use supplied interface',
              estimatedFiles: ['adjusted.ts'],
            },
            {
              unitKey: 'B',
              action: 'drop',
              reason: 'Already supplied',
              disposition: 'supplied_by_holder',
            },
          ],
        }),
      })
      .where(eq(schema.cliInvocations.id, journal.revisit.invocationId!));
    expect(await poll()).toMatchObject({ status: 'woken' });
    // Ordinary pickup opens the reoffered step before the next executor pass.
    await db
      .update(schema.taskSteps)
      .set({ status: 'running' })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    const adjusted = await h.select();
    expect(adjusted.kind).toBe('batch');
    if (adjusted.kind === 'blocked') throw new Error('batch');
    expect(adjusted.level.level).toBe(0);
    const a = await db.query.taskDagIssues.findFirst({
      where: and(
        eq(schema.taskDagIssues.dagPlanId, h.plan.id),
        eq(schema.taskDagIssues.issueKey, 'A'),
      ),
    });
    expect(a).toMatchObject({
      description: 'Use supplied interface',
      estimatedFiles: ['adjusted.ts'],
    });
    expect(await h.settle(adjusted)).toBe(true);
    const dependent = await h.select();
    expect(dependent.kind).toBe('batch');
    if (dependent.kind === 'blocked') throw new Error('batch');
    expect(dependent.level.level).toBe(2);
    expect(await h.settle(dependent)).toBe(true);
    const levels = await db
      .select()
      .from(schema.taskDagLevels)
      .where(eq(schema.taskDagLevels.dagPlanId, h.plan.id));
    expect(levels.every((l) => l.checkpointedAt !== null)).toBe(true);
    const output = await dagExecuteStep.apply(ctx, {
      detected: { mode: 'dag', issueCount: 5, levelCount: 3 },
      formValues: {},
      llmOutput: null,
      iteration: 0,
      previousIterations: [],
    });
    expect(output.dropped).toEqual([
      expect.objectContaining({
        issueKey: 'B',
        disposition: 'supplied_by_holder',
        evidence: expect.any(Object),
      }),
    ]);
    expect(output.degradedNote).toBeUndefined();
  });
  /** Points the task at a real, clean checkout, runs `body`, and removes it. */
  async function inCleanTree(body: (tree: string) => Promise<void>) {
    const tree = mkdtempSync(join(tmpdir(), 'claim-park-tree-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          cwd: tree,
          stdio: 'pipe',
        });
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      await db
        .update(schema.taskSteps)
        .set({ output: { baseBranch: 'main', worktreePath: tree } })
        .where(
          and(
            eq(schema.taskSteps.taskId, ctx.taskId),
            eq(schema.taskSteps.stepId, '01-worktree-setup'),
          ),
        );
      await body(tree);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  }
  /** The real DAG executor over a three-level plan, with agents and Git stubbed. */
  async function dagWorld() {
    const h = await partialDag();
    stepRegistry.override(dagExecuteStep);
    // Git is stubbed, but the executor binds each issue directory before git runs,
    // through descriptor-based IO that needs a real repository directory.
    const repo = mkdtempSync(join(tmpdir(), 'claim-park-dag-'));
    Object.assign(ctx, { repoPath: repo });
    await db
      .update(schema.taskDagIssues)
      .set({ outcome: 'pending' })
      .where(
        and(
          eq(schema.taskDagIssues.dagPlanId, h.plan.id),
          eq(schema.taskDagIssues.issueKey, 'FREE'),
        ),
      );
    await db
      .update(schema.taskSteps)
      .set({ output: { baseBranch: 'main', worktreePath: '/fixture', branchName: 'feature' } })
      .where(
        and(
          eq(schema.taskSteps.taskId, ctx.taskId),
          eq(schema.taskSteps.stepId, '01-worktree-setup'),
        ),
      );
    // No agent, Git or Docker: the executor, its SQL, the queue park and the continuation are real.
    const spies = [
      vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
        mode: 'cli',
        providerId: provider,
        invocation: { kind: 'cli', spec: {} },
      } as never),
      vi.spyOn(gitExec, 'gitRun').mockImplementation(async (cwd, args) => ({
        code: args.includes('diff-tree') ? 1 : 0,
        // Issue directories now exist on disk, so dispatch checks each one's branch
        // instead of preparing it again.
        stdout: args.includes('symbolic-ref')
          ? cwd.startsWith(join(repo, '.haive', 'worktrees'))
            ? `refs/heads/${basename(cwd)}\n`
            : ''
          : args.includes('rev-parse')
            ? 'a'.repeat(40)
            : args.includes('rev-list')
              ? `${'b'.repeat(40)} ${'c'.repeat(40)} ${'a'.repeat(40)}\n`
              : args.includes('show')
                ? `${String(args.at(-1)).split('--').at(-1)}: done`
                : '',
        stderr: '',
      })),
      vi.spyOn(leftOpenMerge, 'peekOpenMerge').mockResolvedValue(null),
      vi.spyOn(branchRevert, 'putBackProjections').mockResolvedValue([]),
      vi.spyOn(dependencyPolicy, 'assertDependencyCommitSafe').mockResolvedValue(),
      vi.spyOn(gitlinks, 'unregisteredGitlinks').mockResolvedValue([]),
      vi.spyOn(sandboxKill, 'killCliSandboxesForTask').mockResolvedValue(undefined as never),
      vi
        .spyOn(worktreePermissions, 'ensureSandboxWritableTree')
        .mockResolvedValue(undefined as never),
    ];
    const opened = vi.spyOn(gitMerge, 'openMerge').mockResolvedValue({ kind: 'merged' } as never);
    const issues = () =>
      db.select().from(schema.taskDagIssues).where(eq(schema.taskDagIssues.dagPlanId, h.plan.id));
    const drive = async () => {
      for (let pass = 0; pass < 12; pass++) {
        const result = await dagExecutor.resolveDagPhase(
          db,
          dagExecuteStep,
          await row(),
          ctx,
          params,
          true,
        );
        if (result.resolved || result.result.status !== 'waiting_cli') return result;
        const open = await db
          .select()
          .from(schema.cliInvocations)
          .where(
            and(
              eq(schema.cliInvocations.taskStepId, ctx.taskStepId),
              isNull(schema.cliInvocations.endedAt),
            ),
          );
        const members = await issues();
        for (const invocation of open) {
          const member = members.find((issue) => issue.cliInvocationId === invocation.id)!;
          await db
            .update(schema.cliInvocations)
            .set({
              startedAt: new Date(),
              endedAt: new Date(),
              exitCode: 0,
              parsedOutput: {
                issue_id: member.issueKey,
                outcome: 'completed',
                files_modified: [`${member.issueKey}.ts`],
                debt_items: [],
                concerns: '',
              },
            })
            .where(eq(schema.cliInvocations.id, invocation.id));
        }
      }
      throw new Error('DAG did not reach a barrier');
    };
    const restore = () => {
      for (const spy of [...spies, opened]) spy.mockRestore();
      rmSync(repo, { recursive: true, force: true });
    };
    return { h, opened, issues, drive, restore };
  }
  it('drives resolveDagPhase through the claim park, both releases and the resume to completion', async () => {
    const { h, opened, issues, drive, restore } = await dagWorld();
    try {
      const pending = drive();
      await expect(pending).resolves.toBeDefined();
      const blocked = await pending;
      expect(blocked).toMatchObject({
        resolved: false,
        result: { status: 'claim_blocked', units: [{ key: 'A' }, { key: 'B' }] },
      });
      if (blocked.resolved) throw new Error('park');
      for (const issue of await issues())
        if (['A', 'B', 'DEPENDENT'].includes(issue.issueKey))
          expect(issue).toMatchObject({
            outcome: 'pending',
            worktreePath: null,
            cliInvocationId: null,
          });
      expect(dispatch).toHaveBeenCalledTimes(2);
      await handleResult(db, queueContext(), '06c-dag-execute', blocked.result);
      expect((await row()).claimWaitId).toBe((await parked()).id);
      await release(0);
      await release(1);
      expect(await poll()).toMatchObject({ status: 'parked' });
      await finish();
      expect(await poll()).toMatchObject({ status: 'woken' });
      // Ordinary pickup opens the reoffered step before the next executor pass.
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect(await drive()).toMatchObject({ resolved: true });
      expect(
        (await issues()).map((i) => `${i.issueKey}:${i.outcome}:${i.mergeStatus}`).sort(),
      ).toEqual(['A', 'B', 'DEPENDENT', 'FREE', 'LATER'].map((key) => `${key}:completed:clean`));
      const levels = await db
        .select()
        .from(schema.taskDagLevels)
        .where(eq(schema.taskDagLevels.dagPlanId, h.plan.id));
      expect(levels.every((level) => level.checkpointedAt !== null)).toBe(true);
      // Five coders and the one revisit; every issue merged once.
      expect(dispatch).toHaveBeenCalledTimes(6);
      expect(new Set(opened.mock.calls.map((call) => call[1])).size).toBe(5);
      expect(opened).toHaveBeenCalledTimes(5);
    } finally {
      restore();
    }
  });
  it('accepts a DAG waiter: free levels, park, restart, one landed and one kept holder, supplied drop, completion', async () => {
    // Holder 0 holds only A and holder 1 only B.
    for (const [i, key] of [
      [0, 'B'],
      [1, 'A'],
    ] as const)
      await db
        .delete(schema.taskClaimDependencies)
        .where(
          and(
            eq(schema.taskClaimDependencies.holderTaskId, holders[i]!.taskId),
            eq(schema.taskClaimDependencies.unitKey, key),
          ),
        );
    const { h, opened, issues, drive, restore } = await dagWorld();
    const byKey = async () => new Map((await issues()).map((i) => [i.issueKey, i]));
    try {
      const pending = drive();
      await expect(pending).resolves.toBeDefined();
      const blocked = await pending;
      if (blocked.resolved) throw new Error('park');
      expect(blocked.result.status).toBe('claim_blocked');
      expect((await byKey()).get('FREE')).toMatchObject({ mergeStatus: 'clean' });
      expect((await byKey()).get('LATER')).toMatchObject({ mergeStatus: 'clean' });
      await handleResult(db, queueContext(), '06c-dag-execute', blocked.result);
      await restartMidPark('06c-dag-execute');

      await endHolder(0, 'landed');
      expect(await poll()).toMatchObject({ status: 'parked' });
      expect(merge).not.toHaveBeenCalled();
      await endHolder(1, 'keep');
      expect(await poll()).toMatchObject({ status: 'parked' });
      expect(merge).toHaveBeenCalledTimes(1);
      const journal = (await parked()).resumeState as ClaimResume;
      await db
        .update(schema.cliInvocations)
        .set({
          startedAt: new Date(),
          endedAt: new Date(),
          exitCode: 0,
          rawOutput: JSON.stringify({
            decisions: [
              {
                unitKey: 'A',
                action: 'drop',
                reason: 'Holder built it',
                disposition: 'supplied_by_holder',
              },
              { unitKey: 'B', action: 'keep' },
            ],
          }),
        })
        .where(eq(schema.cliInvocations.id, journal.revisit.invocationId!));
      expect(await poll()).toMatchObject({ status: 'woken' });
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect(await drive()).toMatchObject({ resolved: true });

      const done = await byKey();
      expect(done.get('A')).toMatchObject({
        resolution: 'supplied_by_holder',
        cliInvocationId: null,
        worktreePath: null,
      });
      for (const key of ['B', 'FREE', 'LATER', 'DEPENDENT'])
        expect(done.get(key)).toMatchObject({ outcome: 'completed', mergeStatus: 'clean' });
      expect(opened).toHaveBeenCalledTimes(4);
      expect(merge).toHaveBeenCalledTimes(1);
      const levels = await db
        .select()
        .from(schema.taskDagLevels)
        .where(eq(schema.taskDagLevels.dagPlanId, h.plan.id));
      expect(levels.every((level) => level.checkpointedAt !== null)).toBe(true);
      const output = await dagExecuteStep.apply(ctx, {
        detected: { mode: 'dag', issueCount: 5, levelCount: 3 },
        formValues: {},
        llmOutput: null,
        iteration: 0,
        previousIterations: [],
      });
      expect(output.dropped).toEqual([
        expect.objectContaining({ issueKey: 'A', disposition: 'supplied_by_holder' }),
      ]);
      // One supplied issue of five still leaves a change of its own to review; all of them, none.
      expect(await phase4ValidateStep.shouldRun!(ctx)).toBe(true);
      await db
        .update(schema.taskDagIssues)
        .set({ resolution: 'supplied_by_holder', filesModified: [] })
        .where(eq(schema.taskDagIssues.dagPlanId, h.plan.id));
      await inCleanTree(async () => {
        // The tree is real, so the fork point, read through gitRun, must be read for real too.
        vi.mocked(gitExec.gitRun).mockRestore();
        expect(await phase4ValidateStep.shouldRun!(ctx)).toBe(false);
      });
    } finally {
      restore();
    }
  });
  it('accepts Proceed anyway on a DAG waiter: released at once with no release rows', async () => {
    const { issues, drive, restore } = await dagWorld();
    try {
      const pending = drive();
      await expect(pending).resolves.toBeDefined();
      const blocked = await pending;
      if (blocked.resolved) throw new Error('park');
      await handleResult(db, queueContext(), '06c-dag-execute', blocked.result);
      const helper = new URL('../../api/src/lib/task-claim-proceed.ts', import.meta.url).pathname;
      const { proceedClaimPark } = await import(helper);
      await proceedClaimPark(db, ctx.taskId, owner, (await parked()).id);
      expect((await parked()).state).toBe('proceeded');
      expect(await row()).toMatchObject({ claimWaitId: null, waitingStartedAt: null });
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect(await drive()).toMatchObject({ resolved: true });
      expect((await issues()).map((i) => `${i.issueKey}:${i.outcome}`).sort()).toEqual(
        ['A', 'B', 'DEPENDENT', 'FREE', 'LATER'].map((key) => `${key}:completed`),
      );
      expect(merge).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(schema.taskClaimReleases)
          .where(eq(schema.taskClaimReleases.repositoryId, repository)),
      ).toEqual([]);
    } finally {
      restore();
    }
  });
  it('batch publication rolls back on Stop, epoch/generation loss and required checkpoint failure', async () => {
    const h = await partialDag();
    const active = await h.select();
    if (active.kind === 'blocked') throw new Error('batch');
    const original = (await db.query.taskDagPlans.findFirst({
      where: eq(schema.taskDagPlans.id, h.plan.id),
    }))!.executionBatch;
    for (const patch of [{ status: 'failed' as const }, { rerunGeneration: 1 }]) {
      await db.update(schema.taskSteps).set(patch).where(eq(schema.taskSteps.id, ctx.taskStepId));
      await expect(
        publishClaimBatch(db, ctx, { ...(await row()), rerunGeneration: 0 }, h.plan, {
          ...active.batch,
          issueIds: [],
        }),
      ).rejects.toThrow();
      expect(
        (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, h.plan.id) }))!
          .executionBatch,
      ).toEqual(original);
      await db
        .update(schema.taskSteps)
        .set({ status: 'running', rerunGeneration: 0 })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
    }
    for (const moved of [{ epoch: 1 }, { round: 1 }, { userId: randomUUID() }]) {
      await expect(
        publishClaimBatch(db, { ...ctx, ...moved }, await row(), h.plan, {
          ...active.batch,
          issueIds: [],
        }),
      ).rejects.toThrow();
    }
    await expect(
      publishClaimBatch(
        db,
        ctx,
        await row(),
        h.plan,
        { ...active.batch, issueIds: [] },
        async (tx) => {
          await tx
            .update(schema.taskDagLevels)
            .set({ checkpointedAt: new Date() })
            .where(eq(schema.taskDagLevels.id, active.level.id));
          throw new Error('CHECKPOINT_FAILURE');
        },
      ),
    ).rejects.toThrow('CHECKPOINT_FAILURE');
    expect(
      (await db.query.taskDagLevels.findFirst({
        where: eq(schema.taskDagLevels.id, active.level.id),
      }))!.checkpointedAt,
    ).toBeNull();
    expect(
      (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, h.plan.id) }))!
        .executionBatch,
    ).toEqual(original);
  });
  it.each(['worker', 'api'])(
    '%s Retry resets the active later batch while an earlier level remains deferred',
    async (side) => {
      const h = await partialDag();
      await h.settle(await h.select());
      const later = await h.select();
      if (later.kind === 'blocked') throw new Error('batch');
      await db
        .update(schema.taskDagIssues)
        .set({ outcome: 'failed_unrecoverable', resolution: 'failed_unrecoverable' })
        .where(eq(schema.taskDagIssues.id, later.batch.issueIds[0]!));
      if (side === 'worker') {
        const reset = await resetStepAndDownstream(
          db,
          ctx.taskId,
          '06c-dag-execute',
          0,
          0,
          false,
          [],
          null,
        );
        if (!reset || reset === 'superseded') throw new Error('Retry refused');
        ctx = { ...ctx, epoch: reset.newEpoch, rerunGeneration: 1 };
      } else {
        const current = await row();
        await db.transaction((tx) =>
          resetRowsForRerun(tx, ctx.taskId, [current], new Date(), {
            executionContract: null,
            partialClaims: true,
          }),
        );
        ctx = { ...ctx, rerunGeneration: 1 };
      }
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect(await h.select()).toMatchObject({
        kind: later.kind,
        batch: later.batch,
        level: { id: later.level.id },
      });
      const reset = (await db.query.taskDagIssues.findFirst({
        where: eq(schema.taskDagIssues.id, later.batch.issueIds[0]!),
      }))!;
      expect(reset.outcome).toBe('pending');
      expect(reset.advisorInvocations).toBe(0);
    },
  );

  it('a Stop holding the step beats a waiting batch publisher without deadlock or journal loss', async () => {
    const h = await partialDag();
    const active = await h.select();
    if (active.kind === 'blocked') throw new Error('batch');
    const snapshot = await row();
    const acquired = Promise.withResolvers<void>(),
      releaseStop = Promise.withResolvers<void>();
    const stop = db.transaction(async (tx) => {
      await tx
        .update(schema.taskSteps)
        .set({ status: 'failed' })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      acquired.resolve();
      await releaseStop.promise;
      await tx
        .update(schema.tasks)
        .set({ status: 'failed' })
        .where(eq(schema.tasks.id, ctx.taskId));
    });
    await acquired.promise;
    const publication = publishClaimBatch(db, ctx, snapshot, h.plan, {
      ...active.batch,
      issueIds: [],
    });
    const refused = expect(publication).rejects.toThrow();
    try {
      await pollLockBarrier(
        async () => {
          const rows = await db.execute(
            sql`select count(*)::int as n from pg_locks where relation='task_steps'::regclass and not granted`,
          );
          // PostgreSQL may wait on the owning transaction id rather than a tuple.
          const transactions = await db.execute(
            sql`select count(*)::int as n from pg_locks where locktype='transactionid' and not granted and database is null`,
          );
          return Number(rows[0]!.n) + Number(transactions[0]!.n) > 0;
        },
        { timeoutMs: 1000 },
      );
    } finally {
      releaseStop.resolve();
      await stop;
    }
    await refused;
    expect(
      (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, h.plan.id) }))!
        .executionBatch,
    ).toEqual(active.batch);
  });
  it('D5 a held-row late reset cannot invert the batch publisher lock order', async () => {
    const h = await partialDag();
    const active = await h.select();
    if (active.kind === 'blocked') throw new Error('batch');
    await db
      .update(schema.taskDagIssues)
      .set({ outcome: 'failed_unrecoverable', resolution: 'failed_unrecoverable' })
      .where(eq(schema.taskDagIssues.id, active.batch.issueIds[0]!));
    const snapshot = await row();
    const held = Promise.withResolvers<void>(),
      finishReset = Promise.withResolvers<void>();
    const reset = db.transaction(async (tx) => {
      await lockStepRows(tx, eq(schema.taskSteps.taskId, ctx.taskId));
      await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, ctx.taskId))
        .for('no key update');
      held.resolve();
      await finishReset.promise;
      await resetRowsForRerun(tx, ctx.taskId, [snapshot], new Date(), {
        rowsHeld: true,
        partialClaims: true,
        executionContract: null,
      });
    });
    await held.promise;
    const publication = publishClaimBatch(db, ctx, snapshot, h.plan, {
      ...active.batch,
      issueIds: [],
    });
    const outcomes = Promise.allSettled([reset, publication]);
    try {
      await pollLockBarrier(
        async () => {
          const waiting = await db.execute(
            sql`select count(*)::int as n from pg_locks where locktype='transactionid' and not granted`,
          );
          return Number(waiting[0]!.n) > 0;
        },
        { timeoutMs: 1000 },
      );
    } finally {
      finishReset.resolve();
    }
    const [resetResult, published] = await outcomes;
    expect(resetResult.status).toBe('fulfilled');
    expect(published).toMatchObject({
      status: 'rejected',
      reason: { name: 'StepSupersededError' },
    });
    expect(
      (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, h.plan.id) }))!
        .executionBatch,
    ).toEqual(active.batch);
    expect(
      (await db.query.taskDagIssues.findFirst({
        where: eq(schema.taskDagIssues.id, active.batch.issueIds[0]!),
      }))!.outcome,
    ).toBe('pending');
  });
  it('a held-row late reset cannot deadlock with a settling batch', async () => {
    const h = await partialDag();
    const active = await h.select();
    if (active.kind === 'blocked') throw new Error('batch');
    await db
      .update(schema.taskDagIssues)
      .set({ outcome: 'failed_unrecoverable', resolution: 'failed_unrecoverable' })
      .where(eq(schema.taskDagIssues.id, active.batch.issueIds[0]!));
    const snapshot = await row();
    const held = Promise.withResolvers<void>(),
      finishReset = Promise.withResolvers<void>();
    const reset = db.transaction(async (tx) => {
      await lockStepRows(tx, eq(schema.taskSteps.taskId, ctx.taskId));
      await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, ctx.taskId))
        .for('no key update');
      held.resolve();
      await finishReset.promise;
      await resetRowsForRerun(tx, ctx.taskId, [snapshot], new Date(), {
        rowsHeld: true,
        partialClaims: true,
        executionContract: null,
      });
    });
    await held.promise;
    const settlement = settleClaimBatch(db, ctx, snapshot, h.plan, active.batch, active.level);
    const outcomes = Promise.allSettled([reset, settlement]);
    try {
      await pollLockBarrier(
        async () => {
          const waiting = await db.execute(
            sql`select count(*)::int as n from pg_locks where locktype='transactionid' and not granted`,
          );
          return Number(waiting[0]!.n) > 0;
        },
        { timeoutMs: 1000 },
      );
    } finally {
      finishReset.resolve();
    }
    const [resetResult, settled] = await outcomes;
    expect(resetResult.status).toBe('fulfilled');
    expect(settled).toMatchObject({
      status: 'rejected',
      reason: { name: 'StepSupersededError' },
    });
    expect(
      (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, h.plan.id) }))!
        .executionBatch,
    ).toEqual(active.batch);
    expect(
      (await db.query.taskDagIssues.findFirst({
        where: eq(schema.taskDagIssues.id, active.batch.issueIds[0]!),
      }))!.outcome,
    ).toBe('pending');
  });
  it('Retry reopens a settled failure in a logical level that still waits on claims', async () => {
    const h = await partialDag();
    const first = await h.select();
    if (first.kind === 'blocked') throw new Error('batch');
    await h.settle(first);
    const id = first.batch.issueIds[0]!;
    await db
      .update(schema.taskDagIssues)
      .set({ outcome: 'failed_unrecoverable', resolution: 'failed_unrecoverable' })
      .where(eq(schema.taskDagIssues.id, id));
    expect(await db.transaction((tx) => resetDagCurrentLevelForRetry(tx, ctx.taskId, true))).toBe(
      1,
    );
    const replay = await h.select();
    expect(replay.kind).toBe('batch');
    if (replay.kind === 'blocked') throw new Error('batch');
    expect(replay.batch.issueIds).toEqual([id]);
  });

  it.each([
    { parking: false, admission: 'verified', partial: false },
    { parking: true, admission: 'verified', partial: true },
    { parking: true, admission: 'missing', partial: false },
    { parking: true, admission: 'unverified', partial: false },
  ])(
    'D1 06c runner chooses partial=$partial for parking=$parking admission=$admission',
    async ({ parking, admission, partial }) => {
      enabled = parking;
      if (admission !== 'verified') {
        const source = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, planner),
        }))!;
        const output = source.output as Record<string, any>;
        if (admission === 'missing') delete output.claimAdmission;
        else output.claimAdmission.state = 'unverified';
        await db.update(schema.taskSteps).set({ output }).where(eq(schema.taskSteps.id, planner));
      }
      await db
        .insert(schema.taskClaims)
        .values({ taskId: ctx.taskId, repositoryId: repository, expectedFiles: ['a.ts', 'b.ts'] });
      const r = await row();
      const executor = vi
        .spyOn(dagExecutor, 'resolveDagPhase')
        .mockResolvedValue({ resolved: false, result: { status: 'waiting_cli', row: r } });
      try {
        expect(
          await advanceStep({
            ...params,
            db,
            repoPath: ctx.repoPath,
            workspacePath: ctx.workspacePath,
            epoch: 0,
            moduleDeactivation: null,
            stepDef: dagExecuteStep,
          }),
        ).toMatchObject({ status: 'waiting_cli' });
        expect(executor).toHaveBeenCalledOnce();
        expect(executor.mock.calls[0]![5]).toBe(partial);
      } finally {
        executor.mockRestore();
      }
    },
  );
  it.each([false, true])(
    'D3 config outage with journal=%s chooses the compatible executor or defers',
    async (journalled) => {
      if (journalled) await (await partialDag()).select();
      const current = await row();
      const executor = vi.spyOn(dagExecutor, 'resolveDagPhase').mockResolvedValue({
        resolved: false,
        result: { status: 'waiting_cli', row: current },
      });
      const read = vi.mocked(configService.getBoolean);
      const original = read.getMockImplementation()!;
      read.mockImplementation(async (key, fallback) => {
        if (key === CONFIG_KEYS.CROSS_TASK_PARK_ENABLED) throw new ConfigUnavailableError('get');
        return original(key, fallback);
      });
      try {
        expect(
          await advanceStep({
            ...params,
            db,
            epoch: 0,
            moduleDeactivation: null,
            stepDef: dagExecuteStep,
          }),
        ).toMatchObject(
          journalled ? { status: 'deferred', delayMs: 15_000 } : { status: 'waiting_cli' },
        );
        if (journalled) expect(executor).not.toHaveBeenCalled();
        else {
          expect(executor).toHaveBeenCalledOnce();
          expect(executor.mock.calls[0]![5]).toBe(false);
        }
      } finally {
        executor.mockRestore();
        read.mockImplementation(original);
      }
    },
  );

  describe('single-agent plan before 07', () => {
    const STEP = '07-phase-2-implement';
    const SPEC = 'SINGLE-SPEC add the export button';
    let cli: typeof schema.cliProviders.$inferSelect;
    let round = 0;

    beforeEach(async () => {
      round = 0;
      cli = (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider),
      }))!;
      stepRegistry.override(phase2ImplementStep);
      await db
        .update(schema.tasks)
        .set({
          currentStepId: STEP,
          cliProviderId: provider,
          description: SPEC,
          autoContinue: false,
        })
        .where(eq(schema.tasks.id, ctx.taskId));
      await db
        .update(schema.taskSteps)
        .set({
          output: {
            mode: 'single',
            claimAdmission: {
              version: 1,
              planningGeneration: generation,
              sourceGeneration: 0,
              state: 'verified',
              claimWritten: true,
              units: [{ kind: 'single', key: 'spec', files: ['a.ts'], incomplete: false }],
            },
          },
        })
        .where(eq(schema.taskSteps.id, planner));
      await db
        .update(schema.taskSteps)
        .set({
          stepId: STEP,
          stepIndex: 7,
          title: 'implement',
          status: 'pending',
          startedAt: null,
          detectOutput: null,
          output: null,
        })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      await db
        .update(schema.taskSteps)
        .set({ output: { baseBranch: 'main', sandboxWorktreePath: '/workspace' } })
        .where(
          and(
            eq(schema.taskSteps.taskId, ctx.taskId),
            eq(schema.taskSteps.stepId, '01-worktree-setup'),
          ),
        );
      await db
        .insert(schema.taskClaims)
        .values({ taskId: ctx.taskId, repositoryId: repository, expectedFiles: ['a.ts'] });
      await db
        .delete(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      await db.insert(schema.taskClaimDependencies).values(
        holders.map((h) => ({
          waiterTaskId: ctx.taskId,
          planningGeneration: generation,
          unitKind: 'single' as const,
          unitKey: 'spec',
          repositoryId: repository,
          holderTaskId: h.taskId,
          holderClaimedAt: h.claimedAt,
          overlapFiles: ['a.ts'],
        })),
      );
      params = { ...params, stepDef: phase2ImplementStep };
      handoffs.jobs.length = 0;
    });

    const advance = (formValues?: Record<string, unknown>) =>
      advanceStep({
        ...params,
        db,
        epoch: ctx.epoch!,
        round,
        providers: [cli],
        moduleDeactivation: null,
        stepDef: phase2ImplementStep,
        formValues,
      });
    const submit = async () => {
      expect((await advance()).status).toBe('waiting_form');
      return advance({ instructions: '' });
    };
    const runs = () =>
      db
        .select()
        .from(schema.cliInvocations)
        .where(eq(schema.cliInvocations.taskStepId, ctx.taskStepId))
        .orderBy(schema.cliInvocations.createdAt);
    const handle = async (result: Awaited<ReturnType<typeof advance>>) =>
      handleResult(
        db,
        { ...queueContext(), currentStepId: STEP, runListSnapshot: [STEP] },
        STEP,
        result,
      );
    const parkSingle = async () => {
      const result = await submit();
      expect(result).toMatchObject({
        status: 'claim_blocked',
        units: [{ kind: 'single', key: 'spec', estimatedFiles: ['a.ts'] }],
      });
      expect(await runs()).toHaveLength(0);
      await handle(result);
      expect((await row()).claimWaitId).toBe((await parked()).id);
      return result;
    };
    const settle = async (decision: Record<string, unknown>, landed = false) => {
      for (let i = 0; i < 2; i++) await release(i);
      if (landed)
        await db
          .update(schema.taskClaimReleases)
          .set({ outcome: 'landed', landedCommit: 'b'.repeat(40), landedBase: 'main' })
          .where(eq(schema.taskClaimReleases.repositoryId, repository));
      expect(await poll()).toMatchObject({ status: 'parked' });
      const journal = (await parked()).resumeState as ClaimResume;
      await db
        .update(schema.cliInvocations)
        .set({
          startedAt: new Date(),
          endedAt: new Date(),
          exitCode: 0,
          rawOutput: JSON.stringify({ decisions: [{ unitKey: 'spec', ...decision }] }),
        })
        .where(eq(schema.cliInvocations.id, journal.revisit.invocationId!));
      expect(await poll()).toMatchObject({ status: 'woken' });
      dispatch.mockClear();
    };
    const lastPrompt = async () => (await runs()).at(-1)!.prompt!;
    const ADJUSTED = 'Adjusted scope after waiting for another task';

    it('C1 parks before any implementation run', async () => {
      await parkSingle();
      expect((await row()).status).toBe('pending');
      expect((await parked()).state).toBe('waiting');
      expect(dispatch).not.toHaveBeenCalled();
    });
    it('C2 a kept unit dispatches exactly one unadjusted run', async () => {
      await parkSingle();
      await settle({ action: 'keep' });
      expect((await advance()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await lastPrompt()).not.toContain(ADJUSTED);
    });
    it('C3 an adjusted unit reaches the prompt as fenced data', async () => {
      await parkSingle();
      await settle({
        action: 'adjust',
        description: 'ONLY-THE-REMAINING-WIRING',
        estimatedFiles: ['wiring.ts'],
      });
      expect((await advance()).status).toBe('waiting_cli');
      const prompt = await lastPrompt();
      const block = prompt.slice(prompt.indexOf(ADJUSTED));
      expect(prompt).toContain(ADJUSTED);
      // One fenced block holds both: nothing may close it between the markers and the text.
      const inside = '(?:(?!END UNTRUSTED)[\\s\\S])*';
      expect(block).toMatch(
        new RegExp(
          `BEGIN UNTRUSTED AGENT TEXT${inside}ONLY-THE-REMAINING-WIRING${inside}wiring\\.ts${inside}END UNTRUSTED AGENT TEXT`,
        ),
      );
    });
    it('K2 an adjusted spec held by an earlier claim parks the next pass', async () => {
      const claimant = randomUUID();
      await db.insert(schema.tasks).values({
        id: claimant,
        userId: owner,
        repositoryId: repository,
        type: 'workflow',
        title: 'other holder',
        status: 'running',
      });
      await db.insert(schema.taskClaims).values({
        taskId: claimant,
        repositoryId: repository,
        expectedFiles: ['c.ts'],
        claimedAt: '2026-01-01 00:00:00.000000',
      });
      await parkSingle();
      await settle({ action: 'adjust', description: 'Moved', estimatedFiles: ['c.ts'] });
      expect(
        await db
          .select()
          .from(schema.taskClaimDependencies)
          .where(eq(schema.taskClaimDependencies.holderTaskId, claimant)),
      ).toMatchObject([{ unitKind: 'single', unitKey: 'spec', state: 'unresolved' }]);
      expect(await advance()).toMatchObject({ status: 'claim_blocked' });
      expect(dispatch).not.toHaveBeenCalled();
    });
    it('C4 work supplied by the holder is not implemented again', async () => {
      await parkSingle();
      await settle(
        { action: 'drop', reason: 'Holder built it', disposition: 'supplied_by_holder' },
        true,
      );
      expect(await advance()).toMatchObject({ status: 'done' });
      expect(dispatch).not.toHaveBeenCalled();
      expect((await row()).output).toMatchObject({ source: 'claim_supplied', filesTouched: [] });
    });
    it('C5 undelivered work fails with the reason and a Retry implements it', async () => {
      await parkSingle();
      await settle({
        action: 'drop',
        reason: 'HOLDER-ABANDONED-IT',
        disposition: 'undelivered',
      });
      expect((await advance()).status).toBe('failed');
      expect((await row()).errorMessage).toContain('HOLDER-ABANDONED-IT');
      expect((await row()).errorMessage).toMatch(/retry/i);
      expect(dispatch).not.toHaveBeenCalled();
      await resetStepAndDownstream(db, ctx.taskId, STEP, 0, 0, false, [], null);
      await db
        .update(schema.tasks)
        .set({ status: 'running', currentStepId: STEP })
        .where(eq(schema.tasks.id, ctx.taskId));
      const epoch = (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }))!
        .orchestrationEpoch;
      const again = () =>
        advanceStep({
          ...params,
          db,
          epoch,
          providers: [cli],
          moduleDeactivation: null,
          stepDef: phase2ImplementStep,
          formValues: { instructions: '' },
        });
      let result = await again();
      if (result.status === 'waiting_form') result = await again();
      expect(result.status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it('C6 Proceed anyway resumes the parked step and dispatches', async () => {
      await parkSingle();
      const helper = new URL('../../api/src/lib/task-claim-proceed.ts', import.meta.url).pathname;
      const { proceedClaimPark } = await import(helper);
      await proceedClaimPark(db, ctx.taskId, owner, (await parked()).id);
      expect((await advance()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    /** Answers the revisit that the last release started, then lets it publish. */
    const decide = async (decision: Record<string, unknown>) => {
      const journal = (await parked()).resumeState as ClaimResume;
      await db
        .update(schema.cliInvocations)
        .set({
          startedAt: new Date(),
          endedAt: new Date(),
          exitCode: 0,
          rawOutput: JSON.stringify({ decisions: [{ unitKey: 'spec', ...decision }] }),
        })
        .where(eq(schema.cliInvocations.id, journal.revisit.invocationId!));
      expect(await poll()).toMatchObject({ status: 'woken' });
      dispatch.mockClear();
    };
    it('accepts a single-agent waiter: restart mid-park, a holder lands, the work is dropped as supplied', async () => {
      await parkSingle();
      await restartMidPark(STEP);
      await endHolder(0, 'landed');
      await endHolder(1, 'keep');
      expect(await poll()).toMatchObject({ status: 'parked' });
      expect(merge).toHaveBeenCalledTimes(1);
      await decide({
        action: 'drop',
        reason: 'Holder built it',
        disposition: 'supplied_by_holder',
      });
      expect(await advance()).toMatchObject({ status: 'done' });
      expect((await row()).output).toMatchObject({ source: 'claim_supplied', filesTouched: [] });
      // The revisit is the only run the step ever had.
      expect(await runs()).toHaveLength(1);
      expect(dispatch).not.toHaveBeenCalled();
      // Nothing of its own changed, so the steps that refuse an empty change set are skipped,
      // until a later step writes something.
      await inCleanTree(async (tree) => {
        for (const step of [phase4ValidateStep, codeReviewStep])
          expect(await step.shouldRun!(ctx)).toBe(false);
        writeFileSync(join(tree, 'late.test.ts'), 'x\n');
        for (const step of [phase4ValidateStep, codeReviewStep])
          expect(await step.shouldRun!(ctx)).toBe(true);
      });
    });
    it('accepts a single-agent waiter whose holders all kept: no merge, one run on the current base', async () => {
      await parkSingle();
      await endHolder(0, 'keep');
      await endHolder(1, 'keep');
      expect(await poll()).toMatchObject({ status: 'parked' });
      await decide({ action: 'keep' });
      expect(merge).not.toHaveBeenCalled();
      expect(((await parked()).resumeState as ClaimResume).merge.status).toBe('skipped');
      expect((await advance()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await runs()).toHaveLength(2);
      expect(await lastPrompt()).not.toContain(ADJUSTED);
    });
    it('G1 parking off dispatches and never parks', async () => {
      parkingOff = true;
      expect((await submit()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it.each(['released', 'proceeded', 'bypassed'] as const)(
      'G2 a %s edge does not park',
      async (state) => {
        await db
          .update(schema.taskClaimDependencies)
          .set({ state, resolvedAt: new Date().toISOString() as never })
          .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
        expect((await submit()).status).toBe('waiting_cli');
      },
    );
    it('G3 a pass whose implementation run exists is not parked', async () => {
      const edges = await db
        .select()
        .from(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      await db
        .delete(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      expect((await submit()).status).toBe('waiting_cli');
      await db.insert(schema.taskClaimDependencies).values(edges);
      // in flight
      expect((await advance()).status).toBe('waiting_cli');
      // finished without answering and superseded for a re-dispatch
      await db
        .update(schema.cliInvocations)
        .set({ supersededAt: new Date() })
        .where(eq(schema.cliInvocations.taskStepId, ctx.taskStepId));
      expect((await advance()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(2);
      // unharvested
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: new Date(), endedAt: new Date(), exitCode: 0, rawOutput: 'done' })
        .where(
          and(
            eq(schema.cliInvocations.taskStepId, ctx.taskStepId),
            isNull(schema.cliInvocations.supersededAt),
          ),
        );
      expect((await advance()).status).toBe('done');
    });
    it('G3b a run dispatched without the pass marker is still not parked', async () => {
      const edges = await db
        .select()
        .from(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      await db
        .delete(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      expect((await submit()).status).toBe('waiting_cli');
      await db.insert(schema.taskClaimDependencies).values(edges);
      // A pass dispatched by code without the marker: only its run row protects it.
      await db
        .update(schema.taskSteps)
        .set({ detectOutput: sql`${schema.taskSteps.detectOutput} - 'implementationStarted'` })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      expect((await advance()).status).toBe('waiting_cli');
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: new Date(), endedAt: new Date(), exitCode: 0, rawOutput: 'done' })
        .where(eq(schema.cliInvocations.taskStepId, ctx.taskStepId));
      expect((await advance()).status).toBe('done');
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it('G4 a fix round is not parked', async () => {
      round = 1;
      await db.update(schema.tasks).set({ currentRound: 1 }).where(eq(schema.tasks.id, ctx.taskId));
      await db
        .update(schema.taskSteps)
        .set({ round: 1 })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      await db.insert(schema.taskEvents).values({
        taskId: ctx.taskId,
        eventType: 'fix_loop.requested',
        payload: { round: 1, diagnosis: 'broken', sourceStepId: '08-phase-5-verify' },
      });
      expect((await submit()).status).toBe('waiting_cli');
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it('G5 a submitted form on a waiting_form row is not wedged', async () => {
      expect((await advance()).status).toBe('waiting_form');
      expect((await row()).status).toBe('waiting_form');
      const result = await advance({ instructions: '' });
      expect(result.status).toBe('claim_blocked');
      await handle(result);
      expect(await row()).toMatchObject({ status: 'pending', claimWaitId: (await parked()).id });
      expect(handoffs.jobs.length).toBeGreaterThan(0);
    });
  });
});
