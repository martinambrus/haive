import type { JobsOptions, JobType } from 'bullmq';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  CLI_EXEC_JOB_NAMES,
  CLI_POLLABLE_JOB_OPTS,
  CONFIG_KEYS,
  configService,
  logger,
  type CliExecJobPayload,
} from '@haive/shared';
import { fairPriority } from '@haive/shared/fair-priority';
import { getCliExecQueue } from './cli-exec/_shared.js';

// Every unfinished job state. `paused` is deliberately absent and is NOT a gap.
// MEASURED against bullmq 6.3.4: `pause()` only sets `meta.paused = 1` and deletes the
// marker — the job stays on `wait` (list length 1, `paused` key absent), and
// `getJobs(['waiting'])` still returns it while paused. The `paused` LIST is a legacy
// shape older versions wrote; `pause-7.lua` drains it back into `wait` on resume under
// a local named `legacyPausedRemaining`. `JobType` does not admit it, and BullMQ's
// own all-types default omits it too. Haive never pauses the queue: GLOBAL_PAUSE is
// a pickup gate that calls `moveToDelayed`, which is `delayed`.
// Re-measure before adding a state rather than taking it from the docs.
export const LIVE_JOB_STATES: JobType[] = [
  'active',
  'waiting',
  'waiting-children',
  'delayed',
  'prioritized',
];

/** Every state in which a cli-exec job may still run: a stalled `active` one is redelivered, and
 *  GLOBAL_PAUSE holds its jobs as `delayed`. */
export async function readQueuedInvocationIds(): Promise<Set<string> | null> {
  try {
    const jobs = await getCliExecQueue().getJobs(LIVE_JOB_STATES);
    const ids = new Set<string>();
    for (const job of jobs) {
      const id = (job?.data as { invocationId?: unknown } | undefined)?.invocationId;
      if (typeof id === 'string') ids.add(id);
    }
    return ids;
  } catch (err) {
    logger.warn({ err }, 'cli-exec queue unreadable; leaving never-started runs alone');
    return null;
  }
}

/** Invocations this process's cli-exec handler is on, counted because a redelivery can overlap the
 *  pass it replaces. */
const heldInvocations = new Map<string, number>();

/** Runs `run` while the invocation counts as this process's own. */
export async function whileInvocationHeld<T>(
  invocationId: string,
  run: () => Promise<T>,
): Promise<T> {
  heldInvocations.set(invocationId, (heldInvocations.get(invocationId) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const left = (heldInvocations.get(invocationId) ?? 1) - 1;
    if (left > 0) heldInvocations.set(invocationId, left);
    else heldInvocations.delete(invocationId);
  }
}

/** Whether a handler of this process is on the invocation. Recovery leaves such a run alone: its
 *  queue read cannot see one whose job Redis lost while the handler went on, and it has no sandbox
 *  until preparation ends. In-process, like the queue's single worker: a worker that died holds
 *  nothing. */
export const invocationHeld = (invocationId: string): boolean => heldInvocations.has(invocationId);

/** Called inside whileInvocationHeld: a redelivery must not settle a sibling pickup's run. */
export const invocationHasOtherHolder = (invocationId: string): boolean =>
  (heldInvocations.get(invocationId) ?? 0) > 1;

/** Every invocation a handler of this process is on. */
export const heldInvocationIds = (): string[] => [...heldInvocations.keys()];

/** The three inputs `fairPriority` (@haive/shared/fair-priority) turns into a BullMQ priority,
 *  read in one round trip:
 *   - `task` = this task's in-flight CLI invocations, i.e. its rank in the round-robin (the
 *     invocation row is inserted before the enqueue, so this counts from 1)
 *   - `user` = this user's in-flight invocations across all their tasks (the cross-user tiebreak)
 *   - `score` = the task's up/down vote score, which shifts its band
 *
 *  cli_invocations has no user_id, so join through tasks; the FILTERs partition the same
 *  in-flight set two ways. The aggregate has no GROUP BY, so it always returns exactly one row
 *  and the vote-score subquery always evaluates — including on the very first enqueue. */
async function cliBacklogCounts(
  db: Database,
  userId: string,
  taskId: string,
): Promise<{ task: number; user: number; score: number }> {
  const rows = await db
    .select({
      task: sql<number>`count(*) filter (where ${schema.cliInvocations.taskId} = ${taskId})::int`,
      user: sql<number>`count(*) filter (where ${schema.tasks.userId} = ${userId})::int`,
      // Aliased on purpose: `tasks` is already joined above, and an unaliased subquery over
      // the same table would rely on inner-FROM shadowing to mean the right thing.
      score: sql<number>`coalesce((select tv.vote_score from ${schema.tasks} tv where tv.id = ${taskId}), 0)::int`,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.tasks, eq(schema.cliInvocations.taskId, schema.tasks.id))
    .where(and(isNull(schema.cliInvocations.endedAt), isNull(schema.cliInvocations.supersededAt)));
  return { task: rows[0]?.task ?? 0, user: rows[0]?.user ?? 0, score: rows[0]?.score ?? 0 };
}

/** The shared normal/recovery enqueue: identical scheduling and retention, optional durable id. */
export async function enqueueCliInvocation(
  db: Database,
  payload: CliExecJobPayload,
  jobId?: string,
): Promise<void> {
  const queue = getCliExecQueue();
  const opts: JobsOptions = {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
    // Keep INVOKE's age aligned so its finishes cannot prune young polled results.
    ...CLI_POLLABLE_JOB_OPTS,
  };
  if (jobId) opts.jobId = jobId;
  // Plan chat carries its immutable read until execution ends. Results are
  // consumed from Postgres, so Redis need not retain the private plan payload.
  if (
    payload.spec &&
    typeof payload.spec === 'object' &&
    'planSnapshot' in payload.spec &&
    payload.spec.planSnapshot
  ) {
    opts.removeOnComplete = true;
    opts.removeOnFail = true;
  }
  // Fair scheduling (kill-switch'd): composite priority round-robins across tasks
  // (primary = this task's in-flight rank) so one task's fan-out cannot front-load
  // its later terminals ahead of another task's first terminal, then breaks ties
  // by this user's in-flight backlog so the least-loaded user wins equal ranks
  // (cross-user fairness). The task's vote score shifts its band within that scheme
  // rather than overriding it, so a boosted task runs sooner and an unvoted one still
  // makes progress. Fail-soft — a stale count only mis-orders, never blocks.
  //
  // The vote also rides this switch: with fair scheduling off there is no priority at all
  // (plain FIFO), so votes are inert until it is turned back on.
  try {
    if (await configService.getBoolean(CONFIG_KEYS.FAIR_SCHEDULING_ENABLED, true)) {
      const counts = await cliBacklogCounts(db, payload.userId, payload.taskId);
      opts.priority = fairPriority({
        rank: counts.task,
        tiebreak: counts.user,
        score: counts.score,
      });
    }
  } catch (err) {
    logger.warn({ err, userId: payload.userId }, 'fair-scheduling priority compute failed; FIFO');
  }
  await queue.add(CLI_EXEC_JOB_NAMES.INVOKE, payload, opts);
  // No queued-status mark is written here, deliberately.
  //
  // There used to be one: if every slot was busy at `queue.add`, this stamped the invocation
  // "Queued — machine at capacity (N parallel slots)". It fired on a SNAPSHOT of a race it
  // does not control, so a single fan-out split its own terminals across two sentences — the
  // jobs enqueued while the queue happened to be full got that line, the ones a few
  // milliseconds later got the generic wait copy, and one wave rendered as two states. It also
  // named a reason it could not know: a queued run may be held by the pause gate, the per-task
  // agent cap or the runtime-holder reserve, none of which is capacity.
  //
  // `started_at IS NULL` already PROVES a run is waiting, so the UI supplies the words
  // (QUEUED_WAIT_TEXT in packages/web/src/lib/step-banners.ts) without needing a row written
  // here, and it says only what is certain: this has not started, it starts when a slot frees.
  // The gates that actually KNOW why they are holding a job still write their own line at
  // defer time (markWaiting in queues/cli-exec/agent-reserve.ts) — evidence, not a guess, and
  // that copy replaces the generic wording for exactly the runs it applies to.
}
