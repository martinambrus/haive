import { and, eq, isNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { taskWriteTarget } from '@haive/shared';
import {
  KB_PATHSPECS,
  knowledgeRevertSummary,
  revertKnowledgeBase,
} from '../step-engine/steps/workflow/_kb-commit.js';
import type { ExternalKbSyncDetect } from '../step-engine/steps/workflow/01e-external-kb-sync.js';
import type { ResolvedTaskContext } from './run-list.js';

class SkipOvertaken extends Error {}

/** Check ownership in short transactions. A Retry or Stop must be able to
 * take the rows while Git is running, including between index and disk edits. */
export async function revertSkippedKnowledge(
  db: Database,
  ctx: Pick<ResolvedTaskContext, 'taskId' | 'userId' | 'orchestrationEpoch'>,
  row: Pick<typeof schema.taskSteps.$inferSelect, 'id' | 'rerunGeneration' | 'round'>,
): Promise<boolean> {
  const stepId = '01e-external-kb-sync';
  const inspect = (reverted?: string[]) =>
    db.transaction(async (tx) => {
      const [held] = await tx
        .select({ detected: schema.taskSteps.detectOutput })
        .from(schema.taskSteps)
        .where(
          and(
            eq(schema.taskSteps.id, row.id),
            eq(schema.taskSteps.taskId, ctx.taskId),
            eq(schema.taskSteps.stepId, stepId),
            eq(schema.taskSteps.round, row.round),
            eq(schema.taskSteps.status, 'skipped'),
            eq(schema.taskSteps.rerunGeneration, row.rerunGeneration),
          ),
        )
        .for('no key update');
      if (!held) throw new SkipOvertaken();
      const [task] = await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(
          and(
            taskWriteTarget(ctx.taskId, { epoch: ctx.orchestrationEpoch }),
            eq(schema.tasks.userId, ctx.userId),
            eq(schema.tasks.currentStepId, stepId),
            eq(schema.tasks.currentRound, row.round),
            isNull(schema.tasks.deadAt),
          ),
        )
        .for('share');
      if (!task) throw new SkipOvertaken();
      const d = held.detected as (ExternalKbSyncDetect & { kbSkipReverted?: boolean }) | null;
      if (!d || d.kbSkipReverted || (d.kbAfter === undefined && !d.kbBaseline?.openRun))
        return null;
      if (reverted) {
        await tx
          .update(schema.taskSteps)
          .set({
            detectOutput: { ...d, kbSkipReverted: true },
            summary: knowledgeRevertSummary(reverted),
            updatedAt: new Date(),
          })
          .where(eq(schema.taskSteps.id, row.id));
      }
      return d;
    });
  try {
    const d = await inspect();
    if (!d) return true;
    const reverted = await revertKnowledgeBase(
      d.worktreePath,
      KB_PATHSPECS,
      d.kbBaseline,
      d.kbAfter,
      d.kbSnapshotError,
      async () => {
        if (!(await inspect())) throw new SkipOvertaken();
      },
    );
    await inspect(reverted);
    return true;
  } catch (error) {
    if (error instanceof SkipOvertaken) return false;
    throw error;
  }
}
