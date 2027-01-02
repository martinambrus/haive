import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  boundedLockWait,
  LATE_LOCK_WAIT_MS,
  lockStepRows,
  schema,
  type Database,
} from '@haive/database';
import {
  claimsEnabled,
  publishClaimProceed,
  claimParkEnvelopeSchema,
  claimParkSourceMatches,
  foldClaimParkWait,
} from '@haive/shared/task-claims';
import { HttpError } from '../context.js';

const stale = () =>
  new HttpError(409, 'This claim park is no longer current. Refresh the task.', 'claim_park_stale');

/** The API owns this transition in its entirety. Holding the same ordered step
 * rows as Stop/Retry fences every poll before park/dependency settlement. No
 * proceeded park can commit with its step still parked. The caller queues only
 * the returned new handoff, after commit; replays perform no writes. */
export async function proceedClaimPark(
  db: Database,
  taskId: string,
  userId: string,
  parkId: string,
) {
  // Read configuration before taking any locks. A replay needs no publication and
  // can still return its receipt during a configuration outage.
  const gate = await claimsEnabled().then(
    (enabled) => ({ enabled }),
    (error: unknown) => ({ error }),
  );
  return db.transaction(async (tx) => {
    // Ownership is checked before taking another user's locks and again at the fence.
    const owned = await tx.query.tasks.findFirst({
      where: and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)),
      columns: { id: true, type: true, status: true, deadAt: true },
    });
    if (!owned) throw new HttpError(404, 'Task not found');
    // Exact successful replays are read-only, including after the task has moved on.
    const prior = await tx.query.taskClaimParks.findFirst({
      where: and(
        eq(schema.taskClaimParks.id, parkId),
        eq(schema.taskClaimParks.waiterTaskId, taskId),
      ),
    });
    if (prior?.state === 'proceeded' && prior.proceededBy === userId)
      return {
        result: { parkId: prior.id, state: 'proceeded' as const, proceededAt: prior.proceededAt },
        advance: null,
      };
    if (!prior || prior.state !== 'waiting') {
      if (prior?.state === 'resuming')
        throw new HttpError(
          409,
          'This park is already resuming after a release.',
          'claim_park_resuming',
        );
      throw stale();
    }
    if (
      owned.type !== 'workflow' ||
      owned.deadAt ||
      ['completed', 'cancelled', 'failed'].includes(owned.status)
    )
      throw stale();
    await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
    const [task] = await tx
      .select()
      .from(schema.tasks)
      .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)))
      .for('no key update');
    if (!task) throw new HttpError(404, 'Task not found');
    const [park] = await boundedLockWait(
      tx,
      () =>
        tx
          .select()
          .from(schema.taskClaimParks)
          .where(
            and(
              eq(schema.taskClaimParks.id, parkId),
              eq(schema.taskClaimParks.waiterTaskId, taskId),
            ),
          )
          .for('no key update'),
      LATE_LOCK_WAIT_MS,
    );
    if (!park) throw stale();
    const result = { parkId: park.id, state: 'proceeded' as const, proceededAt: park.proceededAt };
    if (park.state === 'proceeded' && park.proceededBy === userId) return { result, advance: null };
    if (park.state === 'resuming')
      throw new HttpError(
        409,
        'This park is already resuming after a release.',
        'claim_park_resuming',
      );
    if (
      park.state !== 'waiting' ||
      task.deadAt ||
      ['completed', 'cancelled', 'failed'].includes(task.status) ||
      task.type !== 'workflow'
    )
      throw stale();
    const step = await tx.query.taskSteps.findFirst({
      where: and(eq(schema.taskSteps.id, park.taskStepId), eq(schema.taskSteps.taskId, taskId)),
    });
    const planner = await tx.query.taskSteps.findFirst({
      where: and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, '06b-sprint-planning'),
      ),
      orderBy: [desc(schema.taskSteps.round)],
    });
    const envelope = claimParkEnvelopeSchema.safeParse(park.resumeState);
    const [identity] = await tx
      .select({
        matches: sql<boolean>`${schema.taskSteps.waitingStartedAt} = ${park.waitStartedAt}::timestamp`,
      })
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, park.taskStepId));
    if (
      !step ||
      step.claimWaitId !== parkId ||
      !identity?.matches ||
      step.stepId !== task.currentStepId ||
      step.round !== task.currentRound ||
      !['pending', 'running', 'waiting_cli', 'waiting_form'].includes(step.status) ||
      !envelope.success ||
      !claimParkSourceMatches(park, step, planner)
    )
      throw stale();
    // A base move is still handing files back to the sandbox. Proceed would clear the
    // step's park pointer, and no later poll would run that recovery.
    if (envelope.data.landingMove)
      throw new HttpError(
        409,
        'Wait for file recovery to finish before proceeding.',
        'claim_park_recovering',
      );
    if (task.repositoryId && 'error' in gate) throw gate.error;
    const [changed] = await tx
      .update(schema.taskClaimParks)
      .set({ state: 'proceeded', proceededBy: userId, proceededAt: sql`clock_timestamp()` })
      .where(eq(schema.taskClaimParks.id, parkId))
      .returning({ proceededAt: schema.taskClaimParks.proceededAt });
    const edges = await boundedLockWait(
      tx,
      () =>
        tx
          .update(schema.taskClaimDependencies)
          .set({ state: 'proceeded', resolvedAt: sql`clock_timestamp()`, resolvedByParkId: parkId })
          .where(
            and(
              eq(schema.taskClaimDependencies.waiterTaskId, taskId),
              eq(schema.taskClaimDependencies.planningGeneration, park.planningGeneration),
              eq(schema.taskClaimDependencies.state, 'unresolved'),
              or(
                ...envelope.data.units.map((unit) =>
                  and(
                    eq(schema.taskClaimDependencies.unitKind, unit.kind),
                    eq(schema.taskClaimDependencies.unitKey, unit.key),
                  ),
                ),
              ),
            ),
          )
          .returning({
            holderTaskId: schema.taskClaimDependencies.holderTaskId,
            holderClaimedAt: schema.taskClaimDependencies.holderClaimedAt,
            repositoryId: schema.taskClaimDependencies.repositoryId,
            overlapFiles: schema.taskClaimDependencies.overlapFiles,
          }),
      LATE_LOCK_WAIT_MS,
    );
    await foldClaimParkWait(tx, step.id);
    await tx
      .update(schema.taskSteps)
      .set({
        status: 'pending',
        providerWaitProviderId: null,
        integrationWait: null,
        formSchema: sql`case when ${schema.taskSteps.formSchema}->>'submitAction' = 'clarify' then null else ${schema.taskSteps.formSchema} end`,
      })
      .where(eq(schema.taskSteps.id, step.id));
    await tx
      .update(schema.tasks)
      .set({ status: 'running', updatedAt: sql`clock_timestamp()` })
      // Proceed continues an admitted task; this write can never revive an ended row.
      .where(
        and(
          eq(schema.tasks.id, taskId),
          inArray(schema.tasks.status, [
            'created',
            'queued',
            'running',
            'waiting_user',
            'waiting_pr',
          ]),
        ),
      );
    await tx.insert(schema.taskEvents).values({
      taskId,
      taskStepId: step.id,
      eventType: 'task.claim_proceeded',
      payload: { parkId },
    });
    const repositoryId = task.repositoryId;
    if (repositoryId && 'enabled' in gate && gate.enabled) {
      await boundedLockWait(
        tx,
        () => publishClaimProceed(tx, repositoryId, task.id, task.userId, park.id, edges),
        LATE_LOCK_WAIT_MS,
      );
    }
    return {
      result: { ...result, proceededAt: changed!.proceededAt },
      advance: {
        taskId,
        userId,
        stepId: step.stepId,
        round: step.round,
        epoch: task.orchestrationEpoch,
      },
    };
  });
}
