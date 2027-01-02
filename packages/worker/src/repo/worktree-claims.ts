import { and, eq, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { worktreeDirName } from './worktree-paths.js';

/** Statuses whose worktree has been torn down, so the branch/directory is free again.
 *  `failed` is deliberately NOT here: a failed task keeps its worktree and branch on disk
 *  for recovery (its terminal tab stays usable, and a Retry lands back on that ref), so it
 *  still claims them. Same pair runtime-runner-reaper treats as "this task's resources are
 *  gone" — completion is 12-worktree-cleanup's job, cancel is removeTaskWorktree's. */
const RELEASED_STATUSES = ['completed', 'cancelled'] as const;

export interface WorktreeClaimant {
  id: string;
  title: string;
  status: string;
}

export interface BranchClaimant extends WorktreeClaimant {
  worktreeBranch: string | null;
}

/** The other task, if any, that already claims `branchName` in this repository.
 *
 *  Two tasks must never share a branch: `worktreeDirName` maps a branch to exactly ONE
 *  directory under `.haive/worktrees/`, so the second task does not get its own tree — it
 *  adopts the first task's, silently, because 01-worktree-setup's `isRegistered` path logs
 *  "reusing existing worktree" and continues. Both `tasks.worktree_path` rows then point at
 *  one directory, and whichever task tears down first destroys the other's work.
 *
 *  A task also claims when its branch maps to the same
 *  directory (`feature/x` and `feature-x` both live in `.haive/worktrees/feature-x`).
 *
 *  Excludes the caller so a Retry / step reset of the SAME task re-enters its own worktree. */
export async function findBranchClaimant(
  db: Database,
  params: { repositoryId: string; branchName: string; taskId: string },
): Promise<BranchClaimant | null> {
  // Read the latest round before deciding whether it claims: a skipped/reset round
  // must not revive an older branch. The structural column always takes precedence.
  const legacyBranch = sql`(
    select case when latest.status <> 'skipped' then latest.output ->> 'branchName' end
    from task_steps as latest
    where latest.task_id = ${schema.tasks.id} and latest.step_id = '01-worktree-setup'
    order by latest.round desc limit 1
  )`;
  const row = await db.query.tasks.findFirst({
    where: and(
      eq(schema.tasks.repositoryId, params.repositoryId),
      or(
        eq(schema.tasks.worktreeBranch, params.branchName),
        sql`replace(${schema.tasks.worktreeBranch}, '/', '-') = ${worktreeDirName(params.branchName)}`,
        and(
          or(isNull(schema.tasks.worktreeBranch), eq(schema.tasks.worktreeBranch, '')),
          or(
            sql`${legacyBranch} = ${params.branchName}`,
            sql`replace(${legacyBranch}, '/', '-') = ${worktreeDirName(params.branchName)}`,
          ),
        ),
      ),
      ne(schema.tasks.id, params.taskId),
      notInArray(schema.tasks.status, [...RELEASED_STATUSES]),
    ),
    columns: { id: true, title: true, status: true },
    extras: {
      worktreeBranch: sql<
        string | null
      >`coalesce(nullif(${schema.tasks.worktreeBranch}, ''), ${legacyBranch})`.as(
        'worktree_branch',
      ),
    },
  });
  return row ?? null;
}

/** Ended tasks release their branch but can still have a backup at this path. */
export function otherTasksAtPath(worktreePath: string, taskId: string) {
  // Legacy tasks recorded the path only in setup. Test the latest row in the SELECT
  // because filtering out a skipped or moved round would revive an older claim.
  const legacy = sql<boolean>`(
    select latest.status <> 'skipped' and latest.output ->> 'worktreePath' = ${worktreePath}
    from task_steps as latest
    where latest.task_id = ${schema.tasks.id} and latest.step_id = '01-worktree-setup'
    order by latest.round desc limit 1
  )`;
  const path = schema.tasks.worktreePath;
  return and(
    ne(schema.tasks.id, taskId),
    or(eq(path, worktreePath), and(or(isNull(path), eq(path, '')), legacy)),
  );
}

/** Any other task, in ANY status, that records `worktreePath`, or a live task claiming the branch.
 *
 *  A Discard on an ended task removes its kept worktree long after the task ended. A cancelled task
 *  no longer claims its branch, so a later task can adopt the same directory and end with `keep`;
 *  `findWorktreePathClaimant` skips ended rows, so it would not see that task. Fail towards keeping
 *  the directory. */
export async function findDeferredCleanupSharer(
  db: Database,
  params: {
    worktreePath: string;
    taskId: string;
    repositoryId?: string | null;
    branchName?: string | null;
  },
): Promise<WorktreeClaimant | null> {
  const row = await db.query.tasks.findFirst({
    where: otherTasksAtPath(params.worktreePath, params.taskId),
    columns: { id: true, title: true, status: true, worktreePath: true },
  });
  if (row) return { id: row.id, title: row.title, status: row.status };
  if (!params.repositoryId || !params.branchName) return null;
  return findBranchClaimant(db, {
    repositoryId: params.repositoryId,
    branchName: params.branchName,
    taskId: params.taskId,
  });
}

/** The other task, if any, still pointing at `worktreePath`.
 *
 *  Guards cancellation, step 12 cleanup and PR finalization against
 *  deleting a directory a live task is working in. Only reachable for tasks that collided
 *  BEFORE findBranchClaimant existed — but those rows are on disk now, and the removal is
 *  not undoable. Path rather than branch, because the path is what gets rm'd. */
export async function findWorktreePathClaimant(
  db: Pick<Database, 'query'>,
  params: { worktreePath: string; taskId: string },
): Promise<WorktreeClaimant | null> {
  const row = await db.query.tasks.findFirst({
    where: and(
      otherTasksAtPath(params.worktreePath, params.taskId),
      notInArray(schema.tasks.status, [...RELEASED_STATUSES]),
    ),
    columns: { id: true, title: true, status: true },
  });
  return row ?? null;
}
