import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database, type DbTx } from '@haive/database';
import { logger } from '@haive/shared';
import { resolveDagPhase } from '../src/step-engine/dag-executor.js';
import { captureFixBaseline } from '../src/step-engine/git-merge.js';
import { runFencedPass, StepSupersededError } from '../src/step-engine/step-ownership.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';

/** Runs while the pass does the git work named: the moment a person's action lands mid-pass. */
const h = vi.hoisted(() => ({
  whileOpeningMerge: undefined as undefined | (() => Promise<unknown>),
  whileSettlingFixer: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock('../src/step-engine/git-merge.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/step-engine/git-merge.js')>();
  return {
    ...real,
    openMerge: async (...args: Parameters<typeof real.openMerge>) => {
      await h.whileOpeningMerge?.();
      return real.openMerge(...args);
    },
    relocateFixerChanges: async (...args: Parameters<typeof real.relocateFixerChanges>) => {
      await h.whileSettlingFixer?.();
      return real.relocateFixerChanges(...args);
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
  let levelId: string;
  const issuePath = (key: string) =>
    path.join(repoPath, '.haive', 'worktrees', `${BRANCH}--${key}`);

  beforeAll(async () => {
    db = createDatabase(url as string);
    peer = createDatabase(url as string);
    await buildTemplate();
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
    await rm(templatePath, { recursive: true, force: true });
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
    await peer.$client.end({ timeout: 5 });
  });

  /** A level of two coded issues: the first is merged into the integration branch, the second
   *  conflicts with it (add/add). Each issue also adds its own file. */
  // Built once in beforeAll and copied per test (testing.md): a copy's worktree links are
  // rewritten to the copy, since `git worktree repair` would move the template's links instead.
  let templatePath: string;
  async function createRepo(): Promise<void> {
    repoPath = await mkdtemp(path.join(tmpdir(), 'haive-dag-superseded-'));
    await cp(templatePath, repoPath, { recursive: true });
    integrationPath = path.join(repoPath, '.haive', 'worktrees', BRANCH);
    const admin = path.join(repoPath, '.git', 'worktrees');
    for (const name of await readdir(admin)) {
      const gitdirFile = path.join(admin, name, 'gitdir');
      const linked = (await readFile(gitdirFile, 'utf8')).trim().replace(templatePath, repoPath);
      await writeFile(gitdirFile, `${linked}\n`);
      await writeFile(linked, `gitdir: ${path.join(admin, name)}\n`);
    }
  }

  async function buildTemplate(): Promise<void> {
    templatePath = await mkdtemp(path.join(tmpdir(), 'haive-dag-superseded-template-'));
    repoPath = templatePath;
    git(repoPath, ['init', '-b', 'main']);
    // No detached maintenance after a commit, whose lock file a copy would fail on (testing.md).
    git(repoPath, ['config', 'maintenance.auto', 'false']);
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
    h.whileSettlingFixer = undefined;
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
    const [level] = await db
      .insert(schema.taskDagLevels)
      .values({ dagPlanId: plan!.id, level: 0, issueKeys: [...KEYS], phase: 'merging' })
      .returning();
    levelId = level!.id;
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
  const levelNow = async () =>
    (await db.query.taskDagLevels.findFirst({ where: eq(schema.taskDagLevels.id, levelId) }))!;
  const issueNow = async (key: string) =>
    (await db.select().from(schema.taskDagIssues).where(eq(schema.taskDagIssues.taskId, taskId)))
      .filter((issue) => issue.issueKey === key)
      .at(0)!;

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

  describe('the merge cursor of the level', () => {
    let invocationId: string;

    /** The second merge is open and its fixer has answered: the pass ingests the reply. */
    beforeEach(async () => {
      expect(() => git(integrationPath, ['merge', '--no-ff', `${BRANCH}--ISSUE-002`])).toThrow();
      const fixBaseline = await captureFixBaseline(integrationPath, async () => null);
      await writeFile(path.join(integrationPath, CONFLICT_FILE), 'resolved\n');
      const [run] = await db
        .insert(schema.cliInvocations)
        .values({
          taskId,
          taskStepId: stepRowId,
          mode: 'cli',
          prompt: 'resolve',
          exitCode: 0,
          startedAt: new Date(),
          endedAt: new Date(),
        })
        .returning();
      invocationId = run!.id;
      await db
        .update(schema.taskDagLevels)
        .set({
          mergeState: {
            activeConflict: 'ISSUE-002',
            fixInvocationId: invocationId,
            conflictRetries: { 'ISSUE-002': 1 },
            fixBaseline,
            lastFixerCut: false,
          },
        })
        .where(eq(schema.taskDagLevels.id, levelId));
    });

    /** What a Retry's DAG reset does to the level, then a new pass claiming the row at the new
     *  epoch: the row reads `running`, so only the epoch tells the old pass apart. */
    const resetLevel = (handle: Database | DbTx) =>
      handle
        .update(schema.taskDagLevels)
        .set({ phase: 'pending', mergeState: null })
        .where(eq(schema.taskDagLevels.id, levelId));
    const takeOver = (handle: Database | DbTx) =>
      handle
        .update(schema.tasks)
        .set({ orchestrationEpoch: EPOCH + 1 })
        .where(eq(schema.tasks.id, taskId));

    it('is written by the pass that still owns the step', async () => {
      await expect(pass()).resolves.toMatchObject({ resolved: true });
      expect(await issueNow('ISSUE-002')).toMatchObject({ mergeStatus: 'resolved' });
      expect(await levelNow()).toMatchObject({ phase: 'checkpointed', mergeState: null });
    });

    it('is not written back by a pass a reset overtook while it worked', async () => {
      h.whileSettlingFixer = async () => {
        await resetLevel(peer);
        await takeOver(peer);
      };
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await levelNow()).toMatchObject({ phase: 'pending', mergeState: null });
      // The merge is still open: the pass stopped before it could commit it.
      expect(git(integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'])).not.toBe('');
      expect(await issueNow('ISSUE-002')).toMatchObject({ mergeStatus: 'conflict' });
    });

    it('still records what the pass moved out of the tree before it was refused', async () => {
      await writeFile(path.join(integrationPath, 'README.md'), 'edited outside the conflict\n');
      h.whileSettlingFixer = async () => {
        await resetLevel(peer);
        await takeOver(peer);
      };
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      const events = await db
        .select()
        .from(schema.taskEvents)
        .where(eq(schema.taskEvents.taskId, taskId));
      expect(events.filter((e) => e.eventType === 'merge.fixer_leftovers')).toHaveLength(1);
    });

    it('waits for the step row a reset in flight holds, and is refused', async () => {
      let reset!: Promise<unknown>;
      h.whileSettlingFixer = async () => {
        let locked!: (pid: number) => void;
        const holder = new Promise<number>((resolve) => {
          locked = resolve;
        });
        // A Retry's order: the step rows, then the DAG rows, then the task (worker-restarts.md).
        reset = peer.transaction(async (tx) => {
          await tx
            .update(schema.taskSteps)
            .set({ updatedAt: new Date() })
            .where(eq(schema.taskSteps.id, stepRowId));
          const [me] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          locked(me!.pid);
          await expect
            .poll(
              async () => {
                const [row] = await db.execute<{ n: number }>(
                  sql`select count(*)::int as n from pg_stat_activity
                      where ${me!.pid} = any(pg_blocking_pids(pid))`,
                );
                return row!.n;
              },
              { timeout: 5_000, interval: 10 },
            )
            .toBeGreaterThan(0);
          await resetLevel(tx);
          await takeOver(tx);
        });
        reset.catch(() => undefined);
        await holder;
      };
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      await expect(reset).resolves.toBeUndefined();
      expect(await levelNow()).toMatchObject({ phase: 'pending', mergeState: null });
    });
  });
});
