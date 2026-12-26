import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { resolveDagPhase } from '../src/step-engine/dag-executor.js';
import { runFencedPass, StepSupersededError } from '../src/step-engine/step-ownership.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';

/** Runs while the pass does the git work named: the moment a person's action lands mid-pass. */
const h = vi.hoisted(() => ({
  whileOpeningMerge: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock('../src/step-engine/git-merge.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/step-engine/git-merge.js')>();
  return {
    ...real,
    openMerge: async (...args: Parameters<typeof real.openMerge>) => {
      await h.whileOpeningMerge?.();
      return real.openMerge(...args);
    },
  };
});

const url = process.env.DAG_SUPERSEDED_WRITES_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/dag_superseded_writes_test'))
  throw new Error('Use a dedicated dag_superseded_writes_test database for these DAG tests');

const EMAIL_INDEX = 'dag-superseded-writes-test-user';
const STEP_ID = '06c-dag-execute';
const EPOCH = 3;
const BRANCH = 'feat';
const KEYS = ['ISSUE-001', 'ISSUE-002'] as const;
const CONFLICT_FILE = 'conflict.txt';
const EXTRA_FILE = 'extra.txt';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

describe.skipIf(!url)('the writes a superseded DAG pass makes while it merges, on Postgres', () => {
  let db: Database;
  let peer: Database;
  let userId: string;
  let repoPath: string;
  let integrationPath: string;
  let taskId: string;
  let stepRowId: string;
  const issuePath = (key: string) =>
    path.join(repoPath, '.haive', 'worktrees', `${BRANCH}--${key}`);

  beforeAll(async () => {
    db = createDatabase(url as string);
    peer = createDatabase(url as string);
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'dag-superseded-writes-test@test.local',
        emailBlindIndex: EMAIL_INDEX,
        passwordHash: 'not-real',
        role: 'user',
        status: 'active',
        tokenVersion: 0,
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
    await peer.$client.end({ timeout: 5 });
  });

  /** A level of two coded issues: the first is merged into the integration branch, the second
   *  conflicts with it (add/add). Each issue also adds its own file. */
  async function createRepo(): Promise<void> {
    repoPath = await mkdtemp(path.join(tmpdir(), 'haive-dag-superseded-'));
    git(repoPath, ['init', '-b', 'main']);
    git(repoPath, ['config', 'user.email', 'test@test.local']);
    git(repoPath, ['config', 'user.name', 'Test']);
    await writeFile(path.join(repoPath, 'README.md'), '# fixture\n');
    git(repoPath, ['add', '.']);
    git(repoPath, ['commit', '-m', 'initial']);
    await writeFile(path.join(repoPath, '.git', 'info', 'exclude'), '.haive/\n');
    integrationPath = path.join(repoPath, '.haive', 'worktrees', BRANCH);
    git(repoPath, ['worktree', 'add', integrationPath, '-b', BRANCH, 'main']);
    for (const key of KEYS) {
      git(repoPath, ['worktree', 'add', issuePath(key), '-b', `${BRANCH}--${key}`, BRANCH]);
      await writeFile(path.join(issuePath(key), CONFLICT_FILE), `from ${key}\n`);
      if (key === 'ISSUE-002')
        await writeFile(path.join(issuePath(key), EXTRA_FILE), `from ${key}\n`);
      git(issuePath(key), ['add', '.']);
      git(issuePath(key), ['commit', '-m', `${key}: add`]);
    }
    git(integrationPath, ['merge', '--no-edit', `${BRANCH}--ISSUE-001`]);
  }

  beforeEach(async () => {
    h.whileOpeningMerge = undefined;
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.repositories).where(eq(schema.repositories.userId, userId));
    await createRepo();
    const [repository] = await db
      .insert(schema.repositories)
      .values({
        userId,
        name: 'dag superseded',
        source: 'local_path',
        localPath: repoPath,
        storagePath: repoPath,
      })
      .returning();
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId: repository!.id,
        type: 'workflow',
        title: 'dag superseded writes',
        status: 'running',
        currentStepId: STEP_ID,
        currentRound: 0,
        orchestrationEpoch: EPOCH,
      })
      .returning();
    taskId = task!.id;
    const stepRow = (stepId: string, stepIndex: number, over: object) =>
      db
        .insert(schema.taskSteps)
        .values({ taskId, stepId, stepIndex, title: stepId, status: 'done', ...over })
        .returning();
    await stepRow('01-worktree-setup', 1, {
      output: {
        worktreePath: integrationPath,
        sandboxWorktreePath: integrationPath,
        branchName: BRANCH,
      },
    });
    const [planStep] = await stepRow('06b-sprint-planning', 6, { output: { mode: 'dag' } });
    const [exec] = await stepRow(STEP_ID, 7, { status: 'running' });
    stepRowId = exec!.id;
    const [plan] = await db
      .insert(schema.taskDagPlans)
      .values({ taskId, taskStepId: planStep!.id, mode: 'dag', levels: [[...KEYS]] })
      .returning();
    await db
      .insert(schema.taskDagLevels)
      .values({ dagPlanId: plan!.id, level: 0, issueKeys: [...KEYS], phase: 'merging' });
    for (const key of KEYS)
      await db.insert(schema.taskDagIssues).values({
        dagPlanId: plan!.id,
        taskId,
        issueKey: key,
        level: 0,
        title: key,
        outcome: 'completed',
        mergeStatus: key === 'ISSUE-001' ? 'clean' : 'conflict',
        worktreePath: issuePath(key),
        sandboxWorktreePath: issuePath(key),
        branchName: `${BRANCH}--${key}`,
      });
  });

  afterEach(async () => {
    await rm(repoPath, { recursive: true, force: true });
  });

  const stepNow = async () =>
    (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, stepRowId) }))!;

  /** One advance of the DAG step, as a pass picked up at the epoch of `EPOCH` runs it. */
  const pass = async () => {
    const current = await stepNow();
    const params: AdvanceStepParams = {
      db,
      taskId,
      userId,
      repoPath,
      workspacePath: repoPath,
      cliProviderId: null,
      stepDef: dagExecuteStep,
      providers: [],
      deps: { enqueueCliInvocation: async () => undefined },
      epoch: EPOCH,
    };
    const controller = new AbortController();
    const ctx: StepContext = {
      taskId,
      taskStepId: stepRowId,
      userId,
      repoPath,
      workspacePath: repoPath,
      sandboxWorkdir: repoPath,
      cliProviderId: null,
      round: 0,
      db,
      logger: logger.child({ module: 'dag-superseded-writes-test' }),
      signal: controller.signal,
      throwIfCancelled: () => undefined,
      async emitProgress() {},
    };
    return runFencedPass(taskId, EPOCH, () =>
      resolveDagPhase(db, dagExecuteStep, current, ctx, params),
    );
  };

  /** A Stop, then `retry_ai`: the row is `running` again under a new epoch, carrying the person's
   *  new request. */
  const stopThenRetryAi = async () => {
    await peer
      .update(schema.taskSteps)
      .set({ status: 'failed', endedAt: new Date(), errorMessage: 'stopped' })
      .where(eq(schema.taskSteps.id, stepRowId));
    await peer.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, taskId));
    await peer
      .update(schema.taskSteps)
      .set({
        status: 'running',
        endedAt: null,
        errorMessage: null,
        aiFixContext: { priorError: 'new request', priorOutput: '' },
      })
      .where(eq(schema.taskSteps.id, stepRowId));
    await peer
      .update(schema.tasks)
      .set({ status: 'running', orchestrationEpoch: EPOCH + 1 })
      .where(eq(schema.tasks.id, taskId));
  };

  describe('the retry_ai request', () => {
    /** The pass is itself a `retry_ai` pass on the held conflict. An untracked file that the
     *  branch adds makes git refuse its merge, so the pass gives up the request and halts. */
    beforeEach(async () => {
      await db
        .update(schema.taskSteps)
        .set({ aiFixContext: { priorError: 'old request', priorOutput: '' } })
        .where(eq(schema.taskSteps.id, stepRowId));
      await writeFile(path.join(integrationPath, EXTRA_FILE), 'untracked\n');
    });

    it('is given up by the pass that still owns the step', async () => {
      const outcome = await pass();
      expect(outcome).toMatchObject({ resolved: false, result: { status: 'failed' } });
      const row = await stepNow();
      expect(row.aiFixContext).toBeNull();
      expect(row.errorMessage).toContain('git refused to merge');
    });

    it('is left alone when a Stop and a new request landed while the pass worked', async () => {
      h.whileOpeningMerge = stopThenRetryAi;
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await stepNow()).toMatchObject({
        status: 'running',
        errorMessage: null,
        aiFixContext: { priorError: 'new request', priorOutput: '' },
      });
    });
  });
});
