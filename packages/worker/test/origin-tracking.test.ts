import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { fetchBundleTarget } from '../scripts/advance-bundle-items.js';
import { divergence, fetchOrigin } from '../src/plan/merge.js';
import { runBundleGitSyncTick } from '../src/repo/bundle-sync.js';
import { gitRun } from '../src/repo/git-exec.js';
import { bundleResyncStep } from '../src/step-engine/steps/onboarding-upgrade/00-bundle-resync.js';
import { onboardingPushStep } from '../src/step-engine/steps/onboarding/13-onboarding-push.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, identity } from './support/nested-repo.js';

// Keep each site's fetch arguments intact and use the local bare origin without a network.
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  detectOrigin: async () => true,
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
