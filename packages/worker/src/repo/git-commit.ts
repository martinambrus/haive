import { ToolOutputError } from '../tool-output-error.js';
import { FS_RECOVERY_EXCLUDES } from './git-stage.js';
import { gitRun } from './git-exec.js';
import { gitOperationWord, openGitOperation } from './git-operation.js';

/** Git stops few of these itself: a scoped commit only during a merge or a cherry-pick, a whole-index
 *  one only over unmerged paths. */
function refusal(commit: 'commit' | 'scoped commit', open: string): string {
  return `git ${commit} refused during an open ${gitOperationWord(open)}; finish or abort it first`;
}

function unmergedRefusal(paths: readonly string[]): string {
  const named = paths
    .slice(0, 3)
    .map((path) => JSON.stringify(path))
    .join(', ');
  const rest = paths.length > 3 ? ` and ${paths.length - 3} more` : '';
  const noun = paths.length === 1 ? 'path' : 'paths';
  return `git commit refused: ${paths.length} unmerged ${noun} (${named}${rest}); resolve them first`;
}

/** Why a commit of only some paths of `cwd` is refused, or null: git itself refuses a partial commit
 *  only during a merge or a cherry-pick. */
export async function scopedCommitRefusal(cwd: string): Promise<string | null> {
  const open = await openGitOperation(cwd);
  return open === null ? null : refusal('scoped commit', open);
}

/** Why a whole-index commit of `dir` is refused, or null: only a lone merge is concluded by one, and
 *  only with no path left unmerged. Ask before `add`, so a refused commit leaves the index as it was:
 *  `add -A` marks a conflicted path resolved, markers and all. */
export async function wholeIndexRefusal(dir: string, anchor?: string): Promise<string | null> {
  const open = await openGitOperation(dir, anchor);
  if (open !== null && open !== 'MERGE_HEAD') return refusal('commit', open);
  // Asked with nothing open too: a squash merge or a stash pop leaves conflicts and no state entry.
  const listed = await gitRun(dir, ['diff', '--name-only', '--diff-filter=U', '-z']);
  if (listed.code !== 0) {
    throw new ToolOutputError(`git unmerged paths read failed: ${listed.stderr || listed.stdout}`);
  }
  const unmerged = listed.stdout.split('\0').filter(Boolean);
  return unmerged.length === 0 ? null : unmergedRefusal(unmerged);
}

async function indexHolds(cwd: string, path: string): Promise<boolean> {
  const tracked = await gitRun(cwd, ['ls-files', '--cached', '-z', '--', path]);
  if (tracked.code !== 0) {
    throw new ToolOutputError(`git tracked paths read failed: ${tracked.stderr || tracked.stdout}`);
  }
  return tracked.stdout.length > 0;
}

async function hasStagedChange(cwd: string, path: string): Promise<boolean> {
  const staged = await gitRun(cwd, [
    'diff',
    '--cached',
    '--quiet',
    '--ignore-submodules=none',
    '--',
    path,
  ]);
  if (staged.code !== 0 && staged.code !== 1) {
    throw new ToolOutputError(`git staged read failed: ${staged.stderr || staged.stdout}`);
  }
  return staged.code === 1;
}

/** Stage the safe on-disk roots plus tracked deletions, and return the commit scope.
 *  Callers distinguish absent roots from rejected entries (such as symlinks). An absent
 *  root still in the index needs `add`; an already-staged whole-root deletion belongs
 *  only in the commit scope, since `add` rejects a path no longer on disk or in the index.
 *  Never pass a never-tracked missing root to either mutating command. */
export async function gitStageScopedPaths(
  cwd: string,
  present: readonly string[],
  absent: readonly string[],
  excludes: readonly string[] = FS_RECOVERY_EXCLUDES,
): Promise<string[]> {
  const stage = [...present];
  const scope: string[] = [];
  for (const path of absent) {
    if (await indexHolds(cwd, path)) {
      stage.push(path);
      scope.push(path);
    } else if (await hasStagedChange(cwd, path)) scope.push(path);
  }
  if (stage.length > 0) {
    // Before `add`, so a refused commit leaves the operation's index as it was.
    const refused = await scopedCommitRefusal(cwd);
    if (refused !== null) throw new Error(refused);
    const add = await gitRun(cwd, ['add', '--', ...stage, ...excludes]);
    if (add.code !== 0) throw new ToolOutputError(`git add failed: ${add.stderr || add.stdout}`);
  }
  // An empty folder is on disk but matches no commit pathspec.
  const kept: string[] = [];
  for (const path of present) {
    if ((await indexHolds(cwd, path)) || (await hasStagedChange(cwd, path))) kept.push(path);
  }
  return [...kept, ...scope];
}

// commit-tree stores the message verbatim. Match the whitespace cleanup of
// git commit -m while preserving lines that start with a comment character.
export async function cleanCommitMessage(cwd: string, message: string): Promise<string> {
  const cleaned = await gitRun(cwd, ['stripspace'], undefined, { input: Buffer.from(message) });
  if (cleaned.code !== 0)
    throw new ToolOutputError(
      `git stripspace failed: ${cleaned.stderr || cleaned.stdout || `exit ${cleaned.code}`}`,
    );
  return cleaned.stdout;
}

/** Commit the whole index, or only the supplied paths after the caller stages them.
 *  Scoped commits leave unrelated staged work alone and refuse an open merge, rebase,
 *  cherry-pick or revert. A whole-index commit refuses the last three and concludes a merge.
 *  A failed read is never an empty index, and a failed commit is never a no-op, regardless of
 *  git's display copy. */
export async function gitCommitStaged(
  cwd: string,
  message: string,
  env?: Record<string, string>,
  paths?: readonly string[],
): Promise<boolean> {
  if (paths?.length === 0) throw new Error('git scoped commit requires at least one path');
  const scope = paths ? ['--', ...paths] : [];
  const staged = await gitRun(cwd, [
    'diff',
    '--cached',
    '--quiet',
    '--ignore-submodules=none',
    ...scope,
  ]);
  if (staged.code !== 0 && staged.code !== 1) {
    throw new ToolOutputError(`git staged read failed: ${staged.stderr || staged.stdout}`);
  }
  const open = await openGitOperation(cwd);
  if (open !== null && (paths || open !== 'MERGE_HEAD'))
    throw new Error(refusal(paths ? 'scoped commit' : 'commit', open));
  // Git needs no staged change to conclude a merge.
  if (staged.code === 0 && open !== 'MERGE_HEAD') return false;
  const commit = await gitRun(
    cwd,
    ['commit', ...(paths ? ['--only'] : []), '-m', message, ...scope],
    env,
  );
  if (commit.code !== 0) {
    throw new ToolOutputError(`git commit failed: ${commit.stderr || commit.stdout}`);
  }
  return true;
}
