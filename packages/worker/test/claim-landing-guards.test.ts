import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import { schema } from '@haive/database';
import * as projections from '../src/project-state/set-aside.js';
import * as gitPush from '../src/repo/git-push.js';
import * as refresh from '../src/repo/refresh.js';
import { StepSupersededError, TaskCancelledError } from '../src/step-engine/step-definition.js';
import { fixture, git } from './support/claim-landing.js';

it('names index.lock when the checkout guard sees it', async () => {
  const f = await fixture();
  await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('index.lock'),
  });
  expect(await f.main()).toBe(f.base);
});

it('holds for an open Git operation even when no projection is dirty', async () => {
  const f = await fixture();
  await writeFileNoFollow(f.repoPath, '.git/CHERRY_PICK_HEAD', f.base);
  const result = await f.poll();
  expect(result).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('Git operation'),
  });
  expect(result.reason).not.toContain('index.lock');
  expect(await f.main()).toBe(f.base);
});

it('ignores parked worktree waiters, excludes itself and still fences a root task', async () => {
  const f = await fixture();
  const holders = vi.spyOn(refresh, 'checkoutHoldingTasks');
  const peer = randomUUID();
  const worktreePath = f.repoPath + '/.haive/worktrees/peer';
  await git(f.repoPath, 'worktree', 'add', '-b', 'peer', worktreePath);
  f.fake.insert(schema.tasks, {
    id: peer,
    repositoryId: f.repositoryId,
    status: 'running',
    deadAt: null,
    worktreePath,
    worktreeBranch: 'peer',
  });
  const taskStepId = randomUUID(),
    id = randomUUID();
  f.fake.insert(schema.taskSteps, {
    id: taskStepId,
    taskId: peer,
    stepId: '07-phase-2-implement',
    status: 'waiting_cli',
    claimWaitId: id,
  });
  f.fake.insert(schema.taskClaimParks, { id, waiterTaskId: peer, taskStepId, state: 'waiting' });
  const root = randomUUID();
  f.fake.insert(schema.tasks, {
    id: root,
    repositoryId: f.repositoryId,
    status: 'running',
    deadAt: null,
  });
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('checkout is in use'),
  });
  expect(await f.main()).toBe(f.base);
  f.fake.patch(schema.tasks, root, { status: 'completed' });
  f.tick();
  expect((await f.poll()).status).toBe('merging');
  expect(holders).toHaveBeenCalledWith(expect.anything(), f.repositoryId, {
    rootOnly: true,
    excludeTaskId: f.ctx.taskId,
  });
  expect(await f.main()).toBe(f.tip);
  expect(await git(worktreePath, 'rev-parse', 'HEAD')).toBe(f.base);
});

it.each(['epoch', 'cancelled'])(
  'refuses a stale ref-only continuation after fetch (%s)',
  async (change) => {
    const fetch = gitPush.originGitRun;
    const f = await fixture();
    await git(f.repoPath, 'switch', '-c', 'other');
    f.fetch.mockImplementationOnce(async (...args) => {
      const result = await fetch(...args);
      f.fake.patch(
        schema.tasks,
        f.ctx.taskId,
        change === 'epoch' ? { orchestrationEpoch: 1 } : { status: 'cancelled' },
      );
      return result;
    });
    await expect(f.poll()).rejects.toBeInstanceOf(StepSupersededError);
    expect(await f.main()).toBe(f.base);
  },
);

it.each(['HEAD', 'tracking', 'cancellation'])(
  'checks %s again immediately before merging into the checkout',
  async (change) => {
    const f = await fixture();
    const restore = projections.restoreProjectionsInTx;
    let changed = false;
    vi.spyOn(projections, 'restoreProjectionsInTx').mockImplementationOnce(async (...args) => {
      const result = await restore(...args);
      if (change === 'HEAD') await git(f.repoPath, 'switch', '-c', 'other');
      if (change === 'tracking')
        await git(f.repoPath, 'update-ref', 'refs/remotes/origin/main', f.base);
      if (change === 'cancellation')
        f.ctx.throwIfCancelled = () => {
          throw new TaskCancelledError();
        };
      changed = true;
      return result;
    });
    const poll = f.poll();
    if (change === 'cancellation') await expect(poll).rejects.toBeInstanceOf(TaskCancelledError);
    else await poll;
    expect(changed).toBe(true);
    expect(await git(f.repoPath, 'rev-parse', 'HEAD')).toBe(f.base);
    expect(await f.main()).toBe(f.base);
    if (change !== 'cancellation')
      expect(await poll).toMatchObject({
        status: 'held',
        reason: expect.stringContaining('changed'),
      });
  },
);
