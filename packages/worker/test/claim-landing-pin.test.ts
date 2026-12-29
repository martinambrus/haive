import { writeFileNoFollow } from '@haive/shared/fs-safe';
import * as gitExec from '../src/repo/git-exec.js';
import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import * as checkout from '@haive/shared/checkout-access';
import { schema } from '@haive/database';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { fixture, git } from './support/claim-landing.js';

it('pins main for a waiter with a recorded heads/main base', async () => {
  const f = await fixture();
  const setup = f.fake.rows(schema.taskSteps).find((row) => row.stepId === '01-worktree-setup')!;
  f.fake.patch(schema.taskSteps, String(setup.id), { output: { baseBranch: 'heads/main' } });
  expect(await f.poll()).toMatchObject({
    status: 'merging',
    journal: { baseBranch: 'main', baseCommit: f.tip },
  });
  expect(await f.main()).toBe(f.tip);
});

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
  expect(handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true, f.tip);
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
  expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, f.tip]]);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('hands back an unmoved pin when another writer advances before the first recovery poll', async () => {
  const f = await fixture();
  const handBack = vi.spyOn(merge, 'handBackAfterMove');
  vi.spyOn(projections, 'setAsideHaiveProjections').mockRejectedValueOnce(new Error('interrupted'));
  await f.poll();
  await git(f.repoPath, 'merge', '--ff-only', f.tip);
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'another writer');
  await f.poll();
  expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, f.tip]]);
});

it('claims the root and warns only once per recovery cooldown', async () => {
  const f = await fixture();
  const handBack = vi
    .spyOn(merge, 'handBackAfterMove')
    .mockRejectedValue(Object.assign(new TypeError('ownership failed'), { code: 'EPERM' }));
  const claim = vi.spyOn(checkout, 'withCheckoutMutation');
  expect((await f.poll()).status).toBe('held');
  expect((await f.poll()).status).toBe('held');
  expect(claim).toHaveBeenCalledTimes(1);
  expect(f.warn).toHaveBeenCalledTimes(1);
  f.tick();
  expect((await f.poll()).status).toBe('held');
  expect((await f.poll()).status).toBe('held');
  expect(claim).toHaveBeenCalledTimes(2);
  expect(f.warn).toHaveBeenCalledTimes(2);
  expect(f.warn).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: 'TypeError', code: 'EPERM' }),
    expect.any(String),
  );
  handBack.mockRestore();
  f.tick();
  expect((await f.poll()).status).toBe('merging');
});

it('checks for a root task before claiming the checkout for recovery', async () => {
  const f = await fixture();
  vi.spyOn(merge, 'handBackAfterMove').mockRejectedValueOnce(new Error('ownership failed'));
  expect((await f.poll()).status).toBe('held');
  f.fake.insert(schema.tasks, {
    id: crypto.randomUUID(),
    repositoryId: f.repositoryId,
    status: 'running',
    deadAt: null,
  });
  const claim = vi.spyOn(checkout, 'withCheckoutMutation');
  f.tick();
  expect((await f.poll()).status).toBe('held');
  expect(claim).not.toHaveBeenCalled();
});

it('settles a pending hand-back before disabling claim parking', async () => {
  const f = await fixture();
  const handBack = vi
    .spyOn(merge, 'handBackAfterMove')
    .mockRejectedValueOnce(new Error('ownership failed'));
  expect((await f.poll()).status).toBe('held');
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  expect((await f.poll()).status).toBe('held');
  f.tick();
  expect((await f.poll()).status).toBe('disabled');
  expect(handBack).toHaveBeenCalledTimes(2);
  expect((await f.db.query.taskClaimParks.findFirst())?.resumeState).not.toHaveProperty(
    'landingMove',
    expect.anything(),
  );
});

it.each(['clean', 'lock', 'unreadable', 'changed HEAD', 'untracked', 'ignored'])(
  'settles a Git refusal only when recovery is safe (%s)',
  async (mode) => {
    const f = await fixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    const run = gitExec.gitRun;
    if (mode === 'ignored')
      await writeFileNoFollow(f.repoPath, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');
    let refused = false;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1].includes('--ff-only')) {
        refused = true;
        if (mode === 'lock') await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
        if (mode === 'untracked' || mode === 'ignored')
          await writeFileNoFollow(f.repoPath, 'new-file', 'partial');
        if (mode === 'changed HEAD') await git(f.repoPath, 'switch', '-c', 'other');
        return { code: 1, stdout: '', stderr: 'refused' };
      }
      if (refused && mode === 'unreadable' && args[1].includes('status'))
        return { code: 128, stdout: '', stderr: 'failed' };
      return run(...args);
    });
    expect(await f.poll()).toMatchObject({
      status: 'held',
      reason: expect.stringMatching(/Git refused/),
    });
    const park = await f.db.query.taskClaimParks.findFirst();
    if (mode === 'lock' || mode === 'unreadable' || mode === 'changed HEAD') {
      expect(handBack).not.toHaveBeenCalled();
      expect(park?.resumeState).toMatchObject({ landingMove: { before: f.base, tip: f.tip } });
    } else {
      expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, f.tip]]);
      expect(park?.resumeState?.landingMove).toBeUndefined();
    }
  },
);
