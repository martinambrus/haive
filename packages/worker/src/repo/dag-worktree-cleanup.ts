import type { BigIntStats } from 'node:fs';
import { and, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import { withDagWorktree } from './dag-worktree-section.js';
import { loadRepositoryRoot } from './task-worktree.js';
import { gitRun } from './git-exec.js';
import {
  canFinishWorktreeRemoval,
  isWorktreeRegistered,
  worktreesHoldingBranch,
  pruneWorktreesBeforeAdd,
} from './git-workspace.js';
import { readUncommittedChanges } from './worktree-changes.js';
import { submoduleHistoryAtRisk } from './submodule-history.js';
import { otherTasksAtPath } from './worktree-claims.js';
import { splitWorktreePath, WORKTREE_SUBDIR, worktreeDirName } from './worktree-paths.js';
import { deleteMergedBranch, removeWorktreeDir } from './worktree-remove.js';

type End = 'completed' | 'cancelled';
type CleanupReason = End | 'level';
type Issue = Pick<
  typeof schema.taskDagIssues.$inferSelect,
  'id' | 'issueKey' | 'branchName' | 'worktreePath'
>;

type Event = Pick<typeof schema.taskEvents.$inferSelect, 'eventType' | 'payload'>;

/** An intent alone can survive a failed add. Only a successful add could have
 * dispatched a coder whose edits a retry should keep. */
export async function taskCreatedDagWorktree(
  db: Database,
  taskId: string,
  issue: Omit<Issue, 'id'>,
  stats: BigIntStats,
): Promise<boolean> {
  const prior = (await worktreeHistory(db, taskId)).filter(
    ({ payload }) => payload?.branch === issue.branchName,
  );
  // After removal a redelivery has no authority over a replacement with the same name.
  if (prior.some(({ payload }) => payload?.removed === true)) return false;
  const recorded = (type: string) =>
    prior.some(
      ({ eventType, payload }) =>
        eventType === type &&
        payload?.worktreePath === issue.worktreePath &&
        payload.issueKey === issue.issueKey &&
        payload.dev === String(stats.dev) &&
        payload.ino === String(stats.ino) &&
        payload.birthtimeNs === String(stats.birthtimeNs),
    );
  return recorded('dag_issue.worktree_create') && recorded('dag_issue.worktree_created');
}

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
  reason: CleanupReason,
  root: string | null,
  integration: string | null,
  issue: Issue,
  prior: Event[],
) {
  const { worktreePath, branchName: branch } = issue;
  const kept = (cause: string) => ({ removed: false, branchDeleted: false, cause });
  // A checkpoint can leave only the branch. Never infer a directory to delete from its name.
  if (!root || !integration || !branch || branch !== `${integration}--${issue.issueKey}`)
    return kept('unconfirmed_owner');
  const expectedPath = `${root}/${WORKTREE_SUBDIR}/${worktreeDirName(branch)}`;
  const split = worktreePath && splitWorktreePath(worktreePath);
  if (!split || split.anchor !== root || worktreePath !== expectedPath)
    return kept('unexpected_path');
  const intents = prior.filter(
    ({ eventType, payload }) =>
      eventType === 'dag_issue.worktree_create' &&
      payload?.worktreePath === expectedPath &&
      payload.issueKey === issue.issueKey,
  );
  // Older tasks could adopt a checkout without recording it. A published path alone
  // therefore grants no authority over either the directory or the branch.
  if (!intents.length) return kept('unconfirmed_owner');
  const created = prior.filter(
    ({ eventType, payload }) =>
      eventType === 'dag_issue.worktree_created' &&
      payload?.worktreePath === expectedPath &&
      payload.issueKey === issue.issueKey,
  );
  let ownsBranch = created.some(({ payload }) => payload?.createBranch === true);

  // A later task can adopt the path after cancellation commits but before teardown runs.
  if (await sharedPath(db, taskId, expectedPath)) return kept('shared');

  const dir = await lstatNoFollow(root, split.rel, { strict: true, bigint: true });
  if (!dir) {
    // A crash between the last rmdir and prune leaves the branch checked out in Git.
    if (reason !== 'cancelled') return;
    await pruneWorktreesBeforeAdd(root);
  } else {
    if (dir.kind !== 'directory') return kept('checkout_changed');
    const sameDirectory = ({ payload }: Event) =>
      payload?.dev === String(dir.stats.dev) &&
      payload.ino === String(dir.stats.ino) &&
      payload.birthtimeNs === String(dir.stats.birthtimeNs);
    const intent = intents.find(sameDirectory);
    if (!intent) return kept('checkout_changed');

    const ref = `refs/heads/${branch}`;
    const missingGitfile = !(await lstatNoFollow(root, `${split.rel}/.git`, { strict: true }));
    if (missingGitfile) {
      // Completion cannot verify cleanliness without the gitfile. Cancel may discard
      // edits, but only in the same directory and with no conflicting registration.
      if (
        reason !== 'cancelled' ||
        !created.some(sameDirectory) ||
        !(await canFinishWorktreeRemoval(root, worktreePath, ref))
      )
        return kept('checkout_changed');
    } else if (
      !(await isWorktreeRegistered(root, worktreePath)) ||
      !(await worktreesHoldingBranch(root, ref)).includes(worktreePath)
    )
      return kept('checkout_changed');
    // Before any removal, level cleanup included: a checkpoint preserves the parent commit only.
    if (!missingGitfile && (await submoduleHistoryAtRisk(root, worktreePath)))
      return kept('submodule_history');
    if (reason === 'level') {
      const { code } = await gitRun(root, ['worktree', 'remove', '--force', worktreePath]);
      if (code !== 0) return { ...kept('removal_failed'), name: 'GitError', code };
      // A terminal removal record would suppress Cancel's branch cleanup and any
      // later checkout the task creates when Retry reopens this issue.
      return;
    }
    if (reason === 'completed' && (await readUncommittedChanges(worktreePath, 0))?.count !== 0)
      return kept('dirty_or_unreadable');
    if (!missingGitfile) ownsBranch ||= intent.payload?.createBranch === true;
    const removal = await removeWorktreeDir(root, worktreePath, dir.stats);
    if (!removal.removed) return { ...kept('removal_failed'), ...removal.details };
  }
  if (!ownsBranch) return { removed: true, branchDeleted: false, cause: 'pre_existing_branch' };
  if (reason === 'completed')
    return { removed: true, branchDeleted: false, cause: 'completion_policy' };

  const exists = await gitRun(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.code === 1) return { removed: true, branchDeleted: false, cause: 'already_absent' };
  const branchDeleted = exists.code === 0 && (await deleteMergedBranch(root, branch));
  return { removed: true, branchDeleted, cause: branchDeleted ? null : 'branch_retained' };
}

function worktreeHistory(db: Database, taskId: string) {
  return db.query.taskEvents.findMany({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      inArray(schema.taskEvents.eventType, [
        'dag_issue.worktree_create',
        'dag_issue.worktree_created',
        'dag_issue.worktree_cleanup',
      ]),
    ),
    columns: { eventType: true, payload: true },
  });
}

/** A level only releases published checkouts in the settled batch. Branches stay
 * available for the integration merge, Retry and task-end cleanup. */
export async function cleanupLevelWorktrees(
  db: Database,
  taskId: string,
  root: string,
  integration: string,
  issues: Issue[],
) {
  const checkouts = issues.filter((issue) => issue.worktreePath);
  if (!checkouts.length) return;
  const history = await worktreeHistory(db, taskId);
  await releaseIssues(db, taskId, 'level', root, integration, checkouts, history);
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
  const history = await worktreeHistory(db, taskId);
  // The intent survives both an interrupted add and a re-plan that cascades the old rows.
  for (const { eventType, payload } of history) {
    if (eventType !== 'dag_issue.worktree_create' || !payload) continue;
    const { issueId, issueKey, worktreePath, branch } = payload;
    if (
      typeof issueId !== 'string' ||
      typeof issueKey !== 'string' ||
      typeof worktreePath !== 'string' ||
      typeof branch !== 'string'
    )
      continue;
    const existing = issues.find((i) => i.branchName === branch);
    if (existing) existing.worktreePath ??= worktreePath;
    else issues.push({ id: issueId, issueKey, worktreePath, branchName: branch });
  }
  if (!issues.length) return;
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, worktreeBranch: true, status: true },
  });
  if (task?.status !== reason) return;
  const root = task.repositoryId ? await loadRepositoryRoot(db, task.repositoryId) : null;
  await releaseIssues(db, taskId, reason, root, task.worktreeBranch, issues, history);
}

async function releaseIssues(
  db: Database,
  taskId: string,
  reason: CleanupReason,
  root: string | null,
  integration: string | null,
  issues: Issue[],
  history: Event[],
) {
  for (const issue of issues) {
    const ids = { taskId, issueId: issue.id };
    const prior = history.filter(({ payload }) => payload?.branch === issue.branchName);
    // After removal a redelivery has no authority over a replacement with the same name.
    if (prior.some(({ payload }) => payload?.removed === true)) continue;
    const result = await withDagWorktree(issue.worktreePath ?? issue.id, () =>
      releaseIssue(db, taskId, reason, root, integration, issue, prior),
    ).catch((err: unknown) => ({
      removed: false,
      branchDeleted: false,
      cause: 'cleanup_failed',
      ...safeErrorDetails(err),
    }));
    if (!result) continue;
    // The final checkpoint replays every level. Report a missing ownership record
    // once per issue and path, but record every failed removal attempt.
    if (
      reason === 'level' &&
      result.cause === 'unconfirmed_owner' &&
      prior.some(
        ({ payload }) =>
          payload?.reason === reason &&
          payload.cause === result.cause &&
          payload.issueId === issue.id &&
          payload.worktreePath === issue.worktreePath,
      )
    )
      continue;
    if (!result.removed || result.cause === 'branch_retained')
      logger.warn(
        { ...ids, worktreePath: issue.worktreePath, ...result },
        'DAG issue cleanup retained work',
      );
    try {
      await db.insert(schema.taskEvents).values({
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
      });
    } catch (err) {
      logger.warn({ ...ids, ...safeErrorDetails(err) }, 'could not record DAG issue cleanup');
    }
  }
}
