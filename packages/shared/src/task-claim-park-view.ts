import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { claimParkEnvelopeSchema, claimParkSourceMatches } from './task-claim-park.js';
import { claimResumeSchema } from './task-claim-continuation.js';
import { claimsEnabled } from './task-claims.js';
import {
  boundClaimPaths,
  MAX_TASK_CLAIM_FILES,
  type TaskClaimParkView,
} from './task-claim-paths.js';
import { holderIdleThresholdMinutes, readHolderPersonWaits } from './task-claim-holder-idle.js';

/** One owner-scoped snapshot; the SQL pointer/stamp/state join is authoritative,
 * and no message column participates. No holder row is ever changed here. */
export async function readTaskClaimPark(
  db: Database,
  taskId: string,
  userId: string,
  maxFiles = MAX_TASK_CLAIM_FILES,
): Promise<TaskClaimParkView | null> {
  if (!(await claimsEnabled())) return null;
  return db.transaction(async (tx) => {
    // Repeatable read keeps the park and its dependency projection from straddling
    // a Proceed/replan commit; this is a read-only transaction with no row locks.
    await tx.execute(sql`set transaction isolation level repeatable read, read only`);
    const [current] = await tx
      .select({ task: schema.tasks, step: schema.taskSteps, park: schema.taskClaimParks })
      .from(schema.tasks)
      .innerJoin(
        schema.taskSteps,
        and(
          eq(schema.taskSteps.taskId, schema.tasks.id),
          eq(schema.taskSteps.stepId, schema.tasks.currentStepId),
          eq(schema.taskSteps.round, schema.tasks.currentRound),
        ),
      )
      .innerJoin(
        schema.taskClaimParks,
        and(
          eq(schema.taskClaimParks.id, schema.taskSteps.claimWaitId),
          eq(schema.taskClaimParks.taskStepId, schema.taskSteps.id),
          eq(schema.taskClaimParks.waiterTaskId, schema.tasks.id),
          sql`${schema.taskClaimParks.waitStartedAt} = ${schema.taskSteps.waitingStartedAt}`,
          inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
        ),
      )
      .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)));
    if (
      !current ||
      current.task.deadAt ||
      ['completed', 'cancelled', 'failed'].includes(current.task.status) ||
      current.task.type !== 'workflow' ||
      !['pending', 'running', 'waiting_cli', 'waiting_form'].includes(current.step.status)
    )
      return null;
    const { park, step } = current;
    const planner = await tx.query.taskSteps.findFirst({
      where: and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, '06b-sprint-planning'),
      ),
      orderBy: [desc(schema.taskSteps.round)],
    });
    if (!claimParkSourceMatches(park, step, planner)) return null;
    const envelope = claimParkEnvelopeSchema.safeParse(park.resumeState);
    const journal = claimResumeSchema.safeParse(park.resumeState);
    const units = envelope.success
      ? envelope.data.units
      : journal.success
        ? journal.data.units
        : null;
    if (!units) return null;
    const thresholdMinutes = await holderIdleThresholdMinutes();
    const edges = await tx
      .select({
        edge: schema.taskClaimDependencies,
        holder: {
          id: schema.tasks.id,
          title: schema.tasks.title,
          userId: schema.tasks.userId,
          status: schema.tasks.status,
          deadAt: schema.tasks.deadAt,
        },
        componentIds: schema.taskClaims.componentIds,
      })
      .from(schema.taskClaimDependencies)
      .leftJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaimDependencies.holderTaskId))
      .leftJoin(
        schema.taskClaims,
        and(
          eq(schema.taskClaims.taskId, schema.taskClaimDependencies.holderTaskId),
          eq(schema.taskClaims.repositoryId, schema.taskClaimDependencies.repositoryId),
          eq(schema.taskClaims.claimedAt, schema.taskClaimDependencies.holderClaimedAt),
        ),
      )
      .where(
        and(
          eq(schema.taskClaimDependencies.waiterTaskId, taskId),
          eq(schema.taskClaimDependencies.planningGeneration, park.planningGeneration),
          eq(schema.taskClaimDependencies.state, 'unresolved'),
          or(
            ...units.map((unit) =>
              and(
                eq(schema.taskClaimDependencies.unitKind, unit.kind),
                eq(schema.taskClaimDependencies.unitKey, unit.key),
              ),
            ),
          ),
        ),
      )
      .orderBy(
        asc(schema.taskClaimDependencies.repositoryId),
        asc(schema.taskClaimDependencies.holderClaimedAt),
        asc(schema.taskClaimDependencies.unitKind),
        asc(schema.taskClaimDependencies.unitKey),
      );
    const ids = [
      ...new Set(
        edges
          .flatMap((row) => row.componentIds ?? [])
          .filter((id) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
          ),
      ),
    ];
    const nodes = ids.length
      ? await tx
          .select({ id: schema.planNodes.id, title: schema.planNodes.title })
          .from(schema.planNodes)
          .where(
            and(
              eq(schema.planNodes.repositoryId, current.task.repositoryId!),
              inArray(schema.planNodes.id, ids),
            ),
          )
      : [];
    const names = new Map(nodes.map((n) => [n.id.toLowerCase(), n.title]));
    const waits = await readHolderPersonWaits(
      tx,
      [...new Set(edges.map((row) => row.edge.holderTaskId))],
      thresholdMinutes,
    );
    const grouped = new Map<string, TaskClaimParkView['holders'][number]>();
    for (const { edge, holder, componentIds } of edges) {
      const key = `${edge.repositoryId}/${edge.holderClaimedAt}`;
      const prior = grouped.get(key);
      const paths = boundClaimPaths(
        [...(prior?.overlappingFiles ?? []), ...edge.overlapFiles],
        maxFiles,
      );
      grouped.set(key, {
        ...(holder?.userId === userId
          ? {
              task: {
                id: holder.id,
                title: holder.title,
                ...(holder.deadAt || holder.status === 'failed' ? { notRunning: true } : {}),
              },
            }
          : {}),
        overlappingFiles: paths.files,
        overlappingFilesTruncated: paths.truncated || prior?.overlappingFilesTruncated === true,
        components: [
          ...new Set(
            (componentIds ?? []).flatMap((id) =>
              names.has(id.toLowerCase()) ? [names.get(id.toLowerCase())!] : [],
            ),
          ),
        ].sort(),
        waitingOnPerson: waits.get(edge.holderTaskId) ?? false,
      });
    }
    return {
      id: park.id,
      taskStepId: step.id,
      state: park.state as 'waiting' | 'resuming',
      units: units.map(({ kind, key }) => ({ kind, key })),
      waitStartedAt: new Date(park.waitStartedAt.replace(' ', 'T') + 'Z').toISOString(),
      holders: [...grouped.values()],
      thresholdMinutes,
      proceedAvailable: park.state === 'waiting',
    };
  });
}

/** Correlated SQL for list/detail/filter. All use the same pointer, stamp, state
 * and source-generation fence as the owner projection. No message text. */
export function claimParkStateSql(
  step: {
    id: import('drizzle-orm').SQLWrapper;
    taskId: import('drizzle-orm').SQLWrapper;
    claimWaitId: import('drizzle-orm').SQLWrapper;
    waitingStartedAt: import('drizzle-orm').SQLWrapper;
    rerunGeneration: import('drizzle-orm').SQLWrapper;
  } = {
    id: sql.raw('"task_steps"."id"'),
    taskId: sql.raw('"task_steps"."task_id"'),
    claimWaitId: sql.raw('"task_steps"."claim_wait_id"'),
    waitingStartedAt: sql.raw('"task_steps"."waiting_started_at"'),
    rerunGeneration: sql.raw('"task_steps"."rerun_generation"'),
  },
) {
  return sql<string | null>`(select p.state from task_claim_parks p
    join task_steps planner on planner.task_id = ${step.taskId} and planner.step_id = '06b-sprint-planning'
    where p.id = ${step.claimWaitId} and p.task_step_id = ${step.id} and p.waiter_task_id = ${step.taskId}
      and p.wait_started_at = ${step.waitingStartedAt} and p.state in ('waiting', 'resuming')
      and planner.round = (select max(latest.round) from task_steps latest where latest.task_id = ${step.taskId} and latest.step_id = '06b-sprint-planning')
      and planner.status = 'done' and planner.output->'claimAdmission'->>'version' = '1'
      and planner.output->'claimAdmission'->>'state' = 'verified' and planner.output->'claimAdmission'->>'claimWritten' = 'true'
      and planner.output->'claimAdmission'->>'planningGeneration' = p.planning_generation::text
      and planner.output->'claimAdmission'->>'sourceGeneration' = planner.rerun_generation::text
      and p.resume_state->'source'->>'plannerStepId' = planner.id::text
      and p.resume_state->'source'->>'plannerGeneration' = planner.rerun_generation::text
      and p.resume_state->'source'->>'stepGeneration' = ${step.rerunGeneration}::text)`;
}

/** Avoid extra work for the overwhelmingly common unmarked rows, while giving
 * list and detail exactly the same live-park fence as the filter. */
export async function withClaimParkStates<
  T extends { id: string; claimWaitId?: string | null; waitingStartedAt: Date | string | null },
>(db: Database, rows: T[]): Promise<(T & { claimParkState: string | null })[]> {
  const ids = rows.filter((row) => row.claimWaitId).map((row) => row.id);
  const states = ids.length
    ? await db
        .select({
          id: schema.taskSteps.id,
          claimWaitId: schema.taskSteps.claimWaitId,
          waitingStartedAt: schema.taskSteps.waitingStartedAt,
          state: claimParkStateSql(),
        })
        .from(schema.taskSteps)
        .where(inArray(schema.taskSteps.id, ids))
    : [];
  const byId = new Map(states.map((row) => [row.id, row]));
  return rows.map((row) => {
    const live = byId.get(row.id);
    const same =
      live?.claimWaitId === row.claimWaitId &&
      live?.waitingStartedAt != null &&
      row.waitingStartedAt != null &&
      new Date(live.waitingStartedAt).getTime() === new Date(row.waitingStartedAt).getTime();
    return { ...row, claimParkState: same ? live!.state : null };
  });
}
