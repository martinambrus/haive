import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, hasPgCode, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { refreshTaskClaim, writeTaskClaim } from '@haive/shared/task-claims';
const git = vi.hoisted(() => ({ run: vi.fn(), close: vi.fn() }));
vi.mock('../src/repo/git-exec.js', () => ({
  gitExec: git.run,
  // The fork point is read through gitRun; both doubles record into the one call list.
  gitRun: async (_cwd: string, args: string[]) => ({
    code: 0,
    stderr: '',
    ...(await git.run(args)),
  }),
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/fs-safe')>()),
  openDirNoFollow: async () => ({ fd: 42, close: git.close }),
  relUnder: () => '.haive/worktrees/task',
}));
import { refreshClaimActualFiles, recordSprintClaim } from '../src/step-engine/task-claims.js';
import { sprintPlanningStep } from '../src/step-engine/steps/workflow/06b-sprint-planning.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
const url = process.env.TASK_CLAIMS_WORKER_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/task_claims_worker_test'))
  throw new Error('Use a dedicated task_claims_worker_test database');
describe.skipIf(!url)('06b claims (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID(),
    repo = randomUUID(),
    component = randomUUID();
  const h = { enabled: true };
  beforeAll(async () => {
    db = createDatabase(url!);
    await db
      .insert(schema.users)
      .values({ id: owner, emailEncrypted: 'test', emailBlindIndex: owner, passwordHash: 'test' });
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'claims worker fixture', source: 'blank' });
    vi.spyOn(configService, 'getBoolean').mockImplementation(
      async (key) => key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED && h.enabled,
    );
  });
  beforeEach(async () => {
    h.enabled = true;
    await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repo));
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.delete(schema.repositories).where(eq(schema.repositories.id, repo));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.$client.end({ timeout: 5 });
  });
  async function task() {
    const id = randomUUID();
    await db.insert(schema.tasks).values({
      id,
      userId: owner,
      repositoryId: repo,
      type: 'workflow',
      title: 'claims task',
      status: 'running',
    });
    return id;
  }
  it.each(['claim', 'event', 'fact', 'bounded planning'])(
    'persists 06b exactly once when the %s write fails with 55P03',
    async (failure) => {
      const id = await task(),
        stepId = randomUUID();
      if (failure === 'event') {
        const earlier = await task();
        await writeTaskClaim(db, { taskId: earlier, expectedFiles: ['a.ts'], componentIds: [] });
      }
      await db
        .update(schema.tasks)
        .set({ currentStepId: '06b-sprint-planning' })
        .where(eq(schema.tasks.id, id));
      await db.insert(schema.taskSteps).values({
        id: stepId,
        taskId: id,
        stepId: '06b-sprint-planning',
        stepIndex: 6.2,
        title: 'Planning',
        status: 'running',
      });
      const table =
        failure === 'claim'
          ? 'task_claims'
          : failure === 'event'
            ? 'task_events'
            : failure === 'fact'
              ? 'task_claim_events'
              : 'task_dag_plans';
      await db.execute(
        // The observation's late-write bound also applies inside the planning callback.
        // Its fallback has no observation timeout and must be able to commit the plan.
        sql`create or replace function refuse_claim_test() returns trigger language plpgsql as $$ begin
          if TG_TABLE_NAME <> 'task_dag_plans' or current_setting('lock_timeout') <> '0' then
            raise exception 'test observation refusal' using errcode = '55P03';
          end if;
          return NEW;
        end $$`,
      );
      await db.execute(
        sql.raw(
          `create trigger refuse_claim_test before insert on ${table} for each row execute function refuse_claim_test()`,
        ),
      );
      try {
        const ctx = {
          db,
          taskId: id,
          taskStepId: stepId,
          userId: owner,
          round: 0,
          epoch: 0,
          rerunGeneration: 0,
          logger: { info: vi.fn(), warn: vi.fn() },
          throwIfCancelled() {},
        } as unknown as StepContext;
        const result = await sprintPlanningStep.apply(ctx, {
          detected: {} as never,
          iteration: 0,
          previousIterations: [],
          llmOutput: {
            mode: 'dag',
            issues: [{ id: 'A', title: 'A', estimated_files: ['a.ts'] }],
            levels: [['A']],
          },
          formValues: {},
        });
        expect(result).toMatchObject({ mode: 'dag', issueCount: 1, levelCount: 1 });
        expect(
          await db.select().from(schema.taskDagPlans).where(eq(schema.taskDagPlans.taskId, id)),
        ).toHaveLength(1);
        expect(
          await db.select().from(schema.taskDagIssues).where(eq(schema.taskDagIssues.taskId, id)),
        ).toHaveLength(1);
        expect(
          await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)),
        ).toHaveLength(0);
        expect(
          await db.query.taskClaimEvents.findMany({
            where: eq(schema.taskClaimEvents.sourceTaskId, id),
          }),
        ).toEqual([]);
        expect(ctx.logger.warn).toHaveBeenCalled();
      } finally {
        await db.execute(sql.raw(`drop trigger refuse_claim_test on ${table}`));
        await db.execute(sql`drop function refuse_claim_test()`);
      }
    },
  );
  it('times out a real claim-row wait and commits the rolled-back plan exactly once', async () => {
    const id = await task(),
      stepId = randomUUID();
    await db
      .update(schema.tasks)
      .set({ currentStepId: '06b-sprint-planning' })
      .where(eq(schema.tasks.id, id));
    await db.insert(schema.taskSteps).values({
      id: stepId,
      taskId: id,
      stepId: '06b-sprint-planning',
      stepIndex: 6.2,
      title: 'Planning',
      status: 'running',
    });
    await writeTaskClaim(db, { taskId: id, expectedFiles: ['cached.ts'], componentIds: [] });
    const taken = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select task_id from task_claims where task_id = ${id}::uuid for update`);
      taken.resolve();
      await release.promise;
    });
    await taken.promise;
    const ctx = {
      db,
      taskId: id,
      taskStepId: stepId,
      userId: owner,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: { warn: vi.fn() },
      throwIfCancelled() {},
    } as unknown as StepContext;
    const plan = {
      mode: 'single' as const,
      rationale: '',
      max_parallel: 1,
      issues: [],
      levels: [],
      estimated_files: ['new.ts'],
    };
    try {
      await recordSprintClaim(ctx, plan, async (tx) => {
        // Independent, longer safety bound: the observation must report 55P03, not 57014.
        await tx.execute(sql`set local statement_timeout = '750ms'`);
        await tx
          .insert(schema.taskDagPlans)
          .values({ taskId: id, taskStepId: stepId, mode: 'single', planJson: plan });
      });
      expect(
        await db.select().from(schema.taskDagPlans).where(eq(schema.taskDagPlans.taskId, id)),
      ).toMatchObject([{ planJson: plan }]);
      expect(
        (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!
          .expectedFiles,
      ).toEqual(['cached.ts']);
      expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
      const error = vi.mocked(ctx.logger.warn).mock.calls[0]![0] as { err: unknown };
      expect(hasPgCode(error.err, '55P03')).toBe(true);
    } finally {
      release.resolve();
      await holder;
    }
  });
  it('06b reapply claims single estimates and only named spec nodes, keeping claim order', async () => {
    const id = await task(),
      stepId = randomUUID(),
      reached = randomUUID();
    await db
      .update(schema.tasks)
      .set({ currentStepId: '06b-sprint-planning' })
      .where(eq(schema.tasks.id, id));
    await db.insert(schema.taskSteps).values([
      {
        id: stepId,
        taskId: id,
        stepId: '06b-sprint-planning',
        stepIndex: 6.2,
        title: 'Planning',
        status: 'running',
      },
      {
        taskId: id,
        stepId: '04-phase-0b-pre-planning',
        stepIndex: 4,
        title: 'Spec',
        status: 'done',
        output: {
          affectedComponents: {
            named: [null, { id: component }, { id: 1 }, { id: null }],
            reached: [{ id: reached, depth: 1 }],
          },
        },
      },
    ]);
    const ctx = {
      db,
      taskId: id,
      taskStepId: stepId,
      userId: owner,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: { info: vi.fn(), warn: vi.fn() },
      throwIfCancelled() {},
    } as unknown as StepContext;
    const args = {
      detected: {} as never,
      iteration: 0,
      previousIterations: [],
      llmOutput: { mode: 'single', estimated_files: ['./src/a.ts'] },
      formValues: {},
    };
    await sprintPlanningStep.apply(ctx, args);
    const [before] = await db
      .select()
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, id));
    expect(before).toMatchObject({ expectedFiles: ['src/a.ts'], componentIds: [component] });
    await sprintPlanningStep.apply(ctx, args);
    const [after] = await db
      .select()
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, id));
    expect(after!.claimedAt).toBe(before!.claimedAt);
    expect(
      await db.query.taskClaimEvents.findMany({
        where: eq(schema.taskClaimEvents.sourceTaskId, id),
      }),
    ).toMatchObject([
      { kind: 'made', sourceClaimedAt: before!.claimedAt, data: { paths: ['src/a.ts'] } },
    ]);
    // A Retry reset refuses a stale observation, preserving the existing claim.
    await db
      .update(schema.taskSteps)
      .set({ status: 'pending', rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, stepId));
    await expect(
      sprintPlanningStep.apply(ctx, {
        ...args,
        llmOutput: { mode: 'single', estimated_files: ['stale.ts'] },
      }),
    ).rejects.toThrow('reset, skipped or stopped');
    expect(
      (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!
        .expectedFiles,
    ).toEqual(['src/a.ts']);
    await db
      .update(schema.taskSteps)
      .set({ status: 'running' })
      .where(eq(schema.taskSteps.id, stepId));
    await db.update(schema.tasks).set({ orchestrationEpoch: 1 }).where(eq(schema.tasks.id, id));
    await sprintPlanningStep.apply({ ...ctx, epoch: 1, rerunGeneration: 1 }, args);
    expect(
      (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!
        .claimedAt,
    ).toBe(before!.claimedAt);
    await sprintPlanningStep.apply(
      { ...ctx, epoch: 1, rerunGeneration: 1 },
      {
        ...args,
        llmOutput: {
          mode: 'dag',
          estimated_files: ['ignored-single-estimate.ts'],
          issues: [{ id: 'A', title: 'A', estimated_files: ['src/dag.ts'] }],
          levels: [['A']],
        },
      },
    );
    expect(
      (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!
        .expectedFiles,
    ).toEqual(['src/dag.ts']);
  });
  it('uses the latest setup round and keeps cached files and timestamp for refused bases', async () => {
    const id = await task();
    const setupId = randomUUID();
    await writeTaskClaim(db, { taskId: id, expectedFiles: [], componentIds: [] });
    await db.insert(schema.taskSteps).values([
      {
        taskId: id,
        stepId: '01-worktree-setup',
        stepIndex: 1,
        title: 'Old setup',
        round: 0,
        status: 'done',
        output: { baseBranch: 'old-base' },
      },
      {
        id: setupId,
        taskId: id,
        stepId: '01-worktree-setup',
        stepIndex: 1,
        title: 'New setup',
        round: 2,
        status: 'done',
        output: { baseBranch: 'new-base' },
      },
    ]);
    const ctx = {
      db,
      taskId: id,
      repoPath: '/fixture',
      workspacePath: '/fixture/.haive/worktrees/task',
      logger: { warn: vi.fn() },
      throwIfCancelled() {},
    } as unknown as StepContext;
    const read = async () =>
      (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!;
    // The failed Git read reveals the selected base without invoking a write fence.
    git.run.mockRejectedValue(new Error('git read refused'));
    await refreshTaskClaim(db, id, ['cached.ts'], new Date('2026-01-01T00:00:00Z'));
    const before = await read();
    await refreshClaimActualFiles(ctx);
    expect(await read()).toMatchObject({
      actualFiles: before.actualFiles,
      actualFilesReadAt: before.actualFilesReadAt,
    });
    expect(git.run.mock.calls[0]![0]).toEqual([
      '--no-optional-locks',
      'merge-base',
      '--end-of-options',
      'HEAD',
      'refs/heads/new-base',
    ]);
    for (const setup of [
      { status: 'skipped', output: { baseBranch: 'old-base' } },
      { status: 'done', output: { baseBranch: 'HEAD' } },
    ] as const) {
      await db.update(schema.taskSteps).set(setup).where(eq(schema.taskSteps.id, setupId));
      git.run.mockClear();
      await refreshClaimActualFiles(ctx);
      expect(git.run).not.toHaveBeenCalled();
      expect(await read()).toMatchObject({
        actualFiles: before.actualFiles,
        actualFilesReadAt: before.actualFilesReadAt,
      });
    }
  });
  it('rolls back a claim with a rejected planning write and preserves planning with the switch off', async () => {
    const id = await task();
    await expect(
      writeTaskClaim(db, { taskId: id, expectedFiles: ['a.ts'], componentIds: [] }, async () => {
        throw new Error('plan write refused');
      }),
    ).rejects.toThrow('plan write refused');
    expect(await db.select().from(schema.taskClaims)).toHaveLength(0);
    const stepId = randomUUID();
    await db
      .update(schema.tasks)
      .set({ currentStepId: '06b-sprint-planning' })
      .where(eq(schema.tasks.id, id));
    await db.insert(schema.taskSteps).values({
      id: stepId,
      taskId: id,
      stepId: '06b-sprint-planning',
      stepIndex: 6.2,
      title: 'Planning',
      status: 'running',
    });
    h.enabled = false;
    const ctx = {
      db,
      taskId: id,
      taskStepId: stepId,
      userId: owner,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: { info: vi.fn(), warn: vi.fn() },
      throwIfCancelled() {},
    } as unknown as StepContext;
    await sprintPlanningStep.apply(ctx, {
      detected: {} as never,
      iteration: 0,
      previousIterations: [],
      llmOutput: {
        mode: 'dag',
        issues: [{ id: 'A', title: 'A', estimated_files: ['a.ts'] }],
        levels: [['A']],
      },
      formValues: {},
    });
    expect(await db.select().from(schema.taskClaims)).toHaveLength(0);
    expect(
      await db.select().from(schema.taskDagPlans).where(eq(schema.taskDagPlans.taskId, id)),
    ).toHaveLength(1);
  });
  it('lists for the holder what later claims changed, with no foreign title or hotspot', async () => {
    const stranger = randomUUID();
    await db.insert(schema.users).values({
      id: stranger,
      emailEncrypted: 'test',
      emailBlindIndex: stranger,
      passwordHash: 'test',
    });
    const claimed = async (title: string, userId: string, expected: string[], actual: string[]) => {
      const id = randomUUID();
      await db.insert(schema.tasks).values({
        id,
        userId,
        repositoryId: repo,
        type: 'workflow',
        title,
        status: 'running',
      });
      await writeTaskClaim(db, { taskId: id, expectedFiles: expected, componentIds: [] });
      await refreshTaskClaim(db, id, actual, new Date());
      return id;
    };
    try {
      await claimed('older title', owner, [], ['src/older-only.ts']);
      const holder = await claimed('holder title', owner, ['src/shared.ts'], []);
      const mine = await claimed('same user title', owner, [], ['src/aaa.ts', 'pnpm-lock.yaml']);
      await claimed('foreign title', stranger, [], ['src/zzz.ts', 'src/shared.ts']);
      const prompt = async () => {
        const ctx = {
          db,
          taskId: holder,
          taskStepId: randomUUID(),
          userId: owner,
          repoPath: '/fixture',
          workspacePath: '/fixture',
          sandboxWorkdir: '/haive/workdir',
          round: 0,
          epoch: 0,
          rerunGeneration: 0,
          logger: { info: vi.fn(), warn: vi.fn() },
          throwIfCancelled() {},
          emitProgress: async () => {},
        } as unknown as StepContext;
        const detected = {
          taskBrief: 'brief',
          specSummary: '',
          spec: 'spec',
          specView: 'spec',
          sandboxWorkspacePath: '/haive/workdir',
          gateFeedback: '',
          fixContext: null,
          fixIsHuman: false,
          fixMarked: false,
          fixGuidance: '',
          sameCheckRepeat: null,
          priorFixContext: '',
          round: 0,
          planImpact: '',
          browserTesting: false,
        };
        const before = JSON.stringify(detected);
        await phase2ImplementStep.llm!.prepare!({ ctx, detected, formValues: {} } as never);
        const text = phase2ImplementStep.llm!.buildPrompt({ detected, formValues: {} } as never);
        expect(before).not.toContain('src/');
        expect(JSON.stringify(detected)).not.toContain('src/');
        return text;
      };
      const first = await prompt();
      expect(first).toContain('=== Already changed by another task ===');
      expect(first).toContain('Task "same user title":\n- src/aaa.ts');
      expect(first).toContain("Another user's task:\n- src/shared.ts\n- src/zzz.ts");
      // The waiter that changed a file the holder claims is listed first.
      expect(first.indexOf("Another user's task:")).toBeLessThan(first.indexOf('same user title'));
      for (const hidden of ['foreign title', 'pnpm-lock.yaml', 'older title', 'src/older-only.ts'])
        expect(first).not.toContain(hidden);
      await db.update(schema.tasks).set({ status: 'completed' }).where(eq(schema.tasks.id, mine));
      const second = await prompt();
      expect(second).toContain('src/zzz.ts');
      expect(second).not.toContain('src/aaa.ts');
    } finally {
      await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repo));
      await db.delete(schema.users).where(eq(schema.users.id, stranger));
    }
  });
});
