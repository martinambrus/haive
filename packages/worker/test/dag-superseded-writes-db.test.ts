import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  isLockNotAvailable,
  resetDagCurrentLevelForRetry,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import { logger } from '@haive/shared';
import { resolveDagPhase } from '../src/step-engine/dag-executor.js';
import { captureFixBaseline } from '../src/step-engine/git-merge.js';
import { runFencedPass, StepSupersededError } from '../src/step-engine/step-ownership.js';
import {
  OUTPUT_TRUNCATION_HEADLINE,
  PROVIDER_FATAL_HEADLINES,
} from '../src/queues/cli-exec/failure-class.js';
import type { StepContext, StepDefinition } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';

/** Runs while the pass does the work named: the moment a person's action lands mid-pass. */
const h = vi.hoisted(() => ({
  whileOpeningMerge: undefined as undefined | (() => Promise<unknown>),
  whileSettlingFixer: undefined as undefined | (() => Promise<unknown>),
  whileCommittingMerge: undefined as undefined | (() => Promise<unknown>),
  whileDispatching: undefined as undefined | (() => Promise<unknown>),
  beforeGit: undefined as undefined | ((args: string[]) => Promise<unknown>),
  /** Answers openMerge in git's place, as when an earlier branch already carried this one in. */
  openedMerged: false,
  /** Answers every dispatch with a CLI plan. */
  dispatches: false,
}));

vi.mock('../src/repo/git-exec.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/repo/git-exec.js')>();
  return {
    ...real,
    gitRun: async (...args: Parameters<typeof real.gitRun>) => {
      await h.beforeGit?.(args[1]);
      return real.gitRun(...args);
    },
  };
});

vi.mock('../src/orchestrator/dispatcher.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/dispatcher.js')>();
  return {
    ...real,
    resolveTaskDispatch: async (...args: Parameters<typeof real.resolveTaskDispatch>) => {
      await h.whileDispatching?.();
      return h.dispatches
        ? ({ mode: 'cli', providerId: null, invocation: { kind: 'cli', spec: {} } } as never)
        : real.resolveTaskDispatch(...args);
    },
  };
});

vi.mock('../src/step-engine/git-merge.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/step-engine/git-merge.js')>();
  return {
    ...real,
    openMerge: async (...args: Parameters<typeof real.openMerge>) => {
      await h.whileOpeningMerge?.();
      return h.openedMerged ? { kind: 'merged' as const } : real.openMerge(...args);
    },
    completeMergeHostSide: async (...args: Parameters<typeof real.completeMergeHostSide>) => {
      await h.whileCommittingMerge?.();
      return real.completeMergeHostSide(...args);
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

/** The DAG step under the policy that records a failed issue and merges its level without it. */
const recordStep: StepDefinition = {
  ...dagExecuteStep,
  dagExecute: { ...dagExecuteStep.dagExecute!, failurePolicy: 'record-and-continue' },
};

const settled = <T>(run: Promise<T>) =>
  run.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  );

const backendPid = async (tx: DbTx) => {
  const [me] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  return me!.pid;
};

interface PassOver {
  epoch?: number;
  stepDef?: StepDefinition;
  enqueue?: () => unknown;
  db?: Database;
}

/** Runs `run` once, before the first `git worktree <sub>` the pass makes. */
const onWorktreeGit = (sub: string, run: () => Promise<unknown>) => {
  let done = false;
  h.beforeGit = async (args) => {
    if (done || args[0] !== 'worktree' || args[1] !== sub) return;
    done = true;
    await run();
  };
};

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
    h.whileCommittingMerge = undefined;
    h.whileDispatching = undefined;
    h.beforeGit = undefined;
    h.openedMerged = false;
    h.dispatches = false;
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

  /** One advance of the DAG step, as a pass picked up at `epoch` runs it. */
  const pass = async (over: PassOver = {}) => {
    const current = await stepNow();
    const passDb = over.db ?? db;
    const epoch = over.epoch ?? EPOCH;
    const stepDef = over.stepDef ?? dagExecuteStep;
    const params: AdvanceStepParams = {
      db: passDb,
      taskId,
      userId,
      repoPath,
      workspacePath: repoPath,
      cliProviderId: null,
      stepDef,
      providers: [],
      deps: {
        enqueueCliInvocation: async () => {
          await over.enqueue?.();
        },
      },
      epoch,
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
      db: passDb,
      logger: logger.child({ module: 'dag-superseded-writes-test' }),
      signal: controller.signal,
      throwIfCancelled: () => undefined,
      async emitProgress() {},
    };
    return runFencedPass(taskId, epoch, () =>
      resolveDagPhase(passDb, stepDef, current, ctx, params),
    );
  };

  const planNow = async () =>
    (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.taskId, taskId) }))!;
  const eventsOf = async (eventType: string) =>
    (await db.select().from(schema.taskEvents).where(eq(schema.taskEvents.taskId, taskId))).filter(
      (event) => event.eventType === eventType,
    );
  const setIssue = (key: string, patch: Partial<typeof schema.taskDagIssues.$inferInsert>) =>
    db
      .update(schema.taskDagIssues)
      .set(patch)
      .where(and(eq(schema.taskDagIssues.taskId, taskId), eq(schema.taskDagIssues.issueKey, key)));
  const setIssues = (patch: Partial<typeof schema.taskDagIssues.$inferInsert>) =>
    db.update(schema.taskDagIssues).set(patch).where(eq(schema.taskDagIssues.taskId, taskId));
  const setLevel = (patch: Partial<typeof schema.taskDagLevels.$inferInsert>) =>
    db.update(schema.taskDagLevels).set(patch).where(eq(schema.taskDagLevels.id, levelId));
  const setPlan = (patch: Partial<typeof schema.taskDagPlans.$inferInsert>) =>
    db.update(schema.taskDagPlans).set(patch).where(eq(schema.taskDagPlans.taskId, taskId));

  const takeOver = (handle: Database | DbTx) =>
    handle
      .update(schema.tasks)
      .set({ orchestrationEpoch: EPOCH + 1 })
      .where(eq(schema.tasks.id, taskId));
  /** A Retry of the step in its lock order: the step row, then `dag`'s DAG rows, then the task. */
  const resetStepRow = async (tx: Database | DbTx, dag?: () => Promise<unknown>) => {
    await tx
      .update(schema.taskSteps)
      .set({ status: 'pending', rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1` })
      .where(eq(schema.taskSteps.id, stepRowId));
    await dag?.();
    await takeOver(tx);
  };
  const retried = () => peer.transaction(resetStepRow);
  /** A Retry with its DAG half, as the API and the worker reset both run it. */
  const retriedWithDag = () =>
    peer.transaction((tx) => resetStepRow(tx, () => resetDagCurrentLevelForRetry(tx, taskId)));

  /** The pass's database, running `run` once, after its first read that `matches` accepts. */
  const afterRead = (
    matches: (table: object, columns: object | undefined) => boolean,
    run: () => Promise<unknown>,
  ): Database => {
    let done = false;
    const tap = <Q extends object>(query: Q): Q =>
      new Proxy(query, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== 'function') return value;
          if (key === 'then')
            return (ok: (rows: unknown) => unknown, no: (err: unknown) => unknown) =>
              (target as unknown as PromiseLike<unknown>).then(async (rows) => {
                await run();
                return ok(rows);
              }, no);
          return (...args: unknown[]) => tap(value.apply(target, args) as Q);
        },
      });
    return new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== 'select') return value;
        return (columns?: object) => {
          const builder = (value as (columns?: object) => { from: (t: object) => object }).call(
            target,
            columns,
          );
          return {
            from: (table: object) => {
              const query = builder.from(table);
              if (done || !matches(table, columns)) return query;
              done = true;
              return tap(query);
            },
          };
        };
      },
    });
  };

  /** The pass's database, running `run` once, after its first transaction that leaves agent run
   *  `id` read. */
  const onceRead = (id: string, run: () => Promise<unknown>): Database => {
    let done = false;
    return new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== 'transaction') return value;
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (done) return result;
          const [row] = await db
            .select()
            .from(schema.dagAgentRuns)
            .where(eq(schema.dagAgentRuns.id, id));
          if (row!.consumedAt) {
            done = true;
            await run();
          }
          return result;
        };
      },
    });
  };

  /** A session holding what `lock` locks, until released. */
  const holding = async (lock: (tx: DbTx) => Promise<unknown>) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: (pid: number) => void;
    const pid = new Promise<number>((resolve) => (locked = resolve));
    const done = peer.transaction(async (tx) => {
      await lock(tx);
      locked(await backendPid(tx));
      await released;
    });
    return {
      pid: await pid,
      release: async () => {
        release();
        await done;
      },
    };
  };
  /** True once some session waits on `pid`; false if `until` settles first. */
  const waitedOn = async (pid: number, until?: Promise<unknown>) => {
    let over = false;
    void until?.finally(() => (over = true));
    for (let tries = 0; !over; tries++) {
      const [row] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity
            where ${pid} = any(pg_blocking_pids(pid))`,
      );
      if (row!.n > 0) return true;
      if (tries > 500) throw new Error('nothing waits on the holder');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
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

    it('leaves the issue in conflict when a Retry lands while the merge is committed', async () => {
      h.whileCommittingMerge = retried;
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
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

  describe('a merge status of a pass a Retry overtook', () => {
    beforeEach(async () => {
      await setIssue('ISSUE-002', { mergeStatus: null });
    });

    it('is not recorded as merged', async () => {
      h.openedMerged = true;
      h.whileOpeningMerge = retried;
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await issueNow('ISSUE-002')).toMatchObject({ mergeStatus: null, mergedAt: null });
    });

    it('is not recorded as a conflict, and no conflict is logged', async () => {
      h.whileOpeningMerge = retried;
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await issueNow('ISSUE-002')).toMatchObject({ mergeStatus: null });
      expect(await eventsOf('dag_issue.merge_conflict')).toHaveLength(0);
    });

    it('is not recorded as merged when the merge reopened for its fixer finds nothing', async () => {
      await setIssue('ISSUE-002', { mergeStatus: 'conflict' });
      await db
        .update(schema.taskSteps)
        .set({ aiFixContext: { priorError: 'retry', priorOutput: '' } })
        .where(eq(schema.taskSteps.id, stepRowId));
      h.openedMerged = true;
      h.whileOpeningMerge = retried;
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await issueNow('ISSUE-002')).toMatchObject({ mergeStatus: 'conflict' });
    });
  });

  describe('a level phase of a pass a Retry overtook', () => {
    it('is not moved to worktrees_ready', async () => {
      await setIssues({
        outcome: 'pending',
        mergeStatus: null,
        worktreePath: null,
        sandboxWorktreePath: null,
      });
      await setLevel({ phase: 'pending' });
      onWorktreeGit('prune', retried);
      await expect(pass()).rejects.toBeInstanceOf(StepSupersededError);
      expect(await levelNow()).toMatchObject({ phase: 'pending' });
    });

    it('is not moved to coding', async () => {
      await setIssue('ISSUE-002', { outcome: 'pending', mergeStatus: null });
      await setLevel({ phase: 'worktrees_ready' });
      h.dispatches = true;
      await expect(pass({ enqueue: retried })).rejects.toBeInstanceOf(StepSupersededError);
      expect(await levelNow()).toMatchObject({ phase: 'worktrees_ready' });
    });
  });

  describe('a failed issue of a pass a Retry overtook', () => {
    beforeEach(async () => {
      await setPlan({ reviewEnabled: true });
      await setIssue('ISSUE-001', { resolution: 'approved' });
      await setIssue('ISSUE-002', { outcome: 'failed_unrecoverable', mergeStatus: null });
    });

    it('is not marked unrecoverable once the Retry reopened it', async () => {
      h.dispatches = true;
      // The pass reads the level's issues second; the Retry lands after that read.
      let reads = 0;
      const stale = afterRead(
        (table, columns) => table === schema.taskDagIssues && !columns && ++reads === 2,
        retriedWithDag,
      );
      await expect.soft(pass({ db: stale })).rejects.toBeInstanceOf(StepSupersededError);
      expect(await issueNow('ISSUE-002')).toMatchObject({ outcome: 'pending', resolution: null });
    });
  });

  /** record-and-continue: ISSUE-002's coder failed, the level merges without it and is closed. */
  describe('the checkpoint of a level', () => {
    const partial = () => path.join(issuePath('ISSUE-002'), 'partial.txt');

    beforeEach(async () => {
      // These tests need owned checkouts so cleanup reaches Git. Each copy of the
      // template has its own directory identities, just as a fresh add would.
      for (const key of KEYS) {
        const { id, branchName } = await issueNow(key);
        const worktreePath = issuePath(key);
        const dir = await lstat(worktreePath, { bigint: true });
        const payload = {
          issueId: id,
          issueKey: key,
          branch: branchName,
          worktreePath,
          createBranch: true,
          dev: String(dir.dev),
          ino: String(dir.ino),
          birthtimeNs: String(dir.birthtimeNs),
        };
        await db.insert(schema.taskEvents).values([
          { taskId, eventType: 'dag_issue.worktree_create', payload },
          { taskId, eventType: 'dag_issue.worktree_created', payload },
        ]);
      }
      await setIssue('ISSUE-002', {
        outcome: 'failed_unrecoverable',
        mergeStatus: null,
        errorMessage: 'the coder gave up',
      });
      await writeFile(partial(), 'the coder got this far\n');
    });

    it('does not close a level a Retry reopened, nor remove the worktree it reuses', async () => {
      // The partial file belongs to this task's coder. Bind both creation events to
      // the copy used by this test, since copying the template changes its inode.
      const { id, issueKey, branchName, worktreePath } = await issueNow('ISSUE-002');
      const stats = await lstat(worktreePath!, { bigint: true });
      const payload = {
        issueId: id,
        issueKey,
        branch: branchName,
        worktreePath,
        createBranch: true,
        dev: String(stats.dev),
        ino: String(stats.ino),
        birthtimeNs: String(stats.birthtimeNs),
      };
      await db.insert(schema.taskEvents).values([
        { taskId, eventType: 'dag_issue.worktree_create', payload },
        { taskId, eventType: 'dag_issue.worktree_created', payload },
      ]);

      // The Retry lands after the merge, as the pass totals the debt before closing the level.
      const stale = afterRead(
        (table, columns) => table === schema.taskDagIssues && !!columns && 'debtItems' in columns,
        retriedWithDag,
      );
      await expect
        .soft(pass({ stepDef: recordStep, db: stale }))
        .rejects.toBeInstanceOf(StepSupersededError);
      expect.soft(await levelNow()).toMatchObject({ phase: 'pending', checkpointedAt: null });
      expect.soft(await planNow()).toMatchObject({ debtAggregate: {} });
      expect.soft(existsSync(partial())).toBe(true);

      // The pass the Retry starts sends the coder again, into the worktree with its edits.
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, stepRowId));
      h.dispatches = true;
      const present: boolean[] = [];
      const enqueue = () => present.push(existsSync(partial()));
      await expect
        .soft(pass({ epoch: EPOCH + 1, stepDef: recordStep, enqueue }))
        .resolves.toMatchObject({ resolved: false, result: { status: 'waiting_cli' } });
      expect.soft(present).toEqual([true]);
      expect.soft(await issueNow('ISSUE-002')).toMatchObject({ outcome: 'running' });
    });

    it('removes worktrees only once the level is closed, so no Retry can reopen them', async () => {
      // The Retry lands as the pass removes the first worktree.
      const retry = vi.fn(retriedWithDag);
      onWorktreeGit('remove', retry);
      await expect.soft(pass({ stepDef: recordStep })).resolves.toMatchObject({ resolved: true });
      expect(retry).toHaveBeenCalledOnce();
      expect.soft(await levelNow()).toMatchObject({ phase: 'checkpointed' });
      expect.soft(await issueNow('ISSUE-002')).toMatchObject({ outcome: 'failed_unrecoverable' });
    });

    it('removes the worktrees a pass left when it died after closing the level', async () => {
      await setLevel({ phase: 'checkpointed', checkpointedAt: new Date() });
      await expect(pass()).resolves.toMatchObject({ resolved: true });
      expect(KEYS.map((key) => existsSync(issuePath(key)))).toEqual([false, false]);
    });

    it('recreates the worktree of a reopened issue that is gone before its coder runs', async () => {
      await setIssue('ISSUE-002', { outcome: 'pending', errorMessage: null });
      await setLevel({ phase: 'worktrees_ready' });
      await rm(issuePath('ISSUE-002'), { recursive: true, force: true });
      h.dispatches = true;
      const present: boolean[] = [];
      const enqueue = () =>
        present.push(existsSync(path.join(issuePath('ISSUE-002'), 'README.md')));
      await expect(pass({ stepDef: recordStep, enqueue })).resolves.toMatchObject({
        resolved: false,
        result: { status: 'waiting_cli' },
      });
      expect(present).toEqual([true]);
    });
  });

  /** The pass waits on a row it writes while a Retry comes: the Retry must not get in first. */
  describe('a write waiting on its row', () => {
    const planRow = (tx: DbTx) =>
      tx
        .select()
        .from(schema.taskDagPlans)
        .where(eq(schema.taskDagPlans.taskId, taskId))
        .for('update');

    const retryWhileWriting = async (lock: (tx: DbTx) => Promise<unknown>) => {
      const row = await holding(lock);
      const running = settled(pass());
      let got = true;
      try {
        expect(await waitedOn(row.pid, running)).toBe(true);
        await peer.transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '500ms'`);
          await resetStepRow(tx);
        });
      } catch (err) {
        if (!isLockNotAvailable(err)) throw err;
        got = false;
      } finally {
        await row.release();
      }
      return { retried: got, outcome: await running };
    };

    /** Both issues failed and escalated, so the level goes to the replanner. */
    const escalate = async () => {
      await setIssues({
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
        lastAdvisorAction: 'ESCALATE_TO_REPLAN',
        mergeStatus: null,
      });
      await setPlan({ reviewEnabled: true });
      h.dispatches = true;
    };
    const replannerRan = async (patch: Partial<typeof schema.cliInvocations.$inferInsert>) => {
      const [run] = await db
        .insert(schema.cliInvocations)
        .values({
          taskId,
          taskStepId: stepRowId,
          mode: 'cli',
          prompt: 'replan',
          startedAt: new Date(),
          endedAt: new Date(),
          ...patch,
        })
        .returning();
      await setPlan({ replannerInvocationId: run!.id });
    };

    const levelRow = (tx: DbTx) =>
      tx
        .select()
        .from(schema.taskDagLevels)
        .where(eq(schema.taskDagLevels.id, levelId))
        .for('update');

    it('that closes a merged level', async () => {
      await setIssue('ISSUE-002', { mergeStatus: 'clean' });
      expect((await retryWhileWriting(levelRow)).retried).toBe(false);
    });

    it('that closes an empty level', async () => {
      await setIssues({ resolution: 'supplied_by_holder' });
      expect((await retryWhileWriting(levelRow)).retried).toBe(false);
    });

    it('that names a new replanner', async () => {
      await escalate();
      expect((await retryWhileWriting(planRow)).retried).toBe(false);
    });

    it('that frees a replanner which never answered', async () => {
      await escalate();
      await replannerRan({ supersededAt: new Date() });
      expect((await retryWhileWriting(planRow)).retried).toBe(false);
    });

    it('that records a replanner decision', async () => {
      await escalate();
      await replannerRan({
        exitCode: 0,
        rawOutput:
          '```json\n{"action":"CONTINUE","reasoning":"r","skip_downstream":[],"new_levels":[]}\n```',
      });
      expect((await retryWhileWriting(planRow)).retried).toBe(false);
    });

    const issueRowOf = (key: string) => (tx: DbTx) =>
      tx
        .select()
        .from(schema.taskDagIssues)
        .where(and(eq(schema.taskDagIssues.taskId, taskId), eq(schema.taskDagIssues.issueKey, key)))
        .for('update');
    const heldUntilWritten = async (lock: (tx: DbTx) => Promise<unknown>) =>
      expect((await retryWhileWriting(lock)).retried).toBe(false);

    /** A finished run of the DAG step, ending on `reply`. */
    const ran = async (
      reply: object | null,
      patch: Partial<typeof schema.cliInvocations.$inferInsert> = {},
    ) => {
      const [run] = await db
        .insert(schema.cliInvocations)
        .values({
          taskId,
          taskStepId: stepRowId,
          mode: 'dag_parallel',
          prompt: 'work',
          exitCode: 0,
          startedAt: new Date(),
          endedAt: new Date(),
          rawOutput: reply ? `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\`` : null,
          ...patch,
        })
        .returning();
      return run!.id;
    };
    const agentRun = async (
      role: 'reviewer' | 'coder' | 'issue_advisor',
      cliInvocationId: string,
      patch: Partial<typeof schema.dagAgentRuns.$inferInsert> = {},
    ) => {
      const [run] = await db
        .insert(schema.dagAgentRuns)
        .values({
          dagIssueId: (await issueNow('ISSUE-002')).id,
          taskId,
          role,
          iteration: 0,
          status: 'running',
          cliInvocationId,
          startedAt: new Date(),
          ...patch,
        })
        .returning();
      return run!.id;
    };
    const rowOfRun = (id: string) => (tx: DbTx) =>
      tx.select().from(schema.dagAgentRuns).where(eq(schema.dagAgentRuns.id, id)).for('update');

    /** ISSUE-001 is merged and approved; ISSUE-002 is `state` with review on. */
    const underReview = async (state: Partial<typeof schema.taskDagIssues.$inferInsert>) => {
      await setPlan({ reviewEnabled: true });
      await setIssue('ISSUE-001', { resolution: 'approved' });
      await setIssue('ISSUE-002', { mergeStatus: null, ...state });
      h.dispatches = true;
    };
    const verdict = (over: object) => ({
      verdict: 'approve',
      criteria_results: [],
      issues: [],
      ...over,
    });
    const reviewed = async (reply: object | null, patch = {}) => {
      await underReview({ outcome: 'completed' });
      return agentRun('reviewer', await ran(reply, patch));
    };

    it('that marks a reviewer run read', async () => {
      await heldUntilWritten(rowOfRun(await reviewed(verdict({}))));
    });

    it('that records a review verdict', async () => {
      await reviewed(verdict({}));
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that accepts a cosmetic review with debt', async () => {
      await reviewed(
        verdict({
          verdict: 'fix_required',
          criteria_results: [{ criterion: 'c', passed: true }],
          issues: [{ severity: 'low', description: 'd' }],
        }),
      );
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that counts a fix round', async () => {
      await reviewed(
        verdict({
          verdict: 'fix_required',
          criteria_results: [{ criterion: 'c', passed: false }],
          issues: [{ severity: 'high', description: 'd' }],
        }),
      );
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that charges a killed reviewer', async () => {
      await reviewed(null, { exitCode: 137 });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that charges a stalled review', async () => {
      await underReview({ outcome: 'completed' });
      await agentRun('reviewer', await ran(verdict({})), { consumedAt: new Date() });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that records an advisor decision', async () => {
      await underReview({
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
        filesModified: ['a.ts'],
      });
      await agentRun('issue_advisor', await ran({ action: 'ACCEPT_WITH_DEBT', reasoning: 'r' }));
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that escalates an issue out of advisor attempts', async () => {
      await underReview({
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
        advisorInvocations: 2,
      });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that fails an issue no provider takes', async () => {
      await setIssue('ISSUE-002', { outcome: 'pending', mergeStatus: null });
      await setLevel({ phase: 'worktrees_ready' });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that re-queues a killed coder', async () => {
      h.dispatches = true;
      const cliInvocationId = await ran(null, { exitCode: 137 });
      await setIssue('ISSUE-002', { outcome: 'running', mergeStatus: null, cliInvocationId });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    it('that records a coder result', async () => {
      h.dispatches = true;
      const cliInvocationId = await ran({ issue_id: 'ISSUE-002', outcome: 'completed' });
      await setIssue('ISSUE-002', { outcome: 'running', mergeStatus: null, cliInvocationId });
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });

    const refusedRun = {
      exitCode: 1,
      errorMessage: `${PROVIDER_FATAL_HEADLINES.content_filter}: refused`,
    };
    const fixRound = verdict({
      verdict: 'fix_required',
      criteria_results: [{ criterion: 'c', passed: false }],
      issues: [{ severity: 'high', description: 'd' }],
    });
    /** A run read and the resolution it decides, one write: a pass refused at the issue row has not
     *  marked the run read either, so the next pass reads it again. */
    it.each([
      { name: 'an approval', reply: verdict({}) },
      {
        name: 'a cosmetic verdict',
        reply: verdict({
          verdict: 'fix_required',
          criteria_results: [{ criterion: 'c', passed: true }],
          issues: [{ severity: 'low', description: 'd' }],
        }),
      },
      { name: 'a review that is stuck', reply: fixRound, issue: { stuckCount: 2 } },
      { name: 'a review out of rounds', reply: fixRound, issue: { innerIteration: 4 } },
      { name: 'a fix round', reply: fixRound },
      { name: 'a fix round no provider takes', reply: fixRound, dispatches: false },
      { name: 'a reviewer with no verdict', reply: null },
      { name: 'a refused reviewer', reply: null, run: refusedRun },
      {
        name: 'a fix coder cut off twice',
        role: 'coder' as const,
        reply: null,
        run: { exitCode: 1, errorMessage: OUTPUT_TRUNCATION_HEADLINE, truncationRetry: true },
      },
      {
        name: 'a fix coder that never ran and no provider takes',
        role: 'coder' as const,
        reply: null,
        run: { supersededAt: new Date() },
        dispatches: false,
      },
      {
        name: 'a refused advisor',
        role: 'issue_advisor' as const,
        reply: null,
        run: refusedRun,
        issue: {
          outcome: 'failed_unrecoverable' as const,
          resolution: 'failed_unrecoverable' as const,
        },
        stepDef: recordStep,
      },
    ])('keeps a run unread until what it decides is written: $name', async (c) => {
      await underReview({ outcome: 'completed', ...c.issue });
      h.dispatches = c.dispatches ?? true;
      const id = await agentRun(c.role ?? 'reviewer', await ran(c.reply, c.run));
      const row = await holding(issueRowOf('ISSUE-002'));
      const running = settled(pass({ stepDef: c.stepDef }));
      try {
        expect(await waitedOn(row.pid, running)).toBe(true);
        const [run] = await db
          .select()
          .from(schema.dagAgentRuns)
          .where(eq(schema.dagAgentRuns.id, id));
        expect(run!.consumedAt).toBeNull();
      } finally {
        await row.release();
        await running;
      }
    });

    /** The worker picks the reset step up again. */
    const pickedUp = () =>
      peer
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, stepRowId));

    /** However far the overtaken pass got, the next one sends the fix coder and no second reviewer. */
    it.each([
      { action: 'Stop', moment: 'once the run is marked read' },
      { action: 'Retry', moment: 'once the run is marked read' },
      { action: 'Stop', moment: 'while the fix coder is dispatched' },
      { action: 'Retry', moment: 'while the fix coder is dispatched' },
    ])('still sends the fix coder when a $action lands $moment', async ({ action, moment }) => {
      const id = await reviewed(fixRound);
      const overtake = async () => {
        h.whileDispatching = undefined;
        if (action === 'Stop') return stopThenRetryAi();
        await retriedWithDag();
        await pickedUp();
      };
      const marked = moment === 'once the run is marked read';
      if (!marked) h.whileDispatching = overtake;
      await settled(pass(marked ? { db: onceRead(id, overtake) } : {}));
      await pass({ epoch: EPOCH + 1 });

      const issue = await issueNow('ISSUE-002');
      expect(issue).toMatchObject({
        reviewStatus: 'fix_required',
        innerIteration: 1,
        reviewInfraRetries: 0,
        resolution: null,
      });
      const runs = await db
        .select()
        .from(schema.dagAgentRuns)
        .where(eq(schema.dagAgentRuns.dagIssueId, issue.id))
        .orderBy(schema.dagAgentRuns.createdAt);
      expect(runs.filter((run) => run.role === 'reviewer')).toHaveLength(1);
      expect(runs.at(-1)).toMatchObject({ role: 'coder', consumedAt: null });
      const sent = await db.query.cliInvocations.findFirst({
        where: eq(schema.cliInvocations.id, runs.at(-1)!.cliInvocationId!),
      });
      expect(sent).toMatchObject({ supersededAt: null, endedAt: null });
    });

    it('that fails a fix coder no provider takes back', async () => {
      const cliInvocationId = await ran(null, { exitCode: 137 });
      await setIssue('ISSUE-002', { outcome: 'running', mergeStatus: null, cliInvocationId });
      await agentRun('coder', cliInvocationId);
      await heldUntilWritten(issueRowOf('ISSUE-002'));
    });
  });
});
