import { and, eq, isNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { taskWriteTarget } from '@haive/shared';
import { KB_PATHSPECS, revertKnowledgeBase } from '../step-engine/steps/workflow/_kb-commit.js';
import type { ExternalKbSyncDetect } from '../step-engine/steps/workflow/01e-external-kb-sync.js';
import type { ResolvedTaskContext } from './run-list.js';

/** The API parks Skip on a terminal row. Hold the step and then the task while
 * reverting so Retry cannot start a new proposal halfway through. A duplicate
 * delivery must not remove edits made after the first cleanup. */
export async function revertSkippedKnowledge(
  db: Database,
  ctx: Pick<ResolvedTaskContext, 'taskId' | 'userId' | 'orchestrationEpoch'>,
  row: Pick<typeof schema.taskSteps.$inferSelect, 'id' | 'rerunGeneration' | 'round'>,
): Promise<boolean> {
  const stepId = '01e-external-kb-sync';
  return db.transaction(async (tx) => {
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
    if (!held) return false;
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
    if (!task) return false;
    const d = held.detected as (ExternalKbSyncDetect & { kbSkipReverted?: boolean }) | null;
    // A skip before detection or where the agent could never run owes no cleanup.
    if (!d || d.kbSkipReverted) return true;
    if (!d.kbBaseline && (!d.repositoryId || !d.hasKbDir || !d.commits.length)) return true;
    await revertKnowledgeBase(d.worktreePath, KB_PATHSPECS, d.kbBaseline);
    await tx
      .update(schema.taskSteps)
      .set({ detectOutput: { ...d, kbSkipReverted: true }, updatedAt: new Date() })
      .where(eq(schema.taskSteps.id, row.id));
    return true;
  });
}
