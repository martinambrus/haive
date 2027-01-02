import { CLAIM_PR_MERGED_EVENT } from '@haive/shared/task-claims';
import { safeErrorMessage } from '@haive/shared/logger';
import { safeProcessor } from './safe-processor.js';
import { Queue, Worker } from 'bullmq';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import {
  CONFIG_KEYS,
  ConfigUnavailableError,
  QUEUE_NAMES,
  TASK_JOB_NAMES,
  TASK_OUTCOMES,
  taskOutcomesEnabled,
  configService,
  logger,
  type TaskJobPayload,
} from '@haive/shared';
import { OPEN_WAIT_INTO_IDLE_MS, schema, type Database } from '@haive/database';
import { prOriginBinding, readGitBinding } from '../repo/git-binding.js';
import { isAllowedGitTransportUrl } from '@haive/shared/schemas';
import { outcomeId } from './outcome-id.js';
import { sweepReverts } from './outcome-reverts.js';
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import { ForgeRateLimitError, resolveForgeContext, resolveForgeProvider } from '../forge/index.js';
import { pruneJobSchedulers } from './job-scheduler-prune.js';
import { REDRIVE_RETRY_DELAYS_MS, retrying } from './task-queue.js';

const log = logger.child({ module: 'pr-poll' });

// PRs merge on a human timescale, so a few minutes' detection lag is fine. The
// repeatable tick is the only trigger — unlike usage-poll there is no per-open
// one-off, because first-check latency does not matter for PR review.
const POLL_INTERVAL_MS = 3 * 60 * 1000;
const POLL_JOB_ID = 'pr-poll-tick-repeatable';
const POLL_JOB_NAME = 'pr-poll-tick';
const POLL_CONCURRENCY = 4;
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;

/** Per-host 429 backoff, kept in-process (the poll worker is a singleton, cleared on
 *  restart where a fresh boot poll is fine). */
const backoff = new Map<string, { until: number; strikes: number }>();

function isBackingOff(host: string): boolean {
  const b = backoff.get(host);
  return b != null && Date.now() < b.until;
}
function noteRateLimit(host: string, retryAfterMs?: number): void {
  const strikes = (backoff.get(host)?.strikes ?? 0) + 1;
  const base = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : BACKOFF_BASE_MS * strikes;
  backoff.set(host, { until: Date.now() + Math.min(base, BACKOFF_MAX_MS), strikes });
}
function clearBackoff(host: string): void {
  backoff.delete(host);
}

let queueSingleton: Queue | null = null;
function getPrPollQueue(): Queue {
  if (!queueSingleton) {
    queueSingleton = new Queue(QUEUE_NAMES.PR_POLL, { connection: getBullRedis() });
  }
  return queueSingleton;
}

let taskQueueSingleton: Queue<TaskJobPayload> | null = null;
function getTaskQueue(): Queue<TaskJobPayload> {
  if (!taskQueueSingleton) {
    taskQueueSingleton = new Queue<TaskJobPayload>(QUEUE_NAMES.TASK, {
      connection: getBullRedis(),
    });
  }
  return taskQueueSingleton;
}

/** Idempotent: upsertJobScheduler keys on POLL_JOB_ID so a restart updates the one
 *  scheduler. pruneJobSchedulers (job-scheduler-prune.ts) removes any legacy repeatable left. */
export async function schedulePrPollTick(): Promise<void> {
  const queue = getPrPollQueue();
  await queue.upsertJobScheduler(
    POLL_JOB_ID,
    { every: POLL_INTERVAL_MS },
    { name: POLL_JOB_NAME, opts: { removeOnComplete: true, removeOnFail: 10 } },
  );
  await pruneJobSchedulers(queue, [POLL_JOB_ID]);
}

export function startPrPollWorker(): Worker {
  return new Worker(
    QUEUE_NAMES.PR_POLL,
    safeProcessor(async () => {
      await runPrPollTick(getDb());
      await sweepReverts(getDb());
    }),
    { connection: getBullRedis(), concurrency: 1 },
  );
}

interface PrWaitTask {
  id: string;
  userId: string;
  repositoryId: string | null;
  prProvider: string | null;
  prNumber: string | null;
  prUrl: string | null;
  prState: string | null;
  prFinalizeMode: string | null;
  prCredentialId: string | null;
  prRemoteUrl: string | null;
  prPollError?: string | null;
}

export async function runPrPollTick(db: Database): Promise<void> {
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.PR_WORKFLOW_ENABLED, false))) return;
  } catch (err) {
    if (!(err instanceof ConfigUnavailableError)) throw err;
    log.warn({ err }, 'pr poll tick skipped: the config store is unavailable');
    return;
  }
  // Every parked PR-wait task, not just prState='open': a task already flipped to
  // 'merged' but still parked means a prior auto-advance was lost — re-drive it. A
  // completed task is no longer 'waiting_pr', so it drops out of this set.
  const tasks = (await db.query.tasks.findMany({
    where: and(eq(schema.tasks.status, 'waiting_pr'), isNull(schema.tasks.deadAt)),
    columns: {
      id: true,
      userId: true,
      repositoryId: true,
      prProvider: true,
      prNumber: true,
      prUrl: true,
      prState: true,
      prFinalizeMode: true,
      prCredentialId: true,
      prRemoteUrl: true,
      prPollError: true,
    },
  })) as PrWaitTask[];
  if (tasks.length === 0) return;
  for (let i = 0; i < tasks.length; i += POLL_CONCURRENCY) {
    const batch = tasks.slice(i, i + POLL_CONCURRENCY);
    const results = await Promise.allSettled(batch.map((t) => pollTask(db, t)));
    for (const [index, result] of results.entries()) {
      // pollTask records ordinary failures. Keep failures of that recovery path
      // visible too, without interrupting this batch or the next one.
      if (result.status === 'rejected') {
        log.warn(
          { taskId: batch[index]!.id, error: safeErrorMessage(result.reason) },
          'pull-request poll task failed',
        );
      }
    }
  }
}

async function pollTask(db: Database, task: PrWaitTask): Promise<void> {
  let host = '';
  try {
    // Already merged (auto mode) but still parked — a prior auto-advance was lost; re-drive.
    if (task.prState === 'merged') {
      if (task.prFinalizeMode !== 'manual') {
        await advancePrWaitStep(db, task);
        // A recovered re-drive clears the warning an earlier failed attempt saved.
        if (task.prPollError)
          await db
            .update(schema.tasks)
            .set({ prPollError: null, updatedAt: new Date() })
            .where(and(eq(schema.tasks.id, task.id), isNotNull(schema.tasks.prPollError)));
      }
      return;
    }
    // Closed without merging is surfaced in the UI; the user decides. Nothing to poll.
    if (task.prState === 'closed') return;

    if (!task.repositoryId || !task.prNumber || !task.prCredentialId) {
      await recordPollError(
        db,
        task.id,
        'missing repository, PR number, or credential for polling',
      );
      return;
    }
    const prRemoteUrl = task.prRemoteUrl
      ? await prOriginBinding(task.prRemoteUrl)
      : await legacyPrOrigin(db, task);
    if (!prRemoteUrl) {
      await recordPollError(db, task.id, 'repository has no remote URL to poll the pull request');
      return;
    }
    const forgeCtx = await resolveForgeContext({
      db,
      userId: task.userId,
      credentialId: task.prCredentialId,
      remoteUrl: await readGitBinding(prRemoteUrl),
    });
    host = forgeCtx.host;
    if (isBackingOff(host)) return;
    const state = await resolveForgeProvider(forgeCtx.provider).getPullRequestState(
      forgeCtx,
      task.prNumber,
    );
    clearBackoff(host);

    if (state.state === 'open') {
      await db
        .update(schema.tasks)
        .set({ prRemoteUrl, prPollError: null, updatedAt: new Date() })
        .where(eq(schema.tasks.id, task.id));
      return;
    }
    const { prUrl, prNumber } = task;
    const merged = state.state === 'merged';
    if (merged && prUrl === null) return;
    const record = await taskOutcomesEnabled();
    const at = merged && state.mergedAt ? state.mergedAt : new Date();
    // The forge observation survives step resets and later PR creation. Publish it in the
    // same commit as the durable state, before finalization can complete the task.
    const observed = await db.transaction(async (tx) => {
      const [observed] = await tx
        .update(schema.tasks)
        .set({
          prState: state.state,
          ...(merged ? { prMergedAt: at } : {}),
          prPollError: null,
          prRemoteUrl,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.tasks.id, task.id),
            eq(schema.tasks.status, 'waiting_pr'),
            eq(schema.tasks.prNumber, prNumber),
            prUrl === null ? isNull(schema.tasks.prUrl) : eq(schema.tasks.prUrl, prUrl),
            task.prState === null
              ? isNull(schema.tasks.prState)
              : eq(schema.tasks.prState, task.prState),
          ),
        )
        .returning({ id: schema.tasks.id });
      if (!observed) return false;
      if (record) {
        await tx
          .insert(schema.taskEvents)
          .values({
            id: outcomeId(task.id, 'pr', prUrl ?? prNumber),
            taskId: task.id,
            eventType: merged ? TASK_OUTCOMES.merged : TASK_OUTCOMES.closedUnmerged,
            createdAt: at,
            payload: {
              version: 1,
              prNumber,
              landedSha: merged ? (state.mergeCommit ?? null) : null,
            },
          })
          .onConflictDoNothing({ target: schema.taskEvents.id });
      }
      if (merged) {
        const claim = await tx.query.taskClaims.findFirst({
          where: eq(schema.taskClaims.taskId, task.id),
          columns: { claimedAt: true },
        });
        await tx.insert(schema.taskEvents).values({
          taskId: task.id,
          eventType: CLAIM_PR_MERGED_EVENT,
          payload: {
            version: 1,
            prUrl,
            ...(claim ? { claimTenure: claim.claimedAt } : {}),
            ...(state.mergeCommit ? { mergeCommit: state.mergeCommit } : {}),
          },
        });
      }
      return true;
    });
    if (!observed) return;
    if (merged) {
      log.info({ taskId: task.id, prUrl }, 'pull request merged');
      if (task.prFinalizeMode !== 'manual') await advancePrWaitStep(db, task);
      return;
    }
    log.info({ taskId: task.id, prUrl }, 'pull request closed without merging');
  } catch (err) {
    if (err instanceof ForgeRateLimitError && host) noteRateLimit(host, err.retryAfterMs);
    await recordPollError(db, task.id, safeErrorMessage(err));
  }
}

/** Old PRs did not stamp their origin on the task. A completed cleanup row that opened
 *  this exact PR retains it in detect_output; prefer that to a repo since relinked. */
async function legacyPrOrigin(db: Database, task: PrWaitTask): Promise<string | null> {
  const step = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, task.id),
      eq(schema.taskSteps.stepId, '12-worktree-cleanup'),
      eq(schema.taskSteps.status, 'done'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { detectOutput: true, output: true },
  });
  const output = step?.output as { action?: unknown; prUrl?: unknown } | null;
  const detected = step?.detectOutput as {
    originUrl?: unknown;
    originWithheld?: boolean;
    originBinding?: string;
  } | null;
  if (
    output?.action === 'create_pr' &&
    output.prUrl === task.prUrl &&
    typeof detected?.originUrl === 'string'
  ) {
    if (detected.originBinding) return detected.originBinding;
    if (isAllowedGitTransportUrl(detected.originUrl))
      return prOriginBinding(detected.originUrl, detected.originWithheld);
  }
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId!),
    columns: { remoteUrl: true },
  });
  return repo?.remoteUrl ? prOriginBinding(repo.remoteUrl) : null;
}

async function recordPollError(db: Database, taskId: string, message: string): Promise<void> {
  await db
    .update(schema.tasks)
    .set({ prPollError: message.slice(0, 1000), updatedAt: new Date() })
    .where(eq(schema.tasks.id, taskId));
  log.warn({ taskId, error: message }, 'pull-request poll failed');
}

/** Auto-finalize on merge: submit the parked 13-pr-wait form so the step's apply reaps
 *  the worktree and the task completes. Mirrors the API submit path (write formValues +
 *  enqueue ADVANCE_STEP). Capture the epoch under the same transaction as the answer
 *  so a later Retry invalidates the wakeup. A no-op once the step is no longer parked. */
async function advancePrWaitStep(db: Database, task: PrWaitTask): Promise<void> {
  const stepRow = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, task.id),
      eq(schema.taskSteps.stepId, '13-pr-wait'),
      eq(schema.taskSteps.status, 'waiting_form'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { id: true, round: true, waitingStartedAt: true },
  });
  if (!stepRow) return;
  const now = new Date();
  const answered = await db.transaction(async (tx) => {
    const closed = await tx
      .update(schema.taskSteps)
      .set({
        formValues: {},
        // Closed in SQL on the locked row, clamped to the int4 column: a wait past ~24.8 days must not make
        // this update throw and wedge the task, and an idle_ms write since the read above is kept.
        idleMs: OPEN_WAIT_INTO_IDLE_MS,
        waitingStartedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.taskSteps.id, stepRow.id),
          eq(schema.taskSteps.status, 'waiting_form'),
          stepRow.waitingStartedAt
            ? isNotNull(schema.taskSteps.waitingStartedAt)
            : isNull(schema.taskSteps.waitingStartedAt),
        ),
      )
      .returning({ id: schema.taskSteps.id });
    if (closed.length === 0) return null;
    // Step first, then task, as Retry takes them. Keep the task lock through commit
    // so the answer and its wakeup belong to this epoch together.
    const [current] = await tx
      .select({ epoch: schema.tasks.orchestrationEpoch })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, task.id))
      .for('share');
    return current ?? null;
  });
  if (!answered) return;
  await retrying(async () => {
    await getTaskQueue().add(
      TASK_JOB_NAMES.ADVANCE_STEP,
      {
        taskId: task.id,
        userId: task.userId,
        stepId: '13-pr-wait',
        round: stepRow.round,
        epoch: answered.epoch,
        formValues: {},
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );
  }, REDRIVE_RETRY_DELAYS_MS);
  log.info({ taskId: task.id }, 'auto-finalizing the PR-wait step on merge');
}

export async function closePrPollQueue(): Promise<void> {
  if (queueSingleton) {
    await queueSingleton.close();
    queueSingleton = null;
  }
  if (taskQueueSingleton) {
    await taskQueueSingleton.close();
    taskQueueSingleton = null;
  }
}
