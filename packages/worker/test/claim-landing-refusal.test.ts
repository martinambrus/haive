import { expect, it, vi } from 'vitest';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import * as gitExec from '../src/repo/git-exec.js';
import * as merge from '../src/step-engine/git-merge.js';
import { fixture, git } from './support/claim-landing.js';

it('settles an unchanged dirty refusal without repeating the hand-back on later polls', async () => {
  const f = await fixture();
  const handBack = vi.spyOn(merge, 'handBackAfterMove');
  await writeFileNoFollow(f.repoPath, 'file', 'local edit');
  for (let poll = 1; poll <= 3; poll++) {
    const result = await f.poll();
    expect(result).toMatchObject({ status: 'held', reason: expect.stringMatching(/Git refused/) });
    expect(await f.main()).toBe(f.base);
    expect(await git(f.repoPath, 'status', '--porcelain')).toBe('M file');
    expect((await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove).toBeUndefined();
    f.tick();
  }
  expect(handBack).not.toHaveBeenCalled();
});

it.each(['changed status', 'unknown prior', 'ignored addition'])(
  'keeps the pin on a dirty refusal without proof of an untouched checkout (%s)',
  async (mode) => {
    const f = await fixture();
    await writeFileNoFollow(f.repoPath, 'file', 'local edit');
    await writeFileNoFollow(f.repoPath, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');
    const run = gitExec.gitRun;
    let refused = false;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (!refused && mode === 'unknown prior' && args[1].includes('--untracked-files=normal'))
        return { code: 128, stdout: '', stderr: 'unreadable' };
      if (!args[1].includes('--ff-only')) return run(...args);
      refused = true;
      if (mode === 'changed status') await writeFileNoFollow(f.repoPath, 'personal', 'new edit');
      if (mode === 'ignored addition') await writeFileNoFollow(f.repoPath, 'new-file', 'partial');
      return { code: 1, stdout: '', stderr: 'refused' };
    });
    expect((await f.poll()).status).toBe('held');
    expect(refused).toBe(true);
    expect((await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove).toMatchObject({
      before: f.base,
      tip: f.tip,
    });
  },
);
