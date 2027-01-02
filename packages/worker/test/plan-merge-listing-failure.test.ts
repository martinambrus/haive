import { pushApproval } from '@haive/shared/git-origin';
import { createPlanCheckoutDb, PLAN_REPO_ID, PLAN_USER_ID } from './support/plan-checkout-db.js';
import { fixtureBase, networkGitArgs, httpOrigin } from './support/git-http.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitTemplate } from './support/git-template.js';
import { failGit, type FakeGit } from './support/fake-git.js';

const h = vi.hoisted(() => ({
  db: null as unknown,
  repo: '',
  relocate: vi.fn(),
  push: vi.fn(async () => ({})),
  recovered: [] as { before: string; err: unknown }[],
}));

vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  pushBranch: h.push,
}));
vi.mock('../src/project-state/push.js', () => ({ runProjectStatePush: async () => null }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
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
vi.mock('../src/repo/refresh.js', () => ({ checkoutHoldingTasks: async () => 0 }));
vi.mock('../src/plan/merge-baseline.js', async (original) => ({
  ...(await original<typeof import('../src/plan/merge-baseline.js')>()),
  moveAsideRecordedLeftovers: h.relocate,
}));
vi.mock('../src/plan/mirror.js', () => ({
  PlanMirrorHeldError: class extends Error {},
  flushPlanMirrorForRepository: async () => ({
    files: ['.haive-data/plan.json'],
    repoPath: h.repo,
  }),
  advancePlanBaseFromCommit: async () => {},
  recordPlanMirrorError: async () => {},
  reconcilePlanFromCheckout: async () => ({ skipped: false }),
  seedPlanBaseFromCheckout: async () => {},
  writePlanMirror: async () => {},
}));
vi.mock('../src/plan/snapshot-git.js', () => ({
  commitPlanSnapshotFiles: async () => ({ committed: false, commitSha: null }),
}));
vi.mock('../src/project-state/set-aside.js', () => ({
  MOVE_ATTEMPTS: 3,
  setAsideHaiveProjections: async () => ({ outcome: 'set-aside', kept: new Map() }),
  restoreProjectionsInTx: async () => ({ outcome: 'clean' }),
  putBackProjections: async () => {},
  restoreKeptMetadata: async () => {},
  resyncWithKeptMetadata: async () => true,
  resyncHaiveProjections: async () => {},
  recoverAfterMoveFailure: async (...args: unknown[]) => {
    h.recovered.push({ before: args[4] as string, err: args[5] });
    throw args[5];
  },
}));
vi.mock('../src/plan/merge.js', async (original) => ({
  ...(await original<typeof import('../src/plan/merge.js')>()),
  fetchOrigin: async () => {},
}));

import { integrateOrigin, pull, save } from '../src/queues/plan-mirror-queue.js';
import { planMergeWorktreePath } from '../src/plan/merge.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const LISTING = [
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=dirty',
  '--name-only',
  '--diff-filter=U',
];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', networkGitArgs(args), { cwd, env: ENV, encoding: 'utf8' }).trim();

let shim: FakeGit | null = null;

/** local and origin each hold one commit the other lacks, both editing a.txt. */
const template = gitTemplate(async (root) => {
  const origin = path.join(root, 'origin');
  const local = path.join(root, 'local');
  execFileSync('git', ['init', '-q', '-b', 'main', origin], { env: ENV });
  git(origin, 'config', 'gc.auto', '0');
  writeFileSync(path.join(origin, 'a.txt'), 'a\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'base');
  execFileSync('git', ['clone', '-q', httpOrigin(origin), local], { env: ENV });
  git(local, 'config', 'gc.auto', '0');
  writeFileSync(path.join(origin, 'a.txt'), 'theirs\n');
  git(origin, 'commit', '-qam', 'theirs');
  writeFileSync(path.join(local, 'a.txt'), 'mine\n');
  git(local, 'commit', '-qam', 'mine');
  git(local, 'fetch', '-q', 'origin');
}, fixtureBase);

const hasScratch = () =>
  git(h.repo, 'worktree', 'list', '--porcelain').includes(planMergeWorktreePath(h.repo));

beforeEach(async () => {
  vi.clearAllMocks();
  h.recovered = [];
  const root = (await template.copy()).dir;
  h.repo = path.join(root, 'local');
  h.db = createPlanCheckoutDb(h.repo);
});

afterEach(async () => {
  await shim?.restore();
  shim = null;
});

describe('a Save or Pull merge whose unmerged listing fails', () => {
  it('rejects with the failed listing, leaving no scratch worktree and HEAD where it was', async () => {
    const before = git(h.repo, 'rev-parse', 'HEAD');
    shim = await failGit(LISTING);
    await expect(
      integrateOrigin({
        repositoryId: PLAN_REPO_ID,
        repoPath: h.repo,
        branch: 'main',
        userId: PLAN_USER_ID,
        identity: COMMIT_ENV,
        kept: new Map(),
      }),
    ).rejects.toThrow(/git diff .* failed in /);
    await shim.restore();
    shim = null;
    expect(hasScratch()).toBe(false);
    expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('hands Save the failure while HEAD is still where the recovery will look for it', async () => {
    const before = git(h.repo, 'rev-parse', 'HEAD');
    shim = await failGit(LISTING);
    await expect(
      save({
        repositoryId: PLAN_REPO_ID,
        userId: PLAN_USER_ID,
        push: true,
        pushApproval: pushApproval(git(h.repo, 'remote', 'get-url', 'origin')),
      } as Parameters<typeof save>[0]),
    ).rejects.toThrow(/git diff .* failed in /);
    await shim.restore();
    shim = null;
    expect(h.recovered).toHaveLength(1);
    expect(h.recovered[0]!.before).toBe(before);
    expect(String(h.recovered[0]!.err)).toMatch(/git diff .* failed in /);
    expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(hasScratch()).toBe(false);
  });
});

describe.each(['save', 'pull'])('%s with origin ahead', (operation) => {
  it.each(['locked', 'unfinished'])('lands without touching the %s scratch', async (kind) => {
    git(h.repo, 'reset', '--hard', 'HEAD~');
    const before = git(h.repo, 'rev-parse', 'HEAD');
    const scratch = planMergeWorktreePath(h.repo);
    const unfinished = kind === 'unfinished';
    git(h.repo, 'worktree', 'add', '--detach', ...(unfinished ? ['--no-checkout'] : []), scratch);
    if (!unfinished) git(h.repo, 'worktree', 'lock', scratch);
    const admin = git(scratch, 'rev-parse', '--absolute-git-dir');
    writeFileSync(path.join(scratch, 'notes'), 'keep');
    const payload = {
      repositoryId: PLAN_REPO_ID,
      userId: PLAN_USER_ID,
      push: true,
      pushApproval: pushApproval(git(h.repo, 'remote', 'get-url', 'origin')),
    };
    if (operation === 'save') {
      expect(await save(payload)).toMatchObject({ pushed: true });
      expect(h.push).toHaveBeenCalledWith(
        expect.objectContaining({ sha: git(h.repo, 'rev-parse', 'HEAD') }),
      );
    } else {
      expect(await pull(payload)).toMatchObject({ pulled: { fastForwarded: true } });
    }
    expect(git(h.repo, 'show', 'HEAD:a.txt')).toBe('theirs');
    expect(git(scratch, 'rev-parse', 'HEAD')).toBe(before);
    expect(readFileSync(path.join(scratch, 'notes'), 'utf8')).toBe('keep');
    expect(existsSync(path.join(admin, 'locked'))).toBe(!unfinished);
    expect(existsSync(path.join(admin, 'index'))).toBe(!unfinished);
    expect(h.relocate).not.toHaveBeenCalled();
  });
});
