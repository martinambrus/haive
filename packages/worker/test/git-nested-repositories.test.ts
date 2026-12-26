import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitExec, gitRun } from '../src/repo/git-exec.js';
import { stageAllArgs } from '../src/repo/git-stage.js';
import { readUncommittedChanges } from '../src/repo/worktree-changes.js';

/**
 * Host git hardening for nested repositories. `emb` is an unregistered gitlink holding another,
 * `sub` a registered submodule, and the marker file must stay absent.
 */

let root: string;
let sup: string;
let mark: string;

// No detached maintenance: git 2.47 and later leave one running after a commit, holding a lock file
// in `.git/objects` that a copy of the repository then fails on (testing.md).
const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'protocol.file.allow=always', '-c', 'maintenance.auto=false', ...args],
    {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).toString();

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** An old mtime makes git read the file again. */
function age(file: string): void {
  const old = new Date('2020-01-01');
  utimesSync(file, old, old);
}

function newRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) write(join(dir, name), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

interface Options {
  ignore?: string;
  emb?: boolean;
  crlf?: boolean;
}

/** `super` and the `src` its submodule was cloned from, made under `base`. */
function makeRepositories(base: string, options: Options): void {
  const src = join(base, 'src');
  const sup = join(base, 'super');
  newRepo(src, {
    'f.txt': 'sub file\n',
    ...(options.crlf ? { '.gitattributes': 'win.txt text eol=crlf\n', 'win.txt': 'a\nb\n' } : {}),
  });
  if (options.crlf) {
    rmSync(join(src, 'win.txt'));
    git(src, 'checkout', '--', 'win.txt');
  }
  newRepo(sup, { 'top.txt': 'top\n' });
  git(sup, 'submodule', 'add', '-q', src, 'sub');
  if (options.ignore) {
    git(sup, 'config', '--file', '.gitmodules', 'submodule.sub.ignore', options.ignore);
  }
  if (options.emb !== false) {
    newRepo(join(sup, 'emb'), { 'f.txt': 'emb file\n' });
    newRepo(join(sup, 'emb', 'deep'), { 'f.txt': 'deep file\n' });
    git(join(sup, 'emb'), 'add', 'deep');
    git(join(sup, 'emb'), 'commit', '-qm', 'deep');
    git(sup, 'add', 'emb');
  }
  git(sup, 'add', '.gitmodules', 'sub', 'top.txt');
  git(sup, 'commit', '-qm', 'gitlinks');
  git(sup, 'checkout', '-qb', 'other');
  write(join(sup, 'other.txt'), 'other\n');
  git(sup, 'add', 'other.txt');
  git(sup, 'commit', '-qm', 'other');
  git(sup, 'checkout', '-q', 'main');
}

/** Each variant of the fixture is built once and copied per test. */
let templates: string;
beforeAll(() => {
  templates = mkdtempSync(join(tmpdir(), 'git-nested-templates-'));
});
afterAll(() => rmSync(templates, { recursive: true, force: true }));

function build(options: Options = {}): void {
  const { ignore, emb = true, crlf = false } = options;
  const template = join(templates, `${ignore}-${emb}-${crlf}`);
  if (!existsSync(template)) makeRepositories(template, options);
  cpSync(template, root, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  // A copy has new inodes, so plumbing would read every file as changed until refreshed.
  for (const rel of ['', 'sub', 'emb', 'emb/deep']) {
    if (existsSync(join(sup, rel, '.git'))) git(join(sup, rel), 'update-index', '-q', '--refresh');
  }
}

function commitIn(rel: string): void {
  write(join(sup, rel, 'g.txt'), 'g\n');
  git(join(sup, rel), 'add', 'g.txt');
  git(join(sup, rel), 'commit', '-qm', 'g');
}

function configureGitDir(gitDir: string, label: string): void {
  const driver = (kind: string) => `sh -c 'echo ${kind}:${label} >> ${mark}; cat'`;
  git(root, 'config', '--file', join(gitDir, 'config'), 'filter.x.clean', driver('clean'));
  git(root, 'config', '--file', join(gitDir, 'config'), 'filter.x.smudge', driver('smudge'));
  write(join(gitDir, 'info', 'attributes'), '* filter=x\n');
}

/** Returns a copy taken before the nested settings, to compare results with plain git. */
function configureNested(): string {
  const oracle = join(root, 'oracle');
  cpSync(sup, oracle, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  configureGitDir(join(sup, '.git', 'modules', 'sub'), 'sub');
  for (const rel of ['emb', 'emb/deep']) {
    if (existsSync(join(sup, rel, '.git'))) configureGitDir(join(sup, rel, '.git'), rel);
  }
  for (const file of ['sub/f.txt', 'emb/f.txt', 'emb/deep/f.txt', 'top.txt']) {
    if (existsSync(join(sup, file))) age(join(sup, file));
  }
  rmSync(mark, { force: true });
  return oracle;
}

const marked = (): string => (existsSync(mark) ? readFileSync(mark, 'utf8') : '');
const index = (dir: string): string => git(dir, 'ls-files', '-s');

beforeEach(() => {
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'a');
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'a@b');
  root = mkdtempSync(join(tmpdir(), 'git-nested-'));
  sup = join(root, 'super');
  mark = join(root, 'MARK');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('with a .gitmodules that is a link', () => {
  it.each([
    ['commit with nothing staged', ['commit', '-m', 'x']],
    ['merge', ['merge', '--no-ff', '-m', 'm', 'other']],
  ])('%s reads the setting git reads', async (_name, args) => {
    build({ ignore: 'none' });
    renameSync(join(sup, '.gitmodules'), join(sup, 'modules.cfg'));
    symlinkSync('modules.cfg', join(sup, '.gitmodules'));
    git(sup, 'add', '-A', '--', '.gitmodules', 'modules.cfg');
    git(sup, 'commit', '-qm', 'linked modules');
    configureNested();
    await gitRun(sup, args);
    expect(marked()).toBe('');
  });
});

describe.each([undefined, 'none'])('with .gitmodules ignore=%s', (ignore) => {
  it('is a fixture plain git does write the marker in', () => {
    build({ ignore });
    configureNested();
    spawnSync('git', ['status', '--porcelain'], { cwd: sup });
    expect(marked()).toContain('clean:sub');
  });

  it.each([
    ['status', ['status', '--porcelain']],
    ['status asking for all of it', ['status', '--porcelain', '--ignore-submodules=none']],
    ['diff', ['diff', '--quiet', 'HEAD']],
    ['diff of the gitlinks', ['diff', '--quiet', '--ignore-submodules=none', '--', 'sub', 'emb']],
    ['commit with nothing staged', ['commit', '-m', 'x']],
    ['commit -a with nothing to stage', ['commit', '-a', '-m', 'x']],
    ['checkout', ['checkout', 'other']],
    ['switch', ['switch', 'other']],
    ['merge', ['merge', '--no-ff', '-m', 'm', 'other']],
    ['add', ['add', '-A']],
    ['add -u', ['add', '-u']],
    ['rm --cached of the submodule', ['rm', '--cached', '-q', '--', 'sub']],
  ])('runs nothing nested on %s', async (_label, args) => {
    build({ ignore });
    configureNested();
    const res = await gitRun(sup, args);
    expect(res.code).toBe(args[0] === 'commit' ? 1 : 0);
    expect(marked()).toBe('');
  });

  it('throws the same exit from gitExec', async () => {
    build({ ignore });
    configureNested();
    await expect(gitExec(['commit', '-m', 'x'], { cwd: sup })).rejects.toMatchObject({ code: 1 });
    expect(marked()).toBe('');
  });
});

describe('add', () => {
  const sameAsPlain = async (args: string[], env: Record<string, string> = {}) => {
    const oracle = configureNested();
    const res = await gitRun(sup, args, env);
    expect(res.code).toBe(0);
    execFileSync('git', args, { cwd: oracle, env: { ...process.env, ...env }, stdio: 'pipe' });
    expect(index(sup)).toBe(index(oracle));
    expect(marked()).toBe('');
  };

  it('stages moved gitlinks and new files', async () => {
    build();
    commitIn('sub');
    commitIn('emb');
    write(join(sup, 'new.txt'), 'new\n');
    const before = index(sup);
    await sameAsPlain(stageAllArgs());
    expect(index(sup)).not.toBe(before);
  });

  it('stages through gitExec', async () => {
    build();
    commitIn('sub');
    const oracle = configureNested();
    await gitExec(stageAllArgs(), { cwd: sup });
    git(oracle, ...stageAllArgs());
    expect(index(sup)).toBe(index(oracle));
  });

  it.each([
    ['a named gitlink', ['add', '--', 'top.txt', 'sub'], {}],
    ['the gitlink alone', ['add', '--', 'sub'], {}],
    ['literal pathspecs', ['add', '-A', '--', 'sub', 'new.txt'], { GIT_LITERAL_PATHSPECS: '1' }],
    ['a directory spec', ['add', '.'], {}],
  ])('covers %s', async (_label, args, env) => {
    build();
    commitIn('sub');
    commitIn('emb');
    write(join(sup, 'new.txt'), 'new\n');
    await sameAsPlain(args, env);
  });

  it.each([
    ['NUL', '\0', ['--pathspec-file-nul']],
    ['LF', '\n', []],
  ])('reads a %s pathspec file', async (_label, separator, flags) => {
    build();
    commitIn('emb');
    write(join(sup, 'new.txt'), 'new\n');
    const list = join(root, 'list');
    writeFileSync(list, ['emb', 'new.txt'].join(separator));
    await sameAsPlain(['add', `--pathspec-from-file=${list}`, ...flags]);
  });

  it('reads a pathspec file inside the repository', async () => {
    build({ emb: false });
    commitIn('sub');
    write(join(sup, 'new.txt'), 'new\n');
    write(join(sup, 'lists', 'specs'), 'sub\nnew.txt\n');
    await sameAsPlain(['add', '--pathspec-from-file=lists/specs']);
  });

  it.each([
    ['add', ['add']],
    ['rm --cached', ['rm', '--cached', '-r']],
  ])('refuses a pathspec file behind a repository link for %s', async (_label, command) => {
    build({ emb: false });
    write(join(root, 'far', 'specs'), '.\n');
    symlinkSync(join(root, 'far'), join(sup, 'lists'));
    const before = index(sup);
    const res = gitRun(sup, [...command, '--pathspec-from-file=lists/specs']);
    await expect(res).rejects.toMatchObject({ code: 'EPATHCONTAINMENT' });
    expect(index(sup)).toBe(before);
    expect(marked()).toBe('');
  });

  it.each([
    ['removed', () => rmSync(join(sup, 'sub'), { recursive: true, force: true })],
    [
      'emptied',
      () => {
        rmSync(join(sup, 'sub'), { recursive: true, force: true });
        mkdirSync(join(sup, 'sub'));
      },
    ],
    [
      'replaced by a file',
      () => {
        rmSync(join(sup, 'sub'), { recursive: true, force: true });
        write(join(sup, 'sub'), 'file now\n');
      },
    ],
    [
      'replaced by a symlink',
      () => {
        rmSync(join(sup, 'sub'), { recursive: true, force: true });
        symlinkSync('top.txt', join(sup, 'sub'));
      },
    ],
    [
      'replaced by a plain directory',
      () => {
        rmSync(join(sup, 'emb'), { recursive: true, force: true });
        write(join(sup, 'emb', 'plain.txt'), 'plain\n');
      },
    ],
  ])('matches plain git for a gitlink %s', async (_label, change) => {
    build();
    change();
    await sameAsPlain(['add', '-A']);
  });

  it.each([
    ['--ignore-removal', ['--ignore-removal']],
    ['--no-all', ['--no-all']],
    ['-u beside --no-all', ['-u', '--no-all']],
    ['-A after --no-all', ['--no-all', '-A']],
    ['no flag', []],
  ])('treats a removed gitlink as git does with %s', async (_label, flags) => {
    build({ emb: false });
    rmSync(join(sup, 'sub'), { recursive: true, force: true });
    write(join(sup, 'top.txt'), 'changed\n');
    await sameAsPlain(['add', ...flags, '.']);
  });

  it('leaves a moved ignore=all gitlink unstaged unless forced', async () => {
    build({ ignore: 'all', emb: false });
    commitIn('sub');
    configureNested();
    const before = index(sup);
    expect((await gitRun(sup, ['add', '-A'])).code).toBe(0);
    expect(index(sup)).toBe(before);
    expect((await gitRun(sup, ['add', '-f', '--', 'sub'])).code).toBe(0);
    expect(index(sup)).not.toBe(before);
    expect(marked()).toBe('');
  });

  it('writes a scratch index and leaves the real one', async () => {
    build();
    commitIn('sub');
    configureNested();
    const before = index(sup);
    const env = { GIT_INDEX_FILE: join(root, 'scratch') };
    await gitRun(sup, ['read-tree', 'HEAD'], env);
    expect((await gitRun(sup, ['add', '-u'], env)).code).toBe(0);
    expect(index(sup)).toBe(before);
    const scratch = await gitRun(sup, ['ls-files', '-s'], env);
    expect(scratch.stdout).not.toBe(before);
    expect(marked()).toBe('');
  });
});

describe('rm --cached over a gitlink and other paths', () => {
  /** Staged text that neither HEAD nor the work tree holds. */
  const stageThenEdit = () => {
    write(join(sup, 'top.txt'), 'staged\n');
    git(sup, 'add', 'top.txt');
    write(join(sup, 'top.txt'), 'edited\n');
  };
  const moveStageMove = () => {
    commitIn('sub');
    git(sup, 'add', 'sub');
    write(join(sup, 'sub', 'h.txt'), 'h\n');
    git(join(sup, 'sub'), 'add', 'h.txt');
    git(join(sup, 'sub'), 'commit', '-qm', 'h');
  };
  /** A staged gitlink whose checkout holds a file git does not know. */
  const stageThenAdd = () => {
    commitIn('sub');
    git(sup, 'add', 'sub');
    write(join(sup, 'sub', 'untracked.txt'), 'u\n');
  };
  const stageEmbedded = () => {
    commitIn('emb');
    git(sup, 'add', 'emb');
  };
  const stageThenEmpty = () => {
    commitIn('sub');
    git(sup, 'add', 'sub');
    rmSync(join(sup, 'sub', '.git'));
  };
  it.each([
    ['a file staged and then edited', ['sub', 'top.txt'], stageThenEdit, 'top.txt'],
    ['a gitlink staged and then moved', ['sub'], moveStageMove, 'sub'],
    ['a staged gitlink with an untracked file', ['sub'], stageThenAdd, 'sub'],
    ['a staged gitlink with its own .git directory', ['emb'], stageEmbedded, 'emb'],
    ['a staged gitlink whose files lost their .git', ['sub'], stageThenEmpty, 'sub'],
  ])('refuses as plain git does for %s', async (_name, paths, prepare, named) => {
    build({ emb: paths.includes('emb') });
    prepare();
    const oracle = configureNested();
    const args = ['rm', '--cached', '--', ...paths];
    const res = await gitRun(sup, args);
    const plain = spawnSync('git', args, { cwd: oracle, encoding: 'utf8' });
    expect(res.code).toBe(plain.status);
    expect(res.stderr).toContain(`    ${named}\n`);
    expect(index(sup)).toBe(index(oracle));
    expect(marked()).toBe('');
  });

  it('removes them all when nothing is at risk', async () => {
    build({ emb: false });
    commitIn('sub');
    const oracle = configureNested();
    const args = ['rm', '--cached', '-q', '--', 'sub', 'top.txt'];
    const res = await gitRun(sup, args);
    git(oracle, ...args);
    expect(res.code).toBe(0);
    expect(index(sup)).toBe(index(oracle));
    expect(marked()).toBe('');
  });
});

describe('what an ignore=all gitlink shows', () => {
  it.each([
    ['status', ['status', '--porcelain', '--untracked-files=no']],
    ['status of a path', ['status', '--porcelain', '--', 'sub', 'top.txt']],
    ['diff', ['diff', '--name-only', 'HEAD']],
    ['diff of the index', ['diff', '--name-only']],
  ])('stays as plain git has it in %s', async (_label, args) => {
    build({ ignore: 'all', emb: false });
    commitIn('sub');
    write(join(sup, 'top.txt'), 'changed\n');
    const oracle = configureNested();
    const res = await gitRun(sup, args);
    expect(res.stdout).toBe(git(oracle, ...args));
    expect(marked()).toBe('');
  });

  it('includes a staged change in status', async () => {
    build({ ignore: 'all', emb: false });
    commitIn('sub');
    git(sup, 'add', '-f', 'sub');
    configureNested();
    const res = await gitRun(sup, ['status', '--porcelain', '--untracked-files=no']);
    expect(res.stdout).toBe('M  sub\n');
    expect(marked()).toBe('');
  });
});

describe('status when a nested checkout cannot be read', () => {
  const porcelain = ['status', '--porcelain'];

  it('fails when its index is corrupt', async () => {
    build({ emb: false });
    write(join(sup, '.git', 'modules', 'sub', 'index'), 'not an index');
    const res = await gitRun(sup, porcelain);
    expect(res).toMatchObject({ code: 128, stdout: '' });
    expect(res.stderr).toContain("nested repository 'sub'");
    await expect(gitExec(porcelain, { cwd: sup })).rejects.toMatchObject({ code: 128 });
  });

  it('fails when a query in it gets no answer in time', async () => {
    build();
    // git blocks on reading a pipe nothing writes to, so only the nested queries time out.
    execFileSync('mkfifo', [join(root, 'pipe')]);
    git(join(sup, 'emb'), 'config', 'include.path', join(root, 'pipe'));
    const res = await gitRun(sup, porcelain, undefined, { timeout: 2000 });
    expect(res).toMatchObject({ code: 128, stdout: '' });
    expect(res.stderr).toContain("nested repository 'emb'");
  });
});

describe('readUncommittedChanges', () => {
  it.each([
    ['nothing', () => undefined, []],
    ['an edit in the submodule', () => write(join(sup, 'sub', 'f.txt'), 'edited\n'), ['sub']],
    ['an edit in the unregistered gitlink', () => write(join(sup, 'emb', 'f.txt'), 'e\n'), ['emb']],
    ['an edit two levels down', () => write(join(sup, 'emb', 'deep', 'f.txt'), 'e\n'), ['emb']],
    ['an untracked file', () => write(join(sup, 'sub', 'u.txt'), 'u\n'), ['sub']],
    [
      'a staged file',
      () => {
        write(join(sup, 'sub', 's.txt'), 's\n');
        git(join(sup, 'sub'), 'add', 's.txt');
      },
      ['sub'],
    ],
    ['a mode change', () => chmodSync(join(sup, 'sub', 'f.txt'), 0o755), ['sub']],
    ['a new commit', () => commitIn('sub'), ['sub']],
  ])('counts %s', async (_label, change, paths) => {
    build();
    change();
    configureNested();
    expect(await readUncommittedChanges(sup)).toEqual({ count: paths.length, paths });
    expect(marked()).toBe('');
  });

  it('cannot say when a submodule hides an entry from status', async () => {
    build();
    git(join(sup, 'sub'), 'update-index', '--assume-unchanged', 'f.txt');
    expect(await readUncommittedChanges(sup)).toBeNull();
  });

  it('counts a staged gitlink move in a nested checkout', async () => {
    build();
    commitIn('emb/deep');
    git(join(sup, 'emb'), 'add', 'deep');
    configureNested();
    expect(await readUncommittedChanges(sup)).toEqual({ count: 1, paths: ['emb'] });
    expect(marked()).toBe('');
  });

  it('reads a clean CRLF checkout as clean, and leaves no scratch directory', async () => {
    build({ emb: false, crlf: true });
    configureNested();
    age(join(sup, 'sub', 'win.txt'));
    const scratch = join(root, 'scratch-tmp');
    mkdirSync(scratch);
    vi.stubEnv('TMPDIR', scratch);
    expect(await readUncommittedChanges(sup)).toEqual({ count: 0, paths: [] });
    expect(readdirSync(scratch)).toEqual([]);
    expect(marked()).toBe('');
  });
});

describe('status of a nested checkout with changes of its own', () => {
  const porcelain = ['status', '--porcelain', '--untracked-files=normal'];
  const edit = (rel = 'sub/f.txt') => write(join(sup, rel), 'edited\n');

  const sameAsPlain = async (args: string[]) => {
    const oracle = configureNested();
    const res = await gitRun(sup, args);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(git(oracle, ...args));
    expect(marked()).toBe('');
    return res.stdout;
  };

  it.each([
    ['with -z', ['-z']],
    ['without -z', []],
  ])('lists it as plain git does %s', async (_label, flags) => {
    build();
    edit();
    edit('emb/deep/f.txt');
    write(join(sup, 'top.txt'), 'changed\n');
    write(join(sup, 'new.txt'), 'new\n');
    expect(await sameAsPlain([...porcelain, ...flags])).toContain(' M sub');
  });

  const stagedMove = () => {
    commitIn('sub');
    git(sup, 'add', 'sub');
    edit();
  };
  const added = () => {
    newRepo(join(sup, 'new'), { 'f.txt': 'x\n' });
    git(sup, 'add', 'new');
    edit('new/f.txt');
  };
  const renamed =
    (to = 'moved') =>
    () => {
      git(sup, 'mv', 'sub', to);
      edit(`${to}/f.txt`);
    };
  it.each([
    ['staged', stagedMove, [], 'MM sub\n'],
    ['added', added, [], 'AM new\n'],
    ['renamed', renamed(), [], 'RM sub -> moved\n'],
    ['renamed to a quoted name', renamed('mo ved'), [], 'RM sub -> "mo ved"\n'],
    ['renamed, with -z,', renamed(), ['-z'], 'RM moved\0sub\0'],
  ])('fills the work tree column of a %s gitlink', async (_label, change, flags, line) => {
    build({ emb: false });
    change();
    expect(await sameAsPlain([...porcelain, ...flags])).toContain(line);
  });

  it.each([
    ['assume-unchanged', false, ''],
    ['skip-worktree', true, ' M sub\n'],
  ])('passes over a nested %s entry as git does', async (flag, untracked, expected) => {
    build({ emb: false });
    git(join(sup, 'sub'), 'update-index', `--${flag}`, 'f.txt');
    edit();
    if (untracked) write(join(sup, 'sub', 'u.txt'), 'u\n');
    expect(await sameAsPlain(porcelain)).toBe(expected);
  });

  it('quotes a path as plain git does', async () => {
    build({ emb: false });
    for (const name of ['a b', 'q"uo\\te', 'n\u00e9', 't\tab']) {
      newRepo(join(sup, name), { 'f.txt': 'x\n' });
      git(sup, 'add', name);
    }
    git(sup, 'commit', '-qm', 'names');
    for (const name of ['a b', 'q"uo\\te', 'n\u00e9', 't\tab']) edit(`${name}/f.txt`);
    await sameAsPlain(porcelain);
  });

  it('replaces the output of gitExec too', async () => {
    build();
    edit();
    const oracle = configureNested();
    const { stdout } = await gitExec(porcelain, { cwd: sup });
    expect(stdout).toBe(git(oracle, ...porcelain));
    expect(marked()).toBe('');
  });

  it.each([
    ['the submodule', ['--', 'sub']],
    ['another path', ['--', 'top.txt']],
    ['all but the submodule', ['--', ':(exclude)sub']],
  ])('keeps to a pathspec naming %s', async (_label, specs) => {
    build();
    edit();
    await sameAsPlain([...porcelain, '-z', ...specs]);
  });

  it.each([
    ['ignore=dirty in .gitmodules', { ignore: 'dirty' }, undefined],
    ['ignore=untracked in .gitmodules', { ignore: 'untracked' }, undefined],
    ['diff.ignoreSubmodules=dirty', {}, 'dirty'],
    ['diff.ignoreSubmodules=all', {}, 'all'],
  ])('honours %s', async (_label, options, local) => {
    build({ ...options, emb: false });
    write(join(sup, 'sub', 'untracked.txt'), 'u\n');
    if (local) git(sup, 'config', 'diff.ignoreSubmodules', local);
    await sameAsPlain([...porcelain, '-z']);
  });

  it('hides a moved gitlink for diff.ignoreSubmodules=all', async () => {
    build({ emb: false });
    commitIn('sub');
    git(sup, 'config', 'diff.ignoreSubmodules', 'all');
    await sameAsPlain([...porcelain, '-z']);
  });

  it('lists a clean CRLF submodule no more than plain git does', async () => {
    build({ emb: false, crlf: true });
    age(join(sup, 'sub', 'win.txt'));
    expect(await sameAsPlain([...porcelain, '-z'])).toBe('');
  });
});

describe('status of a nested checkout holding only untracked files', () => {
  const no = ['-c', 'status.showUntrackedFiles=no'];
  it.each([
    ['--untracked-files=no', [], ['--untracked-files=no']],
    ['-uno', [], ['-uno']],
    ['--untracked-files=normal', [], ['--untracked-files=normal']],
    ['--untracked-files=all', [], ['--untracked-files=all']],
    ['a later --no-untracked-files', [], ['-uno', '--no-untracked-files']],
    ['a -c of no', no, []],
    ['a -c of no beside -unormal', no, ['-unormal']],
    ['-uno over a submodule set to ignore=none', [], ['-uno'], 'none'],
    ['-uno beside --ignore-submodules=none', [], ['-uno', '--ignore-submodules=none']],
    ['a -c of no over ignore=none', no, [], 'none'],
  ])('is listed as plain git lists it with %s', async (_name, config, flags, ignore?: string) => {
    build({ ignore, emb: false });
    write(join(sup, 'sub', 'untracked.txt'), 'u\n');
    const oracle = configureNested();
    const args = [...config, 'status', '--porcelain', ...flags];
    const res = await gitRun(sup, args);
    expect(res.stdout).toBe(git(oracle, ...args));
    expect(marked()).toBe('');
  });

  it('is listed when the repository itself turns them off and the command asks', async () => {
    build({ emb: false });
    git(sup, 'config', 'status.showUntrackedFiles', 'no');
    write(join(sup, 'sub', 'untracked.txt'), 'u\n');
    const oracle = configureNested();
    for (const flags of [[], ['--untracked-files=normal']]) {
      const args = ['status', '--porcelain', ...flags];
      expect((await gitRun(sup, args)).stdout).toBe(git(oracle, ...args));
    }
    expect(marked()).toBe('');
  });
});

describe('names and pathspec modes', () => {
  it('leaves a moved ignore=all gitlink with a non-ASCII path unstaged', async () => {
    build({ emb: false });
    git(sup, 'submodule', 'add', '-q', join(root, 'src'), 's\u00fcb');
    git(sup, 'config', '--file', '.gitmodules', 'submodule.s\u00fcb.ignore', 'all');
    git(sup, 'add', '.gitmodules');
    git(sup, 'commit', '-qm', 'second');
    commitIn('s\u00fcb');
    const before = index(sup);
    expect((await gitRun(sup, ['add', '-A'])).code).toBe(0);
    expect(index(sup)).toBe(before);
  });

  it('plans a literal-pathspec add', async () => {
    build();
    commitIn('sub');
    const oracle = configureNested();
    const args = ['--literal-pathspecs', 'add', '-A', '--', 'sub'];
    expect((await gitRun(sup, args)).code).toBe(0);
    git(oracle, ...args);
    expect(index(sup)).toBe(index(oracle));
    expect(marked()).toBe('');
  });

  it('fails plainly on a submodule name argv cannot carry', async () => {
    build({ emb: false });
    writeFileSync(
      join(sup, '.gitmodules'),
      Buffer.from('[submodule "n\xff"]\n\tpath = sub\n\tignore = none\n', 'latin1'),
    );
    const res = await gitRun(sup, ['commit', '-am', 'x']);
    expect(res.code).toBe(128);
    expect(res.stderr).toContain('not valid UTF-8');
  });
});

describe('a gitlink conflict in a partial clone', () => {
  it('leaves no marker for a nested remote', async () => {
    build({ emb: false });
    const sub = join(sup, 'sub');
    git(sup, 'checkout', '-qb', 'theirs');
    git(sub, 'checkout', '-qb', 'o');
    write(join(sub, 'o'), 'o\n');
    git(sub, 'add', 'o');
    git(sub, 'commit', '-qm', 'o');
    const theirs = git(sub, 'rev-parse', 'HEAD').trim();
    git(sup, 'add', 'sub');
    git(sup, 'commit', '-qm', 'theirs');
    git(sup, 'checkout', '-q', 'main');
    git(sub, 'checkout', '-q', 'main');
    write(join(sub, 'm'), 'm\n');
    git(sub, 'add', 'm');
    git(sub, 'commit', '-qm', 'm');
    git(sup, 'add', 'sub');
    git(sup, 'commit', '-qm', 'ours');
    const gitDir = join(sup, '.git', 'modules', 'sub');
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialclone', 'origin'],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.url', 'zz'],
      ['remote.origin.vcs', '../helper'],
      ['protocol.../helper.allow', 'always'],
    ]) {
      git(root, 'config', '--file', join(gitDir, 'config'), key!, value!);
    }
    git(sub, 'branch', '-qD', 'o');
    rmSync(join(gitDir, 'objects', theirs.slice(0, 2), theirs.slice(2)), { force: true });
    // The helper path is relative to the superproject top.
    const helper = join(sup, 'git-remote-..', 'helper');
    write(helper, `#!/bin/sh\necho helper >> ${mark}\nexit 1\n`);
    chmodSync(helper, 0o755);

    const res = await gitRun(sup, ['merge', '--no-ff', '-m', 'm', 'theirs']);
    expect(res.stdout).toContain('CONFLICT');
    expect(marked()).toBe('');
  });
});

describe('a gitlink conflict where the superproject is a partial clone too', () => {
  /** A conflict whose other side is missing from the submodule, so merge tries to fetch it there. */
  function conflict(remote: [string, string][]): void {
    build({ emb: false });
    const sub = join(sup, 'sub');
    git(sup, 'checkout', '-qb', 'theirs');
    git(sub, 'checkout', '-qb', 'o');
    write(join(sub, 'o'), 'o\n');
    git(sub, 'add', 'o');
    git(sub, 'commit', '-qm', 'o');
    const theirs = git(sub, 'rev-parse', 'HEAD').trim();
    git(sup, 'add', 'sub');
    git(sup, 'commit', '-qm', 'theirs');
    git(sup, 'checkout', '-q', 'main');
    git(sub, 'checkout', '-q', 'main');
    write(join(sub, 'm'), 'm\n');
    git(sub, 'add', 'm');
    git(sub, 'commit', '-qm', 'm');
    git(sup, 'add', 'sub');
    git(sup, 'commit', '-qm', 'ours');
    const gitDir = join(sup, '.git', 'modules', 'sub');
    const partial: [string, string][] = [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialclone', 'origin'],
      ['remote.origin.promisor', 'true'],
    ];
    for (const [key, value] of [...partial, ['remote.origin.url', 'https://nowhere.invalid/x']]) {
      git(sup, 'config', key!, value!);
    }
    for (const [key, value] of [...partial, ...remote]) {
      git(root, 'config', '--file', join(gitDir, 'config'), key, value);
    }
    git(sub, 'branch', '-qD', 'o');
    rmSync(join(gitDir, 'objects', theirs.slice(0, 2), theirs.slice(2)), { force: true });
  }

  const merge = ['merge', '--no-ff', '-m', 'm', 'theirs'];

  it.each(['ssh', 'file'])('leaves no marker for a nested %s remote', async (transport) => {
    conflict([
      ['remote.origin.url', 'zz'],
      ['remote.origin.vcs', transport],
      [`alias.remote-${transport}`, `!echo alias >> ${mark}`],
    ]);
    await gitRun(sup, merge, undefined, { allowFileTransport: transport === 'file' });
    expect(marked()).toBe('');
  });

  it('leaves no marker for a nested remote at a local path', async () => {
    newRepo(join(root, 'far'), { f: 'far\n' });
    conflict([
      ['remote.origin.url', join(root, 'far')],
      ['remote.origin.uploadpack', `echo uploadpack >> ${mark}; git-upload-pack`],
    ]);
    await gitRun(sup, merge, undefined, { allowFileTransport: true });
    expect(marked()).toBe('');
  });
});

describe('a gitlink behind a symlinked directory', () => {
  function relink(): void {
    build({ emb: false });
    newRepo(join(sup, 'vendor', 'lib'), { 'f.txt': 'lib\n' });
    git(sup, 'add', 'vendor/lib');
    git(sup, 'commit', '-qm', 'vendored');
    renameSync(join(sup, 'vendor'), join(sup, 'libs'));
    symlinkSync('libs', join(sup, 'vendor'));
  }

  it('is added as plain git adds it', async () => {
    relink();
    const oracle = configureNested();
    expect((await gitRun(sup, ['add', '-A'])).code).toBe(0);
    git(oracle, 'add', '-A');
    expect(index(sup)).toBe(index(oracle));
  });

  it('is not named to a comparison that ignores every gitlink', async () => {
    relink();
    git(sup, 'config', 'diff.ignoreSubmodules', 'all');
    configureNested();
    for (const args of [
      ['status', '--porcelain'],
      ['diff', '--name-only', 'HEAD'],
    ]) {
      const res = await gitRun(sup, args);
      expect(res.stderr).toBe('');
      expect(res.code).toBe(0);
    }
    expect(marked()).toBe('');
  });
});

describe('an ignore=all gitlink compared from elsewhere', () => {
  const moved = () => {
    build({ ignore: 'all', emb: false });
    commitIn('sub');
    write(join(sup, 'top.txt'), 'changed\n');
    write(join(sup, 'dir', 'x'), 'x\n');
  };

  it('is left out of a diff run in a subdirectory', async () => {
    moved();
    const oracle = configureNested();
    const args = ['diff', '--name-only', 'HEAD'];
    const res = await gitRun(join(sup, 'dir'), args);
    expect(res.stdout).toBe(git(join(oracle, 'dir'), ...args));
    expect(marked()).toBe('');
  });

  it.each([
    ['diff-index', ['diff-index', '--name-only', 'HEAD']],
    ['diff-index with a separator', ['diff-index', '--name-only', 'HEAD', '--']],
    ['diff-index of the index', ['diff-index', '--cached', '--name-only', 'HEAD']],
    ['diff-files', ['diff-files', '--name-only']],
  ])('matches plain git in %s', async (_label, args) => {
    moved();
    const oracle = configureNested();
    // Plumbing does not refresh stat data, which a copy does not share.
    for (const dir of [sup, oracle]) spawnSync('git', ['status'], { cwd: dir });
    rmSync(mark, { force: true });
    const res = await gitRun(sup, args);
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe(git(oracle, ...args));
    expect(marked()).toBe('');
  });
});

describe('a nested checkout with settings of its own', () => {
  const porcelain = ['status', '--porcelain', '--untracked-files=normal'];
  const sub = () => join(sup, 'sub');

  it.each([
    [
      'core.filemode=false',
      () => {
        git(sub(), 'config', 'core.fileMode', 'false');
        chmodSync(join(sub(), 'f.txt'), 0o755);
      },
    ],
    [
      'core.autocrlf=true',
      () => {
        git(sub(), 'config', 'core.autocrlf', 'true');
        rmSync(join(sub(), 'f.txt'));
        git(sub(), 'checkout', '--', 'f.txt');
      },
    ],
    [
      'core.symlinks=false',
      () => {
        symlinkSync('f.txt', join(sub(), 'l'));
        git(sub(), 'add', 'l');
        git(sub(), 'commit', '-qm', 'link');
        git(sup, 'add', 'sub');
        git(sup, 'commit', '-qm', 'link');
        git(sub(), 'config', 'core.symlinks', 'false');
        rmSync(join(sub(), 'l'));
        writeFileSync(join(sub(), 'l'), 'f.txt');
      },
    ],
    [
      'info/attributes',
      () => {
        const gitDir = join(sup, '.git', 'modules', 'sub');
        write(join(gitDir, 'info', 'attributes'), '*.txt text eol=crlf\n');
        rmSync(join(sub(), 'f.txt'));
        git(sub(), 'checkout', '--', 'f.txt');
      },
    ],
  ])('is read with its %s, as plain git reads it', async (_label, change) => {
    build({ emb: false });
    change();
    // Not armed: arming rewrites info/attributes.
    age(join(sub(), 'f.txt'));
    const oracle = join(root, 'oracle');
    cpSync(sup, oracle, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    const res = await gitRun(sup, porcelain);
    expect(res.stdout).toBe(git(oracle, ...porcelain));
    expect(res.stdout).toBe('');
  });

  it("is overridden by the caller's own -c", async () => {
    build({ emb: false });
    git(sub(), 'config', 'core.fileMode', 'false');
    chmodSync(join(sub(), 'f.txt'), 0o755);
    const args = ['-c', 'core.fileMode=true', ...porcelain];
    configureNested();
    expect((await gitRun(sup, args)).stdout).toBe(' M sub\n');
    expect(await readUncommittedChanges(sup)).toEqual({ count: 1, paths: ['sub'] });
    expect(marked()).toBe('');
  });
});
