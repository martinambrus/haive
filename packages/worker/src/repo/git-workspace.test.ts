import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as gitExec from './git-exec.js';
import {
  assertWorktreePathAvailable,
  gitWorkspaceStatus,
  isWorktreeRegistered,
  requireUsableGit,
  protectPrunableWorktrees,
  pruneWorktreesBeforeAdd,
} from './git-workspace.js';
import { addWorktreeSubmodule } from '../../test/support/submodule-worktree.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
async function git(dir: string, args: string[]): Promise<void> {
  await exec('git', args, { cwd: dir, env: GIT_ENV });
}

const dirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function seedRepo(): Promise<string> {
  const repo = await tmp('gw-repo-');
  await git(repo, ['init', '-q', '-b', 'main']);
  await writeFile(path.join(repo, 'a.txt'), '1\n', 'utf8');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'c1']);
  return repo;
}

/** A linked worktree whose gitfile points where the host cannot follow — the state a
 *  sandbox agent leaves behind by repointing `.git` at the container path. */
async function seedPoisonedWorktree(): Promise<string> {
  const repo = await seedRepo();
  const wt = path.join(repo, '.haive', 'worktrees', 'feature-x');
  await git(repo, ['worktree', 'add', '-q', wt, '-b', 'feature/x']);
  await writeFile(path.join(wt, '.git'), 'gitdir: /haive/workdir/.git/worktrees/feature-x\n');
  return wt;
}

describe('isWorktreeRegistered', () => {
  it('refuses a registered checkout whose .git is a link to a usable repository', async () => {
    const repo = await seedRepo();
    const wt = path.join(repo, '.haive/worktrees/feat');
    await git(repo, ['worktree', 'add', '--detach', wt]);
    await rm(path.join(wt, '.git'));
    await symlink(path.join(repo, '.git'), path.join(wt, '.git'));
    await expect(isWorktreeRegistered(repo, wt)).rejects.toThrow(/feat.*is incomplete\./);
  });

  it('refuses an unreadable registered gitfile before testing the index', async () => {
    const wt = await seedPoisonedWorktree();
    await expect(isWorktreeRegistered(path.resolve(wt, '../../..'), wt)).rejects.toThrow(
      /is unreadable/,
    );
  });
});

it('gives a manual command for an unfinished DAG issue without removing it', async () => {
  const repo = await seedRepo();
  const wt = path.join(repo, '.haive/worktrees/feat--issue-1');
  await git(repo, ['worktree', 'add', '--no-checkout', '-b', 'feat--issue-1', wt]);
  await expect(isWorktreeRegistered(repo, wt)).rejects.toThrow(
    /git worktree remove.*feat--issue-1/,
  );
  await git(wt, ['rev-parse', '--absolute-git-dir']);
});

describe('gitWorkspaceStatus', () => {
  it('ok for a healthy repo', async () => {
    expect(await gitWorkspaceStatus(await seedRepo())).toBe('ok');
  });

  it('absent when there is no .git entry', async () => {
    expect(await gitWorkspaceStatus(await tmp('gw-plain-'))).toBe('absent');
  });

  it('broken when .git exists but git refuses it', async () => {
    expect(await gitWorkspaceStatus(await seedPoisonedWorktree())).toBe('broken');
  });

  // A link is neither "no repository" nor a usable one. `absent` would make a caller treat this
  // as an empty tree and skip the commit — the failure requireUsableGit exists to prevent — and
  // git itself would have accepted the pointed-at repo, so this used to read as a working tree.
  it('broken when .git is a symbolic link, never absent', async () => {
    const repo = await seedRepo();
    const linked = await tmp('gw-linked-');
    await symlink(path.join(repo, '.git'), path.join(linked, '.git'));
    expect(await gitWorkspaceStatus(linked)).toBe('broken');
  });

  // Probe order matters: git's upward discovery would report the PARENT repo here.
  it('absent for a nested dir with no .git, not the parent repo', async () => {
    const repo = await seedRepo();
    const nested = path.join(repo, 'sub', 'dir');
    await mkdir(nested, { recursive: true });
    expect(await gitWorkspaceStatus(nested)).toBe('absent');
  });
});

describe('requireUsableGit', () => {
  it('true for a healthy repo', async () => {
    expect(await requireUsableGit(await seedRepo())).toBe(true);
  });

  it('false when there is no repo at all', async () => {
    expect(await requireUsableGit(await tmp('gw-plain-'))).toBe(false);
  });

  // The whole point: corruption must never be collapsed into "no git", which reads
  // as an empty tree and silently skips the commit.
  it('throws on a poisoned gitfile instead of reporting no-git', async () => {
    await expect(requireUsableGit(await seedPoisonedWorktree())).rejects.toThrow(
      /git cannot use it/,
    );
  });

  // Same contract for a link: the caller must fail loudly rather than be told there is no repo
  // and silently commit nothing.
  it('throws on a linked .git instead of reporting no-git', async () => {
    const repo = await seedRepo();
    const linked = await tmp('gw-linked-');
    await symlink(path.join(repo, '.git'), path.join(linked, '.git'));
    await expect(requireUsableGit(linked)).rejects.toThrow(/git cannot use it/);
  });
});

describe('assertWorktreePathAvailable', () => {
  const relative = '.haive/worktrees/main--base';
  it.each([
    ['file', relative],
    ['symlink', relative],
    ['file', '.haive'],
    ['symlink', '.haive'],
  ] as const)('names the blocking %s at %s and gives recovery steps', async (kind, at) => {
    const repo = await tmp('gw-blocked-');
    const blocked = path.join(repo, at);
    await mkdir(path.dirname(blocked), { recursive: true });
    if (kind === 'file') await writeFile(blocked, 'keep');
    else await symlink(await tmp('gw-target-'), blocked);
    const check = assertWorktreePathAvailable(repo, path.join(repo, relative));
    await expect(check).rejects.toThrow('`' + at + '`');
    await expect(check).rejects.toThrow(/check.*remove.*move.*Retry/is);
  });
});

it.each(['sweep', 'target'])('handles a prune before the lock (%s)', async (mode) => {
  const root = await seedRepo();
  const wt = path.join(root, '.haive/worktrees/feature');
  await git(root, ['worktree', 'add', '--detach', wt]);
  await writeFile(path.join(root, '.git/worktrees/feature/modules'), 'invalid');
  await rm(path.join(wt, '.git'));
  const run = gitExec.gitRun;
  const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1][1] === 'lock') await git(root, ['worktree', 'prune', '--expire', 'now']);
    return run(...args);
  });
  try {
    if (mode === 'target')
      expect(await protectPrunableWorktrees(root, wt)).toBe('the submodule history is unreadable');
    else await expect(pruneWorktreesBeforeAdd(root)).resolves.toBeUndefined();
    expect(spy.mock.calls.some(([, args]) => args[1] === 'lock')).toBe(true);
    expect(await isWorktreeRegistered(root, wt)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it('protects the correct registration on setup when two checkouts share a basename', async () => {
  const root = await seedRepo();
  const first = path.join(root, 'other/feature');
  const second = path.join(root, '.haive/worktrees/feature');
  await git(root, ['worktree', 'add', '--detach', first]);
  await git(root, ['worktree', 'add', '--detach', second]);
  const sub = await addWorktreeSubmodule(second, 'unpushed');
  try {
    await rm(path.join(second, '.git'));
    await pruneWorktreesBeforeAdd(root);
    await git(root, ['worktree', 'prune']);
    expect(await sub.read()).toBe('commit');
    await expect(isWorktreeRegistered(root, second)).rejects.toThrow(/locked/);
    await git(first, ['rev-parse', '--verify', 'HEAD']);
  } finally {
    await sub.cleanup();
  }
});
