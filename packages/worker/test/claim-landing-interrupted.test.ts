import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import {
  chownNoFollow,
  readFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import * as gitExec from '../src/repo/git-exec.js';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { fixture } from './support/claim-landing.js';

// Exercise the real Git listing as a root worker, without changing file owners on the host.
vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
      const entry = await real.lstatNoFollow(...args);
      return entry && ['file', 'new-file', 'personal'].includes(args[1])
        ? { ...entry, stats: { ...entry.stats, uid: 0 } }
        : entry;
    },
    chownNoFollow: vi.fn(async () => {}),
  };
});

it.each(['locked', 'dirty', 'killed', 'unreadable'] as const)(
  'recovers an interrupted checkout with unchanged HEAD (%s)',
  async (mode) => {
    const f = await fixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    const sync = vi.spyOn(projections, 'resyncWithKeptMetadata');
    const run = gitExec.gitRun;
    const index = await readFileNoFollow(f.repoPath, '.git/index');
    let failStatus = false;
    const calls = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (failStatus && args[1].includes('status')) {
        failStatus = false;
        return { code: 128, stdout: '', stderr: 'status failed' };
      }
      if (!args[1].includes('--ff-only')) return run(...args);
      await writeFileNoFollow(f.repoPath, 'file', 'landed');
      await writeFileNoFollow(f.repoPath, 'new-file', 'new');
      if (mode === 'locked') await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
      if (mode === 'killed')
        return { code: gitExec.GIT_NO_EXIT, noExit: 'SIGKILL', stdout: '', stderr: '' };
      throw new Error('interrupted before updating the index');
    });
    const envelope = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState;
    expect((await f.poll()).status).toBe('held');
    expect(await f.main()).toBe(f.base);
    const pin = { landingMove: { before: f.base, tip: f.tip } };
    expect(await envelope()).toMatchObject(pin);
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    if (mode === 'unreadable') {
      failStatus = true;
      expect((await f.poll()).status).toBe('held');
      expect(await envelope()).toMatchObject(pin);
      expect(handBack).not.toHaveBeenCalled();
    }
    if (mode === 'locked') {
      expect(await f.poll()).toMatchObject({
        status: 'held',
        reason: expect.stringContaining('index.lock'),
      });
      // A poll inside the recovery cooldown keeps naming what the attempt saw.
      expect(await f.poll()).toMatchObject({
        status: 'held',
        reason: expect.stringContaining('index.lock'),
      });
      expect(await envelope()).toMatchObject(pin);
      expect(handBack).not.toHaveBeenCalled();
      expect((await readFileNoFollow(f.repoPath, '.git/index.lock'))?.data.toString()).toBe(
        'pending',
      );
      await removeNoFollow(f.repoPath, '.git/index.lock');
    }
    await writeFileNoFollow(f.repoPath, 'personal', 'keep');
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.mocked(chownNoFollow).mockClear();
    f.tick();
    expect((await f.poll()).status).toBe('disabled');
    expect(vi.mocked(chownNoFollow).mock.calls.map(([, rel]) => rel)).toEqual(['file', 'new-file']);
    expect(handBack).toHaveBeenCalledWith(f.repoPath, f.base, true, f.tip);
    expect(calls.mock.calls.map(([, args]) => args)).toContainEqual([
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      f.base,
      f.tip,
      '--',
    ]);
    expect(sync).toHaveBeenCalled();
    expect(await envelope()).not.toHaveProperty('landingMove', expect.anything());
    expect(await f.main()).toBe(f.base);
    expect(await readFileNoFollow(f.repoPath, '.git/index')).toEqual(index);
    expect((await readFileNoFollow(f.repoPath, 'file'))?.data.toString()).toBe('landed');
  },
);

it('keeps a lock hint found by the recovery status check through the cooldown', async () => {
  const f = await fixture();
  vi.spyOn(merge, 'handBackAfterMove');
  const run = gitExec.gitRun;
  let lockOnStatus = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (lockOnStatus && args[1].includes('status')) {
      lockOnStatus = false;
      await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
      return run(...args);
    }
    if (!args[1].includes('--ff-only')) return run(...args);
    await writeFileNoFollow(f.repoPath, 'file', 'landed');
    throw new Error('interrupted before updating the index');
  });
  expect((await f.poll()).status).toBe('held');
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  lockOnStatus = true;
  const held = { status: 'held', reason: expect.stringContaining('index.lock') };
  expect(await f.poll()).toMatchObject(held);
  expect(lockOnStatus).toBe(false);
  // The next poll falls inside the recovery cooldown.
  expect(await f.poll()).toMatchObject(held);
});
