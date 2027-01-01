import { and, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import { loadRepositoryRoot } from './task-worktree.js';
import { gitRun } from './git-exec.js';
import { isWorktreeRegistered, worktreesHoldingBranch } from './git-workspace.js';
import { readUncommittedChanges, worktreeGone } from './worktree-changes.js';
import { otherTasksAtPath } from './worktree-claims.js';
import { splitWorktreePath, WORKTREE_SUBDIR, worktreeDirName } from './worktree-paths.js';
import { deleteMergedBranch, removeWorktreeDir } from './worktree-remove.js';

type End = 'completed' | 'cancelled';
type Issue = Pick<
  typeof schema.taskDagIssues.$inferSelect,
  'id' | 'issueKey' | 'branchName' | 'worktreePath'
>;

async function sharedPath(db: Database, taskId: string, path: string): Promise<boolean> {
  const issues = await db.query.taskDagIssues.findMany({
    where: and(
      ne(schema.taskDagIssues.taskId, taskId),
      eq(schema.taskDagIssues.worktreePath, path),
    ),
    columns: { taskId: true },
  });
  const owners = await db.query.tasks.findMany({
    where: or(
      otherTasksAtPath(path, taskId),
      issues.length
        ? inArray(
            schema.tasks.id,
            issues.map((i) => i.taskId),
          )
        : undefined,
    ),
    columns: { id: true, status: true },
  });
  if (issues.some((issue) => !owners.some((owner) => owner.id === issue.taskId))) return true;
  // Failed tasks keep their resources for Retry. A cancelled task can still have a writer
  // until teardown confirms sandbox absence and records its finish.
  for (const owner of owners) {
    if (owner.status === 'completed') continue;
    if (
      owner.status !== 'cancelled' ||
      !(await db.query.taskEvents.findFirst({
        where: and(
          eq(schema.taskEvents.taskId, owner.id),
          eq(schema.taskEvents.eventType, 'task.cancel_finished'),
        ),
        columns: { id: true },
      }))
    )
      return true;
  }
  return false;
}

async function releaseIssue(
  db: Database,
  taskId: string,
  reason: End,
  root: string | null,
  integration: string | null,
  issue: Issue,
  reused: 'worktree' | 'branch' | null,
) {
  const { worktreePath, branchName: branch } = issue;
  const kept = (cause: string) => ({ removed: false, branchDeleted: false, cause });
  // A checkpoint can leave only the branch. Never infer a directory to delete from its name.
  if (!root || !integration || !branch || branch !== `${integration}--${issue.issueKey}`)
    return kept('unconfirmed_owner');
  const expectedPath = `${root}/${WORKTREE_SUBDIR}/${worktreeDirName(branch)}`;
  if (
    worktreePath &&
    (splitWorktreePath(worktreePath)?.anchor !== root || worktreePath !== expectedPath)
  )
    return kept('unexpected_path');
  const gone = !worktreePath || (await worktreeGone(worktreePath));
  // Normally the level removed its own directory. Step 12 owns the branch decision on completion.
  if (gone && reason === 'completed') return;
  if (reused === 'worktree') return kept('pre_existing_worktree');

  // A later task can adopt the path after cancellation commits but before teardown runs.
  if (await sharedPath(db, taskId, expectedPath)) return kept('shared');

  if (worktreePath && !gone) {
    if (
      !(await isWorktreeRegistered(root, worktreePath)) ||
      !(await worktreesHoldingBranch(root, `refs/heads/${branch}`)).includes(worktreePath)
    )
      return kept('checkout_changed');
    if (reason === 'completed' && (await readUncommittedChanges(worktreePath, 0))?.count !== 0)
      return kept('dirty_or_unreadable');
    const removal = await removeWorktreeDir(root, worktreePath);
    if (!removal.removed) return kept('removal_failed');
  }
  if (reused === 'branch')
    return { removed: true, branchDeleted: false, cause: 'pre_existing_branch' };
  if (reason === 'completed')
    return { removed: true, branchDeleted: false, cause: 'completion_policy' };

  const exists = await gitRun(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.code === 1) return { removed: true, branchDeleted: false, cause: 'already_absent' };
  const branchDeleted = exists.code === 0 && (await deleteMergedBranch(root, branch));
  return { removed: true, branchDeleted, cause: branchDeleted ? null : 'branch_retained' };
}

/** A cancel can interrupt a level before its checkpoint. On completion a nonzero Git exit
 * during level cleanup can leave a checkout behind even after the final checkpoint replay. */
export async function releaseDagWorktrees(db: Database, taskId: string, reason: End) {
  const issues = await db.query.taskDagIssues.findMany({
    where: and(
      eq(schema.taskDagIssues.taskId, taskId),
      or(isNotNull(schema.taskDagIssues.branchName), isNotNull(schema.taskDagIssues.worktreePath)),
    ),
    columns: { id: true, issueKey: true, branchName: true, worktreePath: true },
  });
  if (!issues.length) return;
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, worktreeBranch: true, status: true },
  });
  if (task?.status !== reason) return;
  const root = task.repositoryId ? await loadRepositoryRoot(db, task.repositoryId) : null;
  const history = await db.query.taskEvents.findMany({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      inArray(schema.taskEvents.eventType, [
        'dag_issue.worktree_reused',
        'dag_issue.worktree_cleanup',
      ]),
    ),
    columns: { payload: true },
  });
  for (const issue of issues) {
    const ids = { taskId, issueId: issue.id };
    const prior = history.filter(
      ({ payload }) => payload?.issueId === issue.id && payload.branch === issue.branchName,
    );
    // After removal a redelivery has no authority over a replacement with the same name.
    if (prior.some(({ payload }) => payload?.removed === true)) continue;
    const reused = prior.some(({ payload }) => payload?.reused === 'worktree')
      ? 'worktree'
      : prior.some(({ payload }) => payload?.reused === 'branch')
        ? 'branch'
        : null;
    const result = await releaseIssue(
      db,
      taskId,
      reason,
      root,
      task.worktreeBranch,
      issue,
      reused,
    ).catch((err: unknown) => ({
      removed: false,
      branchDeleted: false,
      cause: 'cleanup_failed',
      ...safeErrorDetails(err),
    }));
    if (!result) continue;
    if (!result.removed || result.cause === 'branch_retained')
      logger.warn({ ...ids, ...result }, 'DAG issue cleanup retained work');
    await db
      .insert(schema.taskEvents)
      .values({
        taskId,
        eventType: 'dag_issue.worktree_cleanup',
        payload: {
          reason,
          issueId: issue.id,
          issueKey: issue.issueKey,
          worktreePath: issue.worktreePath,
          branch: issue.branchName,
          ...result,
        },
      })
      .catch((err: unknown) => {
        logger.warn({ ...ids, ...safeErrorDetails(err) }, 'could not record DAG issue cleanup');
      });
  }
}
