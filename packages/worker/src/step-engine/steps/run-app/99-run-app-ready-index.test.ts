import { afterEach, expect, it, vi } from 'vitest';
import { removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { gateContext, git } from '../../../../test/support/nested-repo.js';
import * as branchRevert from '../../../project-state/branch-revert.js';
import * as gitPush from '../../../repo/git-push.js';
import { runAppReadyStep, type RunAppReadyDetect } from './99-run-app-ready.js';

vi.mock('../workflow/_app-runtime.js', () => ({
  ensureAppServing: async () => ({ mode: 'none', url: null }),
}));
afterEach(() => {
  vi.restoreAllMocks();
});

const template = gitTemplate(async (repo) => {
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['config', 'maintenance.auto', 'false']);
  await writeFileNoFollow(repo, '.git/info/exclude', '.haive/\n');
  await writeFileNoFollow(repo, 'a.txt', 'before\n');
  await git(repo, ['add', '--', 'a.txt']);
  await git(repo, ['commit', '-qm', 'seed']);
  await writeFileNoFollow(repo, 'a.txt', 'reviewed\n');
  return runAppReadyStep.detect!(gateContext(repo));
});

async function setup() {
  const { dir: repo, data } = await template.copy();
  return { repo, ctx: gateContext(repo), detected: { ...data, workspacePath: repo } };
}

const finish = (ctx: ReturnType<typeof gateContext>, detected: RunAppReadyDetect, push = false) =>
  runAppReadyStep.apply(ctx, {
    detected,
    formValues: { commit: true, push },
    iteration: 0,
    previousIterations: [],
  });

const refreshFailure = 'The reviewed commit landed, but its index could not be refreshed';

async function landWithLockedIndex() {
  const { repo, ctx, detected } = await setup();
  await writeFileNoFollow(repo, 'later.txt', 'unreviewed\n');
  await git(repo, ['add', '--', 'later.txt']);
  // The scratch index and ref can still be written while the real index is locked.
  await writeFileNoFollow(repo, '.git/index.lock', 'held');
  await expect(finish(ctx, detected)).rejects.toThrow(refreshFailure);
  const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  expect(await git(repo, ['show', 'HEAD:a.txt'])).toBe('reviewed\n');
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
  return { repo, ctx, detected, sha };
}

it('Retry repairs the reviewed index entries after a failed refresh without recommitting', async () => {
  const { repo, ctx, detected, sha } = await landWithLockedIndex();
  await removeNoFollow(repo, '.git/index.lock');
  expect(await finish(ctx, detected)).toMatchObject({ committed: true, commitSha: sha });
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
  expect(await git(repo, ['show', ':a.txt'])).toBe(await git(repo, ['show', 'HEAD:a.txt']));
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('later.txt\n');
});

it('Retry fails again before put-back or push while the index is still locked', async () => {
  const { repo, ctx, detected, sha } = await landWithLockedIndex();
  const putBack = vi.spyOn(branchRevert, 'putBackProjections').mockResolvedValue([]);
  const push = vi.spyOn(gitPush, 'pushBranch').mockResolvedValue({
    pushed: true,
    remote: 'origin',
    branch: 'main',
  });
  await expect(
    finish(ctx, { ...detected, hasOrigin: true, baseBranch: 'base' }, true),
  ).rejects.toThrow(refreshFailure);
  expect(putBack).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
});

it('Retry repairs the reviewed index beneath a recorded projection put-back', async () => {
  const { repo, ctx, detected } = await setup();
  const { commitSha } = await finish(ctx, detected);
  await writeFileNoFollow(repo, '.haive-data/plan.json', '{}', { createParents: true });
  await git(repo, ['add', '--', '.haive-data/plan.json']);
  await git(repo, ['commit', '-qm', 'put back the plan']);
  const tip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const mergeBase = detected.commitPreview!.head;
  const payload = { branch: 'main', commit: tip, preRevertSha: commitSha, mergeBase };
  vi.spyOn(ctx.db, 'select').mockReturnValue({
    from: () => ({ where: () => ({ orderBy: async () => [{ payload }] }) }),
  } as never);
  // Recreate a stale reviewed entry while leaving the projection at the newer tip.
  await git(repo, ['reset', '--quiet', mergeBase, '--', 'a.txt']);
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('a.txt\n');
  expect(await finish(ctx, detected)).toMatchObject({ committed: true, commitSha });
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(tip);
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('');
});

it('Retry leaves the index and HEAD unchanged after a successful refresh', async () => {
  const { repo, ctx, detected } = await setup();
  const { commitSha } = await finish(ctx, detected);
  await writeFileNoFollow(repo, 'later.txt', 'unreviewed\n');
  await git(repo, ['add', '--', 'later.txt']);
  const index = await git(repo, ['ls-files', '-s']);
  expect(await finish(ctx, detected)).toMatchObject({ committed: true, commitSha });
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(commitSha);
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
});
