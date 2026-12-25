import { and, eq, isNull, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { lockStepRows, schema, type Database, type DbTx } from '@haive/database';

// waiting_cli park accounting. A step in `waiting_cli` is normally the CLI actively running
// = real work, so its span bills as work. But when the invocation(s) end and the step does
// NOT advance — a rate-limit/allowance park, a lost advance job, or the initial queue wait
// before the first invocation runs — that gap is idle, not work. We record it the same way
// waiting_form does: stamp `waiting_started_at` while parked, fold the elapsed span into
// `idle_ms` when work resumes. computeTaskTiming (@haive/shared) then excludes it (it counts
// a live open wait as idle for waiting_cli exactly when waiting_started_at is set).
//
// The runtime-slot admission park (task-queue.ts) uses the same marker on a `pending` row —
// it stamps waiting_started_at in its own park UPDATE and foldCliParkOnResume below closes
// it when the step finally runs. `pending` + a non-null marker is therefore the structural
// signature of that park (every other pending writer nulls the marker), which is what
// deriveSlotWait keys the "queued for a runtime slot" badge on.
//
// Invariant: for a waiting_cli step, `waiting_started_at` is non-null iff no invocation is
// running AND the step is not mid-continuation. The second clause is not a loophole, it is the
// point: a waiting_cli step keeps that status through its apply phase, so advanceStep folds the
// marker when it picks the step back up (step-runner.ts) and apply then bills as WORK rather
// than as a park that never closed. A step that re-parks instead of finishing gets a fresh
// marker from markCliParkBegin on the way out (task-queue.ts's waiting_cli case).
//
// Both writes below are single atomic UPDATEs whose WHERE clause enforces the invariant, so
// concurrent invocation start/end and the transition write can interleave in any order without
// corrupting it (last writer that satisfies the predicate wins; the rest no-op).

/** Park begins: stamp `waiting_started_at = now()` for a waiting_cli step that has NO
 *  invocation running. Guarded (status, null-marker, and no-running-invocation) so it is a
 *  no-op while the CLI is active or the marker is already set. Call at the waiting_cli
 *  transition (initial/queue wait) and after an invocation ends (post-wave park). */
export async function markCliParkBegin(db: Database | DbTx, stepId: string): Promise<void> {
  await db
    .update(schema.taskSteps)
    .set({ waitingStartedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(schema.taskSteps.id, stepId),
        eq(schema.taskSteps.status, 'waiting_cli'),
        isNull(schema.taskSteps.claimWaitId),
        isNull(schema.taskSteps.waitingStartedAt),
        sql`NOT EXISTS (SELECT 1 FROM ${schema.cliInvocations}
              WHERE ${schema.cliInvocations.taskStepId} = ${stepId}
                AND ${schema.cliInvocations.startedAt} IS NOT NULL
                AND ${schema.cliInvocations.endedAt} IS NULL
                AND ${schema.cliInvocations.supersededAt} IS NULL)`,
      ),
    );
}

/** Park ends: fold `now() - waiting_started_at` into idle time and clear the marker. Guarded
 *  on the marker being set, so the first invocation to start running folds the wait and any
 *  parallel starters no-op. greatest(0, …) guards against clock skew. Call when work resumes:
 *  when an invocation begins running (agent park) and at the pending -> running flip
 *  (runtime-slot park, step-runner.ts). Status-agnostic by design — the marker alone says a
 *  park is open, so both parks close through this one statement. */
export async function foldCliParkOnResume(db: Database | DbTx, stepId: string): Promise<void> {
  await foldPark(db, eq(schema.taskSteps.id, stepId));
}

/** Park ABANDONED: same fold, keyed on (task, step, round) instead of a row id. A runtime-slot
 *  park lives on a delayed advance job; when that advance is skipped because another step of the
 *  task became active, the poll chain ENDS (handleAdvanceStep returns without re-enqueueing) and
 *  the step is no longer waiting for a slot — it is blocked behind the active step. Closing the
 *  marker there is what stops it ticking idle in parallel with the step that is really working
 *  (a dead loop cannot fold its own park), and stops deriveSlotWait reading a task that has
 *  moved on as still queued. */
export async function foldAbandonedPark(
  db: Database,
  taskId: string,
  stepId: string,
  round: number,
): Promise<void> {
  await foldPark(
    db,
    and(
      eq(schema.taskSteps.taskId, taskId),
      eq(schema.taskSteps.stepId, stepId),
      eq(schema.taskSteps.round, round),
    )!,
    { clearMessage: true },
  );
}

/** A row that still holds a park marker or the park's display copy. A fold without
 *  `requireMarker` writes only such rows, and `foldOtherTaskParks` locks exactly those. */
const parkMarkerOrCopy = sql`(${schema.taskSteps.waitingStartedAt} IS NOT NULL OR ${schema.taskSteps.statusMessage} IS NOT NULL)`;

/** One live park per task, marker AND banner. Called on every park tick: closes any OTHER
 *  pending row of the task still holding a marker or still carrying park copy. Those are loops
 *  that vanished without folding — a park's poll chain ends whenever its advance is skipped or
 *  dropped, and a dead loop cannot close its own marker — leaving a wait that ticks for a step
 *  nothing drives and a "waiting for a free runtime slot" line that renders as a second live
 *  queue banner. Safe against the ping-pong this would have caused before the duplicate-park
 *  guard existed: only one loop parks now, the rival drops itself, so leftovers clear once.
 *
 *  Scoped to `pending` rows, which hold no durable status_message — a park/queue note is the only
 *  thing they ever carry (see migration 0102), so clearing it discards nothing.
 *
 *  The one multi-row fold: the rows it will write are locked in id order first, since its statement
 *  scans them in its own order and would meet the id-ordered writers (a Stop, a repository delete)
 *  the wrong way round. A plain read looks first, as almost every tick matches no row and the
 *  transaction would cost a BEGIN, a lock and a COMMIT for nothing. */
export async function foldOtherTaskParks(
  db: Database,
  taskId: string,
  keepStepRowId: string,
): Promise<void> {
  const others = and(
    eq(schema.taskSteps.taskId, taskId),
    ne(schema.taskSteps.id, keepStepRowId),
    eq(schema.taskSteps.status, 'pending'),
  )!;
  const parked = and(others, parkMarkerOrCopy);
  const [leftover] = await db
    .select({ id: schema.taskSteps.id })
    .from(schema.taskSteps)
    .where(parked)
    .limit(1);
  if (!leftover) return;
  await db.transaction(async (tx) => {
    await lockStepRows(tx, parked);
    await foldPark(tx, others, { clearMessage: true, requireMarker: false });
  });
}

/** The one fold statement every caller shares: credit the elapsed park to idle time and clear the
 *  marker.
 *
 *  `requireMarker` (default true) keeps it a no-op unless a park is actually open. Dropping it
 *  widens the statement to rows that only carry leftover copy; the idle arithmetic stays correct
 *  for them because Postgres `greatest(0, NULL)` is 0, so a marker-less row is credited nothing.
 *  The predicate still demands SOMETHING to clear, so a park tick does not rewrite updated_at
 *  across the task's untouched pending rows every 15s.
 *
 *  `clearMessage` also drops the park's display copy. Only for a park that is ENDING with nothing
 *  about to run the row: the resume path leaves it alone, because there the step is starting and
 *  its own progress line takes over (step-runner clears it in the same breath), and an
 *  invocation-start fold must not wipe a live progress line. */
async function foldPark(
  db: Database | DbTx,
  target: SQL | SQLWrapper,
  opts?: { clearMessage?: boolean; requireMarker?: boolean },
): Promise<void> {
  const hasSomethingToClear =
    opts?.requireMarker === false
      ? parkMarkerOrCopy
      : sql`${schema.taskSteps.waitingStartedAt} IS NOT NULL`;
  // WHICH column the park lands in is decided by whether the row has a span to subtract it from.
  // computeStepContribution reads work as `span - idle_ms`, so idle_ms may only ever hold a wait
  // that happened INSIDE the current run. A PRE-RUN park has no started_at — both the runtime-slot
  // admission park and the GLOBAL_PAUSE hold reset the row to `pending` with started_at null — and
  // is followed immediately by a FRESH started_at (step-runner.ts stamps it in the very next write
  // after this fold). Booking that into idle_ms subtracts a wait that PREDATES the span, so the
  // step's work contribution clamps to 0 for exactly as long as the park lasted: the task page's
  // global Work timer sits frozen while a CLI is visibly running, and only the wall clock moves
  // (observed 2026-08-19: a 30m35s global pause froze Work on two tasks for 30 minutes after they
  // resumed, while their terminals ran). carried_idle_ms is the right column for it — computeTaskTiming
  // ADDS carried_* on top of the span instead of subtracting it — and the idle TOTAL is identical
  // either way, so nothing moves except the work arithmetic. Keyed on `started_at IS NULL`, the
  // structural signature of a pre-run park, not on which caller folded it.
  //
  // least() clamps both columns to int4 headroom: a hold can outlive the ~24.8 days a millisecond
  // int holds, and an overflow raised here would abort the very resume trying to end the park.
  const parkMs = sql`greatest(0, floor(extract(epoch from (now() - ${schema.taskSteps.waitingStartedAt})) * 1000))`;
  const preRun = sql`${schema.taskSteps.startedAt} IS NULL`;
  await db
    .update(schema.taskSteps)
    .set({
      idleMs: sql`${schema.taskSteps.idleMs} + case when ${preRun} then 0
        else least(2147483647 - ${schema.taskSteps.idleMs}, ${parkMs})::int end`,
      carriedIdleMs: sql`${schema.taskSteps.carriedIdleMs} + case when ${preRun}
        then least(2147483647 - ${schema.taskSteps.carriedIdleMs}, ${parkMs})::int else 0 end`,
      waitingStartedAt: null,
      ...(opts?.clearMessage ? { statusMessage: null } : {}),
      updatedAt: sql`now()`,
    })
    .where(and(target, hasSomethingToClear, isNull(schema.taskSteps.claimWaitId)));
}

/** For boot reconcile and the sweep that ends a lost started run. A worker that died mid-park
 *  leaves a waiting_cli step in one of two broken states, and BOTH bill the whole downtime as WORK:
 *    (a) no marker — it died while an invocation was running, so the invariant above was never
 *        re-established; computeStepContribution sees ended=null + waitStart=null and counts
 *        start->now as work (observed: 150h of "work" for a 6-day outage with 0.16h of real
 *        CLI runtime).
 *    (b) a live marker — correct in the live view, but openWait only counts while ended_at is
 *        null, so whatever ends the step after the restart silently reclassifies the whole
 *        park back to work.
 *
 *  Fix both by making the gap DURABLE: fold it into idle_ms (permanent — unlike an open marker
 *  it survives any later ended_at stamp) and restamp the marker at now() so the forward wait
 *  keeps accruing and foldCliParkOnResume closes it normally. For case (b) this is
 *  arithmetically neutral at the instant it runs (idle_ms gains exactly what openWait loses);
 *  it only makes the number stick. Note a backdated marker is NOT sufficient: reconcile's very
 *  next act is enqueueAdvance, which drives the step to done/failed and stamps ended_at, at
 *  which point openWait stops counting and the whole gap reverts to work.
 *
 *  Gap start = the marker when set, else the latest of the step's started_at and each run's
 *  start or OBSERVED end, so a fan-out sibling's work after the last start is not billed as idle.
 *  An end counts only with duration_ms set, which only the cli-exec handler writes: recovery
 *  ends orphans at now() and leaves it NULL, so a plain max(ended_at) would bill the whole
 *  outage as work. An orphan's [start, crash] sliver of real work is booked as idle, which
 *  under-reports work rather than inventing it.
 *
 *  least() clamps to int4 headroom because idle_ms is an integer column: an outage past ~24.8
 *  days would otherwise raise "integer out of range", the caller's per-step try/catch would
 *  swallow it, enqueueAdvance would never run, and the task would wedge forever.
 *
 *  Call AFTER the step's orphaned invocations are marked ended (the NOT EXISTS guard is what
 *  proves no CLI is live) and BEFORE enqueueAdvance (so the re-driven step cannot start an
 *  invocation into an unmarked park). Unlike markCliParkBegin this does NOT require the marker
 *  to be null — case (b) is precisely the already-marked one — so the guard set is otherwise
 *  identical and the statement leaves the marker non-null, preserving the invariant on exit. */
export async function foldOrphanedCliParkOnBoot(db: Database, stepId: string): Promise<void> {
  const gapStart = sql`coalesce(
    ${schema.taskSteps.waitingStartedAt},
    greatest(${schema.taskSteps.startedAt},
      (SELECT max(greatest(${schema.cliInvocations.startedAt},
          CASE WHEN ${schema.cliInvocations.durationMs} IS NOT NULL
            THEN ${schema.cliInvocations.endedAt} END)) FROM ${schema.cliInvocations}
        WHERE ${schema.cliInvocations.taskStepId} = ${stepId}
          AND ${schema.cliInvocations.supersededAt} IS NULL)),
    now())`;
  await db
    .update(schema.taskSteps)
    .set({
      idleMs: sql`${schema.taskSteps.idleMs} + least(2147483647 - ${schema.taskSteps.idleMs},
        greatest(0, floor(extract(epoch from (now() - ${gapStart})) * 1000)))::int`,
      waitingStartedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(schema.taskSteps.id, stepId),
        eq(schema.taskSteps.status, 'waiting_cli'),
        isNull(schema.taskSteps.claimWaitId),
        sql`NOT EXISTS (SELECT 1 FROM ${schema.cliInvocations}
              WHERE ${schema.cliInvocations.taskStepId} = ${stepId}
                AND ${schema.cliInvocations.startedAt} IS NOT NULL
                AND ${schema.cliInvocations.endedAt} IS NULL
                AND ${schema.cliInvocations.supersededAt} IS NULL)`,
      ),
    );
}
