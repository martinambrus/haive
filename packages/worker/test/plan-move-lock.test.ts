import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import * as gitPush from '../src/repo/git-push.js';
import { fixtureBase, httpOrigin } from './support/git-http.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';

const h = vi.hoisted(() => ({
  db: null as unknown,
  repo: '',
  locked: false,
  lockRequests: [] as string[],
  handBacks: [] as {
    locked: boolean;
    dir: string;
    before: string;
    strict?: boolean;
    tip?: string;
  }[],
  removes: 0,
  switchUnderLock: false,
  resetUnderLock: false,
  setAside: vi.fn(),
  restore: 'clean' as 'clean' | 'retry' | 'refused' | 'throw',
  holding: 0,
  leftoverHandles: [] as unknown[],
  transactions: [] as unknown[],
  transactionActive: false,
  reports: [] as boolean[],
  indexHeld: false,
  leftoverFailure: null as { afterReport: boolean; error: unknown } | null,
  commits: 0,
  finish: false,
}));

vi.mock('../src/project-state/push.js', () => ({ runProjectStatePush: async () => {} }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  lockRepositoryTasksKey: async () => {
    h.locked = true;
    const { execFileSync: run } = await import('node:child_process');
    h.lockRequests.push(
      run('git', ['worktree', 'list', '--porcelain'], { cwd: h.repo, encoding: 'utf8' }),
    );
  },
}));
vi.mock('@haive/shared/plan', async (original) => ({
  ...(await original<typeof import('@haive/shared/plan')>()),
  lockPlanMerge: async () => {},
}));
vi.mock('../src/secrets/user-git-identity.js', () => ({
  resolveGitEnv: async () => ({
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@haive.local',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@haive.local',
  }),
}));
vi.mock('../src/repo/refresh.js', () => ({ checkoutHoldingTasks: async () => h.holding }));
vi.mock('../src/plan/merge-baseline.js', async (original) => ({
  ...(await original<typeof import('../src/plan/merge-baseline.js')>()),
  moveAsideRecordedLeftovers: async (
    db: unknown,
    _repo: string,
    _tree: string,
    _branch: string,
    afterCommit?: (mark: () => Promise<void>) => void,
  ) => {
    h.leftoverHandles.push(db);
    if (h.leftoverFailure && !h.leftoverFailure.afterReport) throw h.leftoverFailure.error;
    afterCommit?.(async () => {
      h.reports.push(h.transactionActive);
    });
    if (h.indexHeld) throw new Error('index held');
    if (h.leftoverFailure) throw h.leftoverFailure.error;
  },
}));
vi.mock('../src/plan/mirror.js', () => ({
  PlanMirrorHeldError: class extends Error {},
  flushPlanMirrorForRepository: async () => ({ files: [], repoPath: h.repo }),
  advancePlanBaseFromCommit: async () => {},
  recordPlanMirrorError: async () => {},
  reconcilePlanFromCheckout: async () => {
    if (!h.finish) throw new Error('stop after the move');
  },
  seedPlanBaseFromCheckout: async () => {},
  writePlanMirror: async () => {},
}));
vi.mock('../src/plan/snapshot-git.js', () => ({
  commitPlanSnapshotFiles: async () => ({ committed: false, commitSha: null }),
}));
vi.mock('../src/project-state/set-aside.js', () => ({
  MOVE_ATTEMPTS: 3,
  setAsideHaiveProjections: h.setAside,
  restoreProjectionsInTx: async () => {
    if (h.resetUnderLock) git(h.repo, 'reset', '--hard', 'HEAD~1');
    if (h.switchUnderLock) git(h.repo, 'switch', '-qc', 'dev');
    if (h.restore === 'throw') throw new Error('restore blew up');
    return h.restore === 'refused'
      ? { outcome: 'refused', reason: 'files in the way' }
      : { outcome: h.restore };
  },
  putBackProjections: async () => {},
  restoreKeptMetadata: async () => {},
  resyncWithKeptMetadata: async () => true,
  resyncHaiveProjections: async () => {},
  recoverAfterMoveFailure: async (...args: unknown[]) => {
    throw args[5];
  },
}));
vi.mock('../src/plan/merge.js', async (original) => {
  const real = await original<typeof import('../src/plan/merge.js')>();
  return {
    ...real,
    fetchOrigin: async () => {},
    removePlanMergeWorktree: async (repoPath: string) => {
      h.removes += 1;
      await real.removePlanMergeWorktree(repoPath);
    },
  };
});
vi.mock('../src/step-engine/git-merge.js', async (original) => {
  const real = await original<typeof import('../src/step-engine/git-merge.js')>();
  return {
    ...real,
    handBackAfterMove: async (dir: string, before: string, strict?: boolean, tip?: string) => {
      h.handBacks.push({ locked: h.locked, dir, before, strict, tip });
      await real.handBackAfterMove(dir, before, strict, tip);
    },
  };
});

import { integrateOrigin } from '../src/queues/plan-mirror-queue.js';
import { planMergeStep } from '../src/step-engine/steps/plan/01-plan-merge.js';
import {
  commitMerge,
  divergence,
  ensurePlanMergeWorktree,
  mergeOriginInto,
  planRevisionBase,
  planMergeWorktreePath,
} from '../src/plan/merge.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
const COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};

let root = '';
let origin = '';

/** local and origin each hold one commit the other lacks; `conflict` makes both edit the same file. */
function fixture(conflict: boolean): void {
  root = mkdtempSync(path.join(fixtureBase, 'plan-move-lock-'));
  origin = path.join(root, 'origin');
  h.repo = path.join(root, 'local');
  execFileSync('git', ['init', '-q', '-b', 'main', origin], { env: ENV });
  git(origin, 'config', 'gc.auto', '0');
  writeFileSync(path.join(origin, 'a.txt'), 'a\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'base');
  execFileSync('git', ['clone', '-q', httpOrigin(origin), h.repo], { env: ENV });
  git(h.repo, 'config', 'gc.auto', '0');
  writeFileSync(path.join(origin, conflict ? 'a.txt' : 'theirs.txt'), 'theirs\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'theirs');
  writeFileSync(path.join(h.repo, conflict ? 'a.txt' : 'mine.txt'), 'mine\n');
  git(h.repo, 'add', '-A');
  git(h.repo, 'commit', '-qm', 'mine');
  git(h.repo, 'fetch', '-q', 'origin');
}

const worktrees = () => git(h.repo, 'worktree', 'list', '--porcelain');
const hasScratch = (listing: string) => listing.includes(planMergeWorktreePath(h.repo));

const repositoryId = '00000000-0000-4000-8000-000000000001';
const run = () =>
  integrateOrigin({
    repositoryId,
    repoPath: h.repo,
    branch: 'main',
    userId: 'u1',
    identity: COMMIT_ENV,
    kept: new Map(),
  });

beforeEach(() => {
  h.finish = false;
  h.locked = false;
  h.lockRequests = [];
  h.handBacks = [];
  h.removes = 0;
  h.switchUnderLock = false;
  h.resetUnderLock = false;
  h.setAside.mockReset().mockResolvedValue({ outcome: 'set-aside', kept: new Map() });
  h.restore = 'clean';
  h.holding = 0;
  h.leftoverHandles = [];
  h.transactions = [];
  h.reports = [];
  h.indexHeld = false;
  h.leftoverFailure = null;
  h.commits = 0;
  h.transactionActive = false;
  const db = {
    transaction: async (fn: (conn: unknown) => Promise<unknown>) => {
      try {
        const tx = { select: db.select };
        h.transactions.push(tx);
        h.transactionActive = true;
        const result = await fn(tx);
        h.commits++;
        return result;
      } finally {
        h.locked = false;
        h.transactionActive = false;
      }
    },
    insert: () => ({ values: async () => {} }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  };
  h.db = db;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('a Save/Pull landing', () => {
  it('removes a newly created scratch even when checkout normalization makes it dirty', async () => {
    fixture(false);
    writeFileSync(path.join(h.repo, 'crlf'), 'one\r\n');
    git(h.repo, 'add', 'crlf');
    writeFileSync(path.join(h.repo, '.gitattributes'), 'crlf text eol=lf\n');
    git(h.repo, 'add', '.gitattributes');
    git(h.repo, 'commit', '-qm', 'normalize on checkout');
    await expect(run()).resolves.toMatchObject({ landed: true });
    expect(hasScratch(worktrees())).toBe(false);
  });

  it.each(['refused', 'blocked'] as const)(
    'keeps an idle scratch commit when landing is %s',
    async (mode) => {
      fixture(false);
      const before = git(h.repo, 'rev-parse', 'HEAD');
      const wt = await ensurePlanMergeWorktree(h.repo);
      git(wt, 'commit', '--allow-empty', '-qm', 'unlanded');
      const saved = git(wt, 'rev-parse', 'HEAD');
      if (mode === 'refused') {
        h.restore = 'refused';
        await expect(run()).resolves.toMatchObject({ landed: false, refused: 'files in the way' });
      } else {
        writeFileSync(path.join(h.repo, 'theirs.txt'), 'blocking file');
        await expect(run()).rejects.toThrow(/theirs.txt/);
      }
      expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(before);
      expect(worktrees()).toContain('HEAD ' + saved);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(saved);
      expect(worktrees()).not.toContain('plan-confirm-');
      if (mode === 'refused') {
        h.restore = 'clean';
        await expect(run()).resolves.toMatchObject({ landed: true });
        expect(git(h.repo, 'show', '-s', '--format=%P', 'HEAD')).toBe(
          before + ' ' + git(h.repo, 'rev-parse', 'origin/main'),
        );
        expect(git(wt, 'rev-parse', 'HEAD')).toBe(saved);
      }
    },
  );

  it.each(['committed', 'staged'])(
    'never lands a failed conversation’s %s answer',
    async (state) => {
      fixture(true);
      const fake = createFakeDb({ tasks: schema.tasks });
      fake.insert(schema.tasks, {
        id: '00000000-0000-4000-8000-000000000002',
        type: 'plan_merge',
        userId: '00000000-0000-4000-8000-000000000003',
        title: 'Merge',
        repositoryId,
        status: 'failed',
      });
      h.db = fake.db;
      const before = git(h.repo, 'rev-parse', 'HEAD');
      const wt = await ensurePlanMergeWorktree(h.repo);
      expect((await mergeOriginInto(wt, 'main', false, COMMIT_ENV)).conflicts).toEqual(['a.txt']);
      writeFileSync(path.join(wt, 'a.txt'), 'unconfirmed');
      git(wt, 'add', 'a.txt');
      if (state === 'committed') await commitMerge(wt, 'answer', COMMIT_ENV);
      const saved = git(wt, 'rev-parse', 'HEAD');
      const out = await run();
      expect.soft(out).toMatchObject({ landed: false, conflict: { paths: ['a.txt'] } });
      expect.soft(git(h.repo, 'rev-parse', 'HEAD')).toBe(before);
      expect(hasScratch(worktrees())).toBe(true);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(saved);
      expect(git(wt, 'show', ':a.txt')).toBe('unconfirmed');
    },
  );

  it('lets go of the creation lock before the hand-back and the scratch worktree is gone before it is asked for', async () => {
    fixture(false);
    const before = git(h.repo, 'rev-parse', 'HEAD');
    const out = await run();
    expect(out.landed).toBe(true);
    // Moved aside and reported in a transaction of its own, before the merge's.
    expect(h.transactions).toHaveLength(2);
    expect(h.leftoverHandles).toEqual([h.transactions[0]]);
    expect(h.reports).toEqual([false]);
    expect(h.removes).toBe(1);
    expect(h.lockRequests).toHaveLength(1);
    expect(hasScratch(h.lockRequests[0]!)).toBe(false);
    expect(h.handBacks).toEqual([{ locked: false, dir: h.repo, before }]);
    expect(hasScratch(worktrees())).toBe(false);
    expect(out).not.toHaveProperty('movedFrom');
  });

  it.each([
    ['conflict', true, 'clean', 0, 0, 1],
    ['held', false, 'clean', 1, 1, 1],
    ['refused', false, 'refused', 0, 1, 1],
    ['retry', false, 'retry', 0, 3, 3],
    ['throw', false, 'throw', 0, 1, 1],
  ] as const)(
    'removes the scratch worktree exactly once per exit on %s and hands nothing back',
    async (kind, conflict, restore, holding, locks, removes) => {
      fixture(conflict);
      h.restore = restore;
      h.holding = holding;
      const out = await run().catch((err: unknown) => err);
      if (kind === 'throw') {
        expect(out).toBeInstanceOf(Error);
        // The merge's failure cannot take back the report of what was already moved aside.
        expect(h.reports).toEqual([false]);
      } else expect((out as { landed: boolean }).landed).toBe(false);
      expect(h.removes).toBe(removes);
      expect(h.lockRequests).toHaveLength(locks);
      for (const listing of h.lockRequests) expect(hasScratch(listing)).toBe(false);
      expect(hasScratch(worktrees())).toBe(false);
      expect(h.handBacks).toEqual([]);
    },
  );
});

describe('a Save/Pull whose leftovers left the index held', () => {
  it('commits and marks the report, then fails with the worktree kept', async () => {
    fixture(false);
    h.indexHeld = true;
    await expect(run()).rejects.toThrow('index held');
    expect(h.transactions).toHaveLength(1);
    expect(h.reports).toEqual([false]);
    expect(h.removes).toBe(0);
    expect(hasScratch(worktrees())).toBe(true);
  });
});

describe('a leftovers failure at the report boundary', () => {
  it('rolls back immediately when no report has been written', async () => {
    fixture(false);
    const error = new Error('report write failed');
    h.leftoverFailure = { afterReport: false, error };
    await expect(run()).rejects.toBe(error);
    expect(h.commits).toBe(0);
    expect(h.reports).toEqual([]);
    expect(h.removes).toBe(0);
  });

  it.each([new Error('after the report'), null, undefined, false])(
    'commits and marks the report before rethrowing %s',
    async (error) => {
      fixture(false);
      h.leftoverFailure = { afterReport: true, error };
      await expect(run()).rejects.toBe(error);
      expect(h.commits).toBe(1);
      expect(h.reports).toEqual([false]);
      expect(h.transactions).toHaveLength(1);
      expect(h.removes).toBe(0);
      expect(hasScratch(worktrees())).toBe(true);
    },
  );
});

async function confirm(switchBeforeApply = false) {
  const wt = await ensurePlanMergeWorktree(h.repo);
  await mergeOriginInto(wt, 'main', (await divergence(h.repo, 'main')).unrelated, COMMIT_ENV);
  await commitMerge(wt, 'Merge origin/main', COMMIT_ENV);
  const ctx = {
    db: h.db,
    repoPath: h.repo,
    taskId: 't1',
    taskStepId: 's1',
    userId: 'u1',
  } as StepContext;
  const detected = {
    pushOrigin: { originUrl: httpOrigin(origin) },
    repositoryId: 'r1',
    branch: 'main',
    worktreePath: wt,
    worktreeRelPath: 'merge',
    unrelated: false,
    conflicts: [],
    undecodable: 0,
    attempts: 0,
    transcript: [],
    pendingGuidance: null,
    mergeOpen: false,
  } as Parameters<typeof planMergeStep.apply>[1]['detected'];
  if (switchBeforeApply) git(h.repo, 'switch', '-qc', 'dev');
  return planMergeStep.apply(ctx, {
    detected,
    formValues: { decision: 'confirm' },
    iteration: 0,
    previousIterations: [],
    llmOutput: undefined,
  });
}

describe('a confirm landing', () => {
  it('can revise then confirm after a reset and new commit without restoring the dropped tip', async () => {
    fixture(false);
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskEvents: schema.taskEvents,
      repositories: schema.repositories,
    });
    const taskId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    fake.insert(schema.tasks, {
      id: taskId,
      userId,
      repositoryId,
      type: 'plan_merge',
      status: 'running',
      title: 'Merge',
    });
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId,
      name: 'repo',
      storagePath: h.repo,
    });
    const ctx = {
      db: fake.db,
      repoPath: h.repo,
      userId,
      taskId,
      taskStepId: crypto.randomUUID(),
    } as unknown as StepContext;
    const turn = async (decision: 'confirm' | 'revise') =>
      planMergeStep.apply(ctx, {
        detected: await planMergeStep.detect!(ctx),
        formValues: { decision },
        iteration: 0,
        previousIterations: [],
        llmOutput: undefined,
      });
    const push = vi
      .spyOn(gitPush, 'pushBranch')
      .mockResolvedValue({ pushed: true, remote: 'origin', branch: 'main' });
    h.finish = true;
    const dropped = git(h.repo, 'rev-parse', 'HEAD');
    const parked = await planMergeStep.detect!(ctx);
    expect(git(parked.worktreePath, 'rev-parse', 'HEAD^1')).toBe(dropped);
    git(h.repo, 'reset', '--hard', 'HEAD~1');
    git(h.repo, 'commit', '--allow-empty', '-qm', 'replacement');
    const current = git(h.repo, 'rev-parse', 'HEAD');
    await expect(turn('confirm')).resolves.toMatchObject({
      pushed: false,
      continueRequested: true,
      summary: expect.stringMatching(/checkout moved back/i),
    });
    expect(push).not.toHaveBeenCalled();
    await expect(turn('revise')).resolves.toMatchObject({ continueRequested: true });
    await expect(turn('confirm')).resolves.toMatchObject({ landed: true, pushed: true });
    expect(push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sha: git(h.repo, 'rev-parse', 'HEAD') }),
    );
    expect(git(h.repo, 'rev-parse', 'HEAD^1')).toBe(current);
    expect(git(h.repo, 'rev-list', 'HEAD').split('\n')).not.toContain(dropped);
  });

  it.each(['parked', 'locked', 'legacy', 'legacy checkout merge', 'legacy origin merge'])(
    'refuses Confirm after a checkout reset (%s)',
    async (when) => {
      fixture(false);
      if (when === 'legacy checkout merge') {
        git(h.repo, 'switch', '-qc', 'side');
        git(h.repo, 'commit', '--allow-empty', '-qm', 'side');
        git(h.repo, 'switch', '-q', 'main');
        git(h.repo, 'merge', '--no-ff', '-qm', 'checkout merge', 'side');
      } else if (when === 'legacy origin merge') {
        git(h.repo, 'merge', '--no-ff', '-qm', 'checkout merge', 'origin/main');
        git(origin, 'commit', '--allow-empty', '-qm', 'another incoming change');
        git(h.repo, 'fetch', '-q', 'origin');
      }
      const wt = await ensurePlanMergeWorktree(h.repo);
      await mergeOriginInto(wt, 'main', false, COMMIT_ENV);
      const answer = git(wt, 'rev-parse', 'HEAD');
      const reset = git(h.repo, 'rev-parse', 'HEAD~1');
      if (when.startsWith('legacy')) git(wt, 'update-ref', '-d', 'refs/worktree/haive-plan-base');
      if (when === 'locked') h.resetUnderLock = true;
      else git(h.repo, 'reset', '--hard', reset);

      const out = await confirm().catch((err: unknown) => err);
      expect.soft(git(h.repo, 'rev-parse', 'HEAD')).toBe(reset);
      expect.soft(out).toMatchObject({
        landed: false,
        pushed: false,
        continueRequested: true,
        summary: expect.stringMatching(
          /checkout moved back.*revise.*“Change something”.*Discard.*cancel/i,
        ),
      });
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(answer);
      expect(await planRevisionBase(h.repo, 'main')).toBe(reset);
    },
  );

  it.each(['form wait', 'locked recheck'])(
    'refuses a switch during the %s before landing the plan',
    async (when) => {
      fixture(false);
      const before = git(h.repo, 'rev-parse', 'main');
      h.switchUnderLock = when === 'locked recheck';
      await expect.soft(confirm(when === 'form wait')).rejects.toThrow(/main.*dev/);
      expect(git(h.repo, 'branch', '--show-current')).toBe('dev');
      expect(git(h.repo, 'rev-parse', 'main')).toBe(before);
      expect(git(h.repo, 'rev-parse', 'dev')).toBe(before);
      expect(h.handBacks).toEqual([]);
      if (when === 'form wait') expect(h.setAside).not.toHaveBeenCalled();
    },
  );

  it.each(['drop', 'amend', 'legacy', 'legacy drop'])(
    'refuses a divergent checkout after %s',
    async (change) => {
      fixture(false);
      git(h.repo, 'switch', '-qc', 'side');
      git(h.repo, 'commit', '--allow-empty', '-qm', 'side');
      git(h.repo, 'switch', '-q', 'main');
      git(h.repo, 'merge', '--no-ff', '-qm', 'checkout merge', 'side');
      const wt = await ensurePlanMergeWorktree(h.repo);
      await mergeOriginInto(wt, 'main', false, COMMIT_ENV);
      const sha = git(wt, 'rev-parse', 'HEAD');
      if (change.startsWith('legacy')) git(wt, 'update-ref', '-d', 'refs/worktree/haive-plan-base');
      if (change.endsWith('drop')) git(h.repo, 'reset', '--hard', 'HEAD~1');
      git(h.repo, 'commit', change === 'amend' ? '--amend' : '--allow-empty', '-qm', 'new tip');
      const current = git(h.repo, 'rev-parse', 'HEAD');

      if (change === 'legacy') {
        await expect(confirm()).rejects.toThrow(/could not be fast-forwarded/);
      } else {
        await expect.soft(planRevisionBase(h.repo, 'main')).resolves.toBe(current);
        await expect.soft(confirm()).resolves.toMatchObject({
          landed: false,
          pushed: false,
          continueRequested: true,
          summary: expect.stringMatching(/checkout moved back/i),
        });
      }
      expect.soft(git(h.repo, 'rev-parse', 'HEAD')).toBe(current);
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha);
    },
  );

  it('confirms a resolved merge on top of a later checkout commit', async () => {
    fixture(true);
    const wt = await ensurePlanMergeWorktree(h.repo);
    expect((await mergeOriginInto(wt, 'main', false, COMMIT_ENV)).conflicts).toEqual(['a.txt']);
    writeFileSync(path.join(wt, 'a.txt'), 'chosen resolution\n');
    git(wt, 'add', 'a.txt');
    const answer = await commitMerge(wt, 'resolved', COMMIT_ENV);
    writeFileSync(path.join(h.repo, 'mine.txt'), 'later edit\n');
    git(h.repo, 'add', 'mine.txt');
    git(h.repo, 'commit', '-am', 'meanwhile');
    const current = git(h.repo, 'rev-parse', 'HEAD');

    await expect(confirm()).rejects.toThrow('stop after the move');
    expect(git(h.repo, 'rev-parse', 'HEAD^1')).toBe(current);
    expect(git(h.repo, 'merge-base', 'HEAD', answer)).toBe(answer);
    expect(git(h.repo, 'show', 'HEAD:a.txt')).toBe('chosen resolution');
    expect(git(h.repo, 'show', 'HEAD:mine.txt')).toBe('later edit');
  });

  it('hands back once, after the transaction has let go of the creation lock', async () => {
    fixture(false);
    const before = git(h.repo, 'rev-parse', 'HEAD');
    await expect(confirm()).rejects.toThrow('stop after the move');
    expect(h.lockRequests).toHaveLength(1);
    expect(h.handBacks).toEqual([{ locked: false, dir: h.repo, before }]);
  });
});

it.each([
  ['Save/Pull', 'partial', /timed out|interrupted/],
  ['confirm', 'partial', /timed out|interrupted/],
  ['Save/Pull', 'moved', /timed out|interrupted/],
  ['confirm', 'locked', /index\.lock/],
  ['confirm', 'thrown', /merge threw after writing/],
  ['Save/Pull', 'third commit', /moved to another commit/],
] as const)('recovers the pinned %s landing after Git fails (%s)', async (site, mode, reason) => {
  fixture(false);
  const before = git(h.repo, 'rev-parse', 'HEAD');
  const real = gitPush.gitRun;
  let tip: string | undefined;
  const spy = vi.spyOn(gitPush, 'gitRun').mockImplementation(async (...args) => {
    if (args[0] !== h.repo || !args[1].includes('--ff-only')) return real(...args);
    tip = args[1].at(-1);
    if (mode === 'moved') await real(...args);
    else if (mode === 'third commit') git(h.repo, 'commit', '--allow-empty', '-qm', 'third');
    else await writeFileNoFollow(h.repo, 'theirs.txt', 'partial');
    if (mode === 'thrown') throw new Error('merge threw after writing');
    if (mode === 'locked') await writeFileNoFollow(h.repo, '.git/index.lock', 'pending');
    return { code: 124, stdout: '', stderr: 'git merge timed out' };
  });
  try {
    await expect(site === 'confirm' ? confirm() : run()).rejects.toThrow(reason);
    if (mode === 'third commit') {
      expect(git(h.repo, 'log', '-1', '--format=%s')).toBe('third');
      expect(h.handBacks).toEqual([]);
      return;
    }
    expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(mode === 'moved' ? tip : before);
    expect(tip).toMatch(/^[a-f0-9]{40,64}$/);
    expect(h.handBacks).toEqual(
      mode === 'locked' ? [] : [{ locked: true, dir: h.repo, before, strict: true, tip }],
    );
  } finally {
    spy.mockRestore();
  }
});
