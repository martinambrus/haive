import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import {
  chmodNoFollow,
  ensureDirNoFollow,
  readTextNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import * as gitExec from '../src/repo/git-exec.js';
import * as merge from '../src/step-engine/git-merge.js';
import { fixture, git } from './support/claim-landing.js';

it.skipIf(process.getuid?.() === 0)(
  'recovers a real ignored partial write despite clean status and unchanged HEAD',
  async () => {
    const f = await fixture();
    const seed = path.resolve(f.repoPath, '../seed');
    // Keep the landing in history but leave only two additions in the pinned diff.
    await git(seed, 'restore', '--source', f.base, 'file');
    await ensureDirNoFollow(seed, 'z-blocked');
    await writeFileNoFollow(seed, 'z-blocked/new', 'blocked');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-m', 'two incoming files');
    const tip = await git(seed, 'rev-parse', 'HEAD');
    await git(path.resolve(seed, '../bare'), 'fetch', seed, 'main:main');
    await writeFileNoFollow(f.repoPath, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');
    await ensureDirNoFollow(f.repoPath, 'z-blocked');
    await chmodNoFollow(f.repoPath, 'z-blocked', 0o555);
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    try {
      expect(await f.poll()).toMatchObject({
        status: 'held',
        reason: expect.stringMatching(/Git refused/),
      });
      expect(await f.main()).toBe(f.base);
      expect(await readTextNoFollow(f.repoPath, 'new-file')).toBe('new');
      expect(await git(f.repoPath, 'status', '--porcelain')).toBe('');
      vi.mocked(configService.getBoolean).mockResolvedValue(false);
      expect((await f.poll()).status).toBe('disabled');
      expect(handBack).toHaveBeenCalledWith(f.repoPath, f.base, true, tip);
      expect(
        (await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove,
      ).toBeUndefined();
    } finally {
      await chmodNoFollow(f.repoPath, 'z-blocked', 0o755);
    }
  },
);

it('settles an empty incoming directory with one pinned hand-back after refusal', async () => {
  const f = await fixture();
  const seed = path.resolve(f.repoPath, '../seed');
  await ensureDirNoFollow(seed, 'added/sub');
  await writeFileNoFollow(seed, 'added/sub/leaf', 'incoming');
  await git(seed, 'add', 'added');
  await git(seed, 'commit', '-m', 'incoming directory');
  const tip = await git(seed, 'rev-parse', 'HEAD');
  await git(path.resolve(seed, '../bare'), 'fetch', seed, 'main:main');
  const handBack = vi.spyOn(merge, 'handBackAfterMove');
  const run = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (!args[1].includes('--ff-only')) return run(...args);
    await ensureDirNoFollow(f.repoPath, 'added/sub');
    return { code: 1, stdout: '', stderr: 'interrupted' };
  });
  expect((await f.poll()).status).toBe('held');
  expect(await git(f.repoPath, 'status', '--porcelain')).toBe('');
  expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, tip]]);
  expect((await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove).toBeUndefined();
});
