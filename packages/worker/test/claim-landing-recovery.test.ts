import * as mirror from '../src/plan/mirror.js';
import * as gitPush from '../src/repo/git-push.js';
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
    if (failure === 'hand-back')
      handBack.mockRejectedValueOnce(
        Object.assign(new TypeError('ownership failed'), { code: 'EPERM' }),
      );
    else if (failure === 'resync') sync.mockRejectedValueOnce(new Error('render failed'));
    else sync.mockResolvedValueOnce(false);
    expect(await f.poll()).toMatchObject({
      status: 'held',
      reason: expect.stringMatching(/ownership|project files/i),
    });
    expect(f.warn).toHaveBeenCalled();
    if (failure === 'hand-back')
      expect(f.warn).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'TypeError', code: 'EPERM' }),
        expect.any(String),
      );
    expect(await f.main()).toBe(f.tip);
    f.tick();
    expect((await f.poll()).status).toBe('merging');
    expect(handBack).toHaveBeenCalledTimes(2);
    expect(handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true, f.tip);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  },
);

it.each(['fetch', 'exception', 'merge', 'update-ref', 'seed'])(
  'classifies a %s diagnosis without exposing Git output',
  async (failure) => {
    const f = await fixture();
    const cause = 'fixture diagnosis https://alice:private@example.invalid/repo?token=hidden';
    if (failure === 'seed') {
      vi.spyOn(mirror, 'seedPlanBaseFromCheckout').mockRejectedValueOnce(new Error(cause));
    } else if (failure === 'merge' || failure === 'update-ref') {
      if (failure === 'update-ref') await git(f.repoPath, 'switch', '-c', 'other');
      const run = gitExec.gitRun;
      vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
        args[1].includes(failure === 'merge' ? '--ff-only' : 'update-ref')
          ? {
              code: 1,
              stdout: '',
              stderr:
                (failure === 'merge'
                  ? 'fatal: Not possible to fast-forward, aborting.'
                  : "fatal: cannot lock ref 'refs/heads/main'") +
                ' /srv/private/repo https://alice:private@example.invalid/repo?token=hidden\n' +
                cause,
            }
          : run(...args),
      );
    } else {
      f.fake.patch(schema.repositories, f.repositoryId, {
        credentialsSecretId: crypto.randomUUID(),
      });
      vi.spyOn(gitPush, 'buildCredentialHelper').mockResolvedValue({
        argv: [],
        env: {},
        secret: 'bound-secret',
      });
      if (failure === 'fetch')
        f.fetch.mockResolvedValueOnce({ code: 128, stdout: '', stderr: cause + ' bound-secret' });
      else
        f.fetch.mockRejectedValueOnce(
          Object.assign(new TypeError(cause + ' bound-secret'), { code: 'EIO' }),
        );
    }
    const result = await f.poll();
    expect(result.status).toBe('held');
    expect(result.reason).not.toMatch(/fixture diagnosis|alice|private|hidden|bound-secret/);
    expect(f.warn).toHaveBeenCalledTimes(1);
    const logs = JSON.stringify(f.warn.mock.calls);
    if (failure === 'merge' || failure === 'update-ref')
      expect(f.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: failure === 'merge' ? 'not_fast_forward' : 'ref_lock',
        }),
        expect.any(String),
      );
    if (failure === 'merge') expect(result.reason).toMatch(/not a fast-forward/i);
    if (failure === 'update-ref') expect(result.reason).toMatch(/lock the ref/i);
    if (failure === 'fetch' || failure === 'exception') {
      expect(logs).not.toContain('fixture diagnosis');
      expect(f.warn).toHaveBeenCalledWith(
        expect.objectContaining(
          failure === 'fetch' ? { code: 128 } : { name: 'TypeError', code: 'EIO' },
        ),
        expect.any(String),
      );
    } else {
      expect(logs).not.toContain('fixture diagnosis');
      expect(f.warn).toHaveBeenCalledWith(
        expect.objectContaining(failure === 'seed' ? { name: 'Error' } : { code: 1 }),
        expect.any(String),
      );
    }
    expect(logs).not.toMatch(/alice|private|hidden|bound-secret/);
  },
);

it('refreshes a tracking ref after origin force-pushed past it', async () => {
  const f = await fixture();
  const bare = f.repoPath + '/../bare';
  await git(bare, 'update-ref', 'refs/heads/main', f.base);
  await git(f.repoPath, 'switch', '-c', 'old-history');
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'old remote tip');
  await git(bare, 'fetch', f.repoPath, 'old-history:refs/heads/main');
  await git(f.repoPath, 'fetch', 'origin', 'main');
  await git(f.repoPath, 'switch', 'main');
  await git(bare, 'update-ref', 'refs/heads/main', f.tip);
  expect((await f.poll()).status).toBe('merging');
  expect(f.fetch.mock.calls[0]?.[1].at(-1)).toBe('+refs/heads/main:refs/remotes/origin/main');
  expect(await git(f.repoPath, 'rev-parse', 'refs/remotes/origin/main')).toBe(f.tip);
  expect(await f.main()).toBe(f.tip);
});

it('keeps cooldowns separate for two bases of the same release', async () => {
  const f = await fixture();
  await git(f.repoPath, 'branch', 'stale');
  await git(f.repoPath + '/../bare', 'update-ref', 'refs/heads/stale', f.base);
  const setup = f.fake.rows(schema.taskSteps).find((row) => row.stepId === '01-worktree-setup')!;
  const selectBase = (baseBranch: string) =>
    f.fake.patch(schema.taskSteps, String(setup.id), { output: { baseBranch } });
  selectBase('stale');
  expect((await f.poll()).status).toBe('held');
  selectBase('main');
  expect((await f.poll()).status).toBe('merging');
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(await f.main()).toBe(f.tip);
});
