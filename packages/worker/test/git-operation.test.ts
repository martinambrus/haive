import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitTimeoutLimits } from '../src/repo/git-exec.js';
import { gitOperationInProgress, gitOperationMarker } from '../src/repo/git-operation.js';
import { failGit, noGit, type FakeGit } from './support/fake-git.js';
import { gitTemplate } from './support/git-template.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();

function openMerge(repo: string): void {
  git(repo, 'checkout', '-q', '-b', 'other');
  writeFileSync(join(repo, 'a.txt'), 'theirs\n');
  git(repo, 'commit', '-q', '-am', 'theirs');
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(join(repo, 'a.txt'), 'ours\n');
  git(repo, 'commit', '-q', '-am', 'ours');
  expect(() => git(repo, 'merge', '-q', 'other')).toThrow();
}

describe('gitOperationInProgress', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'git-operation-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    git(repo, 'config', 'gc.auto', '0');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('reads no operation in a clean checkout', async () => {
    expect(await gitOperationInProgress(repo)).toBe(false);
    expect(await gitOperationMarker(repo)).toBeNull();
  });

  it('ignores a branch or tag named like the pseudorefs', async () => {
    git(repo, 'branch', 'MERGE_HEAD');
    git(repo, 'tag', 'REVERT_HEAD');
    expect(await gitOperationInProgress(repo)).toBe(false);
  });

  it.each([
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
  ])(
    'reads linked-worktree %s only under an explicitly supplied repository anchor',
    async (marker) => {
      const checkout = join(repo, '.haive', 'worktrees', 'linked');
      git(repo, 'worktree', 'add', '-b', 'linked', checkout, 'HEAD');
      await expect(gitOperationInProgress(checkout)).rejects.toMatchObject({
        name: 'GitOperationUnreadableError',
      });
      expect(await gitOperationInProgress(checkout, repo)).toBe(false);
      const entry = git(checkout, 'rev-parse', '--git-path', marker).trim();
      if (marker.startsWith('rebase-') || marker === 'sequencer') mkdirSync(entry);
      else writeFileSync(entry, git(checkout, 'rev-parse', 'HEAD'));
      expect(await gitOperationMarker(checkout, repo)).toBe(marker);
      expect(await gitOperationInProgress(checkout, repo)).toBe(true);
      expect(await gitOperationInProgress(repo)).toBe(false);
    },
  );

  it('reports a git dir outside the checkout as unreadable, never anchoring there', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'git-operation-gitdir-'));
    try {
      git(repo, 'init', '-q', '--separate-git-dir', join(outside, 'git'));
      await expect(gitOperationInProgress(repo)).rejects.toMatchObject({
        name: 'GitOperationUnreadableError',
      });
      await expect(gitOperationInProgress(repo, repo)).rejects.toMatchObject({
        name: 'GitOperationUnreadableError',
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('sees a rebase whose state directory is present without REBASE_HEAD', async () => {
    mkdirSync(join(repo, '.git', 'rebase-merge'));
    expect(await gitOperationInProgress(repo)).toBe(true);
    rmSync(join(repo, '.git', 'rebase-merge'), { recursive: true });
    mkdirSync(join(repo, '.git', 'rebase-apply'));
    expect(await gitOperationInProgress(repo)).toBe(true);
  });

  it.each(['CHERRY_PICK_HEAD', 'REVERT_HEAD'])('sees a stopped %s', async (ref) => {
    writeFileSync(join(repo, '.git', ref), git(repo, 'rev-parse', 'HEAD'));
    expect(await gitOperationInProgress(repo)).toBe(true);
  });

  it.each([
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
  ])('names the exact %s marker for diagnostics', async (marker) => {
    const entry = join(repo, '.git', marker);
    if (marker.startsWith('rebase-') || marker === 'sequencer') mkdirSync(entry);
    else writeFileSync(entry, git(repo, 'rev-parse', 'HEAD'));
    expect(await gitOperationMarker(repo)).toBe(marker);
    expect(await gitOperationInProgress(repo)).toBe(true);
  });

  it('sees a merge left open by a conflict', async () => {
    openMerge(repo);
    expect(await gitOperationInProgress(repo)).toBe(true);
  });

  it('reads a plain folder with no .git as no operation', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'git-operation-plain-'));
    try {
      expect(await gitOperationInProgress(plain)).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('rejects an operation check whose git directory is outside the checkout anchor', async () => {
    mkdirSync(join(repo, 'nested'));
    await expect(gitOperationInProgress(join(repo, 'nested'))).rejects.toMatchObject({
      name: 'GitOperationUnreadableError',
    });
  });
});

/** `main` and `side` each change `a.txt`, so picking one onto the other conflicts. */
const diverged = gitTemplate(async (dir) => {
  const commit = (body: string) => {
    writeFileSync(join(dir, 'a.txt'), `${body}\n`);
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-q', '-m', body);
  };
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'gc.auto', '0');
  commit('base');
  git(dir, 'checkout', '-q', '-b', 'side');
  commit('side');
  git(dir, 'checkout', '-q', 'main');
  commit('one');
});

describe('gitOperationMarker across a real rebase', () => {
  it('reads none after a rebase whose last stop conflicted, though git leaves REBASE_HEAD', async () => {
    const { dir } = await diverged.copy();
    expect(() => git(dir, 'rebase', 'side')).toThrow();
    git(dir, 'checkout', '--theirs', 'a.txt');
    git(dir, 'add', 'a.txt');
    git(dir, '-c', 'core.editor=true', 'rebase', '--continue');
    expect(git(dir, 'rev-parse', '--verify', 'REBASE_HEAD')).not.toBe('');
    expect(await gitOperationMarker(dir)).toBeNull();
  });

  it('reads rebase-merge for a rebase stopped at an exec, which has no REBASE_HEAD', async () => {
    const { dir } = await diverged.copy();
    expect(() => git(dir, 'rebase', '-x', 'false', 'HEAD~1')).toThrow();
    expect(() => git(dir, 'rev-parse', '--verify', '-q', 'REBASE_HEAD')).toThrow();
    expect(await gitOperationMarker(dir)).toBe('rebase-merge');
  });

  it('reads rebase-apply for a conflicted apply-backend rebase', async () => {
    const { dir } = await diverged.copy();
    expect(() => git(dir, 'rebase', '--apply', 'side')).toThrow();
    expect(await gitOperationMarker(dir)).toBe('rebase-apply');
  });
});

/** `side` holds a change to `a.txt` then a new file; `main` changes `a.txt` twice then adds one. */
const sequenced = gitTemplate(async (dir) => {
  const commit = (file: string, body: string) => {
    writeFileSync(join(dir, file), `${body}\n`);
    git(dir, 'add', file);
    git(dir, 'commit', '-q', '-m', body);
  };
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'gc.auto', '0');
  commit('a.txt', 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  commit('a.txt', 'side');
  commit('b.txt', 'side file');
  git(dir, 'checkout', '-q', 'main');
  commit('a.txt', 'one');
  commit('a.txt', 'two');
  commit('c.txt', 'main file');
});

describe('gitOperationMarker across a multi-commit sequence resolved with git commit', () => {
  const resolveAndCommit = (dir: string) => {
    git(dir, 'checkout', '--theirs', 'a.txt');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-q', '-m', 'resolved');
  };

  it.each([
    ['cherry-pick', ['cherry-pick', 'side~1', 'side']],
    ['revert', ['revert', '--no-edit', 'HEAD~2', 'HEAD']],
  ])('reads sequencer between the commits of a %s', async (_name, args) => {
    const { dir } = await sequenced.copy();
    expect(() => git(dir, ...args)).toThrow();
    resolveAndCommit(dir);
    expect(await gitOperationMarker(dir)).toBe('sequencer');
  });

  it.each([
    ['cherry-pick', ['cherry-pick', 'side', 'side~1']],
    ['revert', ['revert', '--no-edit', 'HEAD', 'HEAD~2']],
  ])('reads none once the last conflict of a %s is committed', async (_name, args) => {
    const { dir } = await sequenced.copy();
    expect(() => git(dir, ...args)).toThrow();
    resolveAndCommit(dir);
    expect(await gitOperationMarker(dir)).toBeNull();
  });
});

describe('gitOperationInProgress when git cannot be read', () => {
  let repo: string;
  let shim: FakeGit | null = null;
  const savedShort = gitTimeoutLimits.short;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'git-operation-unreadable-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    git(repo, 'config', 'gc.auto', '0');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    openMerge(repo);
  });

  afterEach(async () => {
    await shim?.restore();
    shim = null;
    gitTimeoutLimits.short = savedShort;
    chmodSync(join(repo, '.git'), 0o755);
    rmSync(repo, { recursive: true, force: true });
  });

  const unreadable = (ref = 'MERGE_HEAD') =>
    new RegExp(
      `git rev-parse --git-path ${ref} failed in ${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `,
    );

  it('rejects when git exits non-zero, naming the command, the checkout and git text', async () => {
    shim = await failGit(['rev-parse', '--git-path']);
    const read = gitOperationInProgress(repo);
    await expect(read).rejects.toThrow(unreadable());
    await expect(read).rejects.toThrow(/simulated failure/);
    await expect(read).rejects.toMatchObject({ name: 'GitOperationUnreadableError' });
  });

  it('rejects when a later state entry cannot be read in a clean checkout', async () => {
    git(repo, 'merge', '--abort');
    shim = await failGit(['rev-parse', '--git-path'], { from: 3 });
    await expect(gitOperationInProgress(repo)).rejects.toThrow(unreadable('rebase-apply'));
  });

  it('rejects when git times out', async () => {
    gitTimeoutLimits.short = 300;
    shim = await failGit(['rev-parse', '--git-path'], { hang: true });
    await expect(gitOperationInProgress(repo)).rejects.toThrow(unreadable());
  });

  it('rejects when git cannot be started', async () => {
    shim = await noGit();
    await expect(gitOperationInProgress(repo)).rejects.toThrow(unreadable());
  });

  it('rejects for a corrupt .git/config', async () => {
    appendFileSync(join(repo, '.git', 'config'), '[core\n');
    await expect(gitOperationInProgress(repo)).rejects.toThrow(unreadable());
  });

  it('rejects when .git is a link, instead of reading the merge state as absent', async () => {
    const real = `${repo}-gitdir`;
    renameSync(join(repo, '.git'), real);
    symlinkSync(real, join(repo, '.git'));
    try {
      await expect(gitOperationInProgress(repo)).rejects.toThrow();
    } finally {
      rmSync(join(repo, '.git'), { force: true });
      renameSync(real, join(repo, '.git'));
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'rejects when .git cannot be read (skipped under root, which reads any directory)',
    async () => {
      chmodSync(join(repo, '.git'), 0o000);
      await expect(gitOperationInProgress(repo)).rejects.toThrow();
    },
  );
});
