import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { canonicalUuid, schema } from '@haive/database';
import type { Database } from '@haive/database';

/** Measurement events for learned step guidance. They carry ids, counts, step ids and a
 *  cli_providers.name only, never guidance, prompt or output text. They count what the host
 *  observed and prove nothing about whether a lesson works. */
export const GUIDANCE_INJECTED_EVENT = 'guidance.injected';
export const GUIDANCE_RECURRED_EVENT = 'guidance.recurred';
export const GUIDANCE_INJECTION_MISSED_EVENT = 'guidance.injection_missed';

// Optional measurement must not hold dispatch behind another transaction's locks.
export const GUIDANCE_INJECTION_LOCK_TIMEOUT_MS = 2_000;
// Bound each recording statement even when it is slow for reasons other than a lock.
export const GUIDANCE_INJECTION_STATEMENT_TIMEOUT_MS = 5_000;

const GUIDANCE_OUTCOMES = [
  're_raised_after_injection',
  'injection_unrecorded',
  'observed_not_injected',
] as const;
export type GuidanceOutcome = (typeof GUIDANCE_OUTCOMES)[number];

export interface GuidanceDispatch {
  taskStepId: string;
  round: number;
  rerunGeneration: number;
}

/** Same spelling as `learningOutcomeId`: sha256 over JSON of [eventName, ...identity], shaped as
 *  a uuid so the existing primary key is the atomic replay arbiter. */
function guidanceEventId(name: string, ...identity: unknown[]): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([name, ...identity]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const sortedShown = (shown: string[]): string[] => [...new Set(shown)].sort();

export const guidanceInjectedId = (
  taskId: string,
  dispatch: GuidanceDispatch,
  shown: string[],
  cli: string | null = null,
): string =>
  guidanceEventId(
    GUIDANCE_INJECTED_EVENT,
    taskId,
    dispatch.taskStepId,
    dispatch.round,
    dispatch.rerunGeneration,
    null,
    sortedShown(shown),
    ...(cli === null ? [] : [cli]),
  );

export const guidanceInjectionMissedId = (
  taskId: string,
  dispatch: GuidanceDispatch,
  shown: string[],
): string =>
  guidanceEventId(
    GUIDANCE_INJECTION_MISSED_EVENT,
    taskId,
    dispatch.taskStepId,
    dispatch.round,
    dispatch.rerunGeneration,
    null,
    sortedShown(shown),
  );

export const guidanceRecurredId = (taskId: string, itemId: string): string =>
  guidanceEventId(GUIDANCE_RECURRED_EVENT, taskId, itemId);

/** Record one event per dispatch identity, shown set and CLI. A replay inserts nothing.
 *  A different set or CLI gets its own event. With no CLI the original id is unchanged.
 *  `injected_tasks` is bumped only when the insert happened and no other
 *  injection event of the task already names the item, under a task-scoped lock so two
 *  dispatches of one task at once cannot both count it. Never touches `occurrences` or
 *  `updated_at`: the latter is the injection ranking tiebreak. Throws on failure; the caller
 *  swallows it. */
export async function recordGuidanceInjection(
  db: Database,
  args: {
    taskId: string;
    stepId: string;
    dispatch: GuidanceDispatch;
    cli: string | null;
    shown: string[];
    omitted: string[];
  },
  {
    lockTimeoutMs = GUIDANCE_INJECTION_LOCK_TIMEOUT_MS,
    statementTimeoutMs = GUIDANCE_INJECTION_STATEMENT_TIMEOUT_MS,
  }: { lockTimeoutMs?: number; statementTimeoutMs?: number } = {},
): Promise<void> {
  const { taskId, stepId, dispatch, shown, omitted } = args;
  if (shown.length === 0) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`));
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`),
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${GUIDANCE_INJECTED_EVENT}:${canonicalUuid(taskId)}`}, 0))`,
    );
    const id = guidanceInjectedId(taskId, dispatch, shown, args.cli);
    const inserted = await tx
      .insert(schema.taskEvents)
      .values({
        id,
        taskId,
        taskStepId: dispatch.taskStepId,
        eventType: GUIDANCE_INJECTED_EVENT,
        payload: {
          version: 1,
          stepId,
          ...(args.cli === null ? {} : { cli: args.cli }),
          shown,
          omitted,
          attempt: {
            round: dispatch.round,
            generation: dispatch.rerunGeneration,
            invocationId: null,
          },
        },
      })
      .onConflictDoNothing({ target: schema.taskEvents.id })
      .returning({ id: schema.taskEvents.id });
    if (inserted.length === 0) return;
    // Not created_at: now() is the transaction START, so a waiter's value can precede the holder's.
    const earlier = (await tx.execute(sql`
      select distinct jsonb_array_elements_text(${schema.taskEvents.payload}->'shown') as item_id
      from ${schema.taskEvents}
      where ${schema.taskEvents.taskId} = ${taskId}::uuid
        and ${schema.taskEvents.eventType} = ${GUIDANCE_INJECTED_EVENT}
        and ${schema.taskEvents.id} <> ${id}::uuid`)) as unknown as { item_id: string }[];
    const named = new Set(earlier.map((r) => r.item_id));
    for (const itemId of [...shown].filter((s) => !named.has(s)).sort()) {
      await tx
        .update(schema.stepGuidance)
        .set({ injectedTasks: sql`${schema.stepGuidance.injectedTasks} + 1` })
        .where(eq(schema.stepGuidance.id, itemId));
    }
  });
}

/** Record that a prompt carrying these items went out although `recordGuidanceInjection` failed,
 *  so 11e does not read a later re-raise as an item that was withheld. Its own bounded
 *  transaction: no advisory lock and no `step_guidance` write, so it cannot wait behind what
 *  failed the recorder. Throws on failure; the caller swallows it. */
export async function recordGuidanceInjectionMiss(
  db: Database,
  args: { taskId: string; stepId: string; dispatch: GuidanceDispatch; shown: string[] },
  {
    lockTimeoutMs = GUIDANCE_INJECTION_LOCK_TIMEOUT_MS,
    statementTimeoutMs = GUIDANCE_INJECTION_STATEMENT_TIMEOUT_MS,
  }: { lockTimeoutMs?: number; statementTimeoutMs?: number } = {},
): Promise<void> {
  const { taskId, stepId, dispatch, shown } = args;
  if (shown.length === 0) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`));
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`),
    );
    await tx
      .insert(schema.taskEvents)
      .values({
        id: guidanceInjectionMissedId(taskId, dispatch, shown),
        taskId,
        taskStepId: dispatch.taskStepId,
        eventType: GUIDANCE_INJECTION_MISSED_EVENT,
        payload: {
          version: 1,
          stepId,
          shown: sortedShown(shown),
          attempt: {
            round: dispatch.round,
            generation: dispatch.rerunGeneration,
            invocationId: null,
          },
        },
      })
      .onConflictDoNothing({ target: schema.taskEvents.id });
  });
}

export interface GuidanceClassification {
  outcome: GuidanceOutcome;
  /** cli_providers.name; re-raise only, null when nothing can name it. */
  cli: string | null;
}

/** `re_raised_after_injection` iff an injection event of this task names the item and was created
 *  strictly before the reporting invocation (the NEWEST one that reports the item's fingerprint);
 *  else `injection_unrecorded` iff an injection-miss event does (the prompt carried it, the record
 *  failed); otherwise `observed_not_injected` (omitted by the caps, never injected, injected after
 *  the report). Compared inside SQL so both timestamps keep their microseconds. Prefer the newest
 *  qualifying injection with a recorded CLI. If none has one, use the first invocation on the
 *  newest qualifying injection's step at or after that injection. */
export async function classifyGuidanceRecurrence(
  db: Database,
  taskId: string,
  itemId: string,
  reportInvocationId: string | null,
): Promise<GuidanceClassification> {
  const observed: GuidanceClassification = { outcome: 'observed_not_injected', cli: null };
  if (!reportInvocationId) return observed;
  const rows = (await db.execute(sql`
    select coalesce(e.payload->>'cli', (
      select p.name::text
      from ${schema.cliInvocations} i
      left join ${schema.cliProviders} p on p.id = i.cli_provider_id
      where i.task_step_id = e.task_step_id and i.created_at >= e.created_at
      order by i.created_at asc, i.id asc
      limit 1
    )) as cli
    from ${schema.taskEvents} e
    where e.task_id = ${taskId}::uuid
      and e.event_type = ${GUIDANCE_INJECTED_EVENT}
      and e.payload->'shown' @> to_jsonb(${itemId}::text)
      and e.created_at < (
        select r.created_at from ${schema.cliInvocations} r where r.id = ${reportInvocationId}::uuid
      )
    order by (e.payload->>'cli') is null, e.created_at desc, e.id asc
    limit 1`)) as unknown as { cli: string | null }[];
  const hit = rows[0];
  if (hit) return { outcome: 're_raised_after_injection', cli: hit.cli ?? null };
  const missed = (await db.execute(sql`
    select 1 as hit
    from ${schema.taskEvents} e
    where e.task_id = ${taskId}::uuid
      and e.event_type = ${GUIDANCE_INJECTION_MISSED_EVENT}
      and e.payload->'shown' @> to_jsonb(${itemId}::text)
      and e.created_at < (
        select r.created_at from ${schema.cliInvocations} r where r.id = ${reportInvocationId}::uuid
      )
    limit 1`)) as unknown as unknown[];
  return missed.length > 0 ? { outcome: 'injection_unrecorded', cli: null } : observed;
}

/** Has this task already recorded the recurrence of this item? */
export async function guidanceRecurrenceRecorded(
  db: Database,
  taskId: string,
  itemId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: schema.taskEvents.id })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.id, guidanceRecurredId(taskId, itemId)),
        eq(schema.taskEvents.taskId, taskId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Record one recurrence of one stored item: the event and its counter in ONE transaction, so the
 *  event id (task + item) is the replay arbiter and a restart between them cannot leave one
 *  without the other. A re-raise moves only `re_raised_after_injection`; an unheld recurrence is
 *  the old `occurrences` + `updated_at` bump. Not swallowed. Returns the outcome the record holds:
 *  on a replay, the stored event's, which a classification recomputed since may contradict. */
export async function recordGuidanceRecurrence(
  db: Database,
  args: {
    taskId: string;
    taskStepId: string;
    item: { id: string; stepId: string };
    classification: GuidanceClassification;
    reportedBy: string;
    attempt: { round: number; generation: number };
  },
): Promise<GuidanceOutcome> {
  const { taskId, taskStepId, item, classification, reportedBy, attempt } = args;
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(schema.taskEvents)
      .values({
        id: guidanceRecurredId(taskId, item.id),
        taskId,
        taskStepId,
        eventType: GUIDANCE_RECURRED_EVENT,
        payload: {
          version: 1,
          stepId: item.stepId,
          itemId: item.id,
          outcome: classification.outcome,
          cli: classification.cli,
          reportedBy,
          attempt,
        },
      })
      .onConflictDoNothing({ target: schema.taskEvents.id })
      .returning({ id: schema.taskEvents.id });
    if (inserted.length === 0) {
      const [stored] = await tx
        .select({ outcome: sql<unknown>`${schema.taskEvents.payload}->>'outcome'` })
        .from(schema.taskEvents)
        .where(eq(schema.taskEvents.id, guidanceRecurredId(taskId, item.id)));
      return GUIDANCE_OUTCOMES.find((o) => o === stored?.outcome) ?? classification.outcome;
    }
    // Unrecorded: neither the ranking key nor its tiebreak may move on a prompt that may have carried it.
    if (classification.outcome === 'injection_unrecorded') return classification.outcome;
    await tx
      .update(schema.stepGuidance)
      .set(
        classification.outcome === 're_raised_after_injection'
          ? { reRaisedAfterInjection: sql`${schema.stepGuidance.reRaisedAfterInjection} + 1` }
          : {
              occurrences: sql`${schema.stepGuidance.occurrences} + 1`,
              updatedAt: new Date(),
            },
      )
      .where(eq(schema.stepGuidance.id, item.id));
    return classification.outcome;
  });
}
