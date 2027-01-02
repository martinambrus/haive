import { gitTemplate } from '../../test/support/git-template.js';
import { unregisteredGitlinks } from './steps/workflow/_gitlink-registration.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  abortFailureNote,
  abortMerge,
  abortOtherMerge,
  buildMergeFixPrompt,
  captureFixBaseline,
  completeMergeHostSide,
  fixerLeftoversWarning,
  handBackAfterMove,
  isCommitAncestor,
  mergeCommitted,
  openMerge,
  recordFixerLeftovers,
  relocateFixerChanges,
  squashMergeCommit,
  unmergedPaths,
} from './git-merge.js';
import type { Database } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { secretMaskPolicy } from '../queues/cli-exec/secret-mask-policy.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
// Strict (no undefined values) so it satisfies completeMergeHostSide's signature.
const COMMIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
// A wide merge prints more than execFile's 1 MiB default, which kills git part-way through.
const GIT_OPTS = { env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 };
async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, ...GIT_OPTS });
  return stdout.toString();
}
async function gitCode(dir: string, args: string[]): Promise<number> {
  try {
    await exec('git', args, { cwd: dir, ...GIT_OPTS });
    return 0;
  } catch (e) {
    return (e as { code?: number }).code ?? 1;
  }
}

/** git maintenance can outlive the command that started it and keep writing `.git/objects`, which a
 *  teardown then races; the retries cover a writer nothing here turns off. */
const REMOVE = { recursive: true, force: true, maxRetries: 5 } as const;
async function initRepo(dir: string): Promise<void> {
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await git(dir, ['config', 'maintenance.auto', 'false']);
}

/** A repo on `main` whose `feature/x` diverges `base.txt` so a merge conflicts. */
const setupConflictTemplate = gitTemplate(async (dir) => {
  await initRepo(dir);
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, 'base.txt'), 'feature\n', 'utf8');
  await git(dir, ['commit', '-am', 'feature edit']);
  await git(dir, ['checkout', 'main']);
  await writeFile(path.join(dir, 'base.txt'), 'main\n', 'utf8');
  await git(dir, ['commit', '-am', 'main edit']);
});
async function setupConflict(): Promise<string> {
  return (await setupConflictTemplate.copy()).dir;
}

describe('buildMergeFixPrompt', () => {
  it('includes the branch + title and the marker instructions', () => {
    const p = buildMergeFixPrompt('feature/x', 'My feature');
    expect(p).toContain('Conflicting branch: feature/x (My feature).');
    expect(p).toContain('<<<<<<< / ======= / >>>>>>>');
    expect(p).toContain('Do NOT run git');
  });
  it('formats the incoming marker id as safely as the ref', () => {
    const prompt = buildMergeFixPrompt('origin/main', undefined, '', true, 'abc\nnext');
    expect(prompt).toContain('abc_next');
    expect(prompt).not.toContain('\nnext');
  });
  it('omits the parenthetical when no title', () => {
    expect(buildMergeFixPrompt('feature/x')).toContain('Conflicting branch: feature/x.');
  });
  it('appends user guidance when provided', () => {
    expect(buildMergeFixPrompt('b', undefined, 'prefer mine')).toContain(
      'User guidance for resolving this conflict: prefer mine',
    );
  });
});

describe('mergeCommitted / completeMergeHostSide (real git)', () => {
  it('commits a resolved mid-merge host-side', async () => {
    const dir = await setupConflict();
    try {
      // Start the conflicting merge: non-zero exit, MERGE_HEAD live, markers in file.
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).not.toBe(0);
      expect(await mergeCommitted(dir, 'feature/x')).toBe(false);
      // Simulate the fix agent: write resolved content (no markers).
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await mergeCommitted(dir, 'feature/x')).toBe(true);
      expect(await readFile(path.join(dir, 'base.txt'), 'utf8')).toBe('resolved\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('commits a reviewed path that a clean merge replaced with a directory', async () => {
    const dir = (await setupConflictTemplate.copy()).dir;
    try {
      await git(dir, ['checkout', '-q', '-b', 'shape', 'main']);
      await writeFile(path.join(dir, 'shape.txt'), 'file\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-qm', 'file']);
      await git(dir, ['checkout', '-q', '-b', 'dir-side']);
      await rm(path.join(dir, 'shape.txt'));
      await mkdir(path.join(dir, 'shape.txt'));
      await writeFile(path.join(dir, 'shape.txt', 'inner'), 'inner\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-qm', 'dir']);
      await git(dir, ['checkout', '-q', 'shape']);
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-commit', 'dir-side'])).toBe(0);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'dir-side', ['shape.txt'])).toBe(true);
      expect(await mergeCommitted(dir, 'dir-side')).toBe(true);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('refuses to commit while conflict markers remain', async () => {
    const dir = await setupConflict();
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      // Leave the markers in place → completion must refuse.
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      expect(await mergeCommitted(dir, 'feature/x')).toBe(false);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('an aborted merge does not read as committed', async () => {
    const dir = await setupConflict();
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await gitCode(dir, ['merge', '--abort']);
      // No MERGE_HEAD and nothing unmerged — indistinguishable from a real commit
      // without the ancestry check, since `feature/x` was never merged into HEAD.
      expect(await mergeCommitted(dir, 'feature/x')).toBe(false);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

/** A conflict on `name` beside `clean.txt`, which only `feature/x` changes, so the merge stages it. */
function setupNamedConflictTemplate(name: string) {
  return gitTemplate(async (dir) => {
    await initRepo(dir);
    await writeFile(path.join(dir, name), 'base\n', 'utf8');
    await writeFile(path.join(dir, 'clean.txt'), 'one\n', 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'init']);
    await git(dir, ['checkout', '-b', 'feature/x']);
    await writeFile(path.join(dir, name), 'feature\n', 'utf8');
    await writeFile(path.join(dir, 'clean.txt'), 'two\n', 'utf8');
    await git(dir, ['commit', '-am', 'feature edit']);
    await git(dir, ['checkout', 'main']);
    await writeFile(path.join(dir, name), 'main\n', 'utf8');
    await git(dir, ['commit', '-am', 'main edit']);
  });
}
const setupNamedConflictTemplates = new Map<
  string,
  ReturnType<typeof setupNamedConflictTemplate>
>();
async function setupNamedConflict(name: string): Promise<string> {
  const key = name;
  let template = setupNamedConflictTemplates.get(key);
  if (!template) {
    template = setupNamedConflictTemplate(name);
    setupNamedConflictTemplates.set(key, template);
  }
  return (await template.copy()).dir;
}

const mergeHead = (dir: string) => gitCode(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
const noSecrets = async () => null;

/** setupNamedConflict('base.txt') plus two files only `main` has, one of them left edited by the
 *  person, and an untracked file of theirs; the merge is left open on the conflict. */
const setupMergeWithOwnWorkTemplate = gitTemplate(async (root) => {
  const source = await setupNamedConflict('base.txt');
  await cp(source, root, { recursive: true });
  await rm(source, REMOVE);
  const dir = root;
  await writeFile(path.join(dir, 'untouched.txt'), 'untouched\n', 'utf8');
  await writeFile(path.join(dir, 'dirt.txt'), 'dirt\n', 'utf8');
  await mkdir(path.join(dir, 'lib', 'deep'), { recursive: true });
  await writeFile(path.join(dir, 'lib', 'deep', 'keep.txt'), 'keep\n', 'utf8');
  await mkdir(path.join(dir, 'lib', 'other'), { recursive: true });
  await writeFile(path.join(dir, 'lib', 'other', 'gone.txt'), 'gone\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'main only']);
  await writeFile(path.join(dir, 'dirt.txt'), 'person dirt\n', 'utf8');
  await writeFile(path.join(dir, 'mine.txt'), 'mine\n', 'utf8');
  await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
});
async function setupMergeWithOwnWork(): Promise<string> {
  const { dir } = await setupMergeWithOwnWorkTemplate.copy();
  // Copying changes inode/ctime; refresh clean entries beside the deliberate dirt/conflict.
  await gitCode(dir, ['update-index', '--refresh', '--unmerged']);
  return dir;
}

/** A merge left open on `.gitignore`, which ignores `cache/`, with a file in it and an untracked
 *  log nothing ignores. */
const setupIgnoreConflictTemplate = gitTemplate(async (dir) => {
  await initRepo(dir);
  await writeFile(path.join(dir, '.gitignore'), 'cache/\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, '.gitignore'), 'cache/\ntheirs/\n', 'utf8');
  await git(dir, ['commit', '-am', 'feature rule']);
  await git(dir, ['checkout', 'main']);
  await writeFile(path.join(dir, '.gitignore'), 'cache/\nours/\n', 'utf8');
  await git(dir, ['commit', '-am', 'main rule']);
  await mkdir(path.join(dir, 'cache'));
  const kept = `kept ${randomUUID()}\n`;
  await writeFile(path.join(dir, 'cache', 'keep'), kept, 'utf8');
  await writeFile(path.join(dir, 'app.log'), 'line1\n', 'utf8');
  await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
  return kept;
});
async function setupIgnoreConflict(): Promise<{ dir: string; kept: string }> {
  const { dir, data: kept } = await setupIgnoreConflictTemplate.copy();
  await gitCode(dir, ['update-index', '--refresh', '--unmerged']);
  return { dir, kept };
}

/** Fifteen directories of 240-character names: 300 paths under it list past execFile's 1 MiB. */
const DEEP = Array.from({ length: 15 }, (_, i) => String(i).padEnd(240, 'd')).join('/');

async function writeMany(
  dir: string,
  sub: string,
  count: number,
  body: (i: number) => string,
): Promise<void> {
  await mkdir(path.join(dir, sub), { recursive: true });
  for (let i = 0; i < count; i++) {
    await writeFile(path.join(dir, sub, `f${i}.txt`), body(i), 'utf8');
  }
}

/** 300 files conflicting in DEEP beside a directory/file conflict on `DEEP/foo`, left open. */
const setupWideConflictTemplate = gitTemplate(async (dir) => {
  await initRepo(dir);
  await writeMany(dir, DEEP, 300, () => 'base\n');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeMany(dir, DEEP, 300, (i) => `feature ${i}\n`);
  await mkdir(path.join(dir, DEEP, 'foo'));
  await writeFile(path.join(dir, DEEP, 'foo', 'bar'), 'bar\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'feature']);
  await git(dir, ['checkout', 'main']);
  await writeMany(dir, DEEP, 300, (i) => `main ${i}\n`);
  await writeFile(path.join(dir, DEEP, 'foo'), 'file\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'main']);
  await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
});
async function setupWideConflict(): Promise<string> {
  const { dir } = await setupWideConflictTemplate.copy();
  await gitCode(dir, ['update-index', '--refresh', '--unmerged']);
  return dir;
}

/** A merge left open on `base.txt` that also cleanly staged feature/x's change to `bad<0xff>.txt`. */
const setupOddNameMergeTemplate = gitTemplate(async (dir) => {
  const odd = Buffer.concat([Buffer.from(`${dir}/bad`), Buffer.from([0xff]), Buffer.from('.txt')]);
  await initRepo(dir);
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await writeFile(odd, 'odd base\n');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, 'base.txt'), 'feature\n', 'utf8');
  await writeFile(odd, 'odd feature\n');
  await git(dir, ['commit', '-am', 'feature']);
  await git(dir, ['checkout', 'main']);
  await writeFile(path.join(dir, 'base.txt'), 'main\n', 'utf8');
  await git(dir, ['commit', '-am', 'main']);
  await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
});
async function setupOddNameMerge(): Promise<{ dir: string; odd: Buffer }> {
  const { dir } = await setupOddNameMergeTemplate.copy();
  const odd = Buffer.concat([Buffer.from(`${dir}/bad`), Buffer.from([0xff]), Buffer.from('.txt')]);
  await gitCode(dir, ['update-index', '--refresh', '--unmerged']);
  return { dir, odd };
}

/** HEAD's entries as raw bytes, name to blob. */
async function headEntries(dir: string): Promise<Map<string, string>> {
  const { stdout } = await exec('git', ['ls-tree', '-r', '-z', 'HEAD'], {
    cwd: dir,
    ...GIT_OPTS,
    encoding: 'buffer',
  });
  const entries = new Map<string, string>();
  for (const record of stdout.toString('latin1').split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    entries.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2]!);
  }
  return entries;
}

/** One side holds a file `foo` and the other a directory `foo/bar`, so git moves the file aside and
 *  reports only the name it gave it; the merge of `feature/x` into `main` is left open. */
function setupDirectoryFileConflictTemplate(fileOn: 'main' | 'feature/x') {
  return gitTemplate(async (dir) => {
    await initRepo(dir);
    await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'init']);
    await git(dir, ['checkout', '-b', 'feature/x']);
    for (const branch of ['feature/x', 'main']) {
      await git(dir, ['checkout', branch]);
      if (branch === fileOn) {
        await writeFile(path.join(dir, 'foo'), 'file\n', 'utf8');
      } else {
        await mkdir(path.join(dir, 'foo'));
        await writeFile(path.join(dir, 'foo', 'bar'), 'bar\n', 'utf8');
      }
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', `${branch} foo`]);
    }
    await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
  });
}
const setupDirectoryFileConflictTemplates = new Map<
  string,
  ReturnType<typeof setupDirectoryFileConflictTemplate>
>();
async function setupDirectoryFileConflict(fileOn: 'main' | 'feature/x'): Promise<string> {
  const key = fileOn;
  let template = setupDirectoryFileConflictTemplates.get(key);
  if (!template) {
    template = setupDirectoryFileConflictTemplate(fileOn);
    setupDirectoryFileConflictTemplates.set(key, template);
  }
  return (await template.copy()).dir;
}

describe('fixer leftovers (real git)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('commits only the paths the merge left unmerged', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'stray.txt'), 'fixer scratch\n', 'utf8');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await git(dir, ['show', 'HEAD:base.txt'])).toBe('resolved\n');
      expect(await git(dir, ['show', 'HEAD:clean.txt'])).toBe('two\n');
      expect(await git(dir, ['show', 'HEAD:dirt.txt'])).toBe('dirt\n');
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:stray.txt'])).not.toBe(0);
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:mine.txt'])).not.toBe(0);
      expect(await readFile(path.join(dir, 'dirt.txt'), 'utf8')).toBe('person dirt\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it("moves a fixer's changes out and puts the tree back as it was sent in", async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      expect(baseline).toMatchObject({ resolving: ['base.txt'] });
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'clean.txt'), 'fixer on staged\n', 'utf8');
      await writeFile(path.join(dir, 'untouched.txt'), 'fixer on untouched\n', 'utf8');
      await rm(path.join(dir, 'dirt.txt'));
      await writeFile(path.join(dir, 'stray.txt'), 'fixer scratch\n', 'utf8');
      await mkdir(path.join(dir, 'deep'));
      await writeFile(path.join(dir, 'deep', 'stray2.txt'), 'deeper\n', 'utf8');
      await mkdir(path.join(dir, '.haive-data'));
      await writeFile(path.join(dir, '.haive-data', 'note.md'), 'haive own\n', 'utf8');
      await symlink('base.txt', path.join(dir, 'link-stray'));

      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      const folder = '.haive/merge-leftovers/t1/inv1';
      expect(out?.folder).toBe(folder);
      expect(out?.moved.sort()).toEqual([
        'clean.txt',
        'deep/stray2.txt',
        'stray.txt',
        'untouched.txt',
      ]);
      expect(out?.left).toEqual([
        expect.objectContaining({ path: 'link-stray', target: 'base.txt' }),
      ]);
      expect(out?.unstaged).toEqual([]);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('base.txt')).toBe('resolved\n');
      expect(await read('clean.txt')).toBe('two\n');
      expect(await read('untouched.txt')).toBe('untouched\n');
      expect(await read('dirt.txt')).toBe('person dirt\n');
      expect(await read('mine.txt')).toBe('mine\n');
      expect(await read('.haive-data/note.md')).toBe('haive own\n');
      await expect(read('stray.txt')).rejects.toThrow();
      expect(await read(`${folder}/files/clean.txt`)).toBe('fixer on staged\n');
      expect(await read(`${folder}/files/deep/stray2.txt`)).toBe('deeper\n');
      const manifest = JSON.parse(await read(`${folder}/manifest.json`)) as { moved: string[] };
      expect(manifest.moved.sort()).toEqual(out?.moved.sort());
      // The index was refreshed after the restore, so git lets the merge go.
      expect(await abortMerge(dir)).toEqual({ ok: true });
      expect(await read('dirt.txt')).toBe('person dirt\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('puts a file back over the directory a fixer made in its place', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await rm(path.join(dir, 'untouched.txt'));
      await mkdir(path.join(dir, 'untouched.txt'));
      await writeFile(path.join(dir, 'untouched.txt', 'cache'), 'cached\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual(['untouched.txt/cache']);
      expect(await readFile(path.join(dir, 'untouched.txt'), 'utf8')).toBe('untouched\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // git replaces a directory standing where it puts a file back, and takes what is in it along.
  it('keeps a directory standing where a file was while it holds what could not be moved', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await rm(path.join(dir, 'untouched.txt'));
      await mkdir(path.join(dir, 'untouched.txt'));
      await writeFile(path.join(dir, 'untouched.txt', 'cache'), 'cached\n', 'utf8');
      await symlink('../base.txt', path.join(dir, 'untouched.txt', 'link'));
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual(['untouched.txt/cache']);
      expect(out?.left.map((l) => l.path).sort()).toEqual(['untouched.txt', 'untouched.txt/link']);
      expect(out?.left.find((l) => l.path === 'untouched.txt/link')?.target).toBe('../base.txt');
      expect((await lstat(path.join(dir, 'untouched.txt', 'link'))).isSymbolicLink()).toBe(true);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // A fixer that ran git staged what it changed, and the person's own work with it.
  it('takes what a fixer staged outside the conflict out of the index before the commit', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'untouched.txt'), 'fixer on untouched\n', 'utf8');
      await writeFile(path.join(dir, 'stray.txt'), 'fixer scratch\n', 'utf8');
      await git(dir, ['add', '-A']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved.sort()).toEqual(['stray.txt', 'untouched.txt']);
      expect(out?.unstaged.map((u) => u.path).sort()).toEqual([
        'dirt.txt',
        'mine.txt',
        'stray.txt',
        'untouched.txt',
      ]);
      expect(fixerLeftoversWarning('t1', out!)).toContain('taken back out of the index');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await git(dir, ['show', 'HEAD:base.txt'])).toBe('resolved\n');
      expect(await git(dir, ['show', 'HEAD:clean.txt'])).toBe('two\n');
      expect(await git(dir, ['show', 'HEAD:untouched.txt'])).toBe('untouched\n');
      expect(await git(dir, ['show', 'HEAD:dirt.txt'])).toBe('dirt\n');
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:stray.txt'])).not.toBe(0);
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:mine.txt'])).not.toBe(0);
      expect(await readFile(path.join(dir, 'dirt.txt'), 'utf8')).toBe('person dirt\n');
      expect(await readFile(path.join(dir, 'mine.txt'), 'utf8')).toBe('mine\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // A fixer resolving `.gitignore` can drop a rule, and what the rule ignored is still not its own.
  it('leaves what git ignored when the fixer was sent in, whatever rules it leaves', async () => {
    const { dir, kept } = await setupIgnoreConflict();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, '.gitignore'), 'ours/\ntheirs/\n', 'utf8');
      await writeFile(path.join(dir, 'cache', 'new'), 'new under cache\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out).toBeNull();
      expect(await readFile(path.join(dir, 'cache', 'keep'), 'utf8')).toBe(kept);
      expect(await readFile(path.join(dir, 'cache', 'new'), 'utf8')).toBe('new under cache\n');
      // Nor was it hashed: nothing under the directory reached the object store.
      const blob = (await git(dir, ['hash-object', path.join(dir, 'cache', 'keep')])).trim();
      expect(await gitCode(dir, ['cat-file', '-e', blob])).not.toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // Or add one, which hides a file the baseline recorded: it is compared, not restored over.
  it('compares a recorded file that a rule the fixer added now hides', async () => {
    const { dir } = await setupIgnoreConflict();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, '.gitignore'), 'cache/\nours/\ntheirs/\n*.log\n', 'utf8');
      await writeFile(path.join(dir, 'app.log'), 'line1\nline2\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual(['app.log']);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('.haive/merge-leftovers/t1/inv1/files/app.log')).toBe('line1\nline2\n');
      expect(await read('app.log')).toBe('line1\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // The fixer's own rule hides the file it adds; restoring the rule file shows it, and nobody moved it.
  it('moves a new file the fixer hid with its own ignore rule once that rule is restored', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await writeFile(path.join(dir, '.gitignore'), 'cache/\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'main rules']);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'secret.log'), 'fixer log\n', 'utf8');
      await writeFile(path.join(dir, '.gitignore'), 'cache/\n*.log\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unchecked).toBeUndefined();
      expect([...(out?.moved ?? [])].sort()).toEqual(['.gitignore', 'secret.log']);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('.haive/merge-leftovers/t1/inv1/files/secret.log')).toBe('fixer log\n');
      expect(await read('.gitignore')).toBe('cache/\n');
      const strays = (await git(dir, ['ls-files', '-z', '-o', '--exclude-standard']))
        .split('\0')
        .filter((p) => p !== '' && !p.startsWith('.haive/'));
      expect(strays).toEqual([]);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('reports a new file whose name is not UTF-8 and leaves it where it is', async () => {
    const dir = await setupMergeWithOwnWork();
    const odd = Buffer.concat([
      Buffer.from(`${dir}/odd-`),
      Buffer.from([0xff]),
      Buffer.from('.txt'),
    ]);
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(odd, 'odd\n');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unchecked).toBeUndefined();
      expect(out?.left).toEqual([expect.objectContaining({ reason: 'its name is not UTF-8' })]);
      expect(await readFile(odd, 'utf8')).toBe('odd\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('restores a tracked symlink replaced by a regular file without metadata leftovers', async () => {
    const dir = await setupConflict();
    try {
      const link = path.join(dir, 'link');
      await symlink('base.txt', link);
      await git(dir, ['add', 'link']);
      await git(dir, ['commit', '-m', 'track link']);
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).toBe(1);
      const baseline = await captureFixBaseline(dir, noSecrets);
      await rm(link);
      await writeFile(link, 'fixer edit');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(await readlink(link)).toBe('base.txt');
      expect(out?.moved).toEqual(['link']);
      expect(out?.left).toEqual([]);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // git recreates a file it puts back with its default mode, where the one it replaced was tighter.
  it('puts a file back no wider than the one it replaced', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await writeFile(path.join(dir, 'private.txt'), 'private\n', 'utf8');
      await writeFile(path.join(dir, 'run.sh'), 'echo run\n', 'utf8');
      await chmod(path.join(dir, 'run.sh'), 0o755);
      await writeFile(path.join(dir, 'open.txt'), 'open\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'modes']);
      await chmod(path.join(dir, 'private.txt'), 0o600);
      await chmod(path.join(dir, 'run.sh'), 0o700);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'private.txt'), 'fixer\n', 'utf8');
      await writeFile(path.join(dir, 'run.sh'), 'echo fixer\n', 'utf8');
      await writeFile(path.join(dir, 'open.txt'), 'fixer\n', 'utf8');
      await chmod(path.join(dir, 'open.txt'), 0o777);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved.sort()).toEqual(['open.txt', 'private.txt', 'run.sh']);
      const mode = async (rel: string) => (await lstat(path.join(dir, rel))).mode & 0o7777;
      expect(await readFile(path.join(dir, 'private.txt'), 'utf8')).toBe('private\n');
      expect(await readFile(path.join(dir, 'run.sh'), 'utf8')).toBe('echo run\n');
      expect(await mode('private.txt')).toBe(0o600);
      expect(await mode('run.sh')).toBe(0o700);
      // The merge wrote clean.txt, so it holds the mode git gives a file.
      expect(await mode('open.txt')).toBe(await mode('clean.txt'));
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // U+FFFD is also what an undecodable byte reads as, so only the name's bytes can tell the two.
  it('moves a file whose UTF-8 name holds U+FFFD like any other', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await writeFile(path.join(dir, 'kept-�.txt'), 'kept\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'odd name']);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'kept-�.txt'), 'fixer edit\n', 'utf8');
      await writeFile(path.join(dir, 'new-�.txt'), 'new\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.left).toEqual([]);
      expect(out?.moved.sort()).toEqual(['kept-�.txt', 'new-�.txt']);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      const files = '.haive/merge-leftovers/t1/inv1/files';
      expect(await read(`${files}/kept-�.txt`)).toBe('fixer edit\n');
      expect(await read(`${files}/new-�.txt`)).toBe('new\n');
      expect(await read('kept-�.txt')).toBe('kept\n');
      await expect(lstat(path.join(dir, 'new-�.txt'))).rejects.toThrow('ENOENT');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // git reports the moved file alone and stages the directory side, so keeping the file touches both.
  it.each(['main', 'feature/x'] as const)(
    'commits the file side of a directory/file conflict a fixer chose, the file on %s',
    async (fileOn) => {
      const dir = await setupDirectoryFileConflict(fileOn);
      try {
        const [moved] = await unmergedPaths(dir).then((u) => u ?? []);
        expect(moved).toBeDefined();
        const baseline = await captureFixBaseline(dir, noSecrets);
        expect(baseline).toMatchObject({ resolving: [moved, 'foo'] });
        await rm(path.join(dir, 'foo'), { recursive: true });
        await rename(path.join(dir, moved!), path.join(dir, 'foo'));
        expect(
          await relocateFixerChanges(dir, baseline, { taskId: 't1', runId: 'inv1' }, noSecrets),
        ).toBeNull();
        expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
        expect(await git(dir, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('base.txt\nfoo\n');
        expect(await git(dir, ['show', 'HEAD:foo'])).toBe('file\n');
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  // Blob equality alone would also take `bar`, which HEAD left alone and git merged cleanly.
  it('leaves a sibling holding the same blob out of a directory/file conflict it is not in', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gm-df-same-'));
    try {
      await initRepo(dir);
      await writeFile(path.join(dir, 'foo'), 'a\n', 'utf8');
      await writeFile(path.join(dir, 'bar'), 'b\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'init']);
      await git(dir, ['checkout', '-b', 'feature/x']);
      for (const name of ['foo', 'bar']) {
        await rm(path.join(dir, name));
        await mkdir(path.join(dir, name));
        await writeFile(path.join(dir, name, 'inner'), `${name} inner\n`, 'utf8');
      }
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'feature dirs']);
      await git(dir, ['checkout', 'main']);
      await writeFile(path.join(dir, 'foo'), 'b\n', 'utf8');
      await git(dir, ['commit', '-am', 'foo like bar']);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const unmerged = (await unmergedPaths(dir)) ?? [];
      const baseline = await captureFixBaseline(dir, noSecrets);
      expect(baseline).toMatchObject({ resolving: [...unmerged, 'foo'] });
      await writeFile(path.join(dir, 'bar', 'inner'), 'fixer on bar\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual(['bar/inner']);
      expect(await readFile(path.join(dir, 'bar', 'inner'), 'utf8')).toBe('bar inner\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // `commit` takes the whole index, what stays in the tree as not the fixer's to move included.
  it("takes Haive's own paths and gitlinks a fixer staged back out of the index", async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await mkdir(path.join(dir, '.haive-data'));
      await writeFile(path.join(dir, '.haive-data', 'plan.json'), '{}\n', 'utf8');
      const nested = path.join(dir, 'vendor', 'lib');
      await mkdir(nested, { recursive: true });
      await initRepo(nested);
      await writeFile(path.join(nested, 'lib.txt'), 'lib\n', 'utf8');
      await git(nested, ['add', '-A']);
      await git(nested, ['commit', '-m', 'lib']);
      await git(dir, ['add', '-A']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual([]);
      expect(out?.unstaged.map((u) => u.path).sort()).toEqual([
        '.haive-data/plan.json',
        'dirt.txt',
        'mine.txt',
        'vendor/lib',
      ]);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:.haive-data/plan.json'])).not.toBe(0);
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:vendor/lib'])).not.toBe(0);
      expect(await readFile(path.join(dir, '.haive-data', 'plan.json'), 'utf8')).toBe('{}\n');
      expect(await readFile(path.join(nested, 'lib.txt'), 'utf8')).toBe('lib\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // At a same-branch root the deletion can be the person's, so putting a file back is reported.
  it('reports a deleted file it put back, even when nothing else changed', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await rm(path.join(dir, 'untouched.txt'));
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.restored).toEqual(['untouched.txt']);
      expect(out?.moved).toEqual([]);
      expect(fixerLeftoversWarning('t1', out!)).toContain('they were put back');
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('untouched.txt')).toBe('untouched\n');
      const manifest = JSON.parse(await read('.haive/merge-leftovers/t1/inv1/manifest.json')) as {
        restored: string[];
      };
      expect(manifest.restored).toEqual(['untouched.txt']);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // At a same-branch root the fixer's sandbox holds `.git`, so a masked file must not become a blob.
  it('keeps a file the sandbox masks out of every object the snapshots write', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const secret = `SECRET=${randomUUID()}\n`;
      await writeFile(path.join(dir, '.env'), secret, 'utf8');
      const blob = (await git(dir, ['hash-object', '.env'])).trim();
      const masked = async () => secretMaskPolicy({});
      const baseline = await captureFixBaseline(dir, masked);
      expect(baseline).toHaveProperty('tree');
      expect(await gitCode(dir, ['cat-file', '-e', blob])).not.toBe(0);
      await writeFile(path.join(dir, 'stray.txt'), 'fixer scratch\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        masked,
      );
      expect(out?.moved).toEqual(['stray.txt']);
      expect(await gitCode(dir, ['cat-file', '-e', blob])).not.toBe(0);
      expect(await readFile(path.join(dir, '.env'), 'utf8')).toBe(secret);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // The sandbox masks only what the merge's own index does not track, and the merge tracks what it adds.
  it('moves a fixer edit to a masked name the merge added', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gm-env-'));
    try {
      await initRepo(dir);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'init']);
      await git(dir, ['checkout', '-b', 'feature/x']);
      await writeFile(path.join(dir, 'base.txt'), 'feature\n', 'utf8');
      await writeFile(path.join(dir, '.env'), 'FROM=feature\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'feature']);
      await git(dir, ['checkout', 'main']);
      await writeFile(path.join(dir, 'base.txt'), 'main\n', 'utf8');
      await git(dir, ['commit', '-am', 'main']);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const masked = async () => secretMaskPolicy({});
      const baseline = await captureFixBaseline(dir, masked);
      await writeFile(path.join(dir, '.env'), 'FROM=fixer\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        masked,
      );
      expect(out?.moved).toEqual(['.env']);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('.env')).toBe('FROM=feature\n');
      expect(await read('.haive/merge-leftovers/t1/inv1/files/.env')).toBe('FROM=fixer\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // A clean filter or a line-ending conversion would record, and put back, other bytes than these.
  it('puts back the bytes a file held, whatever filter or line ending applies to it', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      await writeFile(
        path.join(dir, '.gitattributes'),
        '*.txt filter=lossy\n*.crlf text=auto\n',
        'utf8',
      );
      await git(dir, ['config', 'filter.lossy.clean', 'sed s/ORIGINAL/CLEANED/']);
      await git(dir, ['config', 'filter.lossy.smudge', 'cat']);
      await writeFile(path.join(dir, 'notes.txt'), 'ORIGINAL\n', 'utf8');
      await writeFile(path.join(dir, 'win.crlf'), 'one\r\ntwo\r\n', 'utf8');
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'notes.txt'), 'FIXER\n', 'utf8');
      await writeFile(path.join(dir, 'win.crlf'), 'fixer\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved.sort()).toEqual(['notes.txt', 'win.crlf']);
      const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
      expect(await read('notes.txt')).toBe('ORIGINAL\n');
      expect(await read('win.crlf')).toBe('one\r\ntwo\r\n');
      expect(await read('.haive/merge-leftovers/t1/inv1/files/notes.txt')).toBe('FIXER\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // A repository copied from a filesystem without executable bits often sets core.fileMode=false.
  it('sees a chmod outside the conflict whatever core.fileMode says', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      await git(dir, ['config', 'core.fileMode', 'false']);
      const baseline = await captureFixBaseline(dir, noSecrets);
      await chmod(path.join(dir, 'untouched.txt'), 0o755);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.moved).toEqual(['untouched.txt']);
      expect((await lstat(path.join(dir, 'untouched.txt'))).mode & 0o111).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('reports a baseline git could not record rather than checking nothing', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      await git(dir, ['merge', '--abort']);
      const baseline = await captureFixBaseline(dir, noSecrets);
      expect(baseline).toEqual({ unavailable: 'git could not read the merge' });
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unchecked).toContain('nothing was recorded before it ran');
      expect(fixerLeftoversWarning('t1', out!)).toContain('Could not check');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  // git writes what it puts back as this process, where the sandbox user owned what stood there.
  it.runIf(process.getuid?.() === 0)(
    'hands what it puts back, and the directories git recreated, to the owner of the tree',
    async () => {
      const dir = await setupMergeWithOwnWork();
      try {
        await exec('chown', ['-R', '1000:1000', dir]);
        await exec('chown', ['0:0', path.join(dir, 'lib', 'deep')]);
        const baseline = await captureFixBaseline(dir, noSecrets);
        await writeFile(path.join(dir, 'untouched.txt'), 'fixer on untouched\n', 'utf8');
        await writeFile(path.join(dir, 'lib', 'deep', 'keep.txt'), 'fixer on keep\n', 'utf8');
        await rm(path.join(dir, 'lib', 'other'), { recursive: true });
        await relocateFixerChanges(dir, baseline, { taskId: 't1', runId: 'inv1' }, noSecrets);
        expect(await readFile(path.join(dir, 'lib', 'deep', 'keep.txt'), 'utf8')).toBe('keep\n');
        expect(await readFile(path.join(dir, 'lib', 'other', 'gone.txt'), 'utf8')).toBe('gone\n');
        const owners = [
          'untouched.txt',
          'lib/deep/keep.txt',
          'lib/other',
          'lib/other/gone.txt',
          'lib/deep',
        ];
        const uids = await Promise.all(
          owners.map(async (rel) => (await lstat(path.join(dir, rel))).uid),
        );
        expect(Object.fromEntries(owners.map((rel, i) => [rel, uids[i]]))).toEqual({
          'untouched.txt': 1000,
          'lib/deep/keep.txt': 1000,
          'lib/other': 1000,
          'lib/other/gone.txt': 1000,
          'lib/deep': 0,
        });
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it('moves nothing once the merge it was sent into was finished by hand', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'stray.txt'), 'fixer scratch\n', 'utf8');
      await git(dir, ['add', 'base.txt']);
      await git(dir, ['commit', '--no-edit']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unchecked).toBeTruthy();
      expect(out?.moved).toEqual([]);
      expect(await readFile(path.join(dir, 'stray.txt'), 'utf8')).toBe('fixer scratch\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it("moves and unstages a fixer's changes whose listing passes 1 MiB", async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeMany(dir, DEEP, 300, (i) => `stray ${i}\n`);
      await git(dir, ['add', '-A']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unchecked).toBeUndefined();
      expect(out?.moved).toHaveLength(300);
      expect(out?.unstaged).toHaveLength(302);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await gitCode(dir, ['cat-file', '-e', `HEAD:${DEEP}/f0.txt`])).not.toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  }, 30_000);

  it('takes a staged file whose name is not UTF-8 out of the index before the commit', async () => {
    const dir = await setupMergeWithOwnWork();
    const odd = Buffer.concat([
      Buffer.from(`${dir}/odd-`),
      Buffer.from([0xff]),
      Buffer.from('.txt'),
    ]);
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(odd, 'odd\n');
      await git(dir, ['add', '-A']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(out?.unstaged.map((u) => u.path)).toContain('odd-\uFFFD.txt');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await git(dir, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])).not.toContain('odd-');
      expect(await readFile(odd, 'utf8')).toBe('odd\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('reports an earlier attempt of the task that was never reported, and only once', async () => {
    const dir = await setupMergeWithOwnWork();
    const events: { payload: unknown }[] = [];
    const db = {
      insert: () => ({ values: async (v: { payload: unknown }) => void events.push(v) }),
    } as unknown as Database;
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'stray.txt'), 'first\n', 'utf8');
      const first = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(first?.interrupted).toEqual([]);
      // The worker stopped here, before inv1's event was written.
      const spent = await relocateFixerChanges(
        dir,
        null,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(spent?.interrupted).toEqual(['.haive/merge-leftovers/t1/inv1']);
      await writeFile(path.join(dir, 'stray.txt'), 'second\n', 'utf8');
      const second = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      expect(second?.interrupted).toEqual(['.haive/merge-leftovers/t1/inv1']);
      expect(second?.folder).toMatch(/^\.haive\/merge-leftovers\/t1\/inv1-/);
      expect(await readFile(path.join(dir, `${first!.folder}/files/stray.txt`), 'utf8')).toBe(
        'first\n',
      );
      expect(fixerLeftoversWarning('t1', second!)).toContain('.haive/merge-leftovers/t1/inv1');
      await recordFixerLeftovers(db, 't1', 's1', 'feature/x', second!);
      expect(events[0]?.payload).toMatchObject({
        interrupted: ['.haive/merge-leftovers/t1/inv1'],
      });

      await writeFile(path.join(dir, 'stray.txt'), 'third\n', 'utf8');
      const third = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv3' },
        noSecrets,
      );
      expect(third?.interrupted).toEqual([]);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('keeps the change a merge staged to a file whose name is not UTF-8', async () => {
    const { dir } = await setupOddNameMerge();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      expect(
        await relocateFixerChanges(dir, baseline, { taskId: 't1', runId: 'inv1' }, noSecrets),
      ).toBeNull();
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      const entries = await headEntries(dir);
      expect([...entries.keys()].sort()).toEqual(['bad\xff.txt', 'base.txt']);
      expect(await git(dir, ['cat-file', '-p', entries.get('bad\xff.txt')!])).toBe('odd feature\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('says the merge must not be committed when what a fixer staged cannot be unstaged', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'stray.txt'), 'staged by the fixer\n', 'utf8');
      await git(dir, ['add', 'stray.txt']);
      await rm(path.join(dir, 'stray.txt'));
      // Another git process holds the index for the whole relocation.
      await writeFile(path.join(dir, '.git', 'index.lock'), '');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        noSecrets,
      );
      await rm(path.join(dir, '.git', 'index.lock'));
      expect(out?.indexHeld).toContain('index.lock');
      expect(out?.unstaged).toEqual([]);
      expect(await git(dir, ['diff', '--cached', '--name-only'])).toContain('stray.txt');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it("leaves a file a fixer put where Haive's own .haive-data directory stood", async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      await mkdir(path.join(dir, '.haive-data'));
      await writeFile(path.join(dir, '.haive-data', 'plan.json'), '{}\n', 'utf8');
      const baseline = await captureFixBaseline(dir, noSecrets);
      await rm(path.join(dir, '.haive-data'), REMOVE);
      await writeFile(path.join(dir, '.haive-data'), 'not a directory\n', 'utf8');
      await relocateFixerChanges(dir, baseline, { taskId: 't1', runId: 'inv1' }, noSecrets);
      expect(await readFile(path.join(dir, '.haive-data'), 'utf8')).toBe('not a directory\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('puts the index back though the tree cannot be read', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'base.txt'), 'resolved\n', 'utf8');
      await writeFile(path.join(dir, 'stray.txt'), 'staged by the fixer\n', 'utf8');
      await git(dir, ['add', 'stray.txt']);
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't1', runId: 'inv1' },
        async () => {
          throw new Error('mask unavailable');
        },
      );
      expect(out?.unchecked).toContain('mask unavailable');
      expect(out?.indexHeld).toBeUndefined();
      expect(out?.unstaged.map((u) => u.path)).toContain('stray.txt');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await gitCode(dir, ['cat-file', '-e', 'HEAD:stray.txt'])).not.toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('reports what the task whose merge it took over never did', async () => {
    const dir = await setupMergeWithOwnWork();
    try {
      const baseline = await captureFixBaseline(dir, noSecrets);
      await writeFile(path.join(dir, 'stray.txt'), 'first\n', 'utf8');
      await relocateFixerChanges(dir, baseline, { taskId: 't1', runId: 'inv1' }, noSecrets);
      await writeFile(path.join(dir, 'stray.txt'), 'second\n', 'utf8');
      const out = await relocateFixerChanges(
        dir,
        baseline,
        { taskId: 't2', runId: 'inv2', ownerTaskId: 't1' },
        noSecrets,
      );
      expect(out?.interrupted).toEqual(['.haive/merge-leftovers/t1/inv1']);
      expect(out?.folder).toBe('.haive/merge-leftovers/t2/inv2');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it("records nothing in a person's own checkout", async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gm-host-'));
    vi.stubEnv('HOST_REPO_ROOT', root);
    vi.resetModules();
    const hosted = await import('./git-merge.js');
    const dir = await setupMergeWithOwnWork();
    const inHost = path.join(root, 'repo');
    try {
      await rename(dir, inHost);
      expect(await hosted.captureFixBaseline(inHost, noSecrets)).toBeNull();
    } finally {
      await rm(root, REMOVE);
      await rm(dir, REMOVE);
    }
  });
});

describe('merge helpers (real git)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads, records and aborts a merge whose listings pass 1 MiB', async () => {
    const dir = await setupWideConflict();
    try {
      const unmerged = await unmergedPaths(dir);
      expect(unmerged).toHaveLength(301);
      const baseline = await captureFixBaseline(dir, noSecrets);
      expect(baseline).not.toHaveProperty('unavailable');
      expect(baseline).toMatchObject({
        resolving: expect.arrayContaining([`${DEEP}/f0.txt`, `${DEEP}/foo~HEAD`, `${DEEP}/foo`]),
      });
      await writeFile(path.join(dir, DEEP, 'foo', 'bar'), 'fixer edit\n', 'utf8');
      expect(await abortMerge(dir)).toEqual({ ok: true });
    } finally {
      await rm(dir, REMOVE);
    }
  }, 30_000);

  it('aborts a merge after a fixer edited a staged file whose name is not UTF-8', async () => {
    const { dir, odd } = await setupOddNameMerge();
    try {
      await writeFile(odd, 'fixer edit\n');
      expect(await abortMerge(dir)).toEqual({ ok: true });
      expect(await readFile(odd, 'utf8')).toBe('odd base\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('checks the markers of a conflicted file whose name git quotes', async () => {
    const dir = await setupNamedConflict('café "notes".txt');
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      expect(await unmergedPaths(dir)).toEqual(['café "notes".txt']);
      // The markers are still in the file, so nothing may be committed.
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      expect(await mergeHead(dir)).toBe(0);
      expect(await git(dir, ['show', 'HEAD:café "notes".txt'])).toBe('main\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('commits a resolved conflict whose UTF-8 name holds U+FFFD', async () => {
    const dir = await setupNamedConflict('odd-�.txt');
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      expect(await unmergedPaths(dir)).toEqual(['odd-�.txt']);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      await writeFile(path.join(dir, 'odd-�.txt'), 'resolved\n', 'utf8');
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
      expect(await git(dir, ['show', 'HEAD:odd-�.txt'])).toBe('resolved\n');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('never commits a conflicted file whose name is not UTF-8', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gm-odd-conflict-'));
    const odd = Buffer.concat([
      Buffer.from(`${dir}/bad`),
      Buffer.from([0xff]),
      Buffer.from('.txt'),
    ]);
    try {
      await initRepo(dir);
      await writeFile(odd, 'base\n');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'init']);
      await git(dir, ['checkout', '-b', 'feature/x']);
      await writeFile(odd, 'feature\n');
      await git(dir, ['commit', '-am', 'feature']);
      await git(dir, ['checkout', 'main']);
      await writeFile(odd, 'main\n');
      await git(dir, ['commit', '-am', 'main']);
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      // Its markers are still in the file, and its decoded name names no file to check them in.
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      expect(await mergeHead(dir)).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('ends a Git abort reason with a single period', () => {
    for (const detail of ['git refused.', 'git refused'])
      expect(abortFailureNote({ blocking: [], detail })).toContain('git refused. It is still open');
  });

  it('tells a conflict from a merge git refused', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await writeFile(path.join(dir, 'clean.txt'), 'uncommitted\n', 'utf8');
      const refused = await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV);
      expect(refused.kind).toBe('refused');
      if (refused.kind === 'refused') expect(refused.detail).toContain('clean.txt');
      expect(await mergeHead(dir)).not.toBe(0);
      await git(dir, ['checkout', '--', 'clean.txt']);
      expect((await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).kind).toBe('conflict');
      expect((await openMerge(dir, 'nosuch', ['--no-edit'], COMMIT_ENV)).kind).toBe('refused');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('aborts a merge after a fixer edited a file the merge staged', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await writeFile(path.join(dir, 'clean.txt'), 'fixer edit\n', 'utf8');
      await writeFile(path.join(dir, 'base.txt'), 'half-resolved\n', 'utf8');
      // git alone refuses this abort and keeps the merge open.
      expect(await gitCode(dir, ['merge', '--abort'])).not.toBe(0);
      expect(await abortMerge(dir)).toEqual({ ok: true });
      expect(await mergeHead(dir)).not.toBe(0);
      expect(await readFile(path.join(dir, 'clean.txt'), 'utf8')).toBe('one\n');
      expect((await git(dir, ['status', '--porcelain'])).trim()).toBe('');
      expect(await abortMerge(dir)).toEqual({ ok: true });
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('puts nothing back in a host checkout and reports what blocks the abort', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gm-host-'));
    vi.stubEnv('HOST_REPO_ROOT', root);
    vi.resetModules();
    const hosted = await import('./git-merge.js');
    const dir = await setupNamedConflict('base.txt');
    const inHost = path.join(root, 'repo');
    try {
      await rename(dir, inHost);
      await gitCode(inHost, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await writeFile(path.join(inHost, 'clean.txt'), 'their own edit\n', 'utf8');
      const abort = await hosted.abortMerge(inHost);
      expect(abort.ok).toBe(false);
      if (!abort.ok) expect(abort.blocking).toEqual(['clean.txt']);
      expect(await readFile(path.join(inHost, 'clean.txt'), 'utf8')).toBe('their own edit\n');
      expect(await mergeHead(inHost)).toBe(0);
    } finally {
      await rm(root, REMOVE);
      await rm(dir, REMOVE);
    }
  });

  it('aborts a stale merge of another ref and keeps one of the ref about to be merged', async () => {
    const dir = await setupNamedConflict('base.txt');
    try {
      await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      expect(await abortOtherMerge(dir, 'feature/x')).toEqual({ ok: true });
      expect(await mergeHead(dir)).toBe(0);
      await git(dir, ['branch', 'other', 'main']);
      expect(await abortOtherMerge(dir, 'other')).toEqual({ ok: true });
      expect(await mergeHead(dir)).not.toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

/** A repo on `main` with a `feature/x` that adds two commits and does NOT conflict. */
const setupCleanFeatureTemplate = gitTemplate(async (dir) => {
  await initRepo(dir);
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, 'one.txt'), 'one\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'ISS-1: one']);
  await writeFile(path.join(dir, 'two.txt'), 'two\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'ISS-2: two']);
  await git(dir, ['checkout', 'main']);
});
async function setupCleanFeature(): Promise<string> {
  return (await setupCleanFeatureTemplate.copy()).dir;
}

const count = async (dir: string, ref: string): Promise<number> =>
  Number((await git(dir, ['rev-list', '--count', ref])).trim());

/** A repo owned by uid 1000 whose `feature/x` conflicts on `base.txt`, adds `fdir/` (a directory
 *  only that side has) and `lib/new.txt` (`lib/` is owned by uid 5000), and deletes `gone/`, which
 *  the merge removes whole. */
async function setupSandboxOwnedMerge(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'gm-owned-'));
  await initRepo(dir);
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await mkdir(path.join(dir, 'gone'));
  await writeFile(path.join(dir, 'gone', 'g.txt'), 'gone\n', 'utf8');
  await mkdir(path.join(dir, 'lib'));
  await writeFile(path.join(dir, 'lib', 'keep.txt'), 'keep\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, 'base.txt'), 'feature\n', 'utf8');
  await mkdir(path.join(dir, 'fdir', 'sub'), { recursive: true });
  await writeFile(path.join(dir, 'fdir', 'sub', 'y.txt'), 'y\n', 'utf8');
  await writeFile(path.join(dir, 'fdir', 'z.txt'), 'z\n', 'utf8');
  await writeFile(path.join(dir, 'lib', 'new.txt'), 'new\n', 'utf8');
  await git(dir, ['rm', '-rq', 'gone']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'feature']);
  await git(dir, ['checkout', 'main']);
  await writeFile(path.join(dir, 'base.txt'), 'main\n', 'utf8');
  await git(dir, ['commit', '-am', 'main edit']);
  await exec('chown', ['-R', '1000:1000', dir]);
  await exec('chown', ['5000:5000', path.join(dir, 'lib')]);
  return dir;
}

async function ownersOf(dir: string, rels: string[]): Promise<Record<string, number>> {
  const uids = await Promise.all(rels.map(async (rel) => (await lstat(path.join(dir, rel))).uid));
  return Object.fromEntries(rels.map((rel, i) => [rel, uids[i]!]));
}

// A merge git runs as root writes as root, where the fixer runs as the tree's owner.
describe.runIf(process.getuid?.() === 0)('a root merge in a tree the sandbox user owns', () => {
  it('hands what the merge wrote, and the directories it created, to the tree owner', async () => {
    const dir = await setupSandboxOwnedMerge();
    try {
      expect(await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'conflict',
      });
      const rels = ['base.txt', 'fdir', 'fdir/sub', 'fdir/sub/y.txt', 'fdir/z.txt', 'lib/new.txt'];
      expect(await ownersOf(dir, rels)).toEqual(Object.fromEntries(rels.map((r) => [r, 1000])));
      expect((await lstat(path.join(dir, 'lib'))).uid).toBe(5000);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('hands back what an abort rewrote and the directory it recreated', async () => {
    const dir = await setupSandboxOwnedMerge();
    try {
      await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV);
      expect(await abortMerge(dir)).toEqual({ ok: true });
      const rels = ['base.txt', 'gone', 'gone/g.txt'];
      expect(await ownersOf(dir, rels)).toEqual(Object.fromEntries(rels.map((r) => [r, 1000])));
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('hands back a cleanly merged tree too', async () => {
    const dir = await setupSandboxOwnedMerge();
    try {
      await git(dir, ['checkout', '-q', 'main']);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert main edit']);
      await git(dir, ['checkout', '-q', 'feature/x']);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert feature edit']);
      await git(dir, ['checkout', '-q', 'main']);
      await exec('chown', ['-R', '1000:1000', dir]);
      expect(await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'merged',
      });
      const rels = ['fdir', 'fdir/sub', 'fdir/sub/y.txt', 'fdir/z.txt'];
      expect(await ownersOf(dir, rels)).toEqual(Object.fromEntries(rels.map((r) => [r, 1000])));
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe.runIf(process.getuid?.() === 0)('a root merge whose hand-back a crash cut off', () => {
  it('hands back what the merge brought in when a later attempt finds it already made', async () => {
    const dir = await setupSandboxOwnedMerge();
    try {
      await git(dir, ['checkout', '-q', 'main']);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert main edit']);
      await git(dir, ['checkout', '-q', 'feature/x']);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert feature edit']);
      await git(dir, ['checkout', '-q', 'main']);
      await exec('chown', ['-R', '1000:1000', dir]);
      // The earlier attempt: git merged as root, and the worker died before handing anything back.
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      expect((await lstat(path.join(dir, 'fdir', 'z.txt'))).uid).toBe(0);

      expect(await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'merged',
      });
      const rels = ['fdir', 'fdir/sub', 'fdir/sub/y.txt', 'fdir/z.txt'];
      expect(await ownersOf(dir, rels)).toEqual(Object.fromEntries(rels.map((r) => [r, 1000])));
    } finally {
      await rm(dir, REMOVE);
    }
  });
  it('hands back what the earlier merge brought in when the ref moved on since', async () => {
    const dir = await setupSandboxOwnedMerge();
    try {
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert main edit']);
      await git(dir, ['checkout', '-q', 'feature/x']);
      await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
      await git(dir, ['commit', '-qam', 'revert feature edit']);
      await git(dir, ['checkout', '-q', 'main']);
      await exec('chown', ['-R', '1000:1000', dir]);
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await git(dir, ['checkout', '-q', 'feature/x']);
      await writeFile(path.join(dir, 'later.txt'), 'later\n', 'utf8');
      await git(dir, ['add', 'later.txt']);
      await git(dir, ['commit', '-qm', 'later']);
      await git(dir, ['checkout', '-q', 'main']);
      expect((await lstat(path.join(dir, 'fdir', 'z.txt'))).uid).toBe(0);

      expect(await openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'merged',
      });
      const rels = ['fdir', 'fdir/sub', 'fdir/sub/y.txt', 'fdir/z.txt', 'later.txt'];
      expect(await ownersOf(dir, rels)).toEqual(Object.fromEntries(rels.map((r) => [r, 1000])));
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('a root abort that cannot hand back a name', () => {
  it('warns naming a name that is not UTF-8', async () => {
    const { dir } = await setupOddNameMerge();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
    try {
      expect(await abortMerge(dir)).toEqual({ ok: true });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ names: ['bad\uFFFD.txt'] }),
        expect.any(String),
      );
    } finally {
      asRoot.mockRestore();
      warn.mockRestore();
      await rm(dir, REMOVE);
    }
  });
});

/** `main` behind `feature/x`, which edits `base.txt` and adds `top.txt` and `dir/sub/deep.txt`. */
const setupFastForwardTemplate = gitTemplate(async (dir) => {
  await initRepo(dir);
  await writeFile(path.join(dir, 'base.txt'), 'base\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init']);
  await git(dir, ['checkout', '-b', 'feature/x']);
  await writeFile(path.join(dir, 'base.txt'), 'feature\n', 'utf8');
  await writeFile(path.join(dir, 'top.txt'), 'top\n', 'utf8');
  await mkdir(path.join(dir, 'dir', 'sub'), { recursive: true });
  await writeFile(path.join(dir, 'dir', 'sub', 'deep.txt'), 'deep\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'feature']);
  await git(dir, ['checkout', 'main']);
});
async function setupFastForward(): Promise<string> {
  return (await setupFastForwardTemplate.copy()).dir;
}

const FAST_FORWARDED = ['base.txt', 'dir', 'dir/sub', 'dir/sub/deep.txt', 'top.txt'];

describe('handBackAfterMove', () => {
  it('hands each name a fast-forward wrote, and the directories above it, to the sandbox user', async () => {
    const dir = await setupFastForward();
    const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
    const chowned: { rel: string; owner: { uid: number; gid: number } }[] = [];
    vi.resetModules();
    vi.doMock('@haive/shared/fs-safe', async (importOriginal) => {
      const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
      return {
        ...real,
        lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
          const info = await real.lstatNoFollow(...args);
          return info && { ...info, stats: { ...info.stats, uid: 0 } };
        },
        chownNoFollow: async (
          _anchor: string,
          rel: string,
          owner: { uid: number; gid: number },
        ) => {
          chowned.push({ rel, owner });
        },
      };
    });
    try {
      const moved = await import('./git-merge.js');
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--ff-only', 'feature/x']);
      await moved.handBackAfterMove(dir, before);
      expect(chowned.map((c) => c.rel).sort()).toEqual(FAST_FORWARDED);
      expect(chowned.every((c) => c.owner.uid === 1000 && c.owner.gid === 1000)).toBe(true);
    } finally {
      vi.doUnmock('@haive/shared/fs-safe');
      vi.resetModules();
      asRoot.mockRestore();
      await rm(dir, REMOVE);
    }
  });

  it('hands back valid parents of a non-UTF-8 incoming name', async () => {
    const dir = await setupFastForward();
    const { owners, merge, done } = await loadAsRoot();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      const parent = 'café/sub';
      await mkdir(path.join(dir, parent), { recursive: true });
      await writeFile(
        Buffer.concat([Buffer.from(`${dir}/${parent}/`), Buffer.from([0xff])]),
        'new',
      );
      await git(dir, ['add', 'café']);
      await git(dir, ['commit', '-m', 'incoming name']);
      // A lossy decode would hand back this unrelated file too.
      await writeFile(path.join(dir, parent, '\uFFFD'), 'keep');
      await merge.handBackAfterMove(dir, before, true, 'HEAD');
      expect(Object.fromEntries(owners)).toEqual({ café: 1000, [parent]: 1000 });
    } finally {
      done();
      await rm(dir, REMOVE);
    }
  });

  it('strict fails on a name it cannot hand back, or a listing git refuses, which the default lets pass', async () => {
    const dir = await setupFastForward();
    const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.resetModules();
    vi.doMock('@haive/shared/fs-safe', async (importOriginal) => {
      const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
      return {
        ...real,
        lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
          const info = await real.lstatNoFollow(...args);
          return info && { ...info, stats: { ...info.stats, uid: 0 } };
        },
        chownNoFollow: async (_anchor: string, rel: string) => {
          if (rel === 'top.txt') throw new Error('injected chown failure');
        },
      };
    });
    try {
      const moved = await import('./git-merge.js');
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--ff-only', 'feature/x']);
      await moved.handBackAfterMove(dir, before);
      await expect(moved.handBackAfterMove(dir, before, true)).rejects.toThrow(/top\.txt/);
      await expect(moved.handBackAfterMove(dir, 'no-such-ref', true)).rejects.toThrow(
        /git diff failed/,
      );
    } finally {
      vi.doUnmock('@haive/shared/fs-safe');
      vi.resetModules();
      asRoot.mockRestore();
      await rm(dir, REMOVE);
    }
  });
});

describe.runIf(process.getuid?.() === 0)(
  'a root fast-forward in a tree the sandbox user owns',
  () => {
    it('hands what the move wrote, and the directories it created, to the tree owner', async () => {
      const dir = await setupFastForward();
      await exec('chown', ['-R', '1000:1000', dir]);
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['merge', '--ff-only', 'feature/x']);
        expect(await ownersOf(dir, FAST_FORWARDED)).toEqual(
          Object.fromEntries(FAST_FORWARDED.map((r) => [r, 0])),
        );
        await handBackAfterMove(dir, before);
        expect(await ownersOf(dir, FAST_FORWARDED)).toEqual(
          Object.fromEntries(FAST_FORWARDED.map((r) => [r, 1000])),
        );
      } finally {
        await rm(dir, REMOVE);
      }
    });
  },
);

const RENDER_REL = '.haive-data/state/project/render.json';
const PROJECTIONS = [RENDER_REL, '.haive-data/plan.json', '.haive-data/plan.md'];
const STATE_DIRS = ['.haive-data/state/project', '.haive-data/state'];
const AGENT_WRITTEN = [
  '.haive-data/knowledge_base/note.md',
  '.haive-data/learnings/lesson.md',
  'top.txt',
];
const AGENT_DIRS = ['.haive-data', '.haive-data/knowledge_base', '.haive-data/learnings'];
const ROOT = { uid: 0, gid: 0 };

/** `feature/x` writes the projection files and `others`; with `conflict`, `main` has them all and both edit `base.txt`. */
function setupProjectionBranchTemplate(others: string[], conflict: boolean) {
  return gitTemplate(async (dir) => {
    await initRepo(dir);
    const write = async (rels: string[], text: string) => {
      for (const rel of rels) {
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await writeFile(path.join(dir, rel), text, 'utf8');
      }
    };
    await write(['base.txt', ...(conflict ? [...PROJECTIONS, ...others] : [])], 'base\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'init']);
    await git(dir, ['checkout', '-b', 'feature/x']);
    await write([...PROJECTIONS, ...others, ...(conflict ? ['base.txt'] : [])], 'feature\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'feature']);
    await git(dir, ['checkout', 'main']);
    if (conflict) {
      await write(['base.txt'], 'main\n');
      await git(dir, ['commit', '-am', 'main edit']);
    }
  });
}
const setupProjectionBranchTemplates = new Map<
  string,
  ReturnType<typeof setupProjectionBranchTemplate>
>();
async function setupProjectionBranch(others: string[], conflict: boolean): Promise<string> {
  const key = JSON.stringify([others, conflict]);
  let template = setupProjectionBranchTemplates.get(key);
  if (!template) {
    template = setupProjectionBranchTemplate(others, conflict);
    setupProjectionBranchTemplates.set(key, template);
  }
  return (await template.copy()).dir;
}

/** git-merge.js and set-aside.js over an fs-safe that reads every path as root's and records a chown in `owners` instead of making it. */
async function loadAsRoot() {
  const owners = new Map<string, number>();
  const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
  vi.resetModules();
  vi.doMock('@haive/shared/fs-safe', async (importOriginal) => {
    const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
    return {
      ...real,
      lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
        const info = await real.lstatNoFollow(...args);
        return info && { ...info, stats: { ...info.stats, uid: owners.get(args[1]) ?? 0 } };
      },
      chownNoFollow: async (_anchor: string, rel: string, owner: { uid: number; gid: number }) => {
        owners.set(rel, owner.uid);
      },
    };
  });
  return {
    owners,
    merge: await import('./git-merge.js'),
    aside: await import('../project-state/set-aside.js'),
    done: () => {
      vi.doUnmock('@haive/shared/fs-safe');
      vi.resetModules();
      asRoot.mockRestore();
    },
  };
}

/** What a set-aside captured of `RENDER_REL` while it sat untracked at 0600 in a 0700 directory. */
const keptRender = () =>
  new Map([
    [
      RENDER_REL,
      {
        bytes: Buffer.from('{}\n'),
        index: null,
        mode: 0o600,
        owner: ROOT,
        untracked: true,
        parents: STATE_DIRS.map((p) => ({ path: p, owner: ROOT, mode: 0o700 })),
      },
    ],
  ]);

const ownerOf = (owners: Map<string, number>, rel: string) => [rel, owners.get(rel) ?? 0];

/** The projections keep the owner and mode the set-aside captured, and `handed` still go to the sandbox user. */
async function expectProjectionsKept(
  dir: string,
  owners: Map<string, number>,
  handed: string[],
): Promise<void> {
  expect((await lstat(path.join(dir, RENDER_REL))).mode & 0o7777).toBe(0o600);
  for (const rel of STATE_DIRS) {
    expect((await lstat(path.join(dir, rel))).mode & 0o7777).toBe(0o700);
  }
  for (const rel of [...PROJECTIONS, ...STATE_DIRS]) {
    expect(ownerOf(owners, rel)).toEqual([rel, 0]);
  }
  for (const rel of handed) expect(ownerOf(owners, rel)).toEqual([rel, 1000]);
}

describe("the hand-back leaves Haive's projection files to the worker", () => {
  it('a fast-forward that newly tracks them keeps the owner and mode the set-aside captured', async () => {
    const dir = await setupProjectionBranch(['top.txt'], false);
    const { owners, merge, aside, done } = await loadAsRoot();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--ff-only', 'feature/x']);
      await merge.handBackAfterMove(dir, before);
      await aside.restoreKeptMetadata(dir, keptRender());
      await expectProjectionsKept(dir, owners, ['top.txt', '.haive-data']);
    } finally {
      done();
      await rm(dir, REMOVE);
    }
  });

  it('a merge that newly tracks them keeps the owner and mode the set-aside captured', async () => {
    const dir = await setupProjectionBranch(AGENT_WRITTEN, false);
    const { owners, merge, aside, done } = await loadAsRoot();
    try {
      expect(await merge.openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'merged',
      });
      await aside.restoreKeptMetadata(dir, keptRender());
      await expectProjectionsKept(dir, owners, [...AGENT_WRITTEN, ...AGENT_DIRS]);
    } finally {
      done();
      await rm(dir, REMOVE);
    }
  });

  it('a merge in a worktree hands them to the sandbox user, since only the checkout is set aside', async () => {
    const dir = await setupProjectionBranch(['top.txt'], false);
    const wt = path.join(dir, '.haive/worktrees/wt');
    await git(dir, ['worktree', 'add', '-b', 'wt-base', wt, 'main']);
    const { owners, merge, done } = await loadAsRoot();
    try {
      expect(await merge.openMerge(wt, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'merged',
      });
      for (const rel of [...PROJECTIONS, ...STATE_DIRS, 'top.txt']) {
        const at = `.haive/worktrees/wt/${rel}`;
        expect(ownerOf(owners, at)).toEqual([at, 1000]);
      }
    } finally {
      done();
      await rm(dir, REMOVE);
    }
  });

  it('an abort leaves the ones it rewrote to the worker too', async () => {
    const dir = await setupProjectionBranch(AGENT_WRITTEN, true);
    const { owners, merge, done } = await loadAsRoot();
    try {
      expect(await merge.openMerge(dir, 'feature/x', ['--no-edit'], COMMIT_ENV)).toEqual({
        kind: 'conflict',
      });
      owners.clear();
      expect(await merge.abortMerge(dir)).toEqual({ ok: true });
      for (const rel of [...PROJECTIONS, ...STATE_DIRS]) {
        expect(ownerOf(owners, rel)).toEqual([rel, 0]);
      }
      for (const rel of ['base.txt', ...AGENT_WRITTEN, ...AGENT_DIRS]) {
        expect(ownerOf(owners, rel)).toEqual([rel, 1000]);
      }
    } finally {
      done();
      await rm(dir, REMOVE);
    }
  });
});

describe('squashMergeCommit (real git)', () => {
  it('collapses a landed merge into one commit with an identical tree', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).toBe(0);
      // The un-squashed shape: 2 feature commits + the merge commit on top of main's 1.
      expect(await count(dir, 'main')).toBe(4);
      const mergedTree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();

      const sha = await squashMergeCommit(dir, before, 'feat: squashed', COMMIT_ENV, 'feature/x');
      expect(sha).toBeTruthy();
      expect(await count(dir, 'main')).toBe(2); // init + the single squash commit
      expect((await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(mergedTree);
      expect((await git(dir, ['rev-parse', 'HEAD^'])).trim()).toBe(before);
      expect((await git(dir, ['log', '-1', '--format=%s'])).trim()).toBe('feat: squashed');
      // Nothing left staged or dirty.
      expect((await git(dir, ['status', '--porcelain'])).trim()).toBe('');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('is a no-op when the merge changed nothing (already up to date)', async () => {
    const dir = await setupCleanFeature();
    try {
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const after = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      // A second merge of the same branch is "Already up to date" — nothing to collapse.
      expect(
        await squashMergeCommit(dir, after, 'feat: nothing', COMMIT_ENV, 'feature/x'),
      ).toBeNull();
      expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(after);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('refuses to touch a LIVE merge (MERGE_HEAD present)', async () => {
    const dir = await setupConflict();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).not.toBe(0);
      expect(
        await squashMergeCommit(dir, before, 'feat: nope', COMMIT_ENV, 'feature/x'),
      ).toBeNull();
      // The conflict loop still owns it: MERGE_HEAD and the markers survive.
      expect(await gitCode(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toBe(0);
      expect(await readFile(path.join(dir, 'base.txt'), 'utf8')).toContain('<<<<<<<');
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('finishes a crash-interrupted squash (HEAD reset, changes still staged)', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      // Simulate a crash between the reset and the commit.
      await git(dir, ['reset', '--soft', before]);
      const sha = await squashMergeCommit(dir, before, 'feat: resumed', COMMIT_ENV, 'feature/x');
      expect(sha).toBeTruthy();
      expect(await count(dir, 'main')).toBe(2);
      expect((await git(dir, ['log', '-1', '--format=%s'])).trim()).toBe('feat: resumed');
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('#280 squash boundary', () => {
  it.each(['before merge', 'after merge'])(
    "preserves a person's commit %s without resetting",
    async (when) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        if (when === 'before merge') {
          await writeFile(path.join(dir, 'person.txt'), 'person\n');
          await git(dir, ['add', 'person.txt']);
          await git(dir, ['commit', '-m', 'person']);
        }
        await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
        if (when === 'after merge') {
          await writeFile(path.join(dir, 'person.txt'), 'person\n');
          await git(dir, ['add', 'person.txt']);
          await git(dir, ['commit', '-m', 'person']);
        }
        const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const reflog = await git(dir, ['reflog', '--format=%H %gs']);
        await squashMergeCommit(dir, before, 'squashed', COMMIT_ENV, 'feature/x');
        expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(head);
        expect(await gitCode(dir, ['merge-base', '--is-ancestor', head, 'HEAD'])).toBe(0);
        expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );
});

it('skips a merge whose second parent is not an ancestor of the feature tip', async () => {
  const dir = await setupCleanFeature();
  try {
    const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
    await git(dir, ['update-ref', 'refs/heads/feature/x', 'feature/x~1']);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    const reflog = await git(dir, ['reflog', '--format=%H %gs']);
    expect(await squashMergeCommit(dir, before, 'unsafe', COMMIT_ENV, 'feature/x')).toBeNull();
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
  } finally {
    await rm(dir, REMOVE);
  }
});

describe('#280 fix1 squash recovery', () => {
  it('recovers a committed squash without resetting or recommitting', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await git(dir, ['reset', '--soft', before]);
      await git(dir, ['commit', '-m', 'already squashed']);
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      const reflog = await git(dir, ['reflog', '--format=%H %gs']);
      const skipped = vi.fn();
      expect(await squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x', skipped)).toBe(
        head,
      );
      expect(skipped).not.toHaveBeenCalled();
      expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it.each(['missing ORIG_HEAD', 'changed feature', 'changed index', 'changed first parent'])(
    'throws after a reset with %s instead of silently skipping',
    async (kind) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
        await git(dir, ['reset', '--soft', before]);
        if (kind === 'missing ORIG_HEAD') await rm(path.join(dir, '.git', 'ORIG_HEAD'));
        if (kind === 'changed feature')
          await git(dir, ['update-ref', 'refs/heads/feature/x', 'feature/x~1']);
        if (kind === 'changed index') {
          await writeFile(path.join(dir, 'extra.txt'), 'extra');
          await git(dir, ['add', 'extra.txt']);
        }
        if (kind === 'changed first parent') {
          const tree = (await git(dir, ['rev-parse', 'ORIG_HEAD^{tree}'])).trim();
          const feature = (await git(dir, ['rev-parse', 'feature/x'])).trim();
          const other = (
            await git(dir, [
              'commit-tree',
              tree,
              '-p',
              feature + '~1',
              '-p',
              feature,
              '-m',
              'other',
            ])
          ).trim();
          await git(dir, ['update-ref', 'ORIG_HEAD', other]);
        }
        const reflog = await git(dir, ['reflog', '--format=%H %gs']);
        const index = await git(dir, ['write-tree']);
        await expect(
          squashMergeCommit(dir, before, 'unsafe', COMMIT_ENV, 'feature/x'),
        ).rejects.toThrow(
          kind === 'changed index'
            ? `unstage the other changes in ${dir}, then Retry`
            : 'Cannot resume squash',
        );
        expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(before);
        expect(await git(dir, ['write-tree'])).toBe(index);
        expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it('throws on write-tree failure before resetting', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      await writeFile(path.join(dir, '.git', 'index.lock'), 'held');
      await expect(
        squashMergeCommit(dir, before, 'unsafe', COMMIT_ENV, 'feature/x'),
      ).rejects.toThrow('write-tree');
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('#280 fix2 squash decision order', () => {
  it('returns null for an ancestor feature even with staged changes and a different HEAD', async () => {
    const dir = await setupCleanFeature();
    try {
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await writeFile(path.join(dir, 'person.txt'), 'person');
      await git(dir, ['add', 'person.txt']);
      const index = await git(dir, ['write-tree']);
      const reflog = await git(dir, ['reflog', '--format=%H %gs']);
      expect(await squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x')).toBeNull();
      expect(await git(dir, ['write-tree'])).toBe(index);
      expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      await git(dir, ['commit', '-m', 'person']);
      expect(await squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x')).toBeNull();
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('throws for a reset whose index was emptied', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await git(dir, ['reset', '--soft', before]);
      await git(dir, ['read-tree', before]);
      const index = await git(dir, ['write-tree']);
      const reflog = await git(dir, ['reflog', '--format=%H %gs']);
      await expect(
        squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x'),
      ).rejects.toThrow(`restore the staged tree from the feature merge in ${dir}, then Retry`);
      expect(await git(dir, ['write-tree'])).toBe(index);
      expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it.each(['amended tree', 'missing ORIG_HEAD'])(
    'throws for an unproven completed squash: %s',
    async (kind) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
        await git(dir, ['reset', '--soft', before]);
        await git(dir, ['commit', '-m', 'squashed']);
        if (kind === 'amended tree') {
          await writeFile(path.join(dir, 'person.txt'), 'person');
          await git(dir, ['add', 'person.txt']);
          await git(dir, ['commit', '--amend', '--no-edit']);
        } else await rm(path.join(dir, '.git', 'ORIG_HEAD'));
        const head = await git(dir, ['rev-parse', 'HEAD']);
        const reflog = await git(dir, ['reflog', '--format=%H %gs']);
        const skipped = vi.fn();
        await expect(
          squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x', skipped),
        ).rejects.toThrow(
          kind === 'missing ORIG_HEAD'
            ? `restore ORIG_HEAD to the feature merge in ${dir}, then Retry`
            : `restore HEAD to the squash commit in ${dir}, then Retry`,
        );
        expect(skipped).not.toHaveBeenCalled();
        expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
        expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it('keeps an empty-net-diff feature merge with a reason and no reset', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['checkout', 'feature/x']);
      await git(dir, ['rm', 'one.txt', 'two.txt']);
      await git(dir, ['commit', '-m', 'revert feature']);
      await git(dir, ['checkout', 'main']);
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      const reflog = await git(dir, ['reflog', '--format=%H %gs']);
      const skipped = vi.fn();
      expect(
        await squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x', skipped),
      ).toBeNull();
      expect(skipped).toHaveBeenCalledWith(expect.stringContaining('empty net diff'));
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      expect(await gitCode(dir, ['merge-base', '--is-ancestor', 'feature/x', 'HEAD'])).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('#280 fix3 squash recovery', () => {
  it.each(['reset', 'commit'])(
    'proves the recorded merge after %s when the feature moves',
    async (point) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
        const mergeSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
        const moved = (
          await git(dir, ['commit-tree', tree, '-p', 'feature/x', '-m', 'later feature work'])
        ).trim();
        await git(dir, ['update-ref', 'refs/heads/feature/x', moved]);
        await git(dir, ['reset', '--soft', before]);
        if (point === 'commit') await git(dir, ['commit', '-m', 'squashed']);
        const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const sha = await squashMergeCommit(
          dir,
          before,
          'retry',
          COMMIT_ENV,
          'feature/x',
          undefined,
          mergeSha,
        );
        expect(sha).toBeTruthy();
        expect((await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(tree);
        expect((await git(dir, ['rev-parse', 'HEAD^'])).trim()).toBe(before);
        if (point === 'commit') expect(sha).toBe(head);
        expect(await count(dir, 'main')).toBe(2);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it('throws when HEAD cannot be read after the reset', async () => {
    const dir = await setupCleanFeature();
    try {
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      await git(dir, ['reset', '--soft', before]);
      await git(dir, ['update-ref', '-d', 'refs/heads/main']);
      await expect(
        squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x'),
      ).rejects.toThrow('HEAD');
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('#280 fix4 legacy squash recovery', () => {
  it.each([
    'landed',
    'reset',
    'commit',
    'contained',
    'rewritten',
    'reset on merge base',
    'commit on merge base',
    'missing proof on merge base',
  ])('handles a moved feature without a recorded merge sha: %s', async (point) => {
    const dir = await setupCleanFeature();
    try {
      if (point.endsWith('on merge base')) {
        await git(dir, ['merge', '--no-ff', 'feature/x~1', '-m', 'prior merge']);
      }
      const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
      const mergeSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
      await git(dir, ['checkout', 'feature/x']);
      if (point === 'rewritten') {
        await git(dir, ['reset', '--hard', before]);
      }
      await writeFile(path.join(dir, 'later.txt'), 'later feature work');
      await git(dir, ['add', 'later.txt']);
      await git(dir, ['commit', '-m', 'later feature work']);
      await git(dir, ['checkout', 'main']);
      if (point === 'reset' || point === 'commit' || point.endsWith('on merge base')) {
        await git(dir, ['reset', '--soft', before]);
      }
      if (point === 'commit' || point === 'commit on merge base') {
        await git(dir, ['commit', '-m', 'already squashed']);
      }
      if (point === 'contained') {
        await git(dir, ['update-ref', 'ORIG_HEAD', mergeSha]);
      }
      if (point === 'missing proof on merge base') {
        await rm(path.join(dir, '.git', 'ORIG_HEAD'));
        await expect(
          squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x'),
        ).rejects.toThrow('Cannot resume squash');
        expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(before);
        expect((await git(dir, ['write-tree'])).trim()).toBe(tree);
        return;
      }
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      const reflog = await git(dir, ['reflog', '--format=%H %gs']);
      const skipped = vi.fn();
      const sha = await squashMergeCommit(
        dir,
        point === 'contained' ? mergeSha : before,
        'retry',
        COMMIT_ENV,
        'feature/x',
        skipped,
      );
      if (point === 'rewritten' || point === 'contained') {
        expect(sha).toBeNull();
        expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(head);
        expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
        if (point === 'rewritten') {
          expect(skipped).toHaveBeenCalledWith(
            expect.stringContaining('not the recorded feature merge'),
          );
        } else {
          expect(skipped).not.toHaveBeenCalled();
        }
      } else {
        expect(sha).toBeTruthy();
        expect(skipped).not.toHaveBeenCalled();
        expect((await git(dir, ['rev-parse', 'HEAD^'])).trim()).toBe(before);
        expect(await count(dir, 'main')).toBe(point.endsWith('on merge base') ? 4 : 2);
        if (point === 'commit' || point === 'commit on merge base') {
          expect(sha).toBe(head);
          expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
        }
      }
      expect((await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(tree);
      expect(await gitCode(dir, ['show', 'HEAD:later.txt'])).not.toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

it('#280 fix4 throws when git cannot check ancestry', async () => {
  const dir = await setupCleanFeature();
  try {
    const feature = (await git(dir, ['rev-parse', 'feature/x'])).trim();
    await expect(isCommitAncestor(dir, '0'.repeat(40), feature)).rejects.toThrow(
      'Could not check feature ancestry before squash',
    );
  } finally {
    await rm(dir, REMOVE);
  }
});

it('#315 throws when git could not run the ancestry check', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'git-merge-missing-'));
  await rm(dir, REMOVE);
  await expect(isCommitAncestor(dir, 'a'.repeat(40), 'b'.repeat(40))).rejects.toThrow(
    'Could not check feature ancestry before squash',
  );
});

describe('#280 fix7 interrupted squash before containment', () => {
  it.each(['reset', 'commit'])(
    'throws for a legacy %s after the feature is rewound into the base',
    async (point) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['merge', '--no-ff', '--no-edit', 'feature/x']);
        const mergeSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
        await git(dir, ['reset', '--soft', before]);
        if (point === 'commit') {
          await git(dir, ['commit', '-m', 'already squashed']);
        }
        await git(dir, ['update-ref', 'refs/heads/feature/x', before]);
        expect(
          await gitCode(dir, ['merge-base', '--is-ancestor', 'ORIG_HEAD^2', 'feature/x']),
        ).toBe(1);
        const head = await git(dir, ['rev-parse', 'HEAD']);
        const reflog = await git(dir, ['reflog', '--format=%H %gs']);
        const skipped = vi.fn();
        await expect(
          squashMergeCommit(dir, before, 'retry', COMMIT_ENV, 'feature/x', skipped),
        ).rejects.toThrow('Cannot resume squash');
        expect(skipped).not.toHaveBeenCalled();
        expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
        expect((await git(dir, ['rev-parse', 'ORIG_HEAD'])).trim()).toBe(mergeSha);
        expect((await git(dir, ['write-tree'])).trim()).toBe(tree);
        expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it.each(['landed', 'reset', 'commit'])(
    'proves a recorded %s merge after the feature is rewound into the base',
    async (point) => {
      const dir = await setupCleanFeature();
      try {
        const before = (await git(dir, ['rev-parse', 'feature/x~1'])).trim();
        const tree = (await git(dir, ['rev-parse', 'feature/x^{tree}'])).trim();
        const mergeSha = (
          await git(dir, ['commit-tree', tree, '-p', before, '-p', before + '~1', '-m', 'merge'])
        ).trim();
        await git(dir, ['reset', '--hard', mergeSha]);
        if (point !== 'landed') {
          await git(dir, ['reset', '--soft', before]);
        }
        if (point === 'commit') {
          await git(dir, ['commit', '-m', 'already squashed']);
        }
        await git(dir, ['update-ref', 'refs/heads/feature/x', before + '~1']);
        expect(await gitCode(dir, ['merge-base', '--is-ancestor', mergeSha + '^2', before])).toBe(
          0,
        );
        const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const reflog = await git(dir, ['reflog', '--format=%H %gs']);
        const skipped = vi.fn();
        const sha = await squashMergeCommit(
          dir,
          before,
          'retry',
          COMMIT_ENV,
          'feature/x',
          skipped,
          mergeSha,
        );
        expect(sha).toBeTruthy();
        expect(skipped).not.toHaveBeenCalled();
        expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
        expect((await git(dir, ['rev-parse', 'HEAD^'])).trim()).toBe(before);
        expect((await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(tree);
        expect((await git(dir, ['status', '--porcelain'])).trim()).toBe('');
        if (point === 'commit') {
          expect(sha).toBe(head);
          expect(await git(dir, ['reflog', '--format=%H %gs'])).toBe(reflog);
        }
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );
});

describe('nested repository merge controls', () => {
  it.each([false, true])(
    'commits a merge-brought orphan outside resolved paths (already staged: %s)',
    async (alreadyStaged) => {
      const dir = await setupConflict();
      try {
        await git(dir, ['checkout', 'feature/x']);
        await mkdir(path.join(dir, 'nested'));
        await initRepo(path.join(dir, 'nested'));
        await writeFile(path.join(dir, 'nested/inner'), 'inner\n');
        await git(path.join(dir, 'nested'), ['add', '-A']);
        await git(path.join(dir, 'nested'), ['commit', '-m', 'nested']);
        await git(dir, ['add', 'nested']);
        await git(dir, ['commit', '-m', 'feature gitlink']);
        const nestedHead = (await git(path.join(dir, 'nested'), ['rev-parse', 'HEAD'])).trim();
        await git(dir, ['checkout', 'main']);
        expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).toBe(1);
        await writeFile(path.join(dir, 'base.txt'), 'resolved\n');
        if (alreadyStaged) await git(dir, ['add', 'base.txt']);
        expect(await unmergedPaths(dir)).toEqual(alreadyStaged ? [] : ['base.txt']);
        expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(true);
        expect(await mergeHead(dir)).toBe(1);
        expect((await git(dir, ['rev-parse', 'HEAD:nested'])).trim()).toBe(nestedHead);
      } finally {
        await rm(dir, REMOVE);
      }
    },
  );

  it('checks new gitlinks with MERGE_HEAD open without writing the real index', async () => {
    const dir = await setupConflict();
    try {
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).toBe(1);
      await mkdir(path.join(dir, 'nested'));
      await initRepo(path.join(dir, 'nested'));
      await writeFile(path.join(dir, 'nested/inner'), 'inner\n');
      await git(path.join(dir, 'nested'), ['add', '-A']);
      await git(path.join(dir, 'nested'), ['commit', '-m', 'nested']);
      const before = await git(dir, ['ls-files', '-s']);
      const status = await git(dir, ['status', '--porcelain', '-z', '-uall']);
      expect(await unregisteredGitlinks(dir, status, [])).toEqual(['nested']);
      expect(await git(dir, ['ls-files', '-s'])).toBe(before);
      expect(await mergeHead(dir)).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('leaves an unmerged existing gitlink alone without changing the index', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gm-gitlink-'));
    try {
      await initRepo(dir);
      await mkdir(path.join(dir, 'sub'));
      await initRepo(path.join(dir, 'sub'));
      await writeFile(path.join(dir, 'sub/inner'), 'base\n');
      await git(path.join(dir, 'sub'), ['add', '-A']);
      await git(path.join(dir, 'sub'), ['commit', '-m', 'base']);
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'base']);
      await git(dir, ['branch', 'feature/x']);
      const subBase = (await git(path.join(dir, 'sub'), ['rev-parse', 'HEAD'])).trim();
      for (const branch of ['feature/x', 'main']) {
        await git(dir, ['checkout', branch]);
        await git(path.join(dir, 'sub'), ['checkout', '-B', branch, subBase]);
        await writeFile(path.join(dir, 'sub/inner'), branch + '\n');
        await git(path.join(dir, 'sub'), ['commit', '-am', branch]);
        await git(dir, ['add', 'sub']);
        await git(dir, ['commit', '-m', branch]);
      }
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).toBe(1);
      const before = await git(dir, ['ls-files', '-s']);
      expect(before).toMatch(/160000 .* [123]\tsub/);
      expect(
        await unregisteredGitlinks(dir, await git(dir, ['status', '--porcelain', '-z']), []),
      ).toEqual([]);
      expect(await git(dir, ['ls-files', '-s'])).toBe(before);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('does not commit a nested repository that replaces a conflicted file', async () => {
    const dir = await setupConflict();
    try {
      expect(await gitCode(dir, ['merge', '--no-ff', '--no-edit', 'feature/x'])).not.toBe(0);
      await rm(path.join(dir, 'base.txt'));
      await mkdir(path.join(dir, 'base.txt'));
      await initRepo(path.join(dir, 'base.txt'));
      await writeFile(path.join(dir, 'base.txt/inner'), 'inner\n');
      await git(path.join(dir, 'base.txt'), ['add', '-A']);
      await git(path.join(dir, 'base.txt'), ['commit', '-m', 'nested']);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      const before = await git(dir, ['ls-files', '-s']);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await git(dir, ['ls-files', '-s'])).toBe(before);
      expect(await mergeHead(dir)).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });

  it('refuses a nested repository in the directory side of a directory/file conflict', async () => {
    const dir = await setupDirectoryFileConflict('main');
    try {
      const unmerged = (await unmergedPaths(dir))!;
      for (const file of unmerged) await rm(path.join(dir, file), { force: true });
      await rm(path.join(dir, 'foo/bar'));
      await initRepo(path.join(dir, 'foo'));
      await writeFile(path.join(dir, 'foo/inner'), 'inner\n');
      await git(path.join(dir, 'foo'), ['add', '-A']);
      await git(path.join(dir, 'foo'), ['commit', '-m', 'nested']);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      const before = await git(dir, ['ls-files', '-s']);
      expect(await completeMergeHostSide(dir, COMMIT_ENV, 'feature/x')).toBe(false);
      await expect(
        completeMergeHostSide(dir, COMMIT_ENV, 'feature/x', [], 'throw'),
      ).rejects.toMatchObject({
        name: 'NestedRepositoryRefusal',
        paths: ['foo'],
        message: expect.stringContaining('"foo"'),
      });
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await git(dir, ['ls-files', '-s'])).toBe(before);
      expect(await mergeHead(dir)).toBe(0);
    } finally {
      await rm(dir, REMOVE);
    }
  });
});

describe('the fixer leftovers warning is markdown', () => {
  it('keeps folder names and an unchecked reason literal', () => {
    const warning = fixerLeftoversWarning('t1', {
      interrupted: ['.haive/__a__'],
      unchecked: 'fatal: __b__\n  c',
    } as unknown as Parameters<typeof fixerLeftoversWarning>[1]);
    expect(warning).toContain('manifest.json in `.haive/__a__` names');
    expect(warning).toContain('conflicted files: `fatal: __b__ c`.');
  });
});
