import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { landPlanMerge } from '../src/plan/merge.js';
import { gitRun } from '../src/repo/git-exec.js';
import { gitTemplate } from './support/git-template.js';
import { git } from './support/nested-repo.js';
import { expect, it } from 'vitest';
import { mergeBlockers, MERGE_BLOCKER_LIMIT } from '../src/repo/merge-blockers.js';

it('reports only paths in Git blocker lists and caps the combined count', () => {
  const paths = new Set(['file with spaces', 'src/new', 'src/extra', 'more private text']);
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
  expect(mergeBlockers(stderr, { paths, limit: 2 })).toContain(
    'the checkout has uncommitted changes (file with spaces), an untracked file would be overwritten (src/new), and 1 more path',
  );
  expect(mergeBlockers(stderr, { paths, limit: 2 })).not.toMatch(/private text|src\/extra/);
  expect(mergeBlockers('error: other failure\n\tprivate text', { paths })).toBeNull();
});

const template = gitTemplate(async (dir) => {
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  for (const name of ['removed', 'victim.txt', 'old.txt'])
    await writeFileNoFollow(dir, name, 'old');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'base']);
  await git(dir, ['switch', '-c', 'incoming']);
  await git(dir, ['rm', 'removed']);
  await ensureDirNoFollow(dir, 'd');
  for (const name of ['folder', 'victim.txt', 'old.txt', 'a\n\tb\nc', 'd/x'])
    await writeFileNoFollow(dir, name, 'incoming');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'replace']);
  await git(dir, ['switch', 'main']);
  return (await git(dir, ['rev-parse', 'incoming'])).trim();
});

it.each([
  ['rm', 'victim.txt'],
  ['mv', 'old.txt', 'new.txt'],
])('names the staged source after git %s when an incoming edit overlaps', async (...args) => {
  const { dir, data: tip } = await template.copy();
  await git(dir, args);
  const failure = landPlanMerge(dir, tip);
  await expect
    .soft(failure)
    .rejects.toThrow(
      'error: Your local changes to the following files would be overwritten by merge:',
    );
  await expect(failure).rejects.toThrow('uncommitted changes');
  await expect(failure).rejects.toThrow(args[1]!);
});

it('names a local file that stands where an incoming directory goes', async () => {
  const { dir, data: tip } = await template.copy();
  await writeFileNoFollow(dir, 'd', 'mine');
  const failure = landPlanMerge(dir, tip);
  await expect.soft(failure).rejects.not.toThrow('some paths could not be listed');
  await expect(failure).rejects.toThrow(/\(`d`\)/);
});

it('stops at a crafted newline name even when both apparent entries exist', async () => {
  const { dir, data: tip } = await template.copy();
  for (const name of ['a\n\tb\nc', 'a', 'b', 'folder']) await writeFileNoFollow(dir, name, 'mine');
  const failure = landPlanMerge(dir, tip);
  await expect.soft(failure).rejects.toThrow('some paths could not be listed');
  await expect(failure).rejects.not.toThrow(/\b(?:a|b|folder)\b/);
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
  expect(mergeBlockers(stderr, { paths: new Set([name]) })).toContain(
    `untracked files would be lost (${name})`,
  );
});

it('stops before newline fragments and later blockers even with core.quotePath enabled', async () => {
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
    const notice = mergeBlockers(stderr, { paths: new Set(names) });
    expect(notice).toContain('some paths could not be listed');
    expect(notice).not.toMatch(/fake|more|z-last/);
  }
});
