import { ToolOutputError } from '../tool-output-error.js';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  decodeUtf8Strict,
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  readFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { gitRun } from './git-exec.js';
import { workspaceAnchor } from './worktree-paths.js';

/** Read the nested checkout itself, never a HEAD discovered in its parent. A held
 * directory prevents a path swapped after the check from redirecting git. Exit 1
 * means no checked-out commit (the same ref read git add uses); failed reads throw. */
export async function nestedRepositoryHead(
  workspacePath: string,
  rel: string,
  run: typeof gitRun = gitRun,
): Promise<{ commit: string | null } | null> {
  const wa = workspaceAnchor(workspacePath);
  const dir = await openDirNoFollow(wa.anchor, `${wa.prefix}${rel}`);
  try {
    const cwd = `/proc/self/fd/${dir.fd}`;
    const marker = await lstatNoFollow(cwd, '.git', { strict: true });
    if (marker?.kind !== 'directory' && marker?.kind !== 'file') return null;
    const res = await run(cwd, ['--git-dir=.git', 'rev-parse', '--verify', '--quiet', 'HEAD']);
    if (res.code === 1) return { commit: null };
    const sha = res.stdout.trim();
    if (res.code !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
      throw new ToolOutputError(
        `Nested repository HEAD could not be read at ${rel}: ${res.stderr || res.stdout}`,
      );
    }
    return { commit: sha };
  } finally {
    await dir.close();
  }
}

/** A nested checkout's git reaches no transport and fetches no missing object. */
export const NESTED_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };

export interface NestedCheckoutOptions {
  /** How git is run; the planner passes one that does not plan again. */
  run?: typeof gitRun;
  /** Whether an untracked file counts as a change. */
  untracked?: boolean;
  /** The `-c` pairs of a caller's command, which beat the checkout's own settings as they would in
   *  plain git. Left out, stat data and file modes are compared in full whatever it says. */
  callerConfig?: string[];
  /** Pass over skip-worktree and assume-unchanged entries as git does, for a caller that mirrors it.
   *  Without it such a checkout is "cannot say". */
  passFlagged?: boolean;
}

/** Whether the checkout at `<anchor>/<rel>` holds anything `expectedHead` does not: another HEAD, a
 *  staged, untracked or edited file, the same asked of each gitlink in it. null is "cannot say",
 *  which is not clean. git compares the work tree from a throwaway git dir holding only that HEAD
 *  and the checkout's compare settings, so line-ending conversions apply as configured. */
export async function nestedCheckoutDirty(
  anchor: string,
  rel: string,
  expectedHead: string,
  { run = gitRun, untracked = true, ...rest }: NestedCheckoutOptions = {},
): Promise<boolean | null> {
  try {
    return await checkoutDirty(anchor, rel, expectedHead, { ...rest, run, untracked });
  } catch {
    return null;
  }
}

async function checkoutDirty(
  anchor: string,
  rel: string,
  expectedHead: string,
  options: Required<Pick<NestedCheckoutOptions, 'run' | 'untracked'>> & NestedCheckoutOptions,
): Promise<boolean | null> {
  const { run } = options;
  const dir = await openDirNoFollow(anchor, rel);
  try {
    const cwd = `/proc/self/fd/${dir.fd}`;
    const git = (args: string[], encoding: BufferEncoding = 'utf8') =>
      run(
        cwd,
        ['--no-optional-locks', '--git-dir=.git', '--work-tree=.', ...args],
        { ...NESTED_ENV },
        { encoding },
      );
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.code === 1) return true;
    if (head.code !== 0) return null;
    if (head.stdout.trim() !== expectedHead) return true;

    const facts = await git([
      'rev-parse',
      '--path-format=absolute',
      '--show-object-format',
      '--git-path',
      'index',
      '--git-path',
      'objects',
      '--git-path',
      'info/exclude',
      '--git-path',
      'info/attributes',
      '--git-path',
      'config',
    ]);
    const lines = facts.stdout.replace(/\n$/, '').split('\n');
    if (facts.code !== 0 || lines.length !== 6) return null;
    const [format, index, objects, exclude, attributes, config] = lines as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];

    // The settings that decide how the work tree compares with the index; includes are not read.
    const own = await git([
      'config',
      '--no-includes',
      '--file',
      config,
      '-z',
      '--get-regexp',
      '^core\\.(filemode|symlinks|ignorecase|autocrlf|eol)$',
    ]);
    if (own.code !== 0 && own.code !== 1) return null;
    const settings = own.stdout
      .split('\0')
      .filter(Boolean)
      // `-z` ends the key at the first newline; the value after it is passed on whole.
      .map((record) => {
        const end = record.indexOf('\n');
        return end < 0 ? record : `${record.slice(0, end)}=${record.slice(end + 1)}`;
      });

    const listed = await git(['ls-files', '-v', '-s', '-z'], 'latin1');
    if (listed.code !== 0) return null;
    const gitlinks: { sha: string; path: string }[] = [];
    let unmerged = false;
    for (const record of listed.stdout.split('\0')) {
      if (record === '') continue;
      const entry = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
      if (!entry) return null;
      const [, tag, mode, sha, stage, raw] = entry;
      // Skip-worktree and assume-unchanged entries are not compared.
      if (tag === 'S' || tag !== tag!.toUpperCase()) {
        if (options.passFlagged) continue;
        return null;
      }
      if (stage !== '0') unmerged = true;
      else if (mode === '160000') gitlinks.push({ sha: sha!, path: raw! });
    }
    if (unmerged) return true;

    const compared = await compareWithCommit(cwd, run, {
      head: expectedHead,
      format,
      index,
      objects,
      exclude,
      attributes,
      settings,
      untracked: options.untracked,
      callerConfig: options.callerConfig,
    });
    if (compared !== false) return compared;

    for (const link of gitlinks) {
      const file = decodeUtf8Strict(Buffer.from(link.path, 'latin1'));
      if (file === null) return null;
      const found = await lstatNoFollow(cwd, file);
      if (found?.kind !== 'directory') return true;
      if (!(await lstatNoFollow(cwd, `${file}/.git`, { strict: true }))) continue;
      const state = await checkoutDirty(cwd, file, link.sha, options);
      if (state !== false) return state;
    }
    return false;
  } finally {
    await dir.close();
  }
}

interface Comparison {
  head: string;
  format: string;
  index: string;
  objects: string;
  exclude: string;
  attributes: string;
  settings: string[];
  untracked: boolean;
  callerConfig: string[] | undefined;
}

/** The checkout's index and work tree against `head`, gitlinks aside. */
async function compareWithCommit(
  cwd: string,
  run: typeof gitRun,
  of: Comparison,
): Promise<boolean | null> {
  const base = tmpdir();
  const name = `nested-git-${randomUUID()}`;
  try {
    await ensureDirNoFollow(base, `${name}/objects`, { mode: 0o700 });
    await ensureDirNoFollow(base, `${name}/refs`, { mode: 0o700 });
    await writeFileNoFollow(base, `${name}/HEAD`, `${of.head}\n`);
    await writeFileNoFollow(
      base,
      `${name}/config`,
      of.format === 'sha1'
        ? '[core]\n\trepositoryformatversion = 0\n'
        : `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = ${of.format}\n`,
    );
    const attributes = await readFileNoFollow(
      path.dirname(path.dirname(of.attributes)),
      'info/attributes',
    );
    if (attributes) {
      await ensureDirNoFollow(base, `${name}/info`, { mode: 0o700 });
      await writeFileNoFollow(base, `${name}/info/attributes`, attributes.data);
    }
    const stat = ['core.trustctime=true', 'core.checkStat=default'];
    // The later of two pairs holds: forced ones come last, a caller's after the checkout's.
    const pairs = of.callerConfig
      ? [...stat, ...of.settings, ...of.callerConfig]
      : [...of.settings, ...stat, 'core.fileMode=true'];
    const git = (...args: string[]) =>
      run(
        cwd,
        [
          '-c',
          `core.excludesFile=${of.exclude}`,
          ...pairs.flatMap((pair) => ['-c', pair]),
          `--git-dir=${path.join(base, name)}`,
          '--work-tree=.',
          '--no-optional-locks',
          ...args,
        ],
        { ...NESTED_ENV, GIT_INDEX_FILE: of.index, GIT_OBJECT_DIRECTORY: of.objects },
      );
    // `status` hides a staged gitlink change under `--ignore-submodules=all`; the index alone says.
    const staged = await git(
      'diff-index',
      '--cached',
      '--quiet',
      '--ignore-submodules=none',
      'HEAD',
      '--',
    );
    if (staged.code === 1) return true;
    if (staged.code !== 0) return null;
    const status = await git(
      'status',
      '--porcelain',
      '-z',
      `--untracked-files=${of.untracked ? 'normal' : 'no'}`,
      '--ignore-submodules=all',
    );
    return status.code === 0 ? status.stdout !== '' : null;
  } finally {
    await removeNoFollow(base, name, { recursive: true });
  }
}
