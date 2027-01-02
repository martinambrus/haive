import { ToolOutputError } from '../tool-output-error.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { HAIVE_DATA_FILES } from '@haive/shared';
import { PROJECT_STATE_DIR } from '@haive/shared/project-state';
import { removeNoFollow } from '@haive/shared/fs-safe';
import { parsePorcelainZ } from '../step-engine/steps/workflow/_commit-diff.js';
import { visiblePreviewPaths } from './git-index-flags.js';
import { FS_RECOVERY_EXCLUDES } from './git-stage.js';
import { GIT_MAX_BUFFER, gitRun, type GitRunResult } from './git-exec.js';
import { cleanCommitMessage } from './git-commit.js';
import { gitOperationWord, openGitOperation } from './git-operation.js';

export { GitPreviewHiddenEntriesError } from './git-index-flags.js';

/** Run-app edits never own the project record, plan, or internal writer files. */
export const RUN_APP_PATHSPECS = [
  '.',
  ':(top,exclude,glob).haive/**',
  ...[PROJECT_STATE_DIR, HAIVE_DATA_FILES.plan, HAIVE_DATA_FILES.planMarkdown].map(
    (rel) => `:(top,exclude)${rel}`,
  ),
  ...FS_RECOVERY_EXCLUDES,
];

export class GitPreviewUnbornHeadError extends Error {
  constructor() {
    super('The checked-out branch has no commit yet.');
  }
}

export interface GitPreview {
  head: string;
  ref: string;
  tree: string;
  /** Literal paths, including both sides of a rename. */
  paths: string[];
}

function headReadError(tip: GitRunResult): ToolOutputError {
  // ToolOutputError keeps git's own line in the owner's diagnosis and out of the logs.
  return new ToolOutputError(
    `git preview failed: cannot read HEAD (rev-parse code ${tip.code}): ${tip.stderr || tip.stdout}`,
  );
}

/** Snapshot exactly what an add would commit, without changing the user's index.
 *  A supplied path set ignores later unrelated files. The tree pins bytes and modes,
 *  including binary and oversized files whose preview contains metadata only.
 *  A supplied base rechecks that same scope after its commit or a projection put-back. */
export async function gitPreview(
  cwd: string,
  paths?: readonly string[],
  baseHead?: string,
): Promise<GitPreview> {
  const name = `run-app-preview-${randomUUID()}`;
  const env = { GIT_INDEX_FILE: path.join(os.tmpdir(), name) };
  const run = async (args: string[], scratch = false, input?: Buffer) => {
    const result = await gitRun(
      cwd,
      ['-c', 'core.splitIndex=false', ...args],
      scratch ? env : undefined,
      { maxBuffer: GIT_MAX_BUFFER, input },
    );
    if (result.code !== 0)
      throw new ToolOutputError(`git preview failed: ${result.stderr || result.stdout}`);
    return result.stdout.trim();
  };
  try {
    const tip = await gitRun(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (tip.code !== 0 && tip.code !== 1) throw headReadError(tip);
    const symbolic = await gitRun(cwd, ['symbolic-ref', '-q', 'HEAD']);
    if (symbolic.code !== 0 && symbolic.code !== 1)
      throw new Error('The checkout branch could not be read for the commit preview.');
    const ref = symbolic.code === 0 ? symbolic.stdout.trim() : 'HEAD';
    if (tip.code === 1) {
      // An unresolved HEAD alone does not prove that the branch has no commits.
      if (ref.startsWith('refs/heads/')) {
        const branch = await gitRun(cwd, ['show-ref', '--verify', '--quiet', ref]);
        if (branch.code === 1) throw new GitPreviewUnbornHeadError();
        if (branch.code !== 0)
          throw new ToolOutputError(
            `git preview failed: cannot verify the HEAD branch (show-ref code ${branch.code}): ${branch.stderr || branch.stdout}`,
          );
      }
      throw headReadError(tip);
    }
    const head = tip.stdout.trim();
    const base = baseHead ?? head;
    await run(['read-tree', base], true);
    let selected = paths;
    if (!selected) {
      const status = await gitRun(
        cwd,
        ['--no-optional-locks', 'status', '--porcelain', '-z', '-uall', '--', ...RUN_APP_PATHSPECS],
        undefined,
        { maxBuffer: GIT_MAX_BUFFER },
      );
      if (status.code !== 0)
        throw new ToolOutputError(`git preview status failed: ${status.stderr || status.stdout}`);
      selected = [
        ...new Set(
          parsePorcelainZ(status.stdout).flatMap((entry) =>
            entry.oldPath ? [entry.path, entry.oldPath] : [entry.path],
          ),
        ),
      ];
    }
    const scope = selected.map((p) => `:(top,literal)${p}`);
    if (scope.length) {
      // Keep HEAD outside the scope, but start selected paths from the real index.
      // In particular, a staged removal must not make an ignored file tracked again.
      const listing = await run(['ls-files', '-s', '-z', '--', ...scope]);
      await run(
        ['update-index', '--force-remove', '-z', '--stdin'],
        true,
        Buffer.from(`${selected.join('\0')}\0`),
      );
      await run(['update-index', '--add', '-z', '--index-info'], true, Buffer.from(listing));
      const tagged = await run([
        'ls-files',
        '-v',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        ...scope,
      ]);
      // Missing staged deletions and ignored, no-longer-tracked files are not listed.
      const add = (await visiblePreviewPaths(cwd, tagged)).map((name) => `:(top,literal)${name}`);
      if (add.length) await run(['add', '-A', '--', ...add], true);
    }
    const tree = await run(['write-tree'], true);
    // No rename pairing: both the added destination and deleted source belong to the scope.
    const listed = await gitRun(
      cwd,
      ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', base, tree],
      undefined,
      { maxBuffer: GIT_MAX_BUFFER },
    );
    if (listed.code !== 0)
      throw new ToolOutputError(`git preview paths failed: ${listed.stderr || listed.stdout}`);
    return { head, ref, tree, paths: listed.stdout.split('\0').filter(Boolean) };
  } finally {
    await removeNoFollow(os.tmpdir(), name).catch(() => false);
    await removeNoFollow(os.tmpdir(), `${name}.lock`).catch(() => false);
  }
}

/** A landed preview has exactly its reviewed parent and tree, independent of its message. */
export async function gitPreviewWasCommitted(
  cwd: string,
  preview: GitPreview,
  commit: string,
): Promise<boolean> {
  if (!preview.paths.length) return false;
  const read = await gitRun(cwd, ['show', '-s', '--format=%P%n%T', commit]);
  if (read.code !== 0)
    throw new ToolOutputError(`git preview commit read failed: ${read.stderr || read.stdout}`);
  const [parents, tree] = read.stdout.trim().split('\n');
  return parents === preview.head && tree === preview.tree;
}

const BRANCH_CHANGED =
  'The branch changed since the commit preview. Reopen it and review the current edits before committing.';

export async function gitPreviewBranchMatches(
  cwd: string,
  preview: GitPreview,
  committed: boolean,
): Promise<boolean> {
  const symbolic = await gitRun(cwd, ['symbolic-ref', '-q', 'HEAD']);
  if (symbolic.code === 0) return symbolic.stdout.trim() === preview.ref;
  // A detached preview (ref 'HEAD') stays valid while HEAD is still detached; the ref CAS
  // on HEAD then catches a detached move to another commit.
  if (symbolic.code === 1) return preview.ref === 'HEAD';
  const landed = committed ? `The reviewed commit landed on ${preview.ref}, but ` : '';
  throw new Error(`${landed}the checkout branch could not be read for the commit preview.`);
}

/** Every checkout write must still belong to the preview's named branch, including on Retry. */
export async function assertGitPreviewBranch(
  cwd: string,
  preview: GitPreview,
  committed = false,
): Promise<void> {
  if (await gitPreviewBranchMatches(cwd, preview, committed)) return;
  throw new Error(
    committed
      ? `The reviewed commit landed on ${preview.ref}, but the checked-out branch changed. Further index updates, projection put-back and push are stopped; return to that branch before retrying.`
      : BRANCH_CHANGED,
  );
}

// Commit the pinned tree and compare-and-swap its reviewed parent, so a terminal write stays
// uncommitted and a concurrent commit cannot be overwritten. Only the reviewed index paths move.
export async function commitGitPreview(
  cwd: string,
  preview: GitPreview,
  message: string,
  identity: Record<string, string>,
  beforeMove?: (commit: string) => Promise<void>,
): Promise<boolean> {
  if (!preview.paths.length) return false;
  // `commit-tree` and `update-ref` run no git check of their own, so an operation is refused here.
  const open = await openGitOperation(cwd);
  if (open !== null)
    throw new Error(
      `Finish or abort the open ${gitOperationWord(open)} before committing session edits.`,
    );
  const cleaned = await cleanCommitMessage(cwd, message);
  const made = await gitRun(
    cwd,
    ['commit-tree', preview.tree, '-p', preview.head, '-m', cleaned],
    identity,
  );
  if (made.code !== 0)
    throw new ToolOutputError(`git preview commit failed: ${made.stderr || made.stdout}`);
  const commit = made.stdout.trim();
  // A worker can die as soon as the ref moves, before it can record the result.
  await beforeMove?.(commit);
  // Git has no atomic HEAD + named-ref CAS. The parent CAS protects the previewed branch;
  // the second HEAD check below stops an intervening switch from resetting the new index.
  await assertGitPreviewBranch(cwd, preview);
  const subject = cleaned.split('\n', 1)[0]!;
  const moved = await gitRun(cwd, [
    'update-ref',
    '-m',
    `commit: ${subject}`,
    preview.ref,
    commit,
    preview.head,
  ]);
  if (moved.code !== 0) {
    // Verify a lost compare-and-swap through the ref, not git's translated error text.
    // A killed run or a lock/permission failure alone says nothing about the branch.
    if (moved.code > 0) {
      const actual = await gitRun(cwd, ['rev-parse', '--verify', preview.ref]);
      if (actual.code === 0 && actual.stdout.trim() !== preview.head) {
        throw new Error(BRANCH_CHANGED);
      }
    }
    throw new ToolOutputError(
      `git update-ref failed: ${moved.stderr || moved.stdout || `exit ${moved.code}`}`,
    );
  }
  await refreshGitPreviewIndex(cwd, preview, commit);
  return true;
}

/** Retry can find the commit even when the original index reset failed. */
export async function refreshGitPreviewIndex(
  cwd: string,
  preview: GitPreview,
  expectedTip: string,
): Promise<void> {
  // An empty path list would select the whole-index form of reset.
  if (!preview.paths.length) return;
  // Only entries still at the parent can be stale. Comparing against disk would lose
  // a staged removal, a partially staged edit or an unresolved conflict on Retry.
  // A pathspec for d/x misses a newly staged file d. Start at the top-level names so
  // the comparison sees every ancestor, even when the parent had no entry there.
  const roots = new Set(preview.paths.map((p) => p.split('/', 1)[0]!));
  const changed = await gitRun(
    cwd,
    [
      'diff-index',
      '--cached',
      '--name-only',
      '--no-renames',
      '--ignore-submodules=none',
      '-z',
      preview.head,
      '--',
      ...Array.from(roots, (p) => `:(top,literal)${p}`),
    ],
    undefined,
    { maxBuffer: GIT_MAX_BUFFER },
  );
  const failure = 'The reviewed commit landed, but its index could not be refreshed';
  if (changed.code !== 0)
    throw new ToolOutputError(`${failure}: ${changed.stderr || changed.stdout}`);
  // Even a literal reset path can select a directory after a file/directory swap.
  const entries = new Set(changed.stdout.split('\0').filter(Boolean));
  const moved = new Set<string>();
  for (const entry of entries) {
    for (let p = entry; p && p !== '.'; p = path.posix.dirname(p)) moved.add(p);
  }
  // Resetting a path below a changed entry would make git drop that entry to make room, as
  // when the commit turned file `d` into `d/x` and the person then staged their own `d`.
  // Only an exact entry blocks its children. A staged sibling also puts the directory
  // in moved, but does not occupy that directory's name in the index.
  const belowChanged = (p: string) => {
    for (let a = path.posix.dirname(p); a && a !== '.'; a = path.posix.dirname(a))
      if (entries.has(a)) return true;
    return false;
  };
  const pending = preview.paths.filter((p) => !moved.has(p) && !belowChanged(p));
  if (pending.length) {
    const open = await openGitOperation(cwd);
    if (open !== null)
      throw new Error(
        `The reviewed commit landed. Finish or abort the open ${gitOperationWord(open)} before refreshing its index.`,
      );
  }
  // A branch can advance while we check the operation state and the index.
  const tip = await gitRun(cwd, ['rev-parse', '--verify', 'HEAD']);
  await assertGitPreviewBranch(cwd, preview, true);
  if (tip.code !== 0) throw new ToolOutputError(`${failure}: ${tip.stderr || tip.stdout}`);
  if (tip.stdout.trim() !== expectedTip) throw new Error(`${failure} because HEAD changed.`);
  if (!pending.length) return;
  const restore = await gitRun(cwd, [
    'reset',
    '--quiet',
    preview.tree,
    '--',
    ...pending.map((p) => `:(top,literal)${p}`),
  ]);
  if (restore.code !== 0)
    throw new ToolOutputError(`${failure}: ${restore.stderr || restore.stdout}`);
}
