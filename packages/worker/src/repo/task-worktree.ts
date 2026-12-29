import { basename, join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { decideTaskWorktree, type TaskWorktreeDecision } from '@haive/shared';
import { isBranchName } from '@haive/shared/git-args';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { WORKTREE_SUBDIR, worktreeDirName } from './worktree-paths.js';

export class WorktreeRemovedError extends Error {
  constructor(readonly branch: string) {
    super(
      `The worktree for branch "${branch}" was removed, so this task has no workspace to open.`,
    );
    this.name = 'WorktreeRemovedError';
  }
}

export class WorktreeNotDirectoryError extends Error {
  constructor(readonly branch: string) {
    super(`The worktree path for branch "${branch}" is not a directory, so it cannot be opened.`);
    this.name = 'WorktreeNotDirectoryError';
  }
}

export interface TaskWorktreePointer {
  taskId: string;
  columnBranch: string | null | undefined;
  columnPath: string | null | undefined;
}

/** The pure decision, fed with 01's LATEST round. No directory check. */
export async function loadTaskWorktreeDecision(
  db: Pick<Database, 'query'>,
  pointer: TaskWorktreePointer,
): Promise<TaskWorktreeDecision> {
  const latest = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, pointer.taskId),
      eq(schema.taskSteps.stepId, '01-worktree-setup'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { status: true, output: true },
  });
  return decideTaskWorktree({
    columnBranch: pointer.columnBranch,
    columnPath: pointer.columnPath,
    latestStatus: latest?.status,
    output: latest?.output,
  });
}

/** A base branch name and the commit 01-worktree-setup recorded for it. */
export interface ForkBase {
  branch: string;
  commit: string;
}

/** The base a 01-worktree-setup output names: with its recorded commit, or the branch name alone
 *  when it has none. Null without a branch name. */
export function forkBaseOf(output: unknown): string | ForkBase | null {
  const made = output as { baseBranch?: unknown; baseCommit?: unknown } | null | undefined;
  const branch = made?.baseBranch;
  if (typeof branch !== 'string' || !branch) return null;
  const commit = made?.baseCommit;
  return typeof commit === 'string' ? { branch, commit } : branch;
}

/** The base of a task's worktree, as 01-worktree-setup's LATEST round recorded it, or null: no
 *  such round, a skipped one (the task works at the repository root, which has no fork point), or
 *  an output without a name git accepts as a branch. Never guessed from the repository's current
 *  branch, since a wrong base picks a wrong fork point and so a wrong reviewer persona. */
export async function loadTaskForkBase(
  db: Database,
  taskId: string,
): Promise<string | ForkBase | null> {
  const latest = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, taskId),
      eq(schema.taskSteps.stepId, '01-worktree-setup'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { status: true, output: true },
  });
  if (!latest || latest.status === 'skipped') return null;
  const base = forkBaseOf(latest.output);
  if (base === null) return null;
  return isBranchName(typeof base === 'string' ? base : base.branch) ? base : null;
}

/** The branch name of `loadTaskForkBase`. */
export async function loadTaskBaseBranch(db: Database, taskId: string): Promise<string | null> {
  const base = await loadTaskForkBase(db, taskId);
  return base === null || typeof base === 'string' ? base : base.branch;
}

/** The worker path of a repository's root: where 01-worktree-setup puts its worktrees. Null when
 *  the row is gone or names no path. */
export async function loadRepositoryRoot(
  db: Pick<Database, 'query'>,
  repositoryId: string,
): Promise<string | null> {
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { storagePath: true, localPath: true },
  });
  return repo?.storagePath ?? repo?.localPath ?? null;
}

/** The worktree a task works in NOW: `root`, or a worktree whose directory is still on disk.
 *  A recorded worktree that is gone throws rather than answering the repository root, which
 *  would put a read-write agent on the main checkout. `repoRoot` is the worker path of the
 *  repository root, the only anchor the existence walk may follow; null skips the walk. */
export async function resolveTaskWorktree(
  db: Database,
  pointer: TaskWorktreePointer,
  repoRoot: string | null,
): Promise<{ kind: 'root' } | { kind: 'worktree'; branch: string }> {
  const decision = await loadTaskWorktreeDecision(db, pointer);
  if (decision.kind === 'root') return decision;
  const branch = decision.branch ?? basename(decision.path ?? '');
  if (repoRoot === null) return { kind: 'worktree', branch };
  const entry = await lstatNoFollow(repoRoot, `${WORKTREE_SUBDIR}/${worktreeDirName(branch)}`);
  if (entry === null) throw new WorktreeRemovedError(branch);
  if (entry.kind !== 'directory') throw new WorktreeNotDirectoryError(branch);
  return { kind: 'worktree', branch };
}

/** The decided worktree's absolute worker path, or null for the repository root. */
export function decidedWorktreePath(
  decision: TaskWorktreeDecision,
  repoRoot: string,
): string | null {
  if (decision.kind === 'root') return null;
  return decision.path ?? join(repoRoot, WORKTREE_SUBDIR, worktreeDirName(decision.branch ?? ''));
}
