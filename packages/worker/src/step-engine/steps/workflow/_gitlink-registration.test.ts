import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureDirNoFollow, removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import {
  initialGitlinkWarnings,
  stageAllArgs,
  unregisteredGitlinks,
  unregisteredGitlinksMessage,
} from './_gitlink-registration.js';
import { gateContext, git, repoFixture } from '../../../../test/support/nested-repo.js';
import { gitRun } from '../../../repo/git-exec.js';
import { failGit } from '../../../../test/support/fake-git.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function outer() {
  const fixture = await repoFixture();
  cleanups.push(fixture.cleanup);
  return fixture.repo;
}

async function nestedRepo(repo: string, name: string, committed = true) {
  await ensureDirNoFollow(repo, name);
  await git(path.join(repo, name), ['init', '-q', '-b', 'main']);
  await writeFileNoFollow(repo, `${name}/inside.txt`, 'nested contents\n');
  if (committed) {
    await git(path.join(repo, name), ['add', '-A']);
    await git(path.join(repo, name), ['commit', '-q', '-m', 'nested seed']);
  }
}

const gitmodules = (body: string) => `[submodule "lib"]\n${body}`;

async function find(repo: string, excluded: string[] = []) {
  const status = await git(repo, ['status', '--porcelain', '-z', '-uall']);
  return unregisteredGitlinks(repo, status, excluded);
}

describe('unregisteredGitlinks', () => {
  it('does not inspect the old path of a staged rename', async () => {
    const repo = await outer();
    await ensureDirNoFollow(repo, 'dir');
    await writeFileNoFollow(repo, 'dir/a', 'old\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-qm', 'tracked directory']);
    await ensureDirNoFollow(repo, 'dir/.git');
    await git(repo, ['mv', 'dir/a', 'renamed']);
    expect(await git(repo, ['status', '--porcelain', '-z', '-uall'])).toBe('R  renamed\0dir/a\0');
    expect(await find(repo)).toEqual([]);
  });

  it.each(['directory', 'file'])(
    'accepts only a modified tracked file under a stray .git %s',
    async (kind) => {
      const repo = await outer();
      await ensureDirNoFollow(repo, 'dir');
      await writeFileNoFollow(repo, 'dir/a', 'old\n');
      await git(repo, ['add', '-A']);
      await git(repo, ['commit', '-qm', 'tracked directory']);
      if (kind === 'directory') await ensureDirNoFollow(repo, 'dir/.git');
      else await writeFileNoFollow(repo, 'dir/.git', 'stray\n');
      await writeFileNoFollow(repo, 'dir/a', 'changed\n');
      expect(await git(repo, ['status', '--porcelain', '-z', '-uall'])).toBe(' M dir/a\0');
      expect(await find(repo)).toEqual([]);
    },
  );

  it('checks a repository before its first commit, without touching its index', async () => {
    const repo = await outer();
    await removeNoFollow(repo, '.git', { recursive: true });
    await git(repo, ['init', '-q', '-b', 'main']);
    await nestedRepo(repo, 'nested');
    const before = await git(repo, ['ls-files', '-s']);
    expect(await find(repo)).toEqual(['nested']);
    expect(await git(repo, ['ls-files', '-s'])).toBe(before);
  });

  it('leaves no sharedindex file when core.splitIndex is on', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await git(repo, ['config', 'core.splitIndex', 'true']);
    await git(repo, ['config', 'core.untrackedCache', 'true']);
    await git(repo, ['update-index', '--split-index']);
    await git(repo, ['status', '--porcelain']);
    await git(repo, ['status', '--porcelain']);
    const shared = async () =>
      (await readdir(path.join(repo, '.git'))).filter((n) => n.startsWith('sharedindex.')).sort();
    const before = await shared();
    expect(await find(repo)).toEqual(['nested']);
    expect(before.length).toBeGreaterThanOrEqual(1);
    expect(await shared()).toEqual(before);
  });

  it('names a nested repository with a commit and no .gitmodules entry', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    expect(await find(repo)).toEqual(['nested']);
  });

  it('names a nested repository that replaces a tracked file', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, 'nested', 'file\n');
    await git(repo, ['add', '--', 'nested']);
    await git(repo, ['commit', '-q', '-m', 'file']);
    await removeNoFollow(repo, 'nested');
    await nestedRepo(repo, 'nested');
    expect(await find(repo)).toEqual(['nested']);
  });

  it('accepts a nested repository that replaces a tracked file when .gitmodules registers it', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, 'nested', 'file\n');
    await git(repo, ['add', '--', 'nested']);
    await git(repo, ['commit', '-q', '-m', 'file']);
    await removeNoFollow(repo, 'nested');
    await nestedRepo(repo, 'nested');
    await writeFileNoFollow(
      repo,
      '.gitmodules',
      gitmodules('\tpath = nested\n\turl = https://example.invalid/x.git\n'),
    );
    expect(await find(repo)).toEqual([]);
  });

  it('names a nested repository that replaces an intent-to-add file', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, 'nested', 'file\n');
    await git(repo, ['add', '-N', '--', 'nested']);
    await removeNoFollow(repo, 'nested');
    await nestedRepo(repo, 'nested');
    expect(await find(repo)).toEqual(['nested']);
  });

  it('returns nothing for an intent-to-add file that is still a file', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, 'later.txt', 'file\n');
    await git(repo, ['add', '-N', '--', 'later.txt']);
    expect(await find(repo)).toEqual([]);
  });

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'does not count a .gitmodules edit that %s keeps out of the commit',
    async (flag) => {
      const repo = await outer();
      await writeFileNoFollow(repo, '.gitmodules', '# none yet\n');
      await git(repo, ['add', '--', '.gitmodules']);
      await git(repo, ['commit', '-q', '-m', 'empty gitmodules']);
      await git(repo, ['update-index', flag, '--', '.gitmodules']);
      await writeFileNoFollow(
        repo,
        '.gitmodules',
        gitmodules('\tpath = nested\n\turl = https://example.invalid/x.git\n'),
      );
      await nestedRepo(repo, 'nested');
      expect(await find(repo)).toEqual(['nested']);
    },
  );

  it('returns nothing when no new gitlink or untracked repository exists', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, 'a.txt', 'after\n');
    expect(await find(repo)).toEqual([]);
  });

  it('accepts a registered submodule, whatever its entry is named', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await writeFileNoFollow(
      repo,
      '.gitmodules',
      gitmodules('\tpath = nested\n\turl = https://example.invalid/x.git\n'),
    );
    expect(await find(repo)).toEqual([]);
  });

  it.each([
    ['ignore = all and no url', '\tpath = nested\n\tignore = all\n'],
    ['an empty url', '\tpath = nested\n\turl =\n'],
    ['a url for another path', '\tpath = other\n\turl = https://example.invalid/x.git\n'],
    ['a valueless url', '\tpath = nested\n\turl\n'],
  ])('refuses a gitlink whose .gitmodules entry has %s', async (_label, body) => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await writeFileNoFollow(repo, '.gitmodules', gitmodules(body));
    expect(await find(repo)).toEqual(['nested']);
  });

  it('does not refuse a gitlink that HEAD already holds', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await git(repo, ['add', '--', 'nested']);
    await git(repo, ['commit', '-q', '-m', 'gitlink']);
    await writeFileNoFollow(repo, 'nested/more.txt', 'dirty\n');
    await git(path.join(repo, 'nested'), ['add', '-A']);
    await git(path.join(repo, 'nested'), ['commit', '-q', '-m', 'moved']);
    expect(await find(repo)).toEqual([]);
  });

  it('refuses a gitlink that is already staged', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await git(repo, ['add', '--', 'nested']);
    expect(await find(repo)).toEqual(['nested']);
  });

  it('refuses a force-staged gitignored gitlink', async () => {
    const repo = await outer();
    await writeFileNoFollow(repo, '.gitignore', 'nested/\n');
    await nestedRepo(repo, 'nested');
    await git(repo, ['add', '-f', '--', 'nested']);
    expect(await find(repo)).toEqual(['nested']);
  });

  it('ignores a staged gitlink whose directory is gone', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await git(repo, ['add', '--', 'nested']);
    await removeNoFollow(repo, 'nested', { recursive: true });
    expect(await find(repo)).toEqual([]);
  });

  it('leaves an unborn nested repository to the exclusion', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested', false);
    expect(await find(repo, ['nested/'])).toEqual([]);
  });

  it.each(['my dir', 'q"uote', 'ünï', 'sub/dir/deep', 'new\nline'])(
    'names %j exactly',
    async (name) => {
      const repo = await outer();
      await nestedRepo(repo, name);
      expect(await find(repo)).toEqual([name]);
    },
  );

  it('names only the unregistered one among several', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'a-reg');
    await nestedRepo(repo, 'b-orphan');
    await writeFileNoFollow(
      repo,
      '.gitmodules',
      gitmodules('\tpath = a-reg\n\turl = https://example.invalid/x.git\n'),
    );
    expect(await find(repo)).toEqual(['b-orphan']);
  });

  it('never writes the real index or leaves a scratch file behind', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    const scratch = await mkdtemp(path.join(tmpdir(), 'gitlink-tmp-'));
    cleanups.push(() => rm(scratch, { recursive: true, force: true }));
    const saved = process.env.TMPDIR;
    const index = await git(repo, ['ls-files', '-s']);
    try {
      process.env.TMPDIR = scratch;
      expect(await find(repo)).toEqual(['nested']);
      expect(await readdir(scratch)).toEqual([]);
      await writeFileNoFollow(repo, '.gitmodules', '[submodule "x"\n\tbroken\n');
      await expect(find(repo)).rejects.toThrow();
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect(await git(repo, ['ls-files', '-s'])).toBe(index);
  });

  it('removes the scratch index lock a failed add leaves behind', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    const scratch = await mkdtemp(path.join(tmpdir(), 'gitlink-lock-'));
    cleanups.push(() => rm(scratch, { recursive: true, force: true }));
    const fake = await failGit(['add'], { lockIndex: true });
    cleanups.push(fake.restore);
    const saved = process.env.TMPDIR;
    try {
      process.env.TMPDIR = scratch;
      await expect(find(repo)).rejects.toThrow(/git add/);
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it('accepts an empty outer repository before its first commit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gitlink-unborn-'));
    cleanups.push(() => removeNoFollow(tmpdir(), path.basename(dir), { recursive: true }));
    await git(dir, ['init', '-q', '-b', 'main']);
    expect(await unregisteredGitlinks(dir, '', [])).toEqual([]);
  });

  it('throws for a malformed .gitmodules', async () => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    await writeFileNoFollow(repo, '.gitmodules', '[submodule "x"\n\tbroken\n');
    await expect(find(repo)).rejects.toThrow();
  });

  it.each([128, 124])('throws when git fails or gives no answer (exit %i)', async (exit) => {
    const repo = await outer();
    await nestedRepo(repo, 'nested');
    const shim = await failGit(['diff-index'], { exit });
    try {
      await expect(find(repo)).rejects.toThrow();
    } finally {
      await shim.restore();
    }
  });
});

describe('stageAllArgs', () => {
  it('excludes writer temp files even with no excluded repositories', () => {
    expect(stageAllArgs([])).toEqual([
      'add',
      '-A',
      '--',
      '.',
      ':(top,exclude,glob)**/.*.haive-tmp-*',
      ':(top,exclude,glob)**/.*.haive-alias-*',
      ':(top,exclude,glob)**/.*.haive-park-*',
      ':(top,exclude,glob)**/.*.haive-old-*/**',
      ':(top,exclude,glob)**/.*.haive-new-*/**',
    ]);
  });

  it('excludes each repository by literal top-level path', () => {
    expect(stageAllArgs(['a/', 'b c/'])).toEqual([
      'add',
      '-A',
      '--',
      '.',
      ':(top,exclude,glob)**/.*.haive-tmp-*',
      ':(top,exclude,glob)**/.*.haive-alias-*',
      ':(top,exclude,glob)**/.*.haive-park-*',
      ':(top,exclude,glob)**/.*.haive-old-*/**',
      ':(top,exclude,glob)**/.*.haive-new-*/**',
      ':(top,exclude,literal)a',
      ':(top,exclude,literal)b c',
    ]);
  });
});

describe('unregisteredGitlinksMessage', () => {
  it('quotes each path and names the two ways out', () => {
    const text = unregisteredGitlinksMessage(['one', 'q"x']);
    expect(text).toContain(JSON.stringify('one'));
    expect(text).toContain(JSON.stringify('q"x'));
    for (const word of ['nested', '.gitmodules', 'submodule', 'ordinary files', '(1)', '(2)']) {
      expect(text).toContain(word);
    }
    expect(text).not.toContain('(3)');
    expect(text).not.toMatch(/#\d/);
  });

  it('keeps the gate-3 text exactly when no issue is given', () => {
    expect(unregisteredGitlinksMessage(['one', 'q"x'])).toBe(
      [
        'Nothing was committed. These paths are nested git repositories that are not registered as a submodule:',
        '- "one"',
        '- "q\\"x"',
        'Committing one would record only a commit id with no URL, so a clone could not fetch it.',
        'There are two ways out, then retry this step:',
        '(1) Register it as a submodule: a `.gitmodules` entry with its path and a url, for example `git submodule add URL PATH`.',
        "(2) Include its files as ordinary files by removing its nested `.git` directory (this drops that repository's own history).",
      ].join('\n'),
    );
  });

  it('names the issue and its worktree when one is given', () => {
    const worktree = '/haive/workdir/.haive/worktrees/x--ISSUE-7';
    const text = unregisteredGitlinksMessage(['one', 'q"x'], { key: 'ISSUE-7', worktree });
    for (const part of [
      'ISSUE-7',
      worktree,
      JSON.stringify('one'),
      JSON.stringify('q"x'),
      '(1)',
      '(2)',
      '.gitmodules',
      'ordinary files',
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain('(3)');
    expect(text).not.toMatch(/#\d/);
  });

  it('reads whole for an issue whose worktree path is not recorded', () => {
    for (const worktree of [null, undefined]) {
      const text = unregisteredGitlinksMessage(['one'], { key: 'ISSUE-7', worktree });
      expect(text).toContain('ISSUE-7');
      expect(text).toContain(JSON.stringify('one'));
      expect(text).toContain("Act in that issue's worktree, then retry this step.");
      expect(text).not.toMatch(/null|undefined/);
    }
  });
});

it('warns about a real clone beside a tracked directory containing a stray .git', async () => {
  const repo = await outer();
  await ensureDirNoFollow(repo, 'dir');
  await writeFileNoFollow(repo, 'dir/a', 'old\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'tracked directory']);
  await ensureDirNoFollow(repo, 'dir/.git');
  await writeFileNoFollow(repo, 'dir/new', 'new\n');
  await nestedRepo(repo, 'nested');
  const index = await git(repo, ['ls-files', '-s']);
  const warn = vi.fn();
  const ctx = gateContext(repo);
  const failure = new Error('warning store unavailable');
  Object.assign(ctx.db.query, {
    taskSteps: {
      findFirst: async () => {
        throw failure;
      },
    },
  });
  const warnings = await initialGitlinkWarnings({ ...ctx, logger: { warn } as never });
  expect(warnings).toEqual([expect.stringContaining('"nested"')]);
  expect(warnings[0]).toContain('empty in task worktrees');
  expect(warn).toHaveBeenCalledWith(
    { err: failure },
    'Could not save initial-commit warnings; continuing',
  );
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
});

it('an initial-commit warning check that fails logs and continues', async () => {
  const repo = await outer();
  await nestedRepo(repo, 'nested');
  const warn = vi.fn();
  const shim = await failGit(['diff-index'], { exit: 128 });
  try {
    expect(
      await initialGitlinkWarnings({ ...gateContext(repo), logger: { warn } as never }),
    ).toEqual([]);
    expect(warn).toHaveBeenCalled();
  } finally {
    await shim.restore();
  }
});

it('an unborn nested checkout replacing a tracked file cannot be committed by add -A', async () => {
  const repo = await outer();
  await writeFileNoFollow(repo, 'nested', 'old\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'file']);
  const head = await git(repo, ['rev-parse', 'HEAD']);
  await removeNoFollow(repo, 'nested');
  await nestedRepo(repo, 'nested', false);
  expect(await git(repo, ['status', '--porcelain', '-z', '-uall'])).toBe(' D nested\0');
  expect((await gitRun(repo, ['add', '-A'])).code).toBe(128);
  expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head);
});
it('honours exclusions for nested repositories inside tracked directories', async () => {
  const repo = await outer();
  await ensureDirNoFollow(repo, 'dir');
  await writeFileNoFollow(repo, 'dir/a', 'old\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'directory']);
  await removeNoFollow(repo, 'dir/a');
  await nestedRepo(repo, 'dir');
  expect(await find(repo, ['dir/'])).toEqual([]);
});
