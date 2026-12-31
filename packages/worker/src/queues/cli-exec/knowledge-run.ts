import { and, eq, inArray, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { CliExecJobPayload } from '@haive/shared';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import {
  fingerprintKnowledge,
  snapshotFailure,
  knowledgeRunBaseline,
  KB_PATHSPECS,
  type KnowledgeReview,
} from '../../step-engine/steps/workflow/_kb-commit.js';

/** The step can sit queued for a long time. Take both measurements on the
 * executor and save them before any completion can resume the step. */
export async function measureKnowledgeRun<T>(
  db: Database,
  payload: CliExecJobPayload,
  execute: () => Promise<T>,
): Promise<T> {
  const { taskStepId, taskId, knowledgeGeneration, invocationId } = payload;
  if (!taskStepId || knowledgeGeneration === undefined) return execute();
  const step = schema.taskSteps;
  const invocation = schema.cliInvocations;
  const owned = and(
    eq(step.id, taskStepId),
    eq(step.taskId, taskId),
    eq(step.rerunGeneration, knowledgeGeneration),
    inArray(step.status, ['running', 'waiting_cli']),
    sql`exists (select 1 from ${invocation} where ${invocation.id} = ${invocationId} and ${invocation.taskStepId} = ${step.id} and ${invocation.endedAt} is null and ${invocation.supersededAt} is null)`,
  );
  const [row] = await db
    .select({ stepId: step.stepId, detectOutput: step.detectOutput })
    .from(step)
    .where(owned)
    .limit(1);
  if (!row) throw new Error('The knowledge sync was superseded before execution.');
  const detected = row.detectOutput as KnowledgeReview & {
    worktreePath: string;
    kbSyncSkipped?: string;
  };
  if (detected.kbSyncSkipped) return execute();
  const roots = row.stepId === '01e-external-kb-sync' ? KB_PATHSPECS : [KB_DIR];
  // A detect failure predates the agent. Only a gap around an actual run
  // leaves writes that a later successful measurement cannot account for.
  const unmeasured =
    detected.kbAfter === null || (detected.kbAfter !== undefined && !detected.kbBaseline);
  let kbSnapshotError = unmeasured ? detected.kbSnapshotError : undefined;
  const read = async () => {
    try {
      return await fingerprintKnowledge(detected.worktreePath, roots);
    } catch (error) {
      kbSnapshotError ??= snapshotFailure(error, roots);
      return null;
    }
  };
  const start = await read();
  const kbBaseline = start
    ? knowledgeRunBaseline(detected, start)
    : detected.kbBaseline?.openRun
      ? detected.kbBaseline
      : undefined;
  // The closing write can lose ownership to Stop or Retry. Save the baseline
  // before the sandbox can edit anything, and never run after losing this write.
  const [opened] = await db
    .update(step)
    .set({
      detectOutput: {
        ...detected,
        kbBaseline: kbBaseline ? { ...kbBaseline, openRun: true } : undefined,
        kbAfter: start && !unmeasured ? undefined : null,
        kbSnapshotError,
      },
      updatedAt: new Date(),
    })
    .where(owned)
    .returning({ id: step.id });
  if (!opened) throw new Error('The knowledge sync was superseded before execution.');
  try {
    return await execute();
  } finally {
    // Even an unsuccessful CLI can leave a proposal for a later Skip.
    const end = await read();
    // Keep an incomplete pair incomplete across rerolls, including an empty one.
    const kbAfter = unmeasured || kbBaseline?.openRun ? null : end;
    await db
      .update(step)
      .set({
        detectOutput: { ...detected, kbBaseline, kbAfter, kbSnapshotError },
        updatedAt: new Date(),
      })
      .where(owned);
  }
}
