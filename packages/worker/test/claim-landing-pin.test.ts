import { expect, it, vi } from 'vitest';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { fixture, git } from './support/claim-landing.js';

it('hands back from before the move after another writer advances the base', async () => {
  const f = await fixture();
  const handBack = vi
    .spyOn(merge, 'handBackAfterMove')
    .mockRejectedValueOnce(new Error('ownership failed'));
  expect((await f.poll()).status).toBe('held');
  expect(await f.main()).toBe(f.tip);
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'another writer');
  f.tick();
  expect(await f.poll()).toMatchObject({
    status: 'merging',
    journal: { baseCommit: await f.main() },
  });
  expect(handBack).toHaveBeenCalledTimes(2);
  expect(handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('clears an unmoved pin before a later writer advances the base', async () => {
  const f = await fixture();
  const handBack = vi.spyOn(merge, 'handBackAfterMove');
  vi.spyOn(projections, 'setAsideHaiveProjections').mockRejectedValueOnce(new Error('interrupted'));
  const envelope = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState;
  expect((await f.poll()).status).toBe('held');
  expect(await f.main()).toBe(f.base);
  expect(await envelope()).toMatchObject({ landingMove: { before: f.base, tip: f.tip } });
  expect((await f.poll()).status).toBe('held');
  expect(await envelope()).not.toHaveProperty('landingMove', expect.anything());
  await git(f.repoPath, 'merge', '--ff-only', f.tip);
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'another writer');
  expect((await f.poll()).status).toBe('merging');
  expect(handBack).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(1);
});
