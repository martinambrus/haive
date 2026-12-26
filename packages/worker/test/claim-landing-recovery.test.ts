import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { expect, it, vi } from 'vitest';
import { acquireRootClaim, schema } from '@haive/database';
import * as gitExec from '../src/repo/git-exec.js';
import { fixture, git } from './support/claim-landing.js';

it('leaves the root claim free during the landing fetch', async () => {
  const f = await fixture();
  const run = gitExec.gitRun;
  let free = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('fetch')) {
      const rival = await acquireRootClaim(f.db, f.repositoryId, 'mutation');
      free = !!rival;
      await rival?.release();
    }
    return run(...args);
  });
  expect((await f.poll()).status).toBe('merging');
  expect(free).toBe(true);
});

it.each(['diverged', 'holder', 'operation', 'linked', 'missing'])(
  'never claims the root on preflight refusal (%s)',
  async (reason) => {
    const f = await fixture();
    switch (reason) {
      case 'diverged':
        await git(f.repoPath, 'commit', '--allow-empty', '-m', 'local');
        break;
      case 'holder':
        f.fake.insert(schema.tasks, {
          id: crypto.randomUUID(),
          repositoryId: f.repositoryId,
          status: 'running',
          deadAt: null,
        });
        break;
      case 'operation':
        await git(f.repoPath, 'update-ref', 'CHERRY_PICK_HEAD', f.base);
        break;
      case 'linked':
        await git(f.repoPath, 'switch', '-c', 'other');
        await git(f.repoPath, 'worktree', 'add', '.haive/worktrees/base', 'main');
        break;
      case 'missing':
        await git(f.repoPath + '/../bare', 'update-ref', 'refs/heads/main', f.base);
        break;
    }
    let writes = 0;
    f.fake.hooks.beforeUpdate = (table) => {
      if (table === schema.repositories) writes++;
    };
    expect((await f.poll()).status).toBe('held');
    expect(writes).toBe(0);
  },
);

it('releases a leftover root merge claim even after the landing arrived', async () => {
  const f = await fixture();
  f.fake.hooks.beforeDelete = (table) => {
    if (table === schema.mergeDirClaims && f.fake.rows(table).length)
      throw new Error('release failed');
  };
  expect((await f.poll()).status).toBe('held');
  expect(await f.main()).toBe(f.tip);
  expect(await f.db.query.mergeDirClaims.findFirst()).toMatchObject({
    taskStepId: f.ctx.taskStepId,
  });
  f.fake.hooks.beforeDelete = null;
  expect((await f.poll()).status).toBe('merging');
  expect(await f.db.query.mergeDirClaims.findFirst()).toBeUndefined();
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it.each(['hand-back', 'resync', 'incomplete resync'])(
  'retries failed %s with the original base before resuming',
  async (failure) => {
    const f = await fixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    const sync = vi.spyOn(projections, 'resyncWithKeptMetadata');
    if (failure === 'hand-back') handBack.mockRejectedValueOnce(new Error('ownership failed'));
    else if (failure === 'resync') sync.mockRejectedValueOnce(new Error('render failed'));
    else sync.mockResolvedValueOnce(false);
    expect(await f.poll()).toMatchObject({
      status: 'held',
      reason: expect.stringMatching(/ownership|project files/i),
    });
    expect(f.warn).toHaveBeenCalled();
    expect(await f.main()).toBe(f.tip);
    expect((await f.poll()).status).toBe('merging');
    expect(handBack).toHaveBeenCalledTimes(2);
    expect(handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  },
);
