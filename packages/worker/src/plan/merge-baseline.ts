import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { Database, DbTx } from '@haive/database';
import {
  captureFixBaseline,
  fixerIndexHeldNote,
  recordFixerLeftovers,
  relocateFixerChanges,
  revParse,
  type FixBaseline,
  type FixerLeftovers,
  type FixBaselineUnavailable,
} from '../step-engine/git-merge.js';
import { taskSecretMaskPolicy } from '../queues/cli-exec/secret-mask.js';

/** Kept beside the transcript, and for its reason: a Retry and the revise loop reset the step row,
 *  and the same conversation can resume its open merge after a failure. */
export const PLAN_MERGE_BASELINE_EVENT = 'plan_merge.fix_baseline';

export interface RecordedFixBaseline {
  baseline: FixBaseline | FixBaselineUnavailable;
  taskId: string;
  taskStepId: string | null;
  /** The task that recorded the baseline, when another has taken its merge over. */
  ownerTaskId?: string;
}

async function openMergeIds(dir: string): Promise<{ head: string; mergeHead: string } | null> {
  const [head, mergeHead] = await Promise.all([revParse(dir, 'HEAD'), revParse(dir, 'MERGE_HEAD')]);
  return head !== null && mergeHead !== null ? { head, mergeHead } : null;
}

/** The newest tree recorded for the repository, while the merge it was taken of is still open. */
async function recordedFixBaseline(
  db: Database | DbTx,
  repositoryId: string,
  worktreePath: string,
): Promise<RecordedFixBaseline | null> {
  const open = await openMergeIds(worktreePath);
  if (!open) return null;
  const [row] = await db
    .select({
      taskId: schema.taskEvents.taskId,
      taskStepId: schema.taskEvents.taskStepId,
      payload: schema.taskEvents.payload,
    })
    .from(schema.taskEvents)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskEvents.taskId))
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.taskEvents.eventType, PLAN_MERGE_BASELINE_EVENT),
      ),
    )
    .orderBy(desc(schema.taskEvents.createdAt))
    .limit(1);
  const recorded = row?.payload as
    | { baseline?: FixBaseline | FixBaselineUnavailable; head?: string; mergeHead?: string }
    | undefined;
  if (!row || !recorded?.baseline) return null;
  if (recorded.head !== open.head || recorded.mergeHead !== open.mergeHead) return null;
  return { baseline: recorded.baseline, taskId: row.taskId, taskStepId: row.taskStepId };
}

/** One tree per open merge, so a fixer that failed or was stopped is compared with it too. A merge
 *  this pass opened is a new tree, even where a merge of the same two commits was recorded. */
export async function planMergeFixBaseline(
  db: Database | DbTx,
  at: { repositoryId: string; taskId: string; taskStepId: string; worktreePath: string },
  opened: boolean,
  reviewPaths: string[] = [],
): Promise<{
  baseline: FixBaseline | FixBaselineUnavailable | null;
  reused: boolean;
  ownerTaskId?: string;
}> {
  if (!opened) {
    const recorded = await recordedFixBaseline(db, at.repositoryId, at.worktreePath);
    if (recorded)
      return { baseline: recorded.baseline, reused: true, ownerTaskId: recorded.taskId };
  }
  const baseline = await captureFixBaseline(at.worktreePath, () =>
    taskSecretMaskPolicy(db, at.taskId),
  );
  // A formerly conflicted file under review has no unmerged index entries this time.
  if (baseline && 'resolving' in baseline) baseline.resolving.push(...reviewPaths);
  const open = await openMergeIds(at.worktreePath);
  // One git could not record is kept too: a later capture would absorb what a fixer changed.
  if (baseline && open) {
    await db.insert(schema.taskEvents).values({
      taskId: at.taskId,
      taskStepId: at.taskStepId,
      eventType: PLAN_MERGE_BASELINE_EVENT,
      payload: { baseline, ...open },
    });
  }
  return { baseline, reused: false };
}

/** Move aside what fixers left in the merge `recorded` was taken of, reported on its task. */
export async function moveAsideFixerLeftovers(
  db: Database | DbTx,
  worktreePath: string,
  recorded: RecordedFixBaseline,
  branch: string,
  afterCommit?: (markReported: () => Promise<void>) => void,
): Promise<FixerLeftovers | null> {
  const leftovers = await relocateFixerChanges(
    worktreePath,
    recorded.baseline,
    {
      taskId: recorded.taskId,
      runId: randomUUID(),
      ...(recorded.ownerTaskId ? { ownerTaskId: recorded.ownerTaskId } : {}),
    },
    () => taskSecretMaskPolicy(db, recorded.taskId),
  );
  if (leftovers) {
    await recordFixerLeftovers(
      db,
      recorded.taskId,
      recorded.taskStepId,
      branch,
      leftovers,
      afterCommit,
    );
  }
  if (leftovers?.indexHeld) throw new Error(fixerIndexHeldNote(leftovers.indexHeld));
  return leftovers;
}

/** What fixers left in a merge a conversation left open, moved aside before it is discarded. */
export async function moveAsideRecordedLeftovers(
  db: Database | DbTx,
  repositoryId: string,
  worktreePath: string,
  branch: string,
  afterCommit?: (markReported: () => Promise<void>) => void,
): Promise<void> {
  const recorded = await recordedFixBaseline(db, repositoryId, worktreePath);
  if (recorded) await moveAsideFixerLeftovers(db, worktreePath, recorded, branch, afterCommit);
}
