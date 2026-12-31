import { withToolOutput } from '../tool-output-error.js';
import { isAbsolute, relative, resolve } from 'node:path';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { GIT_OPERATION_STATE_ENTRIES } from '@haive/shared/git-args';
import { gitRun } from './git-exec.js';
import { gitWorkspaceStatus } from './git-workspace.js';
import { workspaceAnchor } from './worktree-paths.js';

/** A checkout with a `.git` whose merge, rebase, cherry-pick or revert state could not be read. */
export class GitOperationUnreadableError extends Error {
  constructor(
    message: string,
    readonly entry?: string,
  ) {
    super(message);
    this.name = 'GitOperationUnreadableError';
  }
}

/** Whether a merge, rebase, cherry-pick or revert is open: its state entry in the git dir exists. `rev-parse --verify`
 *  would also resolve a branch or tag named MERGE_HEAD; a rebase stopped at an `exec` has its state
 *  directory but no REBASE_HEAD. A checkout with no `.git` has none; a read that fails in one that has
 *  a `.git` is unknown and throws. */
export async function gitOperationInProgress(
  repoPath: string,
  anchor = repoPath,
): Promise<boolean> {
  return (await gitOperationMarker(repoPath, anchor)) !== null;
}

/** The first state entry that holds this checkout, using the same read as the operation guard.
 * A caller inspecting a linked worktree may supply its trusted repository root as anchor;
 * git state outside that root is still unreadable. Never use a git-provided path as anchor.
 * `gitCwd` is a held-directory handle on `repoPath` for git to run in, and `entries` narrows the read
 * to some of the states. */
export async function gitOperationMarker(
  repoPath: string,
  anchor = repoPath,
  gitCwd = repoPath,
  entries: readonly string[] = GIT_OPERATION_STATE_ENTRIES,
): Promise<string | null> {
  for (const ref of entries) {
    const located = await gitRun(gitCwd, ['rev-parse', '--git-path', ref]);
    if (located.code !== 0) {
      if ((await gitWorkspaceStatus(repoPath)) === 'absent') return null;
      throw withToolOutput(
        new GitOperationUnreadableError(
          `git rev-parse --git-path ${ref} failed in ${repoPath}: ${(located.stderr || located.stdout).trim().slice(0, 500)}`,
          ref,
        ),
      );
    }
    const path = located.stdout.trim();
    if (!path) continue;
    const rel = relative(anchor, isAbsolute(path) ? path : resolve(repoPath, path));
    // The checkout anchor cannot inspect state outside it; that proves no operation either way.
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      throw new GitOperationUnreadableError(
        `${ref} is outside the checkout anchor in ${repoPath}`,
        ref,
      );
    }
    try {
      if ((await lstatNoFollow(anchor, rel, { strict: true })) !== null) return ref;
    } catch (err) {
      throw new GitOperationUnreadableError(
        `${ref} could not be read in ${repoPath}: ${err instanceof Error ? err.message : String(err)}`,
        ref,
      );
    }
  }
  return null;
}

/** The word a person would use for the operation a state entry marks. */
export function gitOperationWord(entry: string | undefined): string {
  if (entry === 'MERGE_HEAD') return 'merge';
  if (entry === 'CHERRY_PICK_HEAD') return 'cherry-pick';
  if (entry === 'REVERT_HEAD') return 'revert';
  if (entry === 'sequencer') return 'cherry-pick or revert';
  return 'rebase';
}

/** Whether the MERGE_HEAD a `rev-parse` found in `dir` is the merge's state file, not a branch or tag
 *  of that name. A state that cannot be read is taken as the merge. */
export function mergeStateHeld(dir: string): Promise<boolean> {
  return gitOperationMarker(dir, workspaceAnchor(dir).anchor).then(
    (entry) => entry === 'MERGE_HEAD',
    () => true,
  );
}

/** The open operation a commit path refuses on, or null. A linked worktree's git dir is read from the
 *  repository root, and a state that cannot be read refuses too. A merge stopped inside a rebase
 *  answers as the rebase. */
export async function openGitOperation(
  dir: string,
  anchor = workspaceAnchor(dir).anchor,
): Promise<string | null> {
  try {
    const open = await gitOperationMarker(dir, anchor);
    if (open !== 'MERGE_HEAD') return open;
    const others = GIT_OPERATION_STATE_ENTRIES.filter((entry) => entry !== 'MERGE_HEAD');
    return (await gitOperationMarker(dir, anchor, dir, others)) ?? open;
  } catch (err) {
    if (!(err instanceof GitOperationUnreadableError)) throw err;
    throw new Error(`git ${gitOperationWord(err.entry)} read failed: ${err.message}`, {
      cause: err,
    });
  }
}
