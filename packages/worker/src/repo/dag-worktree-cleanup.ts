import { and, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { lstatNoFollow, readdirNoFollow, readFileNoFollow, relUnder } from '@haive/shared/fs-safe';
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
type Issue = Pick<
  typeof schema.taskDagIssues.$inferSelect,
  'id' | 'issueKey' | 'branchName' | 'worktreePath'
>;

type Event = Pick<typeof schema.taskEvents.$inferSelect, 'eventType' | 'payload'>;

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

// Prune is repository-wide. After an interrupted removal a missing gitfile makes
// even a sibling's submodule object store prunable. Repair could write a gitfile
// into a replacement directory, so verify the surviving links without changing them.
async function pruneRisksSubmodules(root: string): Promise<boolean> {
  const admins = await readdirNoFollow(root, '.git/worktrees', {
    strict: true,
    strictNames: true,
    maxEntries: 4096,
  });
  for (const entry of admins ?? []) {
    const admin = `.git/worktrees/${entry.name}`;
    if (!(await lstatNoFollow(root, `${admin}/modules`, { strict: true }))) continue;
    const link = await readFileNoFollow(root, `${admin}/gitdir`, { strict: true, maxBytes: 4096 });
    if (!link || link.truncated) return true;
    const gitfile = link.data.toString('utf8').trimEnd();
    if (!gitfile.startsWith(`${root}/`) || !gitfile.endsWith('/.git')) return true;
    if ((await lstatNoFollow(root, relUnder(root, gitfile), { strict: true }))?.kind !== 'file')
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
    if (reason === 'completed') return;
    if (await pruneRisksSubmodules(root)) return kept('submodule_history');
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
      // Git would read the parent index. A flat remainder cannot contain an
      // embedded submodule, but prune could still delete its separate Git data.
      const entries = await readdirNoFollow(root, split.rel, { strict: true });
      if (
        !entries ||
        entries.some((entry) => entry.isDirectory()) ||
        (await pruneRisksSubmodules(root))
      )
        return kept('submodule_history');
    } else if (
      !(await isWorktreeRegistered(root, worktreePath)) ||
      !(await worktreesHoldingBranch(root, ref)).includes(worktreePath)
    )
      return kept('checkout_changed');
    if (reason === 'completed' && (await readUncommittedChanges(worktreePath, 0))?.count !== 0)
      return kept('dirty_or_unreadable');
    if (!missingGitfile) {
      if (await submoduleHistoryAtRisk(root, worktreePath)) return kept('submodule_history');
      ownsBranch ||= intent.payload?.createBranch === true;
    }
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
  const history = await db.query.taskEvents.findMany({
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
  for (const issue of issues) {
    const ids = { taskId, issueId: issue.id };
    const prior = history.filter(({ payload }) => payload?.branch === issue.branchName);
    // After removal a redelivery has no authority over a replacement with the same name.
    if (prior.some(({ payload }) => payload?.removed === true)) continue;
    const result = await withDagWorktree(issue.worktreePath ?? issue.id, () =>
      releaseIssue(db, taskId, reason, root, task.worktreeBranch, issue, prior),
    ).catch((err: unknown) => ({
      removed: false,
      branchDeleted: false,
      cause: 'cleanup_failed',
      ...safeErrorDetails(err),
    }));
    if (!result) continue;
    if (!result.removed || result.cause === 'branch_retained')
      logger.warn(
        { ...ids, worktreePath: issue.worktreePath, ...result },
        'DAG issue cleanup retained work',
      );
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
