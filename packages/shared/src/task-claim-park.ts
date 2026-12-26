import { z } from 'zod';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { boundedLockWait, LATE_LOCK_WAIT_MS, schema, type DbTx } from '@haive/database';
import { isBranchName } from './git-args.js';
import { claimDeferredUnitSchema, claimResumeSchema } from './task-claim-continuation.js';

/** Before any release exists the park still needs its exact deferred subset and source
 * identity. This envelope occupies the existing opaque journal column until sync intent
 * replaces it. It carries only this waiter's own plan, never a holder's task identity. */
export const claimParkEnvelopeSchema = z
  .object({
    version: z.literal(1),
    phase: z.literal('parked'),
    source: z
      .object({
        plannerStepId: z.string().uuid(),
        plannerGeneration: z.number().int().nonnegative(),
        stepGeneration: z.number().int().nonnegative(),
      })
      .strict(),
    units: z.array(claimDeferredUnitSchema).min(1),
    // A worker can die after advancing HEAD but before returning the files to the sandbox.
    landingMove: z
      .object({
        base: z.string().refine(isBranchName),
        before: claimResumeSchema.shape.baseCommit.unwrap(),
        tip: claimResumeSchema.shape.baseCommit.unwrap(),
        // Recovery orders parks by their last attempt in Unix milliseconds.
        lastAttemptAt: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Caller already holds the affected step rows in the normal ordered batch. A reset
 * invalidates only those rows; retained Resume work and epoch-only recovery keep journals.
 * Do not erase evidence or change released/proceeded/bypassed history. */
export async function supersedeClaimParks(
  tx: DbTx,
  taskId: string,
  rows: readonly { id: string; claimWaitId?: string | null; stepId?: string; output?: unknown }[],
): Promise<void> {
  const ids = rows.flatMap((row) => (row.claimWaitId ? [row.claimWaitId] : []));
  const generations = rows.flatMap((row) => {
    const admission = (row.output as { claimAdmission?: { planningGeneration?: string } } | null)
      ?.claimAdmission;
    return row.stepId === '06b-sprint-planning' &&
      admission?.planningGeneration &&
      z.string().uuid().safeParse(admission.planningGeneration).success
      ? [admission.planningGeneration]
      : [];
  });
  if (!ids.length && !generations.length) return;
  await boundedLockWait(
    tx,
    async () => {
      if (ids.length)
        await tx
          .update(schema.taskClaimParks)
          .set({ state: 'superseded' })
          .where(
            and(
              eq(schema.taskClaimParks.waiterTaskId, taskId),
              inArray(schema.taskClaimParks.id, ids),
              inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
            ),
          );
      if (ids.length)
        await tx
          .update(schema.taskSteps)
          .set({ claimWaitId: null })
          .where(
            and(
              eq(schema.taskSteps.taskId, taskId),
              inArray(
                schema.taskSteps.id,
                rows.map((row) => row.id),
              ),
              inArray(schema.taskSteps.claimWaitId, ids),
            ),
          );
      if (generations.length)
        await tx
          .update(schema.taskClaimDependencies)
          .set({ state: 'superseded', resolvedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(schema.taskClaimDependencies.waiterTaskId, taskId),
              inArray(schema.taskClaimDependencies.planningGeneration, generations),
              eq(schema.taskClaimDependencies.state, 'unresolved'),
            ),
          );
    },
    LATE_LOCK_WAIT_MS,
  );
}

/** The small queue contract keeps BullMQ out of shared's dependency graph. */
interface ClaimPollQueue {
  add(
    name: string,
    payload: { taskId: string; userId: string; stepId: string; round: number; epoch?: number },
    options: {
      attempts: number;
      backoff: { type: string; delay: number };
      removeOnComplete: boolean;
      removeOnFail: boolean;
      delay: number;
      deduplication: { id: string; keepLastIfActive: boolean };
    },
  ): Promise<{
    getState(): Promise<string>;
    promote(): Promise<void>;
  }>;
}

/** One queued successor per park and epoch. Active-job dedup retains the last successor
 * instead of swallowing it; wakes promote a delayed poll rather than creating a chain. */
export async function enqueueClaimParkPoll(
  queue: ClaimPollQueue,
  parkId: string,
  payload: { taskId: string; userId: string; stepId: string; round: number; epoch?: number },
  delayMs = 0,
): Promise<void> {
  const job = await queue.add('advance-step', payload, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: true,
    removeOnFail: true,
    delay: delayMs,
    deduplication: { id: `claim-poll-${parkId}-${payload.epoch}`, keepLastIfActive: true },
  });
  if (!delayMs && (await job.getState()) === 'delayed') {
    try {
      await job.promote();
    } catch (error) {
      // Another wake may have promoted it after our read. Only that structural race is benign.
      if ((await job.getState()) === 'delayed') throw error;
    }
  }
}

/** Close the claim wait exactly once while holding the step row. Pre-run waits
 * go to carried idle; an open work span keeps its work and folds only idle. */
export async function foldClaimParkWait(tx: DbTx, id: string): Promise<void> {
  const ms = sql`greatest(0, floor(extract(epoch from (clock_timestamp() - ${schema.taskSteps.waitingStartedAt})) * 1000))`;
  const preRun = sql`${schema.taskSteps.startedAt} IS NULL`;
  await tx
    .update(schema.taskSteps)
    .set({
      idleMs: sql`${schema.taskSteps.idleMs} + case when ${preRun} then 0 else least(2147483647 - ${schema.taskSteps.idleMs}, ${ms})::int end`,
      carriedIdleMs: sql`${schema.taskSteps.carriedIdleMs} + case when ${preRun} then least(2147483647 - ${schema.taskSteps.carriedIdleMs}, ${ms})::int else 0 end`,
      waitingStartedAt: null,
      claimWaitId: null,
      statusMessage: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(schema.taskSteps.id, id));
}

/** The current plan and step generations must still own the parked work. */
export function claimParkSourceMatches(
  park: typeof schema.taskClaimParks.$inferSelect,
  step: typeof schema.taskSteps.$inferSelect,
  planner: typeof schema.taskSteps.$inferSelect | undefined,
): boolean {
  const parsed = claimParkEnvelopeSchema.safeParse(park.resumeState);
  // Release journals retain the exact same source and unit fields.
  const source = parsed.success
    ? parsed.data.source
    : (
        park.resumeState as {
          source?: { plannerStepId?: string; plannerGeneration?: number; stepGeneration?: number };
        } | null
      )?.source;
  const admission = (
    planner?.output as {
      claimAdmission?: {
        version?: number;
        planningGeneration?: string;
        sourceGeneration?: number;
        state?: string;
        claimWritten?: boolean;
      };
    } | null
  )?.claimAdmission;
  return (
    !!planner &&
    planner.status === 'done' &&
    admission?.version === 1 &&
    admission.state === 'verified' &&
    admission.claimWritten === true &&
    admission.planningGeneration === park.planningGeneration &&
    admission.sourceGeneration === planner.rerunGeneration &&
    source?.plannerStepId === planner.id &&
    source.plannerGeneration === planner.rerunGeneration &&
    source.stepGeneration === step.rerunGeneration
  );
}
