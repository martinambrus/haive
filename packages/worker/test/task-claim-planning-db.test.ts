// Real advisory-lock ordering and durable admission require PostgreSQL; variants use pure tests.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, isLockNotAvailable, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { readPlannerClaims, taskClaimsLockKey, writeTaskClaim } from '@haive/shared/task-claims';
import { repairSprintClaimBeforeImplementation } from '../src/step-engine/task-claims.js';
import { advanceStep } from '../src/step-engine/step-runner.js';
import { sprintPlanningStep } from '../src/step-engine/steps/workflow/06b-sprint-planning.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  buildPlannerClaimContext,
  PLANNER_CLAIM_CONTEXT_LIMITS,
} from '../src/step-engine/task-claim-planner-context.js';
import { UNTRUSTED_OPEN, UNTRUSTED_CLOSE } from '@haive/shared/step/prompts';
import { pollLockBarrier } from './support/benchmark-lock-barrier.js';

const url = process.env.TASK_CLAIM_PLANNING_TEST_URL;
if (url && new URL(url).pathname !== '/task_claim_planning_test')
  throw new Error('Use a dedicated task_claim_planning_test database');
describe.skipIf(!url)('planner admission (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID(),
    foreignOwner = randomUUID();
  let repo: string;
  let park = true,
    enabled = true,
    configFailed = false,
    parkReadFailed = false;
  beforeAll(async () => {
    db = createDatabase(url!);
    for (const id of [owner, foreignOwner])
      await db
        .insert(schema.users)
        .values({ id, emailEncrypted: 'fixture', emailBlindIndex: id, passwordHash: 'fixture' });
    vi.spyOn(configService, 'getBoolean').mockImplementation(async (key) => {
      if (configFailed || (parkReadFailed && key === CONFIG_KEYS.CROSS_TASK_PARK_ENABLED))
        throw new Error('config unavailable');
      return key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED
        ? enabled
        : key === CONFIG_KEYS.CROSS_TASK_PARK_ENABLED
          ? park
          : false;
    });
  });
  beforeEach(async () => {
    park = true;
    enabled = true;
    configFailed = false;
    parkReadFailed = false;
    repo = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'admission fixture', source: 'blank' });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    for (const id of [owner, foreignOwner])
      await db.delete(schema.users).where(eq(schema.users.id, id));
    await db.$client.end({ timeout: 5 });
  });
  async function context(userId = owner) {
    const taskId = randomUUID(),
      taskStepId = randomUUID();
    await db.insert(schema.tasks).values({
      id: taskId,
      userId,
      repositoryId: repo,
      type: 'workflow',
      title: userId === foreignOwner ? 'FOREIGN_TITLE_CANARY' : 'fixture',
      description: 'FOREIGN_SPEC_CANARY',
      status: 'running',
      currentStepId: '06b-sprint-planning',
    });
    await db.insert(schema.taskSteps).values({
      id: taskStepId,
      taskId,
      stepId: '06b-sprint-planning',
      stepIndex: 6.2,
      title: 'Planning',
      status: 'running',
    });
    return {
      db,
      taskId,
      taskStepId,
      userId,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: { info: vi.fn(), warn: vi.fn() },
      throwIfCancelled() {},
    } as unknown as StepContext;
  }
  const args = (mode = 'dag', decision = 'proceed') => ({
    detected: {} as never,
    iteration: 0,
    previousIterations: [],
    formValues: { decision },
    llmOutput: {
      mode,
      estimated_files: ['a.ts', 'b.ts'],
      issues:
        mode === 'dag'
          ? [
              { id: 'A', title: 'A', estimated_files: ['a.ts'] },
              { id: 'B', title: 'B', estimated_files: ['b.ts'], depends_on: ['A'] },
            ]
          : [],
      levels: mode === 'dag' ? [['A'], ['B']] : [],
    },
  });
  const apply = (ctx: StepContext, mode = 'dag', decision = 'proceed') =>
    sprintPlanningStep.apply(ctx, args(mode, decision));
  const edges = (id: string) =>
    db
      .select()
      .from(schema.taskClaimDependencies)
      .where(eq(schema.taskClaimDependencies.waiterTaskId, id));
  const claim = async (id: string) =>
    (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!;
  const save = async (ctx: StepContext, output: unknown) => {
    await db
      .update(schema.taskSteps)
      .set({ status: 'done', output: output as Record<string, unknown> })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
  };
  async function implementation(ctx: StepContext, stepId = '06c-dag-execute') {
    const taskStepId = randomUUID();
    await db
      .update(schema.tasks)
      .set({ currentStepId: stepId })
      .where(eq(schema.tasks.id, ctx.taskId));
    await db.insert(schema.taskSteps).values({
      id: taskStepId,
      taskId: ctx.taskId,
      stepId,
      stepIndex: stepId === '06c-dag-execute' ? 6.5 : 7,
      title: 'Implement',
      status: 'running',
    });
    return { ...ctx, taskStepId };
  }
  it('serializes concurrent planners at a barrier, retaining every earlier tenure and never a cycle', async () => {
    const first = await context(),
      second = await context(),
      third = await context();
    const acquired = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)},0))`,
      );
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const pending: Promise<unknown>[] = [];
    try {
      for (const ctx of [first, second, third]) {
        pending.push(apply(ctx));
        const count = pending.length;
        await pollLockBarrier(
          async () => {
            const rows = await db.execute(
              sql`select count(*)::int as n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())`,
            );
            return Number(rows[0]!.n) >= count;
          },
          { timeoutMs: 800 },
        );
      }
    } finally {
      release.resolve();
      await blocker;
    }
    await Promise.all(pending);
    expect(await edges(first.taskId)).toHaveLength(0);
    expect(await edges(second.taskId)).toHaveLength(2);
    expect(await edges(third.taskId)).toHaveLength(4);
    const bad = await db.execute(
      sql`select d.* from task_claim_dependencies d join task_claims w on w.task_id=d.waiter_task_id where d.repository_id=${repo}::uuid and d.holder_claimed_at>=w.claimed_at`,
    );
    expect(bad).toHaveLength(0);
    const all = await edges(third.taskId);
    for (const holder of [first, second])
      expect(
        new Set(all.filter((e) => e.holderTaskId === holder.taskId).map((e) => e.holderClaimedAt)),
      ).toEqual(new Set([(await claim(holder.taskId)).claimedAt]));
  });
  it('replan supersedes only unresolved old generations, retains tenure and does not change internal depends_on', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    const a = await apply(waiter);
    await save(waiter, a);
    const before = (await claim(waiter.taskId)).claimedAt;
    await db
      .update(schema.taskSteps)
      .set({ status: 'running', output: null, rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, waiter.taskStepId));
    const b = await apply({ ...waiter, rerunGeneration: 1 });
    expect((a as any).claimAdmission.planningGeneration).not.toBe(
      (b as any).claimAdmission.planningGeneration,
    );
    expect((await edges(waiter.taskId)).map((e) => e.state).sort()).toEqual([
      'superseded',
      'superseded',
      'unresolved',
      'unresolved',
    ]);
    expect((await claim(waiter.taskId)).claimedAt).toBe(before);
    expect(
      await db.query.taskClaimEvents.findMany({
        where: eq(schema.taskClaimEvents.sourceTaskId, waiter.taskId),
      }),
    ).toMatchObject([{ kind: 'made', sourceClaimedAt: before }]);
    expect(
      await db
        .select({ deps: schema.taskDagIssues.dependsOn })
        .from(schema.taskDagIssues)
        .where(
          and(
            eq(schema.taskDagIssues.taskId, waiter.taskId),
            eq(schema.taskDagIssues.issueKey, 'B'),
          ),
        ),
    ).toEqual([{ deps: ['A'] }]);
  });
  it('supersedes unresolved prior generations when replanning with parking off', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    const first = await apply(waiter);
    await save(waiter, first);
    const prior = await edges(waiter.taskId);
    expect(prior).toHaveLength(2);
    await db
      .update(schema.taskClaimDependencies)
      .set({ state: 'released' })
      .where(
        and(
          eq(schema.taskClaimDependencies.waiterTaskId, waiter.taskId),
          eq(schema.taskClaimDependencies.unitKey, prior[0]!.unitKey),
        ),
      );
    park = false;
    await db
      .update(schema.taskSteps)
      .set({ status: 'running', rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, waiter.taskStepId));
    const output = await apply({ ...waiter, rerunGeneration: 1 });
    expect(output).not.toHaveProperty('claimAdmission');
    expect((await edges(waiter.taskId)).map((e) => e.state).sort()).toEqual([
      'released',
      'superseded',
    ]);
    expect(
      (await edges(waiter.taskId)).find((e) => e.state === 'superseded')!.resolvedAt,
    ).not.toBeNull();
  });
  it.each([true, false])(
    'commits plan-only fallback after a supersede failure and repairs old generations (park=%s)',
    async (parkOn) => {
      const holder = await context(),
        waiter = await context();
      await apply(holder);
      await save(waiter, await apply(waiter));
      const prior = await edges(waiter.taskId);
      await db
        .update(schema.taskClaimDependencies)
        .set({ state: 'released' })
        .where(
          and(
            eq(schema.taskClaimDependencies.waiterTaskId, waiter.taskId),
            eq(schema.taskClaimDependencies.unitKey, prior[0]!.unitKey),
          ),
        );
      await db
        .update(schema.taskSteps)
        .set({ status: 'running', output: null, rerunGeneration: 1 })
        .where(eq(schema.taskSteps.id, waiter.taskStepId));
      park = parkOn;
      await db.execute(
        sql`create function refuse_dependency_supersede() returns trigger language plpgsql as $$ begin raise exception 'fixture refusal' using errcode='XX000'; end $$`,
      );
      await db.execute(
        sql`create trigger refuse_dependency_supersede before update on task_claim_dependencies for each statement execute function refuse_dependency_supersede()`,
      );
      let ctx: StepContext;
      try {
        const output = await apply({ ...waiter, rerunGeneration: 1 });
        expect(output).toMatchObject({
          mode: 'dag',
          issueCount: 2,
          claimAdmission: { state: 'unverified', claimWritten: false },
        });
        const stored = await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, waiter.taskStepId),
        });
        expect(stored?.output).toMatchObject({
          claimAdmission: { state: 'unverified', claimWritten: false },
        });
        const plan = await db.query.taskDagPlans.findFirst({
          where: eq(schema.taskDagPlans.taskStepId, waiter.taskStepId),
        });
        expect(plan?.id).toBe((output as any).planId);
        expect(plan?.planJson).toMatchObject({ mode: 'dag', issues: [{ id: 'A' }, { id: 'B' }] });
        expect((await edges(waiter.taskId)).map((e) => e.state).sort()).toEqual([
          'released',
          'unresolved',
        ]);
        await save(waiter, output);
        ctx = await implementation(waiter);
        await expect(repairSprintClaimBeforeImplementation(ctx)).resolves.toBeUndefined();
        // Parking off: the failed best-effort supersede must not undo the claim write.
        expect(
          (
            await db.query.taskSteps.findFirst({
              where: eq(schema.taskSteps.id, waiter.taskStepId),
            })
          )?.output,
        ).toMatchObject({
          claimAdmission: parkOn
            ? { state: 'unverified', claimWritten: false }
            : { claimWritten: true },
        });
        if (!parkOn) {
          await expect(
            db.query.taskClaims.findFirst({ where: eq(schema.taskClaims.taskId, waiter.taskId) }),
          ).resolves.toBeTruthy();
          const kept = (await edges(waiter.taskId)).filter((edge) =>
            prior.some((previous) => previous.planningGeneration === edge.planningGeneration),
          );
          expect(kept.map((e) => e.state).sort()).toEqual(['released', 'unresolved']);
        }
      } finally {
        await db.execute(sql`drop trigger refuse_dependency_supersede on task_claim_dependencies`);
        await db.execute(sql`drop function refuse_dependency_supersede()`);
      }
      if (!parkOn) return;
      await repairSprintClaimBeforeImplementation(ctx!);
      const old = (await edges(waiter.taskId)).filter((edge) =>
        prior.some((previous) => previous.planningGeneration === edge.planningGeneration),
      );
      expect(old.map((e) => e.state).sort()).toEqual(['released', 'superseded']);
      expect(old.find((e) => e.state === 'superseded')!.resolvedAt).not.toBeNull();
      expect(
        (
          await db.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, waiter.taskStepId),
          })
        )?.output,
      ).toMatchObject({ claimAdmission: { claimWritten: true } });
      expect((await edges(waiter.taskId)).filter((e) => e.state === 'unresolved')).toHaveLength(2);
    },
  );
  it('gives every issue a level the executor walks, even one the waves left out', async () => {
    const ctx = await context();
    const base = args();
    await sprintPlanningStep.apply(ctx, {
      ...base,
      llmOutput: {
        ...base.llmOutput,
        issues: [
          { id: 'A', title: 'A' },
          { id: 'B', title: 'B', level: 1, depends_on: ['A'] },
          { id: 'C', title: 'C', level: 2, depends_on: ['B'] },
        ],
        levels: [['A'], ['B']],
      },
    });
    const plan = await db.query.taskDagPlans.findFirst({
      where: eq(schema.taskDagPlans.taskStepId, ctx.taskStepId),
    });
    const walked = await db
      .select({ level: schema.taskDagLevels.level })
      .from(schema.taskDagLevels)
      .where(eq(schema.taskDagLevels.dagPlanId, plan!.id));
    const issues = await db
      .select({ key: schema.taskDagIssues.issueKey, level: schema.taskDagIssues.level })
      .from(schema.taskDagIssues)
      .where(eq(schema.taskDagIssues.dagPlanId, plan!.id));
    expect(issues.filter((i) => !walked.some((l) => l.level === i.level))).toEqual([]);
  });
  it.each(['single', 'override'])('derives one whole-spec unit for %s mode', async (kind) => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    await apply(
      waiter,
      kind === 'single' ? 'single' : 'dag',
      kind === 'override' ? 'use_single_agent' : 'proceed',
    );
    expect(await edges(waiter.taskId)).toMatchObject([
      { unitKind: 'single', unitKey: 'spec', overlapFiles: ['a.ts', 'b.ts'] },
    ]);
  });
  it.each([true, false])(
    'durably records a failed claim and repairs before implementation (park=%s)',
    async (parkOn) => {
      park = parkOn;
      const holder = await context(),
        waiter = await context();
      await apply(holder);
      await db.execute(
        sql`create function refuse_admission_claim() returns trigger language plpgsql as $$ begin raise exception 'fixture refusal' using errcode='55P03'; end $$`,
      );
      await db.execute(
        sql`create trigger refuse_admission_claim before insert on task_claims for each row execute function refuse_admission_claim()`,
      );
      let output: unknown;
      try {
        output = await apply(waiter);
      } finally {
        await db.execute(sql`drop trigger refuse_admission_claim on task_claims`);
        await db.execute(sql`drop function refuse_admission_claim()`);
      }
      const stored = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, waiter.taskStepId),
      });
      expect(stored?.output).toMatchObject({
        claimAdmission: { state: 'unverified', claimWritten: false },
      });
      await save(waiter, output);
      const ctx = await implementation(waiter);
      await repairSprintClaimBeforeImplementation(ctx);
      expect((await claim(waiter.taskId)).expectedFiles).toEqual(['a.ts', 'b.ts']);
      expect(await edges(waiter.taskId)).toHaveLength(parkOn ? 2 : 0);
      const repaired = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, waiter.taskStepId),
      });
      expect(repaired?.output).toMatchObject({ claimAdmission: { claimWritten: true } });
      const tenure = (await claim(waiter.taskId)).claimedAt;
      await repairSprintClaimBeforeImplementation(ctx);
      expect((await claim(waiter.taskId)).claimedAt).toBe(tenure);
    },
  );
  it.each(
    (['complete', 'expected', 'actual'] as const).flatMap((coverage) =>
      (['apply', 'repair'] as const).map((phase) => ({ coverage, phase })),
    ),
  )(
    'carries $coverage holder coverage into $phase even without an edge',
    async ({ coverage, phase }) => {
      const holder = await context(),
        waiter = await context();
      await writeTaskClaim(db, {
        taskId: holder.taskId,
        expectedFiles: ['unrelated.ts'],
        componentIds: [],
      });
      await db
        .update(schema.taskClaims)
        .set({
          expectedFilesTruncated: coverage === 'expected',
          actualFilesTruncated: coverage === 'actual',
        })
        .where(eq(schema.taskClaims.taskId, holder.taskId));
      const state = coverage === 'complete' ? 'verified' : 'unverified';
      const output = await apply(waiter);
      if (phase === 'apply') {
        expect(output).toMatchObject({ claimAdmission: { state, claimWritten: true } });
        expect(await edges(waiter.taskId)).toHaveLength(0);
        return;
      }
      await save(waiter, output);
      await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
      const ctx = await implementation(waiter);
      await repairSprintClaimBeforeImplementation(ctx);
      const source = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, waiter.taskStepId),
      });
      expect(source?.output).toMatchObject({ claimAdmission: { state, claimWritten: true } });
      await repairSprintClaimBeforeImplementation(ctx);
      expect(
        (
          await db.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, waiter.taskStepId),
          })
        )?.output,
      ).toMatchObject({ claimAdmission: { state, claimWritten: true } });
    },
  );
  it('retries one real late step-row lock timeout after the blocking transaction releases', async () => {
    const waiter = await context();
    await save(waiter, await apply(waiter));
    await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
    const ctx = await implementation(waiter);
    const acquired = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select()
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, waiter.taskStepId))
        .for('update');
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const original = db.transaction.bind(db);
    let timeouts = 0;
    const retryBarrier = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      try {
        return await original(...args);
      } catch (err) {
        if (isLockNotAvailable(err)) {
          timeouts++;
          release.resolve();
          await blocker;
        }
        throw err;
      }
    });
    try {
      await repairSprintClaimBeforeImplementation(ctx);
      expect(timeouts).toBe(1);
      expect(retryBarrier).toHaveBeenCalledTimes(2);
      expect(await claim(waiter.taskId)).toBeDefined();
    } finally {
      retryBarrier.mockRestore();
      release.resolve();
      await blocker;
    }
  });
  /** Repairs a deleted verified claim while another transaction holds `lock` for `holdMs`. */
  async function repairUnderLock(
    lock: 'repository' | 'planner step',
    holdMs: number,
    before: () => void = () => {},
  ) {
    const waiter = await context();
    await save(waiter, await apply(waiter));
    await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
    const ctx = await implementation(waiter);
    before();
    const acquired = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      if (lock === 'repository')
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)},0))`,
        );
      else
        await tx
          .select()
          .from(schema.taskSteps)
          .where(eq(schema.taskSteps.id, waiter.taskStepId))
          .for('update');
      acquired.resolve();
      await delay(holdMs);
    });
    await acquired.promise;
    const startedAt = performance.now();
    try {
      const result = await repairSprintClaimBeforeImplementation(ctx);
      return { result, elapsedMs: performance.now() - startedAt, taskId: waiter.taskId };
    } finally {
      await blocker;
    }
  }
  it.each([
    ['repository', 2_500],
    ['planner step', 800],
  ] as const)(
    'outwaits a %s lock held %ims when the repair gates implementation',
    async (lock, holdMs) => {
      const { result, taskId } = await repairUnderLock(lock, holdMs);
      expect(result).toBe(true);
      expect(await claim(taskId)).toBeDefined();
    },
    15_000,
  );
  it('keeps the short bounds for a repair that does not gate implementation', async () => {
    const { result, elapsedMs, taskId } = await repairUnderLock('repository', 2_500, () => {
      park = false;
    });
    expect(result).toBeUndefined();
    expect(elapsedMs).toBeLessThan(4_000);
    expect(await claim(taskId)).toBeUndefined();
  }, 15_000);
  it.each(['repository-less', 'terminal'] as const)(
    'has nothing to admit for a %s task',
    async (kind) => {
      const waiter = await context();
      await save(waiter, await apply(waiter));
      await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
      const ctx = await implementation(waiter);
      await db
        .update(schema.tasks)
        .set(kind === 'repository-less' ? { repositoryId: null } : { status: 'cancelled' })
        .where(eq(schema.tasks.id, waiter.taskId));
      await expect(repairSprintClaimBeforeImplementation(ctx)).resolves.toBeUndefined();
      expect(await claim(waiter.taskId)).toBeUndefined();
    },
  );
  it('retains the omission flag when repairing already-bounded admission inputs', async () => {
    const waiter = await context();
    const output = await apply(waiter, 'single');
    const admission = (output as any).claimAdmission;
    admission.units = [{ kind: 'single', key: 'spec', files: ['a.ts'], incomplete: true }];
    admission.claimWritten = false;
    admission.state = 'unverified';
    await save(waiter, output);
    await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
    await repairSprintClaimBeforeImplementation(await implementation(waiter));
    expect(await claim(waiter.taskId)).toMatchObject({
      expectedFiles: ['a.ts'],
      expectedFilesTruncated: true,
    });
    const repaired = await claim(waiter.taskId);
    expect(
      await db.query.taskClaimEvents.findMany({
        where: and(
          eq(schema.taskClaimEvents.sourceTaskId, waiter.taskId),
          eq(schema.taskClaimEvents.sourceClaimedAt, repaired.claimedAt),
        ),
      }),
    ).toMatchObject([{ kind: 'made', data: { paths: ['a.ts'], matchesIncomplete: true } }]);
    const source = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, waiter.taskStepId),
    });
    expect(source?.output).toMatchObject({
      claimAdmission: { state: 'unverified', claimWritten: true },
    });
  });
  it.each(['06c-dag-execute', '07-phase-2-implement'])(
    'repairs before %s enters its pipeline, even with saved detection',
    async (stepId) => {
      const holder = await context(),
        waiter = await context();
      await apply(holder);
      const output = await apply(waiter);
      await save(waiter, output);
      await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
      const ctx = await implementation(waiter, stepId);
      await db
        .update(schema.taskSteps)
        .set({ detectOutput: { saved: true } })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
      let ran = false;
      const result = await advanceStep({
        db,
        taskId: ctx.taskId,
        userId: owner,
        epoch: 0,
        round: 0,
        repoPath: '/fixture',
        workspacePath: '/fixture',
        cliProviderId: null,
        moduleDeactivation: null,
        stepDef: {
          metadata: {
            id: stepId,
            workflowType: 'workflow',
            index: stepId.startsWith('06c') ? 6.5 : 7,
            title: 'fixture',
            description: 'fixture',
            requiresCli: false,
          },
          detect: async () => {
            throw new Error('saved detection must be reused');
          },
          apply: async () => {
            expect((await claim(waiter.taskId)).expectedFiles).toEqual(['a.ts', 'b.ts']);
            ran = true;
            return { ok: true };
          },
        },
      });
      expect(result.status).toBe('done');
      expect(ran).toBe(true);
    },
  );
  it('preserves planner output changed while repair waits for the repository key', async () => {
    const waiter = await context();
    await save(waiter, await apply(waiter));
    await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
    const ctx = await implementation(waiter);
    const acquired = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)},0))`,
      );
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const repairing = repairSprintClaimBeforeImplementation(ctx);
    try {
      await pollLockBarrier(
        async () => {
          const rows = await db.execute(
            sql`select 1 from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())`,
          );
          return rows.length > 0;
        },
        { timeoutMs: 800 },
      );
      await db
        .update(schema.taskSteps)
        .set({
          output: sql`jsonb_set(${schema.taskSteps.output},'{concurrentNote}','"keep this edit"'::jsonb)`,
        })
        .where(eq(schema.taskSteps.id, waiter.taskStepId));
    } finally {
      release.resolve();
      await blocker;
    }
    await repairing;
    const stored = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, waiter.taskStepId),
    });
    expect(stored?.output).toMatchObject({
      concurrentNote: 'keep this edit',
      claimAdmission: { claimWritten: true },
    });
  });
  it('refuses repair overtaken by an upstream reset while waiting for the repository key', async () => {
    const waiter = await context();
    await save(waiter, await apply(waiter));
    await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
    const ctx = await implementation(waiter);
    const acquired = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)},0))`,
      );
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const repairing = repairSprintClaimBeforeImplementation(ctx);
    const refused = expect(repairing).rejects.toThrow('reset, skipped or stopped');
    try {
      await pollLockBarrier(
        async () => {
          const rows = await db.execute(
            sql`select 1 from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())`,
          );
          return rows.length > 0;
        },
        { timeoutMs: 800 },
      );
      await db
        .update(schema.taskSteps)
        .set({ status: 'pending', output: null, rerunGeneration: 1 })
        .where(eq(schema.taskSteps.id, waiter.taskStepId));
      await db
        .update(schema.tasks)
        .set({ orchestrationEpoch: 1 })
        .where(eq(schema.tasks.id, waiter.taskId));
    } finally {
      release.resolve();
      await blocker;
    }
    await refused;
    expect(
      await db.query.taskClaims.findFirst({ where: eq(schema.taskClaims.taskId, waiter.taskId) }),
    ).toBeUndefined();
  });
  it.each([false, true])(
    'restores a missing claim for a plan without admission and keeps the level executor (park=%s)',
    async (parkOn) => {
      park = false;
      const waiter = await context();
      const output = await apply(waiter);
      expect(output).not.toHaveProperty('claimAdmission');
      await save(waiter, output);
      await db.delete(schema.taskClaims).where(eq(schema.taskClaims.taskId, waiter.taskId));
      park = parkOn;
      const ctx = await implementation(waiter);
      vi.mocked(ctx.logger.warn).mockClear();
      // The second pass must not read the rebuilt admission as a 06b verdict.
      for (let pass = 0; pass < 2; pass++)
        await expect(repairSprintClaimBeforeImplementation(ctx)).resolves.toBeUndefined();
      expect((await claim(waiter.taskId)).expectedFiles).toEqual(['a.ts', 'b.ts']);
      const source = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, waiter.taskStepId),
      });
      expect(source?.output).toMatchObject({
        claimAdmission: { state: 'unverified', claimWritten: true },
      });
      // With parking off the level executor is the normal path, so nothing is worth a warning.
      if (!parkOn) expect(ctx.logger.warn).not.toHaveBeenCalled();
    },
  );
  it('writes a successful observation with parking off without admission or dependency rows', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    park = false;
    const output = await apply(waiter);
    expect(await claim(waiter.taskId)).toMatchObject({ expectedFiles: ['a.ts', 'b.ts'] });
    expect(output).not.toHaveProperty('claimAdmission');
    expect(await edges(waiter.taskId)).toHaveLength(0);
  });
  it('looks up component titles only within the repository and excludes malformed ids and unsafe names', async () => {
    const holder = await context(foreignOwner),
      waiter = await context();
    const ownNode = randomUUID(),
      foreignNode = randomUUID(),
      otherRepo = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: otherRepo, userId: foreignOwner, name: 'other repository', source: 'blank' });
    await db.insert(schema.planNodes).values([
      {
        id: ownNode,
        repositoryId: repo,
        path: `/${ownNode}/`,
        title: 'Component title, never its body',
        body: 'COMPONENT_BODY_CANARY',
      },
      {
        id: foreignNode,
        repositoryId: otherRepo,
        path: `/${foreignNode}/`,
        title: 'OTHER_REPOSITORY_CANARY',
      },
    ]);
    const unsafe = [UNTRUSTED_CLOSE, '[[HAIVE_AGENT_DEFINITION:peer]]', 'bad\u2028name'];
    const unsafeIds = [];
    for (const title of unsafe) {
      const id = randomUUID();
      unsafeIds.push(id);
      await db
        .insert(schema.planNodes)
        .values({ id, repositoryId: repo, parentId: ownNode, path: `/${ownNode}/${id}/`, title });
    }
    await writeTaskClaim(db, {
      taskId: holder.taskId,
      expectedFiles: ['safe.ts', '====unsafe.ts', 'bad\u2028path'],
      componentIds: [ownNode.toUpperCase(), foreignNode, 'not-a-uuid', ...unsafeIds],
    });
    expect(await readPlannerClaims(db, waiter.taskId)).toEqual({
      files: ['safe.ts'],
      components: ['Component title, never its body'],
    });
  });
  it('keeps the bounded foreign peer context in the prompt and out of persisted detection', async () => {
    const holder = await context(foreignOwner),
      waiter = await context();
    const componentId = randomUUID();
    const componentTitle = 'Foreign peer component canary';
    await db.insert(schema.planNodes).values({
      id: componentId,
      repositoryId: repo,
      path: `/${componentId}/`,
      title: componentTitle,
    });
    const files = Array.from(
      { length: PLANNER_CLAIM_CONTEXT_LIMITS.maxEntries + 1 },
      (_, i) => `peer-${String(i).padStart(3, '0')}.ts`,
    );
    await writeTaskClaim(db, {
      taskId: holder.taskId,
      expectedFiles: files,
      componentIds: [componentId],
    });
    // Legacy persisted context must also be stripped on a resumed dispatch.
    const detected = {
      taskBrief: 'own request',
      spec: 'own spec',
      specSummary: '',
      gateFeedback: '',
      planOrdering: '',
      claimContext: { files: ['stale-peer.ts'], components: [componentTitle] },
    };
    await sprintPlanningStep.llm!.prepare!({ ctx: waiter, detected } as never);
    // Same persistence seam as the runner after prepare, including JSONB round-tripping.
    await db
      .update(schema.taskSteps)
      .set({ detectOutput: detected })
      .where(eq(schema.taskSteps.id, waiter.taskStepId));
    const prompt = sprintPlanningStep.llm!.buildPrompt({ detected } as never);
    const block = buildPlannerClaimContext(await readPlannerClaims(db, waiter.taskId));
    expect(prompt).toContain(block);
    const payload = JSON.parse(
      block.split(UNTRUSTED_OPEN + '\n')[1]!.split('\n' + UNTRUSTED_CLOSE)[0]!,
    );
    expect(payload.files.length + payload.components.length).toBe(
      PLANNER_CLAIM_CONTEXT_LIMITS.maxEntries,
    );
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(PLANNER_CLAIM_CONTEXT_LIMITS.maxBytes);
    await save(waiter, await apply(waiter));
    const stored = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, waiter.taskStepId),
    });
    expect(stored!.detectOutput).not.toHaveProperty('claimContext');
    for (const canary of [...files, componentTitle, 'stale-peer.ts'])
      expect(JSON.stringify(stored!.detectOutput)).not.toContain(canary);
    // Verify a component title actually reaches the prompt with capacity available.
    await writeTaskClaim(db, {
      taskId: holder.taskId,
      expectedFiles: [files[0]!],
      componentIds: [componentId],
    });
    await sprintPlanningStep.llm!.prepare!({ ctx: waiter, detected } as never);
    expect(sprintPlanningStep.llm!.buildPrompt({ detected } as never)).toContain(componentTitle);
    await db
      .update(schema.taskSteps)
      .set({ detectOutput: detected })
      .where(eq(schema.taskSteps.id, waiter.taskStepId));
    const refreshed = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, waiter.taskStepId),
    });
    expect(JSON.stringify(refreshed!.detectOutput)).not.toContain(componentTitle);
    expect(JSON.stringify(refreshed!.detectOutput)).not.toContain(files[0]!);
  });
  it('saved detect replay refreshes peers and never leaks foreign or same-owner identities', async () => {
    const holder = await context(foreignOwner),
      waiter = await context(),
      sameOwner = await context();
    await db.insert(schema.taskSteps).values({
      taskId: holder.taskId,
      stepId: '04-phase-0b-pre-planning',
      stepIndex: 4,
      title: 'Spec',
      status: 'done',
      output: { spec: 'FOREIGN_SPEC_CANARY', summary: 'FOREIGN_SUMMARY_CANARY' },
    });
    await db
      .update(schema.tasks)
      .set({ title: 'SAME_OWNER_TITLE_CANARY', description: 'SAME_OWNER_SPEC_CANARY' })
      .where(eq(schema.tasks.id, sameOwner.taskId));
    await writeTaskClaim(db, {
      taskId: sameOwner.taskId,
      expectedFiles: ['same-owner.ts'],
      componentIds: [],
    });
    await apply(holder, 'single');
    const detected = {
      taskBrief: 'own request',
      spec: 'own spec',
      specSummary: '',
      gateFeedback: '',
      planOrdering: '',
      claimContext: { files: ['stale.ts'], components: [] },
    };
    const prep = () => sprintPlanningStep.llm!.prepare!({ ctx: waiter, detected } as never);
    await prep();
    const prompt = () => sprintPlanningStep.llm!.buildPrompt!({ detected } as never);
    expect(prompt()).toContain('a.ts');
    expect(prompt()).toContain('same-owner.ts');
    for (const canary of [
      holder.taskId,
      'FOREIGN_TITLE_CANARY',
      'FOREIGN_SPEC_CANARY',
      'FOREIGN_SUMMARY_CANARY',
      sameOwner.taskId,
      'SAME_OWNER_TITLE_CANARY',
      'SAME_OWNER_SPEC_CANARY',
      'stale.ts',
    ])
      expect(prompt()).not.toContain(canary);
    await writeTaskClaim(db, {
      taskId: holder.taskId,
      expectedFiles: ['fresh.ts'],
      componentIds: [],
    });
    await prep();
    expect(prompt()).toContain('fresh.ts');
    expect(prompt()).not.toContain('"a.ts"');
    park = false;
    await prep();
    const off = prompt();
    expect(detected.claimContext).toBeUndefined();
    expect(createHash('sha256').update(off).digest('hex')).toBe(
      'e72a461149e02394e08121ff0b05b14f72fee99314930bae7fdc07e5f242afbd',
    );
    await apply(waiter);
    expect(await edges(waiter.taskId)).toHaveLength(0);
    enabled = false;
    park = true;
    await prep();
    await apply(waiter);
    expect(prompt()).toBe(off);
    expect(await edges(waiter.taskId)).toHaveLength(0);
  });
  it('repairs admission after only the PARK config read failed while CLAIMS writes succeeded', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    parkReadFailed = true;
    const output = await apply(waiter);
    expect(await claim(waiter.taskId)).toBeDefined();
    expect(await edges(waiter.taskId)).toHaveLength(0);
    const source = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, waiter.taskStepId),
    });
    expect(source?.output).toMatchObject({
      claimAdmission: { state: 'unverified', claimWritten: false },
    });
    expect(output).toMatchObject({ claimAdmission: { state: 'unverified', claimWritten: false } });
    await save(waiter, output);
    parkReadFailed = false;
    await repairSprintClaimBeforeImplementation(await implementation(waiter));
    expect(await edges(waiter.taskId)).toHaveLength(2);
    expect(
      (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, waiter.taskStepId) }))
        ?.output,
    ).toMatchObject({ claimAdmission: { claimWritten: true } });
  });
  it('config failure is observable and never enables dependencies or reports an explicit disable', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    configFailed = true;
    await apply(waiter);
    expect(await edges(waiter.taskId)).toHaveLength(0);
    expect(waiter.logger.warn).toHaveBeenCalled();
  });
  it('cancel retains unresolved evidence; repository delete cascades waiter tasks and their rows', async () => {
    const holder = await context(),
      waiter = await context();
    await apply(holder);
    await apply(waiter);
    await db
      .update(schema.tasks)
      .set({ status: 'cancelled' })
      .where(eq(schema.tasks.id, waiter.taskId));
    expect(await edges(waiter.taskId)).toHaveLength(2);
    await db.delete(schema.repositories).where(eq(schema.repositories.id, repo));
    // tasks.repository_id is SET NULL: evidence remains until waiter deletion.
    expect(await edges(waiter.taskId)).toHaveLength(2);
    await db.delete(schema.tasks).where(eq(schema.tasks.id, waiter.taskId));
    expect(await edges(waiter.taskId)).toHaveLength(0);
  });
});
