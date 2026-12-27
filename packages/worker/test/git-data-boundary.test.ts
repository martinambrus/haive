import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ error: null as Error | null, suffix: '/.git' }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    lstat: (...args: Parameters<typeof real.lstat>) => {
      if (h.error && String(args[0]).endsWith(h.suffix)) throw h.error;
      return real.lstat(...args);
    },
  };
});
afterEach(() => {
  h.error = null;
  h.suffix = '/.git';
});

// WORKER_REPO_STORAGE_ROOT is read from the environment once, at import time, so the
// fixture root has to exist and be exported before gitfile-mask.js is pulled in.
const storageRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-git-boundary-'));
process.env.REPO_STORAGE_ROOT = storageRoot;

const { lookupInRepoMount, repoGitDataBoundary } =
  await import('../src/queues/cli-exec/gitfile-mask.js');
const { haiveDataBoundary } = await import('../src/queues/cli-exec/haive-data-boundary.js');
const { worktreesBoundary } = await import('../src/queues/cli-exec/worktrees-boundary.js');
const { chownCmd } = await import('../src/terminal/terminal-container.js');

const USER_ID = '11111111-1111-1111-1111-111111111111';
const REPO_ID = '22222222-2222-2222-2222-222222222222';
const SUBPATH = `${USER_ID}/${REPO_ID}`;
const WORKDIR = '/haive/workdir';

const rootMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
const worktreeMount = {
  source: 'haive_repos',
  target: WORKDIR,
  subpath: `${SUBPATH}/.haive/worktrees/feature`,
};

const repoDir = path.join(storageRoot, SUBPATH);

afterAll(async () => {
  await rm(storageRoot, { recursive: true, force: true });
});

const fresh = async (): Promise<void> => {
  await rm(repoDir, { recursive: true, force: true });
  await mkdir(repoDir, { recursive: true });
};

describe('repoGitDataBoundary', () => {
  it.each(['EMFILE', 'ENFILE', 'EACCES', 'EIO', 'ENOMEM', 'ESTALE', 'ELOOP', 'EPERM'])(
    'refuses an unread .git on %s instead of omitting its mask',
    async (code) => {
      await fresh();
      await mkdir(path.join(repoDir, '.git'));
      const err = Object.assign(new Error('injected boundary lookup failure'), { code });
      h.error = err;
      await expect(
        repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true }),
      ).rejects.toBe(err);
    },
  );

  it.each(['ENOENT', 'ENOTDIR'])(
    'returns no boundary only for an absent .git (%s)',
    async (code) => {
      await fresh();
      h.error = Object.assign(new Error('not matched by message'), { code });
      expect(await repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true })).toEqual({
        mounts: [],
        masks: [],
      });
    },
  );

  it('refuses an unknown failure even when its message says ENOENT', async () => {
    await fresh();
    h.error = new Error('ENOENT: no such file or directory');
    await expect(lookupInRepoMount(SUBPATH, '.git')).rejects.toBe(h.error);
  });

  it('refuses a symlinked parent component instead of treating .git as absent', async () => {
    await fresh();
    await mkdir(path.join(repoDir, 'elsewhere/worktrees/feature/.git'), { recursive: true });
    await symlink('elsewhere', path.join(repoDir, '.haive'));
    await expect(
      repoGitDataBoundary(worktreeMount, { hasWorktree: false, hasRepo: true }),
    ).rejects.toMatchObject({ code: 'EPATHCONTAINMENT', reason: 'link' });
  });

  describe.each([
    ['.haive-data', () => haiveDataBoundary(rootMount, { hasRepo: true })],
    ['.haive-data/knowledge_base', () => haiveDataBoundary(rootMount, { hasRepo: true })],
    ['.haive-data/learnings', () => haiveDataBoundary(rootMount, { hasRepo: true })],
    ['.haive', () => worktreesBoundary(rootMount, { hasWorktree: false, hasRepo: true })],
    ['.haive/worktrees', () => worktreesBoundary(rootMount, { hasWorktree: false, hasRepo: true })],
  ] as const)('sibling boundary lookup: %s', (name, boundary) => {
    it.each(['EACCES', 'EIO'])('refuses %s rather than guessing absence', async (code) => {
      await fresh();
      await mkdir(path.join(repoDir, '.haive-data/learnings'), { recursive: true });
      await mkdir(path.join(repoDir, '.haive/worktrees'), { recursive: true });
      h.suffix = `/${name.split('/').at(-1)}`;
      h.error = Object.assign(new Error('injected boundary lookup failure'), { code });
      await expect(boundary()).rejects.toBe(h.error);
    });
  });

  it('mounts a repository root’s .git directory read-only, under the repo mount', async () => {
    await fresh();
    await mkdir(path.join(repoDir, '.git'));
    const boundary = await repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true });
    expect(boundary.masks).toEqual([]);
    expect(boundary.mounts).toEqual([
      {
        source: 'haive_repos',
        target: `${WORKDIR}/.git`,
        subpath: `${SUBPATH}/.git`,
        readOnly: true,
      },
    ]);
  });

  it('keeps the empty-file mask for a worktree, and adds no directory mount', async () => {
    await fresh();
    await mkdir(path.join(repoDir, '.git'));
    const boundary = await repoGitDataBoundary(worktreeMount, {
      hasWorktree: true,
      hasRepo: true,
    });
    expect(boundary.mounts).toEqual([]);
    expect(boundary.masks).toEqual([{ containerPath: `${WORKDIR}/.git`, content: '' }]);
  });

  it('masks rather than mounts when .git is a file or a link', async () => {
    await fresh();
    await writeFile(path.join(repoDir, '.git'), 'gitdir: /var/lib/haive/repos/x/y/.git\n');
    const asFile = await repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true });
    expect(asFile.mounts).toEqual([]);
    expect(asFile.masks).toEqual([{ containerPath: `${WORKDIR}/.git`, content: '' }]);

    await fresh();
    await mkdir(path.join(repoDir, 'elsewhere'));
    await symlink(path.join(repoDir, 'elsewhere'), path.join(repoDir, '.git'));
    const asLink = await repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true });
    expect(asLink.mounts).toEqual([]);
    expect(asLink.masks).toEqual([{ containerPath: `${WORKDIR}/.git`, content: '' }]);
  });

  it('mounts and masks NOTHING when there is no .git yet', async () => {
    // Docker refuses a subpath that does not exist, and a tmpfs over a missing destination
    // leaves a root-owned stub on the host that would break 12-post-onboarding's `git init`.
    await fresh();
    expect(await repoGitDataBoundary(rootMount, { hasWorktree: false, hasRepo: true })).toEqual({
      mounts: [],
      masks: [],
    });
  });

  it('claims nothing for a repo-less task or a bound local-path repository', async () => {
    await fresh();
    await mkdir(path.join(repoDir, '.git'));
    const scratch = {
      source: 'haive_repos',
      target: WORKDIR,
      subpath: `${USER_ID}/_scratch/33333333-3333-3333-3333-333333333333`,
    };
    expect(await repoGitDataBoundary(scratch, { hasWorktree: false, hasRepo: false })).toEqual({
      mounts: [],
      masks: [],
    });
    // A read-only local-path repository is a bind with no subpath, already `:ro` whole.
    const bind = { source: '/home/someone/project', target: WORKDIR, readOnly: true };
    expect(await repoGitDataBoundary(bind, { hasWorktree: false, hasRepo: true })).toEqual({
      mounts: [],
      masks: [],
    });
    expect(await repoGitDataBoundary(null, { hasWorktree: false, hasRepo: true })).toEqual({
      mounts: [],
      masks: [],
    });
  });
});

describe('the task shell\u2019s workdir chown', () => {
  it('walks around every read-only mount nested under the workdir', () => {
    expect(chownCmd(WORKDIR, [])).toEqual(['chown', '-R', 'node:node', WORKDIR]);
    expect(chownCmd(WORKDIR, [`${WORKDIR}/.git`])).toEqual([
      'find',
      WORKDIR,
      '(',
      '-path',
      `${WORKDIR}/.git`,
      ')',
      '-prune',
      '-o',
      '-exec',
      'chown',
      '-h',
      'node:node',
      '{}',
      '+',
    ]);
    // Parenthesised, so a SECOND skipped path is pruned too rather than chowned anyway.
    const two = chownCmd(WORKDIR, [`${WORKDIR}/.git`, `${WORKDIR}/other`]);
    expect(two.slice(2, 9)).toEqual([
      '(',
      '-path',
      `${WORKDIR}/.git`,
      '-o',
      '-path',
      `${WORKDIR}/other`,
      ')',
    ]);
    expect(two[9]).toBe('-prune');
  });
});
