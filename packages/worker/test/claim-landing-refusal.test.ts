import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import * as checkout from '@haive/shared/checkout-access';
import { readTextNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { fixture, git } from './support/claim-landing.js';

it.each(['dirty', 'ignored'])(
  'hands back once for a refusal (%s) and leaves no pin for the next three polls',
  async (mode) => {
    const f = await fixture();
    const ignored = mode === 'ignored';
    const blocker = ignored ? 'new-file' : 'file';
    if (ignored)
      await writeFileNoFollow(f.repoPath, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');
    await writeFileNoFollow(f.repoPath, blocker, 'local edit');
    const status = ignored ? '' : 'M file';
    expect(await git(f.repoPath, 'status', '--porcelain')).toBe(status);
    const lease = vi.spyOn(checkout, 'withCheckoutMutation');
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    const pin = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove;
    const refusal = { status: 'held', reason: expect.stringMatching(/Git refused/) };
    expect(await f.poll()).toMatchObject(refusal);
    expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, f.tip]]);
    expect(await pin()).toBeUndefined();
    // Stay inside the fetch interval. A new fetch could cause a separate refusal.
    for (let poll = 0; poll < 3; poll++) expect(await f.poll()).toMatchObject(refusal);
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(lease).toHaveBeenCalledOnce();
    expect(handBack).toHaveBeenCalledOnce();
    expect(await pin()).toBeUndefined();
    expect(await f.main()).toBe(f.base);
    expect(await git(f.repoPath, 'status', '--porcelain')).toBe(status);
    expect(await readTextNoFollow(f.repoPath, blocker)).toBe('local edit');
  },
);

it.each(['hand-back', 'resync'])('retains the refusal pin after a failed %s', async (failure) => {
  const f = await fixture();
  await writeFileNoFollow(f.repoPath, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');
  await writeFileNoFollow(f.repoPath, 'new-file', 'ignored blocker');
  const handBack = vi.spyOn(merge, 'handBackAfterMove');
  if (failure === 'hand-back') handBack.mockRejectedValueOnce(new Error('ownership failed'));
  else vi.spyOn(projections, 'resyncWithKeptMetadata').mockResolvedValueOnce(false);
  const pin = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove;
  expect((await f.poll()).status).toBe('held');
  expect(handBack).toHaveBeenCalledOnce();
  expect(await pin()).toMatchObject({ before: f.base, tip: f.tip });
  expect(await f.db.query.mergeDirClaims.findFirst()).toBeUndefined();
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  f.tick();
  expect((await f.poll()).status).toBe('disabled');
  expect(handBack).toHaveBeenCalledTimes(2);
  expect(handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true, f.tip);
  expect(await pin()).toBeUndefined();
});
