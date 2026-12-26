import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitRun } from '../src/repo/git-exec.js';
import { gitTemplate } from './support/git-template.js';
import { git } from './support/nested-repo.js';
import { expect, it } from 'vitest';
import { mergeBlockers, MERGE_BLOCKER_LIMIT } from '../src/repo/merge-blockers.js';

it('reports only paths in Git blocker lists and caps the combined count', async () => {
  const { dir } = await template.copy();
  await ensureDirNoFollow(dir, 'src');
  for (const name of ['file with spaces', 'src/new', 'src/extra', 'more private text'])
    await writeFileNoFollow(dir, name, 'mine');
  const stderr = [
    'warning: other output',
    '\tprivate text',
    'error: Your local changes to the following files would be overwritten by merge:',
    '\tfile with spaces',
    'Please commit your changes or stash them before you merge.',
    'error: The following untracked working tree files would be overwritten by merge:',
    '\tsrc/new',
    '\tsrc/extra',
    'Please move or remove them before you merge.',
    '\tmore private text',
  ].join('\n');
  expect(MERGE_BLOCKER_LIMIT).toBe(5);
  expect(await mergeBlockers(stderr, { repoPath: dir, limit: 2 })).toBe(
    'the checkout has uncommitted changes (file with spaces), an untracked file would be overwritten (src/new), and 1 more path',
  );
  expect(await mergeBlockers('error: other failure\n\tprivate text', { repoPath: dir })).toBeNull();
});

const template = gitTemplate(async (dir) => {
  await git(dir, ['init', '-b', 'main']);
  await writeFileNoFollow(dir, 'removed', 'old');
  await git(dir, ['add', 'removed']);
  await git(dir, ['commit', '-m', 'base']);
  await git(dir, ['switch', '-c', 'incoming']);
  await git(dir, ['rm', 'removed']);
  await writeFileNoFollow(dir, 'folder', 'incoming');
  await git(dir, ['add', 'folder']);
  await git(dir, ['commit', '-m', 'replace']);
  await git(dir, ['switch', 'main']);
});

it.each([
  ['folder', 'Updating the following directories would lose untracked files in them:'],
  ['removed', 'The following untracked working tree files would be removed by merge:'],
])('names the untracked blocker Git would remove at %s', async (name, header) => {
  const { dir } = await template.copy();
  if (name === 'removed') await git(dir, ['rm', '--cached', 'removed']);
  else {
    await ensureDirNoFollow(dir, 'folder');
    await writeFileNoFollow(dir, 'folder/local', 'mine');
  }
  const { stderr } = await gitRun(dir, ['merge', '--ff-only', '--no-autostash', 'incoming'], {
    LC_ALL: 'C',
  });
  expect(stderr).toContain(header);
  expect(await mergeBlockers(stderr, { repoPath: dir })).toBe(
    `untracked files would be lost (${name})`,
  );
});

it('drops newline fragments and keeps later blockers even with core.quotePath enabled', async () => {
  const { dir } = await template.copy();
  const names = ['a\ncontinuation', 'b\n\tfake\n\tmore', 'z-last'];
  await git(dir, ['switch', '-c', 'newline']);
  for (const name of names) await writeFileNoFollow(dir, name, 'incoming');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'newline']);
  await git(dir, ['switch', 'main']);
  for (const name of names) await writeFileNoFollow(dir, name, 'mine');
  await writeFileNoFollow(dir, 'fake', 'unrelated');
  for (const quote of ['true', 'false']) {
    const { stderr } = await gitRun(
      dir,
      ['-c', 'core.quotePath=' + quote, 'merge', '--ff-only', '--no-autostash', 'newline'],
      { LC_ALL: 'C' },
    );
    expect(stderr).toContain('\ta\ncontinuation\n\tb\n\tfake\n\tmore\n\tz-last');
    expect
      .soft(await mergeBlockers(stderr, { repoPath: dir }))
      .toBe('an untracked file would be overwritten (z-last), some paths could not be listed');
  }
});
