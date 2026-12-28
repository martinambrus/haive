import { gitTemplate } from '../../test/support/git-template.js';
import { expect, it } from 'vitest';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitRun } from '../repo/git-exec.js';
import { detachedCommit } from './merge-landing.js';
import { landedFeatureMerge, squashMergeCommit } from './git-merge.js';

const identity = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
};
async function runGit(dir: string, args: string[]) {
  const result = await gitRun(dir, args, identity);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}
const template = gitTemplate(async (dir) => {
  const git = (...args: string[]) => runGit(dir, args);
  await git('init', '-b', 'main');
  await git('config', 'gc.auto', '0');
  await git('commit', '--allow-empty', '-m', 'base');
  const before = await git('rev-parse', 'HEAD');
  await git('switch', '-c', 'feature');
  await writeFileNoFollow(dir, 'feature.txt', 'feature\n');
  await git('add', '--', 'feature.txt');
  await git('commit', '-m', 'feature');
  await git('switch', 'main');
  await git('tag', 'feature', before);
  await git('merge', '--no-ff', 'refs/heads/feature', '-m', 'merge');
  return { before, merge: await git('rev-parse', 'HEAD') };
});
async function fixture() {
  const { dir, data } = await template.copy();
  return { dir, ...data, git: (...args: string[]) => runGit(dir, args) };
}
it('full-ref feature landing proof ignores a same-named tag', async () => {
  const { dir, before, merge } = await fixture();
  expect(await landedFeatureMerge(dir, before, 'feature')).toBe(merge);
});
it('full-ref detached recovery names the feature merge despite a same-named tag', async () => {
  const { dir, before, merge } = await fixture();
  expect(
    await detachedCommit(
      { mergeDir: dir, baseShaBefore: before, featureBranch: 'feature' } as never,
      'step',
    ),
  ).toBe(`merge commit ${merge}`);
});
it('full-ref legacy squash uses the branch rather than its same-named tag', async () => {
  const { dir, before, git } = await fixture();
  expect(await squashMergeCommit(dir, before, 'squash', identity, 'feature')).toBeTruthy();
  expect((await git('rev-list', '--parents', '-1', 'HEAD')).split(/\s+/)).toHaveLength(2);
});
