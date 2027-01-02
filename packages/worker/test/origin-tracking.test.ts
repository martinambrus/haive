import { pushApproval } from '@haive/shared/git-origin';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@haive/shared';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { fetchBundleTarget } from '../scripts/advance-bundle-items.js';
import {
  MAX_PLAN_DEEPEN_COMMITS,
  divergence,
  ensurePlanMergeWorktree,
  fetchOrigin,
  landPlanMerge,
  mergeOriginInto,
  planMergeWorktreePath,
  resolvedWithOrigin,
} from '../src/plan/merge.js';
import * as database from '../src/db.js';
import * as mirror from '../src/plan/mirror.js';
import * as snapshot from '../src/plan/snapshot-git.js';
import * as stateRefresh from '../src/project-state/refresh.js';
import * as stateCommit from '../src/project-state/commit.js';
import { saveHaiveData } from '../src/project-state/save.js';
import * as projections from '../src/project-state/set-aside.js';
import { integrateOrigin, pull, save } from '../src/queues/plan-mirror-queue.js';
import { planMergeStep } from '../src/step-engine/steps/plan/01-plan-merge.js';
import { runBundleGitSyncTick } from '../src/repo/bundle-sync.js';
import { gitRun } from '../src/repo/git-exec.js';
import * as transport from '../src/repo/git-push.js';
import { fastForward } from '../src/repo/refresh.js';
import * as merge from '../src/step-engine/git-merge.js';
import { bundleResyncStep } from '../src/step-engine/steps/onboarding-upgrade/00-bundle-resync.js';
import { onboardingPushStep } from '../src/step-engine/steps/onboarding/13-onboarding-push.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, identity } from './support/nested-repo.js';

// Keep each site's fetch arguments intact and use the local bare origin without a network.
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  detectOrigin: async () => true,
  pushOriginSnapshot: async (cwd: string) => ({
    originUrl: await git(cwd, 'remote', 'get-url', 'origin'),
  }),
  getOriginIdentities: async (cwd: string) => ({
    identities: [await git(cwd, 'remote', 'get-url', 'origin')],
    withheld: false,
  }),
  getOriginUrl: async (cwd: string) => git(cwd, 'remote', 'get-url', 'origin'),
  originGitRun: (cwd: string, args: string[], _owner: unknown, env?: Record<string, string>) =>
    gitRun(cwd, args, env, { allowFileTransport: true }),
}));
vi.mock('../src/repo/bundle-git.js', () => ({
  bundleGitAuth: async () => ({ argv: [], env: {}, secret: null }),
}));

async function git(cwd: string, ...args: string[]) {
  const result = await gitRun(cwd, ['-c', 'gc.auto=0', ...args], identity, {
    allowFileTransport: true,
  });
  if (result.code !== 0) throw new Error(`Fixture git failed with exit ${result.code}`);
  return result.stdout.trim();
}

const template = gitTemplate(async (root) => {
  const origin = path.join(root, 'origin.git');
  const local = path.join(root, 'local');
  await git(root, 'init', '-b', 'main', 'seed');
  await git(root, '-C', 'seed', 'commit', '--allow-empty', '-m', 'base');
  await git(root, '-C', 'seed', 'branch', 'develop');
  await git(root, 'clone', '--bare', 'seed', origin);
  // A plain local path would make Git ignore the depth limit.
  await git(root, 'clone', '--depth', '1', '--branch', 'main', pathToFileURL(origin).href, local);
  await git(local, 'switch', '-c', 'develop');
  const before = await git(local, 'rev-parse', 'HEAD');
  const tip = await git(origin, 'commit-tree', 'main^{tree}', '-p', before, '-m', 'advance');
  await git(origin, 'update-ref', 'refs/heads/develop', tip);
  // A tag inside the fetched history: a fetch must not auto-follow it into the clone.
  await git(origin, 'update-ref', 'refs/tags/develop-tip', tip);
  return { before, tip };
});

const tracking = 'refs/remotes/origin/develop';
const refspec = '+refs/heads/main:refs/remotes/origin/main';

async function checkout() {
  const {
    dir,
    data: { before, tip },
  } = await template.copy();
  const local = path.join(dir, 'local');
  expect(await git(local, 'config', '--get-all', 'remote.origin.fetch')).toBe(refspec);
  async function checkTracking() {
    expect(await git(local, 'rev-parse', tracking)).toBe(tip);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(before);
    expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(await git(local, 'config', '--get-all', 'remote.origin.fetch')).toBe(refspec);
    expect(await git(local, 'tag', '-l')).toBe('');
  }
  return { local, before, tip, checkTracking };
}

it.each([syncBaseStep, onboardingPushStep])(
  '$metadata.id compares develop even when the shallow clone only tracks main',
  async (step) => {
    const { local, checkTracking } = await checkout();
    expect(await step.detect!(gateContext(local))).toMatchObject({
      fetchOk: true,
      branchName: 'origin/develop',
      aheadBy: 0,
      behindBy: 1,
    });
    await checkTracking();
  },
);

it('base sync replaces a tracking ref that origin no longer descends from', async () => {
  const { local, before, checkTracking } = await checkout();
  // A force-pushed origin: the stale tracking ref is not an ancestor of the new tip.
  const stale = await git(local, 'commit-tree', 'HEAD^{tree}', '-p', before, '-m', 'rewritten');
  await git(local, 'update-ref', tracking, stale);
  expect(await syncBaseStep.detect!(gateContext(local))).toMatchObject({
    fetchOk: true,
    branchName: 'origin/develop',
    aheadBy: 0,
    behindBy: 1,
  });
  await checkTracking();
});

it('plan merge compares against the new develop tip instead of a stale tracking ref', async () => {
  const { local, before, checkTracking } = await checkout();
  await git(local, 'update-ref', tracking, before);
  const result = await fetchOrigin({ ...gateContext(local), branch: 'develop' });
  expect(await divergence(local, 'develop', result)).toEqual({
    ahead: 0,
    behind: 1,
    unrelated: false,
  });
  await checkTracking();
});

it('plan merge reads and merges origin/develop by full name when a tag shares that name', async () => {
  const { local, before, tip } = await checkout();
  // `git rev-parse origin/develop` prefers refs/tags/origin/develop over the tracking ref.
  await git(local, 'update-ref', 'refs/tags/origin/develop', before);
  const result = await fetchOrigin({ ...gateContext(local), branch: 'develop' });
  expect(await divergence(local, 'develop', result)).toEqual({
    ahead: 0,
    behind: 1,
    unrelated: false,
  });
  const worktree = await ensurePlanMergeWorktree(local);
  const attempt = await mergeOriginInto(worktree, 'develop', false, identity);
  expect(attempt.clean).toBe(true);
  expect(await git(worktree, 'show', '-s', '--format=%P', 'HEAD')).toBe(`${before} ${tip}`);
  expect(await git(worktree, 'show', '-s', '--format=%s', 'HEAD')).toBe(
    "Merge remote-tracking branch 'origin/develop' into HEAD",
  );
});

function forkAt(distance: number) {
  return gitTemplate(async (root) => {
    const { dir, data } = await template.copy();
    const origin = path.join(dir, 'origin.git');
    // Build the whole first-parent chain in one process so the real depth limit stays cheap to test.
    const commit = 'commit refs/heads/main\ncommitter T <t@haive.local> now\ndata 4\nmain\n';
    const input = Buffer.from(
      `${commit}from ${data.before}\n\n${(commit + '\n').repeat(distance - 1)}`,
    );
    expect(
      (await gitRun(origin, ['fast-import', '--quiet', '--date-format=now'], identity, { input }))
        .code,
    ).toBe(0);
    const main = await git(origin, 'rev-parse', 'main');
    await git(
      root,
      'clone',
      '--depth',
      '1',
      '--branch',
      'main',
      pathToFileURL(origin).href,
      'local',
    );
    await git(root, '-C', 'local', 'switch', '-c', 'develop');
    return { origin, main, base: data.before, tip: data.tip };
  });
}

// The first 50 commits still leave the fork just beyond the shallow boundary.
const fork = forkAt(51);
const distantFork = forkAt(151);
const atLimit = forkAt(500);
const pastLimit = forkAt(501);

it('plan merge deepens to the hidden fork before merging develop normally', async () => {
  const { dir, data } = await fork.copy();
  const local = path.join(dir, 'local');
  const { db, userId } = gateContext(local);
  const access = { db, userId, credentialId: 'fixture', remoteUrl: 'https://example.invalid/repo' };
  const argv = ['-c', 'credential.helper='];
  const env = { GIT_HAIVE_USER: 'fixture' };
  using helper = vi
    .spyOn(transport, 'buildCredentialHelper')
    .mockResolvedValue({ argv, env, secret: '' });
  using fetch = vi.spyOn(transport, 'originGitRun');
  using open = vi.spyOn(merge, 'openMerge');
  const result = await fetchOrigin({ ...access, repoPath: local, branch: 'develop' });
  expect((await gitRun(local, ['merge-base', 'HEAD', tracking])).code).toBe(1);
  const gap = await divergence(local, 'develop', result, access);
  expect(gap).toEqual({ ahead: 51, behind: 1, unrelated: false });
  expect(await git(local, 'merge-base', 'HEAD', tracking)).toBe(data.base);
  expect(helper).toHaveBeenCalledWith(db, access.credentialId, userId, access.remoteUrl);
  expect(MAX_PLAN_DEEPEN_COMMITS).toBe(500);
  expect(fetch).toHaveBeenCalledTimes(3);
  // Each deepen also asks for HEAD's boundary, so the checkout's own side deepens too.
  const boundaries = [data.main, expect.stringMatching(/^[0-9a-f]{40}$/)];
  for (const [i, call] of fetch.mock.calls.slice(1).entries()) {
    expect(call).toEqual([
      local,
      [
        ...argv,
        'fetch',
        i === 0 ? '--deepen=50' : '--deepen=100',
        '--refmap=',
        '--no-tags',
        '--end-of-options',
        'origin',
        `+refs/heads/develop:${tracking}`,
        boundaries[i],
      ],
      { db, userId },
      { ...env, GIT_TERMINAL_PROMPT: '0' },
    ]);
  }
  const worktree = await ensurePlanMergeWorktree(local);
  expect((await mergeOriginInto(worktree, 'develop', gap.unrelated, identity)).clean).toBe(true);
  expect(open.mock.calls[0]![2]).not.toContain('--allow-unrelated-histories');
  expect(await git(worktree, 'show', '-s', '--format=%P', 'HEAD')).toBe(`${data.main} ${data.tip}`);
});

// A root the remote never had makes it refuse the whole fetch ("not our ref").
async function withLocalRoot(local: string): Promise<string> {
  const orphan = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'local root');
  const join = await git(
    local,
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    'HEAD',
    '-p',
    orphan,
    '-m',
    'join',
  );
  await git(local, 'reset', '--hard', join);
  return orphan;
}

it('plan merge deepens the branch alone when the remote refuses a checkout boundary', async () => {
  const { dir } = await fork.copy();
  const local = path.join(dir, 'local');
  const orphan = await withLocalRoot(local);
  const { db, userId } = gateContext(local);
  using fetch = vi.spyOn(transport, 'originGitRun');
  const result = await fetchOrigin({ db, userId, repoPath: local, branch: 'develop' });
  const outcome = await divergence(local, 'develop', result, {
    db,
    userId,
    maxDeepenCommits: 50,
  }).catch((error: unknown) => error);
  expect(String(outcome)).not.toMatch(/could not deepen/i);
  const deepens = fetch.mock.calls.map(([, args]) => args).filter((a) => a.includes('--deepen=50'));
  expect(deepens).toHaveLength(2);
  expect(deepens[0]).toContain(orphan);
  expect(deepens[1]!.at(-1)).toBe(`+refs/heads/develop:${tracking}`);
});

it('refresh deepens the branch alone when the folder refuses a checkout boundary', async () => {
  const { dir, data } = await fork.copy();
  const local = path.join(dir, 'local');
  await withLocalRoot(local);
  const { db, userId } = gateContext(local);
  const notice = await fastForward(
    db,
    { repositoryId: 'r1', userId, source: 'local_path', localPath: data.origin },
    local,
  );
  expect(notice).not.toMatch(/could not deepen/i);
  expect(notice).toMatch(/^Not refreshed/);
});

it('plan merge refuses when the deepen limit leaves the fork hidden', async () => {
  const { dir, data } = await fork.copy();
  const local = path.join(dir, 'local');
  const { db, userId } = gateContext(local);
  const result = await fetchOrigin({ db, userId, repoPath: local, branch: 'develop' });
  await expect(
    divergence(local, 'develop', result, { db, userId, maxDeepenCommits: 50 }),
  ).rejects.toThrow(
    /50 commits\. Git found no common history with "origin\/develop".*nothing was merged/i,
  );
  expect(await git(local, 'rev-list', '--count', 'HEAD')).toBe('51');
  expect(await git(local, 'rev-parse', 'HEAD')).toBe(data.main);
});

it('never enables an unrelated merge in a shallow worktree even with a stale decision', async () => {
  const { dir } = await fork.copy();
  const local = path.join(dir, 'local');
  const worktree = await ensurePlanMergeWorktree(local);
  const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'independent');
  await git(local, 'update-ref', tracking, other);
  using open = vi.spyOn(merge, 'openMerge');
  await expect(mergeOriginInto(worktree, 'develop', true, identity)).rejects.toThrow(/shallow/);
  expect(open).not.toHaveBeenCalled();
});

it('refresh reports unrelated histories if deepening completed the checkout', async () => {
  const { dir } = await template.copy();
  const local = path.join(dir, 'local');
  const origin = path.join(dir, 'origin.git');
  const other = await git(origin, 'commit-tree', 'main^{tree}', '-m', 'independent');
  await git(origin, 'update-ref', 'refs/heads/develop', other);
  const { db, userId } = gateContext(local);
  const notice = await fastForward(
    db,
    { repositoryId: 'r1', userId, source: 'local_path', localPath: origin },
    local,
  );
  expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(notice).toMatch(/no history in common/);
});

it('refresh reports a shallow boundary when its one deepen cannot reach the fork', async () => {
  const { dir, data } = await fork.copy();
  const local = path.join(dir, 'local');
  const { db, userId } = gateContext(local);
  const notice = await fastForward(
    db,
    { repositoryId: 'r1', userId, source: 'local_path', localPath: data.origin },
    local,
  );
  expect(await git(local, 'rev-list', '--count', 'HEAD')).toBe('51');
  expect(await git(local, 'rev-parse', 'HEAD')).toBe(data.main);
  expect(notice).toMatch(/too shallow to find the common ancestor/i);
});

it('plan merge reports genuinely unrelated histories in a complete clone', async () => {
  const { dir } = await template.copy();
  const origin = path.join(dir, 'origin.git');
  const other = await git(origin, 'commit-tree', 'main^{tree}', '-m', 'independent');
  await git(origin, 'update-ref', 'refs/heads/develop', other);
  await git(dir, 'clone', origin, 'full');
  const local = path.join(dir, 'full');
  expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(await divergence(local, 'develop')).toEqual({ ahead: 1, behind: 1, unrelated: true });
});

const independent = gitTemplate(async (root) => {
  await git(root, 'init', '-b', 'develop', 'seed');
  await git(root, '-C', 'seed', 'commit', '--allow-empty', '-m', 'independent');
  await git(root, 'clone', '--bare', 'seed', 'independent.git');
  return git(root, '-C', 'independent.git', 'rev-parse', 'HEAD');
});

async function repoint(local: string) {
  const { dir, data } = await independent.copy();
  await git(
    local,
    'remote',
    'set-url',
    'origin',
    pathToFileURL(path.join(dir, 'independent.git')).href,
  );
  return data;
}

function planSite(local: string) {
  const repositoryId = '00000000-0000-4000-8000-000000000001';
  const userId = '00000000-0000-4000-8000-000000000002';
  const taskId = '00000000-0000-4000-8000-000000000003';
  const credentialId = '00000000-0000-4000-8000-000000000004';
  const remoteUrl = 'https://example.invalid/repo';
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
    repoCredentials: schema.repoCredentials,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateConflicts: schema.projectStateConflicts,
    planMirrorState: schema.planMirrorState,
  });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    storagePath: local,
    status: 'ready',
    credentialsSecretId: credentialId,
    remoteUrl,
  });
  fake.insert(schema.repoCredentials, {
    id: credentialId,
    gitName: 'T',
    gitEmail: 't@haive.local',
  });
  fake.insert(schema.tasks, { id: taskId, repositoryId, userId, status: 'completed' });
  fake.insert(schema.planMirrorState, { repositoryId, revision: 1, writtenRevision: 1 });
  const db = fake.db as unknown as Database;
  vi.spyOn(database, 'getDb').mockReturnValue(db);
  vi.spyOn(projections, 'setAsideHaiveProjections').mockResolvedValue({ outcome: 'clean' });
  vi.spyOn(projections, 'restoreProjectionsInTx').mockResolvedValue({ outcome: 'clean' });
  vi.spyOn(mirror, 'seedPlanBaseFromCheckout').mockResolvedValue(undefined);
  vi.spyOn(mirror, 'flushPlanMirrorForRepository').mockResolvedValue({
    files: ['.haive-data/plan.json'],
    repoPath: local,
  });
  vi.spyOn(snapshot, 'commitPlanSnapshotFiles').mockResolvedValue({
    committed: false,
    commitSha: null,
  });
  const helper = vi.spyOn(transport, 'buildCredentialHelper').mockResolvedValue({
    argv: ['-c', 'credential.helper='],
    env: { GIT_HAIVE_USER: 'fixture' },
    secret: 'private-value',
  });
  const fetch = vi.spyOn(transport, 'originGitRun');
  const open = vi.spyOn(merge, 'openMerge');
  const payload = { repositoryId, userId, push: true };
  const approve = async () => ({
    ...payload,
    pushApproval: pushApproval(await git(local, 'remote', 'get-url', 'origin')),
  });
  const detect = () => planMergeStep.detect!({ ...gateContext(local), db, taskId, userId });
  const integrate = () =>
    integrateOrigin({
      repositoryId,
      userId,
      repoPath: local,
      branch: 'develop',
      credentialId,
      identity,
      kept: new Map(),
    });
  return {
    detect,
    integrate,
    saveData: async () => saveHaiveData(await approve()),
    save: async () => save(await approve()),
    pull: () => pull(payload),
    open,
    fetch,
    lastError: () => fake.rows(schema.planMirrorState)[0]?.lastError,
    /** `attempts` 2: each deepen was refused with the checkout's boundaries, then retried without. */
    checkFetches(deepens: number[], attempts: 1 | 2 = 1) {
      const calls = fetch.mock.calls.map(([, args]) => args);
      expect(calls.map((args) => args.find((arg) => arg.startsWith('--deepen=')))).toEqual([
        undefined,
        ...deepens.flatMap((depth) => Array(attempts).fill(`--deepen=${depth}`)),
      ]);
      if (attempts === 2) {
        for (const [i, args] of calls.slice(1).entries()) {
          expect(args.at(-1) === `+refs/heads/develop:${tracking}`).toBe(i % 2 === 1);
        }
      }
      expect(helper).toHaveBeenCalledTimes(deepens.length + 1);
      for (const [, id, user, url] of helper.mock.calls) {
        expect([id, user, url]).toEqual([credentialId, userId, remoteUrl]);
      }
    },
  };
}

describe('plan integration at the queue and conversation entry points', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['integrate', 'detect'] as const)(
    '%s reaches a fork 51 commits back on its second deepen',
    async (entry) => {
      const { dir, data } = await fork.copy();
      const local = path.join(dir, 'local');
      const site = planSite(local);
      await site[entry]();
      site.checkFetches([50, 100]);
      expect(site.open).toHaveBeenCalledTimes(1);
      expect(site.open.mock.calls[0]![2]).not.toContain('--allow-unrelated-histories');
      const landed = entry === 'detect' ? planMergeWorktreePath(local) : local;
      expect(await git(landed, 'show', '-s', '--format=%P', 'HEAD')).toBe(
        `${data.main} ${data.tip}`,
      );
    },
  );

  it.each([
    { distance: 151, fixture: distantFork, depths: [50, 100, 200] },
    { distance: 500, fixture: atLimit, depths: [50, 100, 200, 150] },
  ])(
    'merges a fork $distance commits back and stops fetching as soon as the base appears',
    async ({ fixture, depths }) => {
      const { dir, data } = await fixture.copy();
      const local = path.join(dir, 'local');
      const site = planSite(local);
      await expect(site.integrate()).resolves.toMatchObject({ landed: true });
      site.checkFetches(depths);
      expect(await git(local, 'show', '-s', '--format=%P', 'HEAD')).toBe(
        `${data.main} ${data.tip}`,
      );
    },
  );

  it('refuses a fork 501 commits back after deepening exactly 500 commits', async () => {
    const { dir, data } = await pastLimit.copy();
    const local = path.join(dir, 'local');
    const site = planSite(local);
    await expect(site.detect()).rejects.toThrow(/shallow/);
    site.checkFetches([50, 100, 200, 150]);
    const boundaries = await git(local, 'rev-parse', 'HEAD', 'HEAD~50', 'HEAD~150', 'HEAD~350');
    expect(site.fetch.mock.calls.slice(1).map(([, args]) => args.at(-1))).toEqual(
      boundaries.split('\n'),
    );
    expect(site.open).not.toHaveBeenCalled();
    expect(await git(local, 'rev-list', '--count', 'HEAD')).toBe('501');
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(data.main);
  });

  it('keeps the shallow refusal and local commit through Haive data Save & push', async () => {
    const { dir, data } = await fork.copy();
    const local = path.join(dir, 'local');
    await repoint(local);
    const site = planSite(local);
    vi.spyOn(stateRefresh, 'refreshProjectStateOutcome').mockResolvedValue({ outcome: 'written' });
    vi.spyOn(stateCommit, 'commitHaiveProjections').mockResolvedValue({
      committed: true,
      commitSha: data.main,
      files: ['.haive-data/plan.json'],
      skipped: [],
      indexSynced: true,
    });
    const result = await site.saveData();
    expect(result).toMatchObject({
      outcome: 'refused',
      refusal: {
        code: 'shallow_history',
        message: expect.stringContaining('Upload archive (zip/tar) or Local directory'),
      },
      committed: true,
      commitSha: data.main,
      pushed: false,
      branch: 'develop',
    });
    // The new remote never had the old boundary, so each deepen retries the branch alone.
    site.checkFetches([50, 100, 200, 150], 2);
    expect(site.open).not.toHaveBeenCalled();
    expect(site.lastError()).toBeNull();
  });

  it('integrates after unshallowing from the previous address without losing either tip', async () => {
    const { dir, data } = await fork.copy();
    const local = path.join(dir, 'local');
    const previous = await git(local, 'remote', 'get-url', 'origin');
    const other = await repoint(local);
    const site = planSite(local);
    await expect(site.integrate()).rejects.toThrow(/checkout is shallow/);
    await git(local, 'fetch', '--unshallow', previous);
    expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('false');
    await expect(site.integrate()).resolves.toMatchObject({ landed: true });
    expect(await git(local, 'show', '-s', '--format=%P', 'HEAD')).toBe(`${data.main} ${other}`);
  });

  it('accepts upstream merges whose fork is hidden by the shallow checkout', async () => {
    const { dir, data } = await template.copy();
    const origin = path.join(dir, 'origin.git');
    // Clone at B after the other side forked from B's parent.
    await git(
      dir,
      'clone',
      '--depth',
      '1',
      '--branch',
      'develop',
      pathToFileURL(origin).href,
      'at-b',
    );
    const local = path.join(dir, 'at-b');
    const side = await git(origin, 'commit-tree', 'main^{tree}', '-p', data.before, '-m', 'side');
    const merged = await git(
      origin,
      'commit-tree',
      'main^{tree}',
      '-p',
      data.tip,
      '-p',
      side,
      '-m',
      'upstream',
    );
    const next = await git(origin, 'commit-tree', 'main^{tree}', '-p', merged, '-m', 'next');
    await git(origin, 'update-ref', 'refs/heads/develop', next);
    await git(local, 'commit', '--allow-empty', '-m', 'local');
    const site = planSite(local);
    await site.detect();
    expect((await gitRun(local, ['merge-base', data.tip, side])).code).toBe(1);
    await expect(site.detect()).resolves.toMatchObject({ conflicts: [] });
    await expect(site.integrate()).resolves.toMatchObject({ landed: true });
    expect(await git(local, 'merge-base', 'HEAD', next)).toBe(next);
  });

  it("does not refuse the checkout's own merge commit beyond the shallow boundary", async () => {
    const { dir } = await template.copy();
    const origin = path.join(dir, 'origin.git');
    const base = await git(origin, 'rev-parse', 'main');
    const left = await git(origin, 'commit-tree', 'main^{tree}', '-p', base, '-m', 'left');
    const right = await git(origin, 'commit-tree', 'main^{tree}', '-p', base, '-m', 'right');
    const merged = await git(
      origin,
      'commit-tree',
      'main^{tree}',
      '-p',
      left,
      '-p',
      right,
      '-m',
      'merge',
    );
    await git(origin, 'update-ref', 'refs/heads/develop', merged);
    // Depth 2 holds the merge and both parents, but not the fork they share.
    await git(
      dir,
      'clone',
      '--depth',
      '2',
      '--branch',
      'develop',
      pathToFileURL(origin).href,
      'merged',
    );
    const local = path.join(dir, 'merged');
    const next = await git(origin, 'commit-tree', 'main^{tree}', '-p', merged, '-m', 'next');
    await git(origin, 'update-ref', 'refs/heads/develop', next);
    // An idle scratch from an earlier pass sits at the checkout's own HEAD.
    await ensurePlanMergeWorktree(local);
    const site = planSite(local);
    await expect(site.detect()).resolves.toBeDefined();
  });

  it('leaves no new scratch worktree after a shallow refusal', async () => {
    const { dir } = await fork.copy();
    const local = path.join(dir, 'local');
    await repoint(local);
    const site = planSite(local);
    await expect(site.detect()).rejects.toThrow(/checkout is shallow/);
    expect(await git(local, 'worktree', 'list', '--porcelain')).not.toContain(
      planMergeWorktreePath(local),
    );
  });

  it.each(['save', 'pull', 'detect'] as const)(
    '%s explains both ways out after Change remote',
    async (entry) => {
      const { dir, data } = await fork.copy();
      const local = path.join(dir, 'local');
      const other = await repoint(local);
      // Even the old fetch updates this ref, so the control isolates the unsafe merge decision.
      await git(local, 'config', 'remote.origin.fetch', '+refs/heads/develop:' + tracking);
      const site = planSite(local);
      site.open.mockRejectedValue(new Error('Attempted to merge shallow histories'));
      const message =
        'This checkout is shallow. Haive asked Git to deepen the history by 500 commits. Git found no common history with "origin/develop". Nothing was merged. In the repository terminal, run "git fetch --unshallow <previous address>" if you used Change remote. Replace "<previous address>" with the old remote address. Otherwise, run "git fetch --unshallow". Then retry. To re-import instead, clone the current remote in full on your own machine and add it with Upload archive (zip/tar) or Local directory. Re-importing does not carry over this repository’s plan or its local commits.';
      await expect(site[entry]()).rejects.toMatchObject({ message });
      // The new remote never had the old boundary, so each deepen retries the branch alone.
      site.checkFetches([50, 100, 200, 150], 2);
      expect(site.open).not.toHaveBeenCalled();
      expect(await git(local, 'rev-parse', tracking)).toBe(other);
      expect(await git(local, 'rev-parse', 'HEAD')).toBe(data.main);
      expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('true');
      if (entry !== 'detect') expect(site.lastError()).toBe(message);
    },
  );

  it.each(['integrate', 'detect'] as const)(
    '%s still merges independent complete histories',
    async (entry) => {
      const { dir, data } = await template.copy();
      await git(dir, 'clone', 'origin.git', 'full');
      const local = path.join(dir, 'full');
      await git(local, 'switch', '-c', 'develop');
      const other = await repoint(local);
      const site = planSite(local);
      await site[entry]();
      site.checkFetches([]);
      expect(site.open.mock.calls[0]![2]).toContain('--allow-unrelated-histories');
      const landed = entry === 'detect' ? planMergeWorktreePath(local) : local;
      expect(await git(landed, 'show', '-s', '--format=%P', 'HEAD')).toBe(
        `${data.before} ${other}`,
      );
    },
  );

  it.each(['integrate', 'detect'] as const)(
    '%s stops on a failed deepen without probing for absence',
    async (entry) => {
      const { dir } = await fork.copy();
      const local = path.join(dir, 'local');
      const site = planSite(local);
      // The branch disappears after the initial fetch. A deepen must fail even though
      // an absence probe against the new origin would succeed.
      await git(dir, 'init', '--bare', 'empty.git');
      site.fetch.mockImplementationOnce(async (cwd, args, _owner, env) => {
        const result = await gitRun(cwd, args, env, { allowFileTransport: true });
        await git(
          local,
          'remote',
          'set-url',
          'origin',
          pathToFileURL(path.join(dir, 'empty.git')).href,
        );
        return result;
      });
      await expect(site[entry]()).rejects.toMatchObject({
        message: expect.stringMatching(/Could not deepen.*exit 128.*develop/),
      });
      site.checkFetches([50], 2);
      expect(site.open).not.toHaveBeenCalled();
    },
  );

  it('reports the scrubbed deepen cause and logs only structured diagnostics', async () => {
    const { dir } = await fork.copy();
    const local = path.join(dir, 'local');
    const site = planSite(local);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    site.fetch
      .mockImplementationOnce((cwd, args, _owner, env) =>
        gitRun(cwd, args, env, { allowFileTransport: true }),
      )
      .mockResolvedValue({ code: 128, stdout: '', stderr: 'transport refused private-value' });
    await expect(site.integrate()).rejects.toThrow(/transport refused \*\*\*/);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 128 }),
      expect.stringMatching(/deepen/i),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('transport refused');
  });

  it('refuses a scratch merge of independent shallow histories even with the fetched tip', async () => {
    const { dir, data } = await fork.copy();
    const local = path.join(dir, 'local');
    const other = await repoint(local);
    const scratch = await ensurePlanMergeWorktree(local);
    await git(local, 'fetch', 'origin', 'develop');
    const resolved = await git(
      scratch,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      data.main,
      '-p',
      other,
      '-m',
      'resolved',
    );
    await git(scratch, 'reset', '--hard', resolved);
    const site = planSite(local);
    await expect(site.detect()).rejects.toThrow(/git fetch --unshallow/);
    // The new remote never had the old boundary, so each deepen retries the branch alone.
    site.checkFetches([50, 100, 200, 150], 2);
    expect(site.open).not.toHaveBeenCalled();
    expect(await git(scratch, 'rev-parse', 'HEAD')).toBe(resolved);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(data.main);
  });

  it('ignores a retained scratch with a hidden fork during Save or Pull', async () => {
    const { local, before } = await checkout();
    const scratch = await ensurePlanMergeWorktree(local);
    const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'independent');
    await git(scratch, 'merge', '--allow-unrelated-histories', '--no-edit', other);
    await git(scratch, 'commit', '--allow-empty', '-m', 'newer scratch commit');
    const tip = await git(scratch, 'rev-parse', 'HEAD');
    const site = planSite(local);
    await expect(site.detect()).rejects.toThrow(/git fetch --unshallow/);
    expect(site.open).not.toHaveBeenCalled();
    await expect(site.integrate()).resolves.toMatchObject({ landed: true });
    expect(await git(local, 'rev-parse', 'HEAD^1')).toBe(before);
    expect(await git(local, 'rev-parse', 'HEAD^2')).toBe(await git(local, 'rev-parse', tracking));
    expect(await git(scratch, 'rev-parse', 'HEAD')).toBe(tip);
  });

  it('checks both sides of a related landing and excludes the checkout’s own history', async () => {
    const { local, before } = await checkout();
    const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'independent');
    const hidden = await git(
      local,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      before,
      '-p',
      other,
      '-m',
      'old',
    );
    await git(local, 'commit', '--allow-empty', '-m', 'advance');
    const advanced = await git(local, 'rev-parse', 'HEAD');
    const tip = await git(
      local,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      advanced,
      '-p',
      hidden,
      '-m',
      'new',
    );
    // The top merge is related. Only a walk down its second side can find the unsafe merge.
    expect(await git(local, 'merge-base', advanced, hidden)).toBe(before);
    expect((await gitRun(local, ['merge-base', before, other])).code).toBe(1);
    await expect(landPlanMerge(local, tip)).rejects.toThrow(/git fetch --unshallow/);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(advanced);

    // Once the checkout already contains that merge, only the new commits are checked.
    await git(local, 'reset', '--hard', hidden);
    await expect(landPlanMerge(local, tip)).resolves.toBe(hidden);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(tip);
  });

  it('refuses to land an unrelated scratch merge from a stale confirmation while shallow', async () => {
    const { local, before } = await checkout();
    const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'independent');
    const sha = await git(
      local,
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      before,
      '-p',
      other,
      '-m',
      'resolved',
    );
    await expect(landPlanMerge(local, sha)).rejects.toThrow(/git fetch --unshallow/);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('offers confirmation when the scratch merge parents share a visible ancestor', async () => {
    const { local, before, tip } = await checkout();
    await git(local, 'commit', '--allow-empty', '-m', 'local');
    const scratch = await ensurePlanMergeWorktree(local);
    await git(local, 'fetch', 'origin', 'develop');
    await git(scratch, 'merge', '--no-ff', '--no-edit', tip);
    const resolved = await git(scratch, 'rev-parse', 'HEAD');
    expect(await git(scratch, 'merge-base', 'HEAD^1', 'HEAD^2')).toBe(before);
    expect(await git(local, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const site = planSite(local);
    const found = await site.detect();
    expect(
      await resolvedWithOrigin({ repoPath: local, worktreePath: scratch, branch: 'develop' }),
    ).toBe(true);
    const form = await planMergeStep.form!(gateContext(local), found);
    expect(form?.fields).toContainEqual(
      expect.objectContaining({ id: 'decision', default: 'confirm' }),
    );
    expect(await git(scratch, 'rev-parse', 'HEAD')).toBe(resolved);
    expect(site.open).not.toHaveBeenCalled();
    site.checkFetches([]);
  });

  it.each([true, false])(
    'reads the open scratch merge even after origin/develop moved (unrelated: %s)',
    async (unrelated) => {
      const { dir } = await fork.copy();
      const local = path.join(dir, 'local');
      const scratch = await ensurePlanMergeWorktree(local);
      const child = await git(local, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'child');
      const other = await git(local, 'commit-tree', 'HEAD^{tree}', '-m', 'other');
      await git(
        scratch,
        'merge',
        '--no-ff',
        '--no-commit',
        '--allow-unrelated-histories',
        unrelated ? other : child,
      );
      await git(local, 'update-ref', tracking, unrelated ? child : other);
      const site = planSite(local);
      if (unrelated) {
        await expect(site.detect()).rejects.toThrow(/git fetch --unshallow/);
        expect(await git(scratch, 'rev-parse', 'MERGE_HEAD')).toBe(other);
      } else {
        await expect(site.detect()).resolves.toMatchObject({ mergeOpen: true, unrelated });
      }
      expect(site.fetch).not.toHaveBeenCalled();
      expect(site.open).not.toHaveBeenCalled();
    },
  );
});

it('refresh ignores an extra fetch mapping on both fetch and deepen', async () => {
  const { dir, data } = await fork.copy();
  const local = path.join(dir, 'local');
  await git(local, 'branch', 'personal');
  await git(
    local,
    'config',
    '--add',
    'remote.origin.fetch',
    '+refs/heads/develop:refs/heads/personal',
  );
  const { db, userId } = gateContext(local);
  using fetch = vi.spyOn(transport, 'originGitRun');
  expect(await fastForward(db, { repositoryId: 'r1', userId, source: 'git_https' }, local)).toMatch(
    /too shallow/,
  );
  expect(await git(local, 'rev-parse', 'personal')).toBe(data.main);
  expect(await git(local, 'rev-parse', tracking)).toBe(data.tip);
  expect(await git(local, 'tag', '-l')).toBe('');
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, args] of fetch.mock.calls) {
    expect(args).toEqual(
      expect.arrayContaining(['--refmap=', '--no-tags', `+refs/heads/develop:${tracking}`]),
    );
  }
});

it('base sync ignores an extra fetch mapping into a local branch', async () => {
  const { local, before, tip } = await checkout();
  await git(local, 'branch', 'personal');
  await git(
    local,
    'config',
    '--add',
    'remote.origin.fetch',
    '+refs/heads/develop:refs/heads/personal',
  );
  expect((await syncBaseStep.detect!(gateContext(local))).fetchOk).toBe(true);
  expect(await git(local, 'rev-parse', 'personal')).toBe(before);
  expect(await git(local, 'rev-parse', tracking)).toBe(tip);
});

it.each(['tick', 'resync'])(
  'bundle %s refreshes develop outside the clone refspec',
  async (site) => {
    const { local, before, tip, checkTracking } = await checkout();
    await git(local, 'update-ref', tracking, before);
    const fake = createFakeDb({ customBundles: schema.customBundles, tasks: schema.tasks });
    const repositoryId = '00000000-0000-4000-8000-000000000001';
    const taskId = '00000000-0000-4000-8000-000000000003';
    const userId = '00000000-0000-4000-8000-000000000004';
    fake.insert(schema.tasks, { id: taskId, repositoryId, userId });
    fake.insert(schema.customBundles, {
      id: '00000000-0000-4000-8000-000000000002',
      userId,
      repositoryId,
      status: 'active',
      sourceType: 'git',
      gitBranch: 'develop',
      storageRoot: local,
      lastSyncCommit: before,
    });
    const db = fake.db as unknown as Database;
    if (site === 'tick') {
      expect(await runBundleGitSyncTick(db)).toEqual({ scanned: 1, updated: 0, errors: 0 });
    } else {
      const { candidates } = await bundleResyncStep.detect!({
        ...gateContext(local),
        db,
        taskId,
        userId,
      });
      expect(candidates[0]).toMatchObject({ remoteCommit: tip, hasUpstreamChange: true });
    }
    await checkTracking();
  },
);

it('the bundle advance script fetches its default origin target outside the clone refspec', async () => {
  const { local, before, checkTracking } = await checkout();
  await git(local, 'update-ref', tracking, before);
  const { db, userId } = gateContext(local);
  const target = await fetchBundleTarget(
    db,
    { storageRoot: local, userId, gitBranch: 'develop' },
    null,
  );
  expect(target).toBe('origin/develop');
  await checkTracking();
});
