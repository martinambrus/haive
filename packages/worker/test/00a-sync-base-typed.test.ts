import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { gitRun } from '../src/repo/git-exec.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import { failGit } from './support/fake-git.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, identity } from './support/nested-repo.js';

// Keep the production refspecs and run the transport against a local bare repository.
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  detectOrigin: async () => true,
  originGitRun: (cwd: string, args: string[]) =>
    gitRun(cwd, args, identity, { allowFileTransport: true }),
}));

async function git(cwd: string, ...args: string[]) {
  const result = await gitRun(cwd, ['-c', 'gc.auto=0', ...args], identity, {
    allowFileTransport: true,
  });
  if (result.code !== 0) throw new Error(`Fixture git failed with exit ${result.code}`);
  return result.stdout.trim();
}

const branch = 'refs/heads/release';
const tracking = 'refs/remotes/origin/release';
const template = gitTemplate(async (root) => {
  await git(root, 'init', '-b', 'main', 'seed');
  await git(root, '-C', 'seed', 'commit', '--allow-empty', '-m', 'base');
  await git(root, '-C', 'seed', 'branch', 'release');
  await git(root, 'clone', '--bare', 'seed', 'origin.git');
  await git(root, 'clone', '--single-branch', '-b', 'main', 'origin.git', 'local');
  const local = path.join(root, 'local');
  await git(local, 'branch', 'release');
  await git(local, 'commit', '--allow-empty', '-m', 'local main');
  await git(root, '-C', 'seed', 'commit', '--allow-empty', '-m', 'remote main');
  await git(root, '-C', 'seed', 'push', '../origin.git', 'main');
  return git(local, 'rev-parse', branch);
});

async function checkout(missingMain = false) {
  const { dir, data: start } = await template.copy();
  const local = path.join(dir, 'local');
  const origin = path.join(dir, 'origin.git');
  await git(local, 'remote', 'set-url', 'origin', origin);
  if (missingMain) await git(origin, 'update-ref', '-d', 'refs/heads/main');
  const ctx = gateContext(local);
  const detected = await syncBaseStep.detect!(ctx);
  expect(detected).toMatchObject({
    baseBranch: 'main',
    diverged: !missingMain,
    fetchOk: !missingMain,
  });
  const apply = (syncAction = 'merge') =>
    syncBaseStep.apply(ctx, {
      detected,
      formValues: { base: '  release ', syncAction },
      iteration: 0,
      previousIterations: [],
    });
  const advance = async () => {
    const tip = await git(origin, 'commit-tree', 'release^{tree}', '-p', branch, '-m', 'next');
    await git(origin, 'update-ref', branch, tip);
    return tip;
  };
  return { local, origin, start, apply, advance };
}

it('fast-forwards a typed base outside the clone refspec and fetches again on Retry', async () => {
  const { local, apply, advance } = await checkout();
  expect(await git(local, 'config', '--get-all', 'remote.origin.fetch')).toBe(
    '+refs/heads/main:refs/remotes/origin/main',
  );
  expect((await gitRun(local, ['show-ref', '--verify', '--quiet', tracking])).code).toBe(1);
  const main = await git(local, 'rev-parse', 'HEAD');
  for (const action of ['merge', 'merge', 'skip']) {
    const tip = await advance();
    expect(await apply(action)).toMatchObject({ synced: true, strategy: 'ff', behindBy: 1 });
    expect(await git(local, 'rev-parse', branch)).toBe(tip);
    expect(await git(local, 'rev-parse', tracking)).toBe(tip);
    expect(await git(local, 'rev-parse', 'HEAD')).toBe(main);
  }
  expect(await git(local, 'rev-list', '--merges', branch)).toBe('');
});

it('keeps both local branches when the typed base diverged and explains the alternatives', async () => {
  const { local, apply, advance } = await checkout();
  await git(local, 'update-ref', branch, 'HEAD');
  const before = await git(local, 'rev-parse', 'HEAD', branch);
  await advance();
  const tip = await advance();
  const result = await apply();
  expect(await git(local, 'rev-parse', 'HEAD', branch)).toBe(before);
  expect(await git(local, 'rev-parse', tracking)).toBe(tip);
  expect(result).toMatchObject({
    synced: false,
    strategy: 'skipped',
    base: 'release',
    behindBy: 2,
  });
  expect(result.reason).toMatch(/release.*diverged.*does not merge a typed base/i);
  expect(result.reason).toMatch(/main.*AI-assisted merge.*repository terminal/i);
});

it.each(['equal', 'ahead'])('reports a synced noop for a typed base that is %s', async (state) => {
  const { local, apply, start } = await checkout();
  if (state === 'ahead') await git(local, 'update-ref', branch, 'HEAD');
  const before = await git(local, 'rev-parse', branch);
  expect(await apply()).toMatchObject({
    synced: true,
    strategy: 'noop',
    behindBy: 0,
    reason: null,
  });
  expect(await git(local, 'rev-parse', tracking)).toBe(start);
  expect(await git(local, 'rev-parse', branch)).toBe(before);
});

it('creates an absent local branch from the typed base even if the detected fetch failed', async () => {
  const { local, apply, advance } = await checkout(true);
  await git(local, 'branch', '-D', 'release');
  const tip = await advance();
  expect(await apply('skip')).toMatchObject({ synced: true, strategy: 'ff', behindBy: 0 });
  expect(await git(local, 'rev-parse', branch)).toBe(tip);
});

it('skips a failed fetch even with a tracking ref left from a prior attempt', async () => {
  const { origin, local, start, apply } = await checkout();
  await git(local, 'update-ref', tracking, 'HEAD');
  await git(origin, 'update-ref', '-d', branch);
  expect(await apply()).toMatchObject({
    synced: false,
    strategy: 'skipped',
    reason: expect.stringMatching(/fetch failed/i),
  });
  expect(await git(local, 'rev-parse', branch)).toBe(start);
});

it.each([
  ['show-ref', '--verify', '--quiet', branch],
  ['rev-list', '--count', `${tracking}..${branch}`],
])('leaves a behind branch alone when the comparison fails at %s', async (...args) => {
  const { local, start, advance, apply } = await checkout();
  const tip = await advance();
  const shim = await failGit(args);
  try {
    expect(await apply()).toMatchObject({
      synced: false,
      strategy: 'skipped',
      reason: expect.stringMatching(/could not compare release.*(?:simulated failure|exit 128)/i),
    });
    expect(await git(local, 'rev-parse', tracking)).toBe(tip);
    expect(await git(local, 'rev-parse', branch)).toBe(start);
  } finally {
    await shim.restore();
  }
});

it('offers only terminal resolution for a typed divergence when the detected base has no merge', async () => {
  const { local, apply, advance } = await checkout(true);
  await git(local, 'update-ref', branch, 'HEAD');
  await advance();
  const result = await apply();
  expect(result.reason).toMatch(/release.*diverged.*repository terminal/i);
  expect(result.reason).not.toMatch(/AI-assisted merge/);
});
