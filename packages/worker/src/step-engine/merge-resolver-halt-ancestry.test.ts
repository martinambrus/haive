import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database, MergeResolveState } from '@haive/database';
import { claimFake, mergeDirClaimOverrides } from '../../test/merge-dir-claim-fake.js';
import { haltFailed } from './merge-resolver.js';
import type { AdvanceStepParams, TaskStepRow } from './step-runner.js';

const h = vi.hoisted(() => ({
  ancestryCode: null as number | null,
  ancestryThrows: false,
  featureUnreadable: false,
  featureReadsFailed: 0,
  mergeHeadUnreadable: false,
}));
vi.mock('./merge-dir-claim.js', async (original) => ({
  ...(await original<typeof import('./merge-dir-claim.js')>()),
  ...mergeDirClaimOverrides(),
}));
vi.mock('./step-ownership.js', async (original) => ({
  ...(await original<typeof import('./step-ownership.js')>()),
  updateOwnedStep: async (_db: unknown, id: string, patch: unknown) => ({
    id,
    ...(patch as object),
  }),
}));
vi.mock('../repo/git-push.js', async (original) => {
  const actual = await original<typeof import('../repo/git-push.js')>();
  return {
    ...actual,
    gitRun: async (...args: Parameters<typeof actual.gitRun>) => {
      if (h.mergeHeadUnreadable && args[1][0] === 'for-each-ref')
        return { code: 0, stdout: '', stderr: '' };
      if (args[1][0] === 'merge-base') {
        if (h.ancestryThrows) {
          throw new Error('git runner failed');
        }
        if (h.ancestryCode !== null) {
          return { code: h.ancestryCode, stdout: '', stderr: '' };
        }
      }
      if (h.featureUnreadable && args[1].includes('refs/heads/feature^{commit}')) {
        h.featureReadsFailed++;
        return { code: 128, stdout: '', stderr: 'fatal: unreadable' };
      }
      if (h.mergeHeadUnreadable && args[1].includes('MERGE_HEAD')) {
        return { code: 128, stdout: '', stderr: 'fatal: unreadable' };
      }
      return actual.gitRun(...args);
    },
  };
});

const exec = promisify(execFile);
const dirs: string[] = [];
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: gitEnv });
  return stdout.trim();
}

beforeEach(() => {
  claimFake.reset();
  h.ancestryCode = null;
  h.ancestryThrows = false;
  h.featureUnreadable = false;
  h.featureReadsFailed = 0;
  h.mergeHeadUnreadable = false;
});
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function openMerge(foreign: boolean): Promise<MergeResolveState> {
  const dir = await mkdtemp(path.join(tmpdir(), 'halt-ancestry-'));
  dirs.push(dir);
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await writeFile(path.join(dir, 'shared.txt'), 'root\n');
  await git(dir, ['add', 'shared.txt']);
  await git(dir, ['commit', '-m', 'root']);
  const root = await git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['switch', '-c', 'feature']);
  await writeFile(path.join(dir, 'shared.txt'), 'feature\n');
  await git(dir, ['commit', '-am', 'feature']);
  const feature = await git(dir, ['rev-parse', 'HEAD']);
  const tree = await git(dir, ['rev-parse', 'HEAD^{tree}']);
  const merged = foreign
    ? await git(dir, ['commit-tree', tree, '-p', root, '-m', 'foreign'])
    : feature;
  await git(dir, ['switch', 'main']);
  await writeFile(path.join(dir, 'shared.txt'), 'main\n');
  await git(dir, ['commit', '-am', 'main']);
  await expect(git(dir, ['merge', '--no-edit', merged])).rejects.toMatchObject({ code: 1 });
  expect(await git(dir, ['rev-parse', 'MERGE_HEAD'])).toBe(merged);
  const advanced = await git(dir, ['commit-tree', tree, '-p', feature, '-m', 'advanced']);
  await git(dir, ['update-ref', 'refs/heads/feature', advanced]);
  claimFake.claims.set(dir, { taskId: 't1', stepId: 's1', title: '' });
  return {
    mergeDir: dir,
    featureBranch: 'feature',
    phase: 'resolving',
    pushed: false,
  } as MergeResolveState;
}

async function halt(state: MergeResolveState, stepId?: string, error = 'blocked') {
  const result = await haltFailed(
    {} as Database,
    { id: 's1' } as TaskStepRow,
    { taskId: 't1', stepDef: { metadata: { id: stepId } } } as AdvanceStepParams,
    state,
    'blocked',
    'fallback',
  );
  expect(result).toMatchObject({ resolved: false, result: { status: 'failed', error } });
}

describe('#280 fix5 halt ownership with an advanced feature and no fix baseline', () => {
  it('preserves the exact release ref in the plain-text halt', async () => {
    const state = await openMerge(false);
    const incomingSha = await git(state.mergeDir, ['rev-parse', 'MERGE_HEAD']);
    await git(state.mergeDir, ['update-ref', 'refs/remotes/origin/release/1.0+rc', incomingSha]);
    await halt(
      {
        ...state,
        baseBranch: 'release/1.0+rc',
        featureBranch: 'origin/release/1.0+rc',
        incomingSha,
      },
      '00a-sync-base',
      `blocked In the conflict markers, ${incomingSha} is origin/release/1.0+rc as fetched for this merge.`,
    );
  });

  it.each(['00a-sync-base', '13-onboarding-push'])(
    '%s omits the marker note for an open merge of a different commit',
    async (stepId) => {
      const state = await openMerge(false);
      const incomingSha = await git(state.mergeDir, ['rev-parse', 'feature']);
      const mergeHead = await git(state.mergeDir, ['rev-parse', 'MERGE_HEAD']);
      expect(mergeHead).not.toBe(incomingSha);
      // Even if the current tracking ref matches, the markers belong to a different commit.
      await git(state.mergeDir, ['update-ref', 'refs/remotes/origin/main', mergeHead]);
      await halt(
        { ...state, baseBranch: 'main', featureBranch: 'origin/main', incomingSha },
        stepId,
      );
      expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    },
  );

  it('keeps its open conflict claim when an ancestor tag shadows the feature branch', async () => {
    const state = await openMerge(false);
    const root = await git(state.mergeDir, ['rev-list', '--max-parents=0', 'HEAD']);
    await git(state.mergeDir, ['tag', 'feature', root]);
    await halt(state);
    expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it('keeps the claim when MERGE_HEAD is an ancestor of the advanced feature', async () => {
    const state = await openMerge(false);
    expect(state.fixBaseline).toBeUndefined();
    await halt(state);
    expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it.each(['branch', 'tag'])(
    'releases the claim when only a %s named MERGE_HEAD is there and no merge is open',
    async (kind) => {
      const state = await openMerge(false);
      await git(state.mergeDir, ['merge', '--abort']);
      // At the root, an ancestor of the feature: what a held merge of the step would read as.
      const root = await git(state.mergeDir, ['rev-list', '--max-parents=0', 'HEAD']);
      await git(state.mergeDir, [kind, 'MERGE_HEAD', root]);
      await halt(state);
      expect(claimFake.claims.has(state.mergeDir)).toBe(false);
      expect(claimFake.released).toEqual([{ mergeDir: state.mergeDir, inSection: true }]);
    },
  );

  it('releases the claim for a foreign MERGE_HEAD outside the feature ancestry', async () => {
    const state = await openMerge(true);
    await halt(state);
    expect(claimFake.claims.has(state.mergeDir)).toBe(false);
    expect(claimFake.released).toEqual([{ mergeDir: state.mergeDir, inSection: true }]);
  });

  it.each([128, 129])('keeps the claim when ancestry exits with %s', async (code) => {
    const state = await openMerge(false);
    h.ancestryCode = code;
    await halt(state);
    expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it('keeps the claim and records the halt when the ancestry runner throws', async () => {
    const state = await openMerge(false);
    h.ancestryThrows = true;
    await halt(state);
    expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it('keeps the claim and records the halt when the feature ref cannot be read', async () => {
    const state = await openMerge(false);
    h.featureUnreadable = true;
    await halt(state);
    expect(h.featureReadsFailed).toBeGreaterThan(0);
    expect(claimFake.claims.has(state.mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it('releases the claim when the merge directory is gone and git cannot run', async () => {
    const state = await openMerge(false);
    await rm(state.mergeDir, { recursive: true, force: true });
    await halt(state);
    expect(claimFake.released).toEqual([{ mergeDir: state.mergeDir, inSection: true }]);
  });

  it('keeps the claim when a symlinked parent prevents checking the merge directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'halt-claim-'));
    dirs.push(root);
    await mkdir(path.join(root, '.haive'));
    await symlink('../missing', path.join(root, '.haive/worktrees'));
    const mergeDir = path.join(root, '.haive/worktrees/main--base');
    claimFake.claims.set(mergeDir, { taskId: 't1', stepId: 's1', title: '' });
    h.mergeHeadUnreadable = true;
    await halt({
      mode: 'cross-branch',
      phase: 'pending',
      mergeDir,
      pushed: false,
    } as MergeResolveState);
    expect(claimFake.claims.has(mergeDir)).toBe(true);
    expect(claimFake.released).toEqual([]);
  });

  it.each([
    ['pending', false, true],
    ['pending', true, false],
    ['pushing', false, false],
  ] as const)(
    'handles git 128 while %s with a base directory present (%s)',
    async (phase, present, release) => {
      const root = await mkdtemp(path.join(tmpdir(), 'halt-claim-'));
      dirs.push(root);
      const mergeDir = present ? root : path.join(root, '.haive/worktrees/main--base');
      claimFake.claims.set(mergeDir, { taskId: 't1', stepId: 's1', title: '' });
      h.mergeHeadUnreadable = true;
      await halt({ mode: 'cross-branch', phase, mergeDir, pushed: false } as MergeResolveState);
      expect(claimFake.claims.has(mergeDir)).toBe(!release);
      expect(claimFake.released).toEqual(release ? [{ mergeDir, inSection: true }] : []);
    },
  );
});
