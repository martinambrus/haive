import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { and, eq, isNull, isNotNull, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { ReplyError } from 'ioredis';
import { CONFIG_KEYS, ConfigUnavailableError, configService, logger } from '@haive/shared';
import { reconcileTaskBudget } from '@haive/shared/stats-server';
import { safeErrorMessage } from '@haive/shared/logger';

const log = logger.child({ module: 'pause' });

type AdmissionJob = Pick<Job, 'data' | 'updateData'>;

async function updateAdmissionData(job: AdmissionJob, data: Job['data']): Promise<void> {
  const previous = job.data;
  try {
    await job.updateData(data);
  } catch (err) {
    // BullMQ replaces its local data before Redis acknowledges the write. A
    // refused marker must be persisted again before any event can use it.
    job.data = previous;
    throw err;
  }
}

/** A durable id per queued invocation's hold episode. Persist before the insert so
 * redelivery and an ambiguous event-write acknowledgement reuse the same primary key.
 * Observation failure never changes the pause decision. */
async function observeBudgetAdmission(
  db: Database,
  taskId: string,
  invocationId: string | null,
  job: AdmissionJob | undefined,
  failure?: { error: unknown },
): Promise<void> {
  if (!job) return;
  try {
    if (!failure) {
      if (job.data.budgetUnreadableEventId) {
        const data = { ...job.data };
        delete data.budgetUnreadableEventId;
        await updateAdmissionData(job, data);
      }
      return;
    }
    let id: string = job.data.budgetUnreadableEventId;
    if (!id) {
      id = randomUUID();
      await updateAdmissionData(job, { ...job.data, budgetUnreadableEventId: id });
    }
    await db
      .insert(schema.taskEvents)
      .values({
        id,
        taskId,
        taskStepId: null,
        eventType: 'task.budget_unreadable',
        payload: { version: 1, invocationId, error: safeErrorMessage(failure.error) },
      })
      .onConflictDoNothing();
  } catch (err) {
    log.warn(
      { taskId, invocationId, error: safeErrorMessage(err) },
      'task budget admission observation failed',
    );
  }
}

/** Poll interval for a step held by a task or global PAUSE. Longer than the runtime park: that
 *  one is racing for a slot that can free at any moment, this one waits on a human clicking
 *  Resume. It is also the upper bound on how long a resume takes to visibly restart the task,
 *  which is why it is not longer still. */
export const PAUSE_POLL_MS = 30_000;

/** Why a task is being held. `global` is the admin kill-switch, `task` is the per-task
 *  Pause button; `budget` is the independent spend latch. Reported so the park banner can name the one the user has to undo.
 *  `budget_unreadable` holds a failed budget evaluation;
 *  `unreadable` is neither: the pause state could not be read (config store down, Redis refusing
 *  the read, task read failed), so the task is held until a read answers. There is nothing for a
 *  user to undo. */
export type PauseScope = 'global' | 'task' | 'budget' | 'budget_unreadable' | 'unreadable';

/** Is this task held right now, and by what?
 *
 *  Two gates consult this: the step-boundary gate in `handleAdvanceStep` (which parks the next
 *  step instead of running it) and the cli-exec pickup gate (which defers a queued invocation
 *  instead of spawning its sandbox). Neither ever interrupts work already in flight — a CLI
 *  that is running finishes, which is the whole contract of "pause after the current run".
 *
 *  FAIL-CLOSED. A pause that cannot be read must hold: missing it runs work an administrator
 *  froze, while a false hold lifts by itself on the next poll (the step hold re-drives every
 *  poll, the cli-exec gate re-defers). A config store that is unavailable, a Redis error reply,
 *  or a failed task read, answers 'unreadable'. Any other global read error (e.g. a store that was never
 *  initialised, as in a Redis-less test) stays lenient and goes on to the task row. Global is
 *  checked first and wins, so the kill-switch still holds a task that carries no `paused_at`
 *  of its own.
 *
 *  The config value comes from the ~30s cache and the task read is a primary-key lookup.
 *  An enabled, unlatched budget also reads recorded usage. Each fresh advance and job pickup
 *  re-evaluates it so a lost completion reconciliation cannot admit over-budget work. */
export async function resolvePause(
  db: Database,
  taskId: string,
  invocationId: string | null = null,
  job?: AdmissionJob,
): Promise<PauseScope | null> {
  try {
    if (await configService.getBoolean(CONFIG_KEYS.GLOBAL_PAUSE, false)) return 'global';
  } catch (err) {
    // Redis refusing the read (NOAUTH, LOADING) is as unreadable as a store outage: an admin's
    // pause must not be skipped while it lasts.
    if (err instanceof ConfigUnavailableError || err instanceof ReplyError) {
      log.warn({ err }, 'global pause read failed; holding');
      return 'unreadable';
    }
    log.warn({ err }, 'global pause read failed; treating as not paused');
  }
  try {
    const rows = await db
      .select({
        pausedAt: schema.tasks.pausedAt,
        status: schema.tasks.status,
        budgetTokenLimit: schema.tasks.budgetTokenLimit,
        budgetCostLimitUsd: schema.tasks.budgetCostLimitUsd,
        budgetParkedAt: schema.tasks.budgetParkedAt,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    const task = rows[0];
    let budget = false;
    try {
      budget = task ? await reconcileTaskBudget(db, taskId, invocationId, task) : false;
    } catch (err) {
      log.warn({ taskId, error: safeErrorMessage(err) }, 'task budget evaluation failed; holding');
      await observeBudgetAdmission(db, taskId, invocationId, job, { error: err });
      return 'budget_unreadable';
    }
    if (!task?.pausedAt && !budget) await observeBudgetAdmission(db, taskId, invocationId, job);
    return task?.pausedAt ? 'task' : budget ? 'budget' : null;
  } catch (err) {
    log.warn({ err, taskId }, 'task pause read failed; holding');
    return 'unreadable';
  }
}

/** Display only: holds come from pause/budget columns and the global switch, never this copy.
 * Manual/global copy also reaches viewers locked out of Resume. A budget-only hold names
 * its distinct recovery action; a standing manual/admin pause takes precedence above. */
export function pauseParkMessage(scope: PauseScope): string {
  if (scope === 'unreadable') {
    return 'Waiting for the configuration store — the pause setting cannot be read, so this step is held until it can';
  }
  if (scope === 'budget_unreadable') return 'Waiting: the task budget could not be evaluated';
  if (scope === 'budget')
    return 'Task budget reached — raise or clear the limit, then press Resume';
  return scope === 'global'
    ? 'Paused — all execution is paused by an administrator'
    : 'Paused — this task continues when it is resumed';
}

/** Does this task have a CLI invocation actually RUNNING (started, not ended, not superseded)?
 *
 *  The "settled" test for a paused task's runtime. Pause deliberately lets the run in flight
 *  finish, and that run may be driving this very task's DDEV/app container, so the runner must
 *  not be reclaimed out from under it. Fail-safe — an error answers "still busy", which keeps
 *  the runner rather than risking a reap mid-run. `enforceTaskAgentCap` counts these rows too, but
 *  only those a handler of this worker is on. */
export async function hasLiveCliInvocation(db: Database, taskId: string): Promise<boolean> {
  try {
    const rows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.cliInvocations)
      .where(
        and(
          eq(schema.cliInvocations.taskId, taskId),
          isNotNull(schema.cliInvocations.startedAt),
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
        ),
      );
    return (rows[0]?.n ?? 0) > 0;
  } catch (err) {
    log.warn({ err, taskId }, 'live-invocation check failed; treating the task as busy');
    return true;
  }
}
