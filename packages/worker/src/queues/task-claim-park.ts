import { computeStepContribution } from '@haive/shared/timing';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  CLEAR_STEP_USAGE_STAMP,
  boundedLockWait,
  LATE_LOCK_WAIT_MS,
  lockStepRows,
  schema,
  type DbTx,
} from '@haive/database';
import {
  claimDeferredUnitSchema,
  claimParkEnvelopeSchema,
  claimParkingEnabled,
  claimResumeSchema,
  type ClaimDeferredUnit,
  type SprintClaimAdmission,
} from '@haive/shared/task-claims';
import {
  advanceClaimContinuation,
  type ClaimContinuationSeams,
} from '../step-engine/task-claim-continuation.js';
import { StepSupersededError, taskWriteTarget } from '../step-engine/step-ownership.js';
import type { StepContext } from '../step-engine/step-definition.js';
import type { AdvanceStepParams } from '../step-engine/step-runner.js';

type Row = typeof schema.taskSteps.$inferSelect;
type Park = typeof schema.taskClaimParks.$inferSelect;
export const CLAIM_PARK_POLL_MS = 15_000;
const CLAIM_PARK_MESSAGE = 'Waiting for another task';
export class ClaimParkInputError extends Error {}
type WriteResult = { status: 'parked' | 'disabled' | 'held' | 'superseded' };
export interface ClaimParkPollSeams extends Partial<ClaimContinuationSeams> {
  hold?(): Promise<{ message: string; pollMs: number; providerId?: string } | null>;
  /** Ordinary ADVANCE only, after commit. Never recovery's epoch-wide dedup id. */
  enqueueAdvance(delayMs?: number): Promise<void>;
}

async function enabled(ctx: StepContext): Promise<boolean | undefined> {
  try {
    return await claimParkingEnabled();
  } catch (err) {
    ctx.logger.warn({ err }, 'claim park configuration unreadable; retaining hold');
    return undefined;
  }
}

/** Step rows first in one ordered batch; the task epoch/status/pointer last. Leaf
 * writes are bounded. The same fence protects park admission, heartbeat and settlement. */
async function fence(
  ctx: StepContext,
  tx: DbTx,
  snapshot: Row,
  planner: Row,
  park?: Park,
  allowFailed = false,
) {
  await lockStepRows(
    tx,
    and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      inArray(schema.taskSteps.id, [snapshot.id, planner.id]),
    ),
  );
  const rows = await tx
    .select()
    .from(schema.taskSteps)
    .where(inArray(schema.taskSteps.id, [snapshot.id, planner.id]));
  const step = rows.find((r) => r.id === snapshot.id),
    source = rows.find((r) => r.id === planner.id);
  const latest = await tx.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { id: true },
  });
  const admission = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
    ?.claimAdmission;
  if (
    !step ||
    snapshot.id !== ctx.taskStepId ||
    !source ||
    latest?.id !== source.id ||
    source.status !== 'done' ||
    source.rerunGeneration !== planner.rerunGeneration ||
    !admission ||
    admission.version !== 1 ||
    admission.state !== 'verified' ||
    !admission.claimWritten ||
    admission.sourceGeneration !== source.rerunGeneration ||
    step.rerunGeneration !== snapshot.rerunGeneration ||
    step.rerunGeneration !== ctx.rerunGeneration ||
    step.round !== ctx.round ||
    step.taskId !== ctx.taskId ||
    ctx.epoch == null ||
    (park
      ? step.claimWaitId !== park.id ||
        ![
          'pending',
          'running',
          'waiting_cli',
          'waiting_form',
          ...(allowFailed ? ['failed'] : []),
        ].includes(step.status) ||
        admission.planningGeneration !== park.planningGeneration
      : !['running', 'waiting_cli'].includes(step.status) || step.claimWaitId !== null)
  )
    throw new StepSupersededError(snapshot.id);
  const [task] = await tx
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(
      and(
        taskWriteTarget(ctx.taskId, { epoch: ctx.epoch }, true),
        eq(schema.tasks.userId, ctx.userId),
        eq(schema.tasks.type, 'workflow'),
        isNull(schema.tasks.deadAt),
        eq(schema.tasks.currentStepId, step.stepId),
        eq(schema.tasks.currentRound, step.round),
      ),
    )
    .for('share');
  if (!task?.repositoryId) throw new StepSupersededError(snapshot.id);
  if (park) {
    const [live] = await tx
      .select({ id: schema.taskClaimParks.id })
      .from(schema.taskClaimParks)
      .innerJoin(schema.taskSteps, eq(schema.taskSteps.claimWaitId, schema.taskClaimParks.id))
      .where(
        and(
          eq(schema.taskClaimParks.id, park.id),
          eq(schema.taskClaimParks.waitStartedAt, park.waitStartedAt),
          eq(schema.taskClaimParks.taskStepId, step.id),
          eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
          inArray(schema.taskClaimParks.state, ['waiting', 'resuming', 'released']),
          sql`${schema.taskClaimParks.waitStartedAt} = ${schema.taskSteps.waitingStartedAt}`,
        ),
      );
    if (!live) throw new StepSupersededError(snapshot.id);
    const envelope = claimParkEnvelopeSchema.safeParse(park.resumeState);
    const sourceIdentity = envelope.success
      ? envelope.data.source
      : claimResumeSchema.parse(park.resumeState).source;
    if (
      sourceIdentity.plannerStepId !== source.id ||
      sourceIdentity.plannerGeneration !== source.rerunGeneration ||
      sourceIdentity.stepGeneration !== step.rerunGeneration
    )
      throw new StepSupersededError(snapshot.id);
  }
  return { step, source, admission, repositoryId: task.repositoryId };
}

/** The step reports its blocked subset; only the queue writes a park. No production
 * step returns claim_blocked yet. Retain the completed DAG work, inputs and generation,
 * and carry its actual completed work before opening the pending wait. */
export async function parkForClaims(
  ctx: StepContext,
  row: Row,
  deferred: ClaimDeferredUnit[],
): Promise<WriteResult> {
  const parking = await enabled(ctx);
  if (parking === undefined) return { status: 'held' };
  if (!parking) return { status: 'disabled' };
  const source = await ctx.db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
  });
  if (!source) return { status: 'superseded' };
  const units = deferred.map((u) => {
    const parsed = claimDeferredUnitSchema.safeParse(u);
    if (!parsed.success)
      throw new ClaimParkInputError('Claim park contains a malformed deferred unit');
    return parsed.data;
  });
  if (!units.length || new Set(units.map((u) => u.key)).size !== units.length)
    throw new ClaimParkInputError('Claim park requires distinct named units');
  try {
    return await ctx.db.transaction(async (tx) => {
      const { step, admission, repositoryId } = await fence(ctx, tx, row, source);
      if (units.some((u) => !admission.units.some((a) => a.kind === u.kind && a.key === u.key)))
        throw new ClaimParkInputError('Claim park units are absent from the admitted plan');
      const edges = await tx
        .select()
        .from(schema.taskClaimDependencies)
        .where(
          and(
            eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
            eq(schema.taskClaimDependencies.planningGeneration, admission.planningGeneration),
            eq(schema.taskClaimDependencies.repositoryId, repositoryId),
            eq(schema.taskClaimDependencies.state, 'unresolved'),
          ),
        );
      if (units.some((u) => !edges.some((d) => d.unitKind === u.kind && d.unitKey === u.key)))
        throw new ClaimParkInputError('Claim park units have no unresolved dependency edges');
      const stillEnabled = await enabled(ctx);
      if (stillEnabled === undefined) return { status: 'held' as const };
      if (!stillEnabled) return { status: 'disabled' as const };
      // task_steps uses Date (milliseconds), parks use string (microseconds). Allocate
      // ONE millisecond-aligned value under the step lock and write it unchanged to
      // both columns. A same-plan Retry may share the host clock's millisecond;
      // advance beyond prior stamps so the durable wait key cannot collide.
      const [clock] = await tx
        .select({
          stamp: sql<string>`greatest(
        date_trunc('milliseconds', clock_timestamp() at time zone 'UTC'),
        coalesce((select date_trunc('milliseconds', max(${schema.taskClaimParks.waitStartedAt})) + interval '1 millisecond'
          from ${schema.taskClaimParks} where ${schema.taskClaimParks.taskStepId} = ${step.id}::uuid), '-infinity'::timestamp)
        )::text`,
        })
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, step.id));
      const stamp = new Date(clock!.stamp.replace(' ', 'T') + 'Z');
      // A pending row with started_at set is billed as live work by the shared
      // timing reader. Carry the ACTUAL contribution, then close that span. Do
      // not use runtime parking's reset fold, which reclassifies open work as idle.
      const contribution = computeStepContribution(step, stamp.getTime());
      const carry = (prior: number, added: number) => Math.min(2147483647, prior + added);
      const envelope = claimParkEnvelopeSchema.parse({
        version: 1,
        phase: 'parked',
        source: {
          plannerStepId: source.id,
          plannerGeneration: source.rerunGeneration,
          stepGeneration: step.rerunGeneration,
        },
        units,
      });
      await boundedLockWait(
        tx,
        async () => {
          const [park] = await tx
            .insert(schema.taskClaimParks)
            .values({
              waiterTaskId: ctx.taskId,
              taskStepId: row.id,
              planningGeneration: admission.planningGeneration,
              waitStartedAt: stamp.toISOString().slice(0, -1).replace('T', ' '),
              resumeState: envelope,
            })
            .returning({ id: schema.taskClaimParks.id });
          await tx
            .update(schema.taskSteps)
            .set({
              status: 'pending',
              claimWaitId: park!.id,
              waitingStartedAt: stamp,
              startedAt: null,
              endedAt: null,
              idleMs: 0,
              userActiveMs: 0,
              carriedWorkMs: carry(step.carriedWorkMs, contribution.workMs),
              carriedIdleMs: carry(step.carriedIdleMs, contribution.idleMs),
              carriedUserActiveMs: carry(step.carriedUserActiveMs, contribution.userActiveMs),
              integrationWait: null,
              providerWaitProviderId: null,
              statusMessage: CLAIM_PARK_MESSAGE,
              updatedAt: stamp,
            })
            .where(eq(schema.taskSteps.id, step.id));
        },
        LATE_LOCK_WAIT_MS,
      );
      return { status: 'parked' as const };
    });
  } catch (error) {
    if (error instanceof StepSupersededError) return { status: 'superseded' };
    throw error;
  }
}

/** Close the identity exactly once. Generic CLI folds deliberately leave claim stamps
 * alone. A prior started span keeps its work; a pre-run wait goes to carried idle. */
async function fold(tx: DbTx, id: string) {
  const ms = sql`greatest(0, floor(extract(epoch from (now() - ${schema.taskSteps.waitingStartedAt})) * 1000))`;
  const preRun = sql`${schema.taskSteps.startedAt} IS NULL`;
  await tx
    .update(schema.taskSteps)
    .set({
      idleMs: sql`${schema.taskSteps.idleMs} + case when ${preRun} then 0 else least(2147483647 - ${schema.taskSteps.idleMs}, ${ms})::int end`,
      carriedIdleMs: sql`${schema.taskSteps.carriedIdleMs} + case when ${preRun} then least(2147483647 - ${schema.taskSteps.carriedIdleMs}, ${ms})::int else 0 end`,
      waitingStartedAt: null,
      claimWaitId: null,
      statusMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(schema.taskSteps.id, id));
}

// Queue workers serialize step advances. This also keeps direct concurrent poll callers
// from rebuilding/enqueueing one reserved invocation twice in the same process. Database
// journal CAS and the durable invocation job id protect separate/replayed processes.
const polling = new Set<string>();
export async function pollClaimPark(
  ctx: StepContext,
  row: Row,
  params: AdvanceStepParams,
  seams: ClaimParkPollSeams,
): Promise<{ status: 'parked' | 'woken' | 'failed' | 'superseded' }> {
  if (!row.claimWaitId) return { status: 'superseded' };
  if (polling.has(row.claimWaitId)) return { status: 'parked' };
  const parkId = row.claimWaitId;
  polling.add(parkId);
  const inherited = ctx;
  const controller = new AbortController();
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  ctx = {
    ...ctx,
    signal,
    throwIfCancelled() {
      inherited.throwIfCancelled();
      if (signal.aborted) throw new StepSupersededError(row.id);
    },
  };
  const checkCancelled = async () => {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { status: true, orchestrationEpoch: true },
    });
    if (
      !task ||
      ['failed', 'cancelled', 'completed'].includes(task.status) ||
      (ctx.epoch != null && task.orchestrationEpoch !== ctx.epoch)
    )
      controller.abort();
  };
  const timer = setInterval(() => {
    void checkCancelled().catch((err) =>
      ctx.logger.warn({ err, taskId: ctx.taskId }, 'claim cancel poll failed'),
    );
  }, 2_000);
  timer.unref();
  try {
    await checkCancelled();
    ctx.throwIfCancelled();
    const park = await ctx.db.query.taskClaimParks.findFirst({
      where: eq(schema.taskClaimParks.id, parkId),
    });
    const source = await ctx.db.query.taskSteps.findFirst({
      where: and(
        eq(schema.taskSteps.taskId, ctx.taskId),
        eq(schema.taskSteps.stepId, '06b-sprint-planning'),
      ),
      orderBy: [desc(schema.taskSteps.round)],
    });
    if (!park || !source) return { status: 'superseded' };
    const hold = await seams.hold?.();
    ctx.throwIfCancelled();
    if (hold) {
      await ctx.db.transaction(async (tx) => {
        await fence(ctx, tx, row, source, park);
        await tx
          .update(schema.taskSteps)
          .set({
            updatedAt: new Date(),
            statusMessage: hold.message,
            providerWaitProviderId: hold.providerId ?? null,
          })
          .where(eq(schema.taskSteps.id, row.id));
      });
      await seams.enqueueAdvance(hold.pollMs);
      return { status: 'parked' };
    }
    const envelope = claimParkEnvelopeSchema.safeParse(park.resumeState);
    const units = envelope.success
      ? envelope.data.units
      : claimResumeSchema.parse(park.resumeState).units;
    await ctx.db.transaction(async (tx) => {
      const { step } = await fence(ctx, tx, row, source, park);
      // Merge machinery owns waiting_cli rows. Claim identity and its stamp stay put,
      // even across a crash here; boot demotes/preserves, and the next poll restores pending.
      await tx
        .update(schema.taskSteps)
        .set({
          // A lifted hold's copy must not outlive it while the continuation runs; a merge
          // guidance row keeps its own copy.
          ...(step.status === 'waiting_form'
            ? { status: 'waiting_form' }
            : { status: 'waiting_cli', statusMessage: CLAIM_PARK_MESSAGE }),
          updatedAt: new Date(),
          providerWaitProviderId: null,
          integrationWait: null,
        })
        .where(eq(schema.taskSteps.id, row.id));
      // Like ordinary clarification resume, publish running before continuation
      // work so boot can recover a crash during merge/fixer dispatch. The fence
      // holds the live task through this write; unanswered guidance stays waiting_user.
      if (step.status !== 'waiting_form')
        await tx
          .update(schema.tasks)
          .set({ status: 'running', updatedAt: new Date() })
          .where(taskWriteTarget(ctx.taskId, { epoch: ctx.epoch! }, true));
    });
    let result = await advanceClaimContinuation(ctx, park.id, units, params, seams);
    const after = await ctx.db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, row.id),
    });
    // The merge resolver can fail the step while returning a repair hold. Publish
    // that structural failure and close the park too; a Stop still loses this fence
    // because it failed the task in its own transaction.
    if (after?.status === 'failed')
      result = { ...result, status: 'failed', reason: after.errorMessage ?? result.reason };
    if (
      result.status === 'complete' ||
      result.status === 'disabled' ||
      result.status === 'failed'
    ) {
      // A reservation may have been committed during this very poll.
      const resume = claimResumeSchema.safeParse(result.journal ?? park.resumeState);
      const revisitId = resume.success ? resume.data.revisit.invocationId : null;
      const settled = await ctx.db.transaction(async (tx) => {
        // Runs precede step locks, as Stop/Retry take them. Lock this exact revisit
        // before deciding: pickup either started it first, or sees our retirement.
        if (result.status === 'disabled' && revisitId) {
          const [run] = await tx
            .select({
              startedAt: schema.cliInvocations.startedAt,
              endedAt: schema.cliInvocations.endedAt,
              supersededAt: schema.cliInvocations.supersededAt,
            })
            .from(schema.cliInvocations)
            .where(
              and(
                eq(schema.cliInvocations.id, revisitId),
                eq(schema.cliInvocations.taskStepId, row.id),
              ),
            )
            .for('no key update');
          // Let started work finish. Superseding it now would make its sandbox
          // poll kill it; resuming the step now would race its live-run index.
          if (run?.startedAt && !run.endedAt && !run.supersededAt) return false;
          await tx
            .update(schema.cliInvocations)
            .set({
              consumedAt: sql`coalesce(${schema.cliInvocations.consumedAt}, now())`,
              supersededAt: sql`coalesce(${schema.cliInvocations.supersededAt}, now())`,
            })
            .where(
              and(
                eq(schema.cliInvocations.id, revisitId),
                eq(schema.cliInvocations.taskStepId, row.id),
                isNull(schema.cliInvocations.consumedAt),
              ),
            );
        }
        await fence(ctx, tx, row, source, park, result.status === 'failed');
        if (result.status === 'disabled')
          await boundedLockWait(
            tx,
            async () => {
              await tx
                .update(schema.taskClaimDependencies)
                .set({
                  state: 'bypassed',
                  resolvedAt: sql`clock_timestamp()`,
                  resolvedByParkId: park.id,
                })
                .where(
                  and(
                    eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
                    eq(schema.taskClaimDependencies.planningGeneration, park.planningGeneration),
                    eq(schema.taskClaimDependencies.state, 'unresolved'),
                    or(
                      ...units.map((u) =>
                        and(
                          eq(schema.taskClaimDependencies.unitKind, u.kind),
                          eq(schema.taskClaimDependencies.unitKey, u.key),
                        ),
                      ),
                    ),
                  ),
                );
              await tx
                .update(schema.taskClaimParks)
                .set({ state: 'bypassed' })
                .where(eq(schema.taskClaimParks.id, park.id));
            },
            LATE_LOCK_WAIT_MS,
          );
        if (result.status === 'failed')
          await boundedLockWait(
            tx,
            async () => {
              await tx
                .update(schema.taskClaimParks)
                .set({ state: 'superseded' })
                .where(eq(schema.taskClaimParks.id, park.id));
            },
            LATE_LOCK_WAIT_MS,
          );
        await fold(tx, row.id);
        await tx
          .update(schema.taskSteps)
          .set(
            result.status === 'failed'
              ? {
                  status: 'failed',
                  ...CLEAR_STEP_USAGE_STAMP,
                  errorMessage: result.reason ?? 'Claim continuation failed',
                  endedAt: new Date(),
                }
              : {
                  status: 'pending',
                  // The merge's temporary question must not be offered again by
                  // the ordinary step pickup after the continuation has settled.
                  formSchema: sql`case when ${schema.taskSteps.formSchema}->>'submitAction' = 'clarify'
                    then null else ${schema.taskSteps.formSchema} end`,
                },
          )
          .where(eq(schema.taskSteps.id, row.id));
        await tx
          .update(schema.tasks)
          .set({ status: 'running', updatedAt: new Date() })
          .where(taskWriteTarget(ctx.taskId, { epoch: ctx.epoch! }, true));
        return true;
      });
      if (settled) {
        // Commit/enqueue gap: ordinary recovery owns the unmarked pending handoff.
        await seams.enqueueAdvance();
        return { status: result.status === 'failed' ? 'failed' : 'woken' };
      }
      result = {
        status: 'waiting_cli',
        reason: 'Waiting for the in-flight release revisit to finish',
      };
    }
    await ctx.db.transaction(async (tx) => {
      // Re-read the journal's state in the continuation; this fence keeps Stop/Retry
      // authoritative even if it won while the poll awaited merge or dispatch.
      await fence(ctx, tx, row, source, park);
      const guidance = after?.status === 'waiting_form';
      await tx
        .update(schema.taskSteps)
        .set({
          ...(guidance ? { status: 'waiting_form' } : { status: 'pending' }),
          updatedAt: new Date(),
          statusMessage: result.reason ?? CLAIM_PARK_MESSAGE,
        })
        .where(eq(schema.taskSteps.id, row.id));
      await tx
        .update(schema.tasks)
        .set({ status: guidance ? 'waiting_user' : 'running', updatedAt: new Date() })
        .where(taskWriteTarget(ctx.taskId, { epoch: ctx.epoch! }, true));
    });
    await seams.enqueueAdvance(CLAIM_PARK_POLL_MS);
    return { status: 'parked' };
  } catch (error) {
    if (error instanceof StepSupersededError) return { status: 'superseded' };
    throw error;
  } finally {
    clearInterval(timer);
    polling.delete(parkId);
  }
}
