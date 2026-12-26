import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { logger } from '@haive/shared/logger';
import type { Database } from '@haive/database';
import { readTextNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import * as gitPush from '../src/repo/git-push.js';
import * as gitExec from '../src/repo/git-exec.js';
import { fastForward } from '../src/repo/refresh.js';
import { fastForwardBase } from '../src/step-engine/base-sync.js';
import * as merge from '../src/step-engine/git-merge.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, git } from './support/nested-repo.js';

vi.mock('../src/project-state/set-aside.js', () => ({
  setAsideHaiveProjections: async () => ({ outcome: 'clean' }),
  restoreProjectionsInTx: async () => ({ outcome: 'clean' }),
}));
const template = gitTemplate(async (root) => {
  await git(root, ['init', '-b', 'main']);
  await git(root, ['commit', '--allow-empty', '-m', 'base']);
  const before = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['branch', 'other']);
  await git(root, ['switch', '-c', 'incoming']);
  await writeFileNoFollow(root, 'new-file', 'incoming');
  await git(root, ['add', 'new-file']);
  await git(root, ['commit', '-m', 'incoming']);
  const tip = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['update-ref', 'refs/remotes/origin/main', tip]);
  await git(root, ['switch', 'main']);
  return { before, tip };
});

afterEach(() => vi.restoreAllMocks());

const db = {
  transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  execute: async () => [],
  query: { tasks: { findMany: async () => [] } },
} as unknown as Database;

for (const site of ['00a', 'refresh']) {
  it.each([
    'terminated',
    'thrown',
    'SIGKILL',
    'operation',
    'ownership',
    'switched',
    'unreadable',
    'clean',
  ])(site + ' checks a failed fast-forward at unchanged HEAD (%s)', async (mode) => {
    const {
      dir,
      data: { before, tip },
    } = await template.copy();
    const ctx = gateContext(dir);
    const warn = vi
      .spyOn(site === '00a' ? ctx.logger : logger, 'warn')
      .mockImplementation(() => {});
    const handBack = vi.spyOn(merge, 'handBackAfterMove').mockResolvedValue();
    if (mode === 'ownership') handBack.mockRejectedValueOnce(new Error('chown failed'));
    vi.spyOn(gitPush, 'originGitRun').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const run = gitExec.gitRun;
    const calls = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1].includes('fetch')) {
        await writeFileNoFollow(dir, '.git/FETCH_HEAD', tip + '\t\tfixture\n');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (mode === 'unreadable' && args[1].includes('status'))
        return { code: 128, stdout: '', stderr: 'status failed' };
      if (!args[1].includes('--ff-only')) return run(...args);
      if (mode !== 'clean') await writeFileNoFollow(dir, 'new-file', 'incoming');
      if (mode === 'SIGKILL') await writeFileNoFollow(dir, '.git/index.lock', 'pending');
      if (mode === 'operation') await writeFileNoFollow(dir, '.git/CHERRY_PICK_HEAD', before);
      if (mode === 'switched') await git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
      await git(dir, ['update-ref', 'refs/remotes/origin/main', before]);
      if (mode === 'thrown') throw new Error('interrupted merge');
      if (mode === 'ownership')
        return {
          code: 1,
          stdout: '',
          stderr:
            'error: The following untracked working tree files would be overwritten by merge:\n\tnew-file\nAborting',
        };
      const noExit = mode === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
      return {
        code: gitExec.GIT_NO_EXIT,
        noExit,
        stdout: '',
        stderr:
          'git ended without an exit status (' + noExit + ') https://user:private@example.org/x',
      };
    });
    const attempt = async () =>
      site === '00a'
        ? (
            await fastForwardBase(ctx, 'main', {
              kind: 'checkout',
              repositoryId: null,
            })
          ).reason
        : await fastForward(
            db,
            {
              source: 'local_path',
              localPath: path.join(dir, 'source'),
              repositoryId: 'repo',
              userId: 'u',
            },
            dir,
          );
    if (mode === 'thrown') {
      await expect(attempt()).rejects.toThrow('interrupted merge');
      expect(handBack).toHaveBeenCalledWith(dir, before, true, tip);
      return;
    }
    const reason = await attempt();
    expect(reason).toBeTruthy();
    // A clean status still hands back: git may have written an ignored incoming file.
    if (mode === 'terminated' || mode === 'ownership' || mode === 'clean')
      expect(handBack).toHaveBeenCalledWith(dir, before, true, tip);
    else expect(handBack).not.toHaveBeenCalled();
    if (mode === 'SIGKILL') {
      expect(reason).toContain('index.lock');
      expect(JSON.stringify(warn.mock.calls)).toContain('SIGKILL');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
      expect(await readTextNoFollow(dir, '.git/index.lock')).toBe('pending');
    }
    if (mode === 'operation') expect(reason).toMatch(/cherry-pick.*open/i);
    if (mode === 'terminated') expect(reason).toMatch(/partial files may remain in the checkout/i);
    if (mode === 'ownership') {
      expect(reason).toMatch(/ownership/);
      expect(reason).toContain(site === 'refresh' ? '`new-file`' : 'new-file');
    }
    if (mode === 'switched') expect(reason).toMatch(/branch|checkout changed/i);
    if (mode === 'unreadable') expect(reason).toMatch(/status/i);
    expect(calls.mock.calls.filter(([, args]) => args.includes('--ff-only'))).toHaveLength(1);
    expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    if (mode !== 'clean') expect(await readTextNoFollow(dir, 'new-file')).toBe('incoming');
  });
}
