import { decodeUtf8Strict, lstatNoFollow } from '@haive/shared/fs-safe';
import { parsePorcelainZ } from '../step-engine/steps/workflow/_commit-diff.js';
import { gitRun } from './git-exec.js';
import { nestedCheckoutDirty } from './nested-repository.js';
import { splitWorktreePath, workspaceAnchor } from './worktree-paths.js';

export interface UncommittedChanges {
  /** What `git status` lists; a wholly untracked directory is one entry. */
  count: number;
  /** The first `listLimit` of them, in git's order. */
  paths: string[];
}

export const describeChanges = (n: number): string =>
  `${n} uncommitted change${n === 1 ? '' : 's'}`;

/** Whether nothing stands at the worktree's path. Only a read that proves absence says yes. */
export async function worktreeGone(worktreePath: string): Promise<boolean> {
  const split = splitWorktreePath(worktreePath);
  if (!split) return false;
  try {
    return (await lstatNoFollow(split.anchor, split.rel, { strict: true })) === null;
  } catch {
    return false;
  }
}

// Pin every read to this checkout so Git cannot discover a parent if .git disappears after lstat.
const CHECKOUT_ARGS = ['--no-optional-locks', '--git-dir=.git', '--work-tree=.'];

/** Whether git was told not to check some tracked file (assume-unchanged, which core.ignoreStat
 *  sets, or skip-worktree): status never sees an edit there. null when git cannot list them. A
 *  checked-out submodule's own listing is read with the rest of it, by `nestedCheckoutDirty`. */
async function hasUncheckedEntries(worktreePath: string): Promise<boolean | null> {
  const listed = await gitRun(worktreePath, [...CHECKOUT_ARGS, 'ls-files', '-v', '-z']);
  if (listed.code !== 0) return null;
  return listed.stdout.split('\0').some((entry) => /^([a-z]|S) /.test(entry));
}

/** The populated gitlinks holding changes of their own, those `known` names aside: status compares
 *  only their commit ids, and the ones it adds to a listing are those it could read. null when one
 *  of them cannot be read. */
async function dirtyGitlinks(
  worktreePath: string,
  known: ReadonlySet<string>,
): Promise<string[] | null> {
  const listed = await gitRun(worktreePath, [...CHECKOUT_ARGS, 'ls-files', '-s', '-z'], undefined, {
    encoding: 'latin1',
  });
  if (listed.code !== 0) return null;
  const { anchor, prefix } = workspaceAnchor(worktreePath);
  const dirty: string[] = [];
  for (const entry of listed.stdout.split('\0')) {
    const link = /^160000 ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry);
    if (!link) continue;
    const file = decodeUtf8Strict(Buffer.from(link[2]!, 'latin1'));
    if (file === null) return null;
    if (known.has(file)) continue;
    const rel = `${prefix}${file}`;
    try {
      if (!(await lstatNoFollow(anchor, `${rel}/.git`, { strict: true }))) continue;
    } catch {
      return null;
    }
    const state = await nestedCheckoutDirty(anchor, rel, link[1]!);
    if (state === null) return null;
    if (state) dirty.push(file);
  }
  return dirty;
}

/** The worktree's changes no commit holds; null when git cannot say, which is not a clean tree.
 *  One already gone holds none: removal reads absence as success, and a re-driven apply must too. */
export async function readUncommittedChanges(
  worktreePath: string,
  listLimit = 20,
): Promise<UncommittedChanges | null> {
  const { anchor, prefix } = workspaceAnchor(worktreePath);
  try {
    const entry = await lstatNoFollow(anchor, `${prefix}.git`, { strict: true });
    if (!entry) return (await worktreeGone(worktreePath)) ? { count: 0, paths: [] } : null;
    if (entry.kind !== 'file' && entry.kind !== 'directory') return null;
  } catch {
    return null;
  }

  // A repository that trusts less stat data than git's defaults would hide a same-size rewrite.
  // Case folding would hide an untracked FILE beside a tracked file even on a case-sensitive
  // filesystem, and a monitor or an untracked cache can report a stale view of the tree.
  const status = await gitRun(worktreePath, [
    ...CHECKOUT_ARGS,
    '-c',
    'core.ignorecase=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'core.trustctime=true',
    '-c',
    'core.checkStat=default',
    '-c',
    'core.fileMode=true',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=none',
  ]);
  if (status.code !== 0) {
    return (await worktreeGone(worktreePath)) ? { count: 0, paths: [] } : null;
  }
  if ((await hasUncheckedEntries(worktreePath)) !== false) return null;
  const listed = parsePorcelainZ(status.stdout).map((entry) => entry.path);
  const nested = await dirtyGitlinks(worktreePath, new Set(listed));
  if (nested === null) return null;
  const paths = [...listed, ...nested];
  return { count: paths.length, paths: paths.slice(0, listLimit) };
}
