import { HttpError } from '../context.js';
import { safeErrorDetails } from '@haive/shared/logger';
import {
  boundedAdd,
  addBestEffort,
  QueueAddTimeoutError,
  QueueUnavailableError,
} from './queue-bounded.js';
import { randomUUID } from 'node:crypto';
import {
  PLAN_MIRROR_JOB_NAMES,
  CONFIG_KEYS,
  configService,
  logger,
  type PlanMirrorJobPayload,
  type PlanMirrorJobResult,
} from '@haive/shared';
import type { HaiveDataSavePayload, HaiveDataSaveResult } from '@haive/shared/haive-data';
import { canonicalUuid } from '@haive/database';
import { getPlanMirrorQueue, getPlanMirrorQueueEvents } from '../queues.js';

/** Five seconds for the entire Redis/worker round trip, including enqueue and event readiness.
 * Never reuse a page hint's job: a reset needs an observation that started after this request.
 * Returns the branch the job itself read, never the shared column, which a concurrent watcher
 * holding an older read may overwrite. null = UNKNOWN (failure, detached, older worker). */
export async function observeCheckoutBranchForReset(
  repositoryId: string,
  userId: string,
): Promise<string | null> {
  const timeoutMs = 5_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observe = async () => {
      const job = await boundedAdd(() =>
        getPlanMirrorQueue().add(
          PLAN_MIRROR_JOB_NAMES.OBSERVE_CHECKOUT_BRANCH,
          { repositoryId, userId } satisfies PlanMirrorJobPayload,
          {
            jobId: `reset-checkout-${repositoryId}-${randomUUID()}`,
            // Keep the result a while: a job that finishes before the events listener is ready
            // (first reset after api start) is recovered from its stored state, not from an event.
            removeOnComplete: { age: 300 },
            removeOnFail: { age: 300 },
          },
        ),
      );
      const result: unknown = await job.waitUntilFinished(getPlanMirrorQueueEvents(), timeoutMs);
      if (typeof result !== 'object' || result === null || !('branch' in result))
        throw new Error('checkout branch observation did not complete');
      return typeof result.branch === 'string' ? result.branch : null;
    };
    return await Promise.race([
      observe(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('checkout branch observation timed out')),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    logger.warn(
      { repositoryId, cause: safeErrorDetails(err) },
      'reset checkout branch is unknown: observation failed',
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Best-effort page hint; the complete periodic scan is the durable backstop. */
export async function enqueueCheckoutSync(repositoryId: string, userId: string): Promise<void> {
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.PROJECT_STATE_SYNC_ENABLED, true))) return;
  } catch (err) {
    logger.warn({ err, repositoryId }, 'checkout sync hint not queued; sweep will retry');
    return;
  }
  // The worker builds this job id from the database's id, so use that spelling.
  const id = canonicalUuid(repositoryId);
  await addBestEffort(
    () =>
      getPlanMirrorQueue().add(
        PLAN_MIRROR_JOB_NAMES.SYNC_CHECKOUT,
        { repositoryId: id, userId } satisfies PlanMirrorJobPayload,
        { jobId: `checkout-sync-${id}`, removeOnComplete: true, removeOnFail: true },
      ),
    'checkout sync hint not queued; sweep will retry',
    { repositoryId },
  );
}

/** Wake the worker after an API-side plan mutation. The database revision row
 *  is the durable outbox, so Redis failure must not turn an already-committed DB
 *  edit into an HTTP error; the scheduled sweep will recover it. */
export async function enqueuePlanMirrorRefresh(
  repositoryId: string,
  userId: string,
): Promise<void> {
  const id = canonicalUuid(repositoryId);
  await addBestEffort(
    () =>
      getPlanMirrorQueue().add(
        PLAN_MIRROR_JOB_NAMES.REFRESH,
        { repositoryId: id, userId } satisfies PlanMirrorJobPayload,
        {
          // UUIDs contain no colon (BullMQ reserves it in custom ids). While one
          // refresh is queued/active, later mutations only need to dirty the DB
          // revision; that job or the scheduled sweep will read the newest state.
          jobId: `plan-mirror-${id}`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
    'plan mirror refresh enqueue failed; sweep will retry',
    { repositoryId },
  );
}

/** How long a Discard request waits for the worker before it answers 503. */
export const PLAN_DISCARD_WAIT_MS = 120_000;

export async function discardUnownedPlanMerge(
  args: {
    repositoryId: string;
    userId: string;
    scratchId: string;
  },
  waitMs = PLAN_DISCARD_WAIT_MS,
): Promise<boolean> {
  const job = await boundedAdd(() =>
    getPlanMirrorQueue().add(PLAN_MIRROR_JOB_NAMES.DISCARD_UNOWNED_MERGE, args, {
      removeOnComplete: 100,
      removeOnFail: 100,
    }),
  ).catch((err: unknown) => {
    if (err instanceof QueueAddTimeoutError) throw err;
    logger.warn(
      { repositoryId: args.repositoryId, ...safeErrorDetails(err) },
      'plan discard enqueue failed',
    );
    throw new QueueUnavailableError();
  });
  // BullMQ rejects both timeouts and worker refusals with a plain Error.
  // Own the deadline and leave its timer as a backstop to remove listeners.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new HttpError(
              503,
              'Timed out waiting for the discard. It may still complete. Refresh the plan to check.',
              'plan_merge_discard_timeout',
            ),
          ),
        waitMs,
      );
    });
    const result: unknown = await Promise.race([
      job.waitUntilFinished(getPlanMirrorQueueEvents(), waitMs + 1000),
      timeout,
    ]);
    if (
      result &&
      typeof result === 'object' &&
      'discardBlocked' in result &&
      typeof result.discardBlocked === 'string'
    )
      throw new HttpError(409, result.discardBlocked, 'plan_merge_discard_blocked');
    return result === true;
  } finally {
    clearTimeout(timer);
  }
}

/** Pull is synchronous for the same reason Save is, and for one more: it is the
 *  only direction that CHANGES the local plan from outside, so the user has to
 *  see what it did before they do anything else. */
export async function pullPlanMirror(args: {
  repositoryId: string;
  userId: string;
}): Promise<PlanMirrorJobResult> {
  const queue = getPlanMirrorQueue();
  const job = await boundedAdd(() =>
    queue.add(
      PLAN_MIRROR_JOB_NAMES.PULL,
      { repositoryId: args.repositoryId, userId: args.userId } satisfies PlanMirrorJobPayload,
      { removeOnComplete: 100, removeOnFail: 100 },
    ),
  );
  return job.waitUntilFinished(getPlanMirrorQueueEvents(), 180_000) as Promise<PlanMirrorJobResult>;
}

/** Explicit Save is synchronous from the user's perspective: it does not claim
 *  success until the worker has refreshed, committed and optionally pushed. */
export async function savePlanMirror(args: {
  repositoryId: string;
  userId: string;
  push: boolean;
  pushApproval?: string;
  commitMessage?: string;
}): Promise<PlanMirrorJobResult> {
  const queue = getPlanMirrorQueue();
  const job = await boundedAdd(() =>
    queue.add(
      PLAN_MIRROR_JOB_NAMES.SAVE,
      {
        repositoryId: args.repositoryId,
        userId: args.userId,
        push: args.push,
        ...(args.pushApproval ? { pushApproval: args.pushApproval } : {}),
        ...(args.commitMessage ? { commitMessage: args.commitMessage } : {}),
      } satisfies PlanMirrorJobPayload,
      { removeOnComplete: 100, removeOnFail: 100 },
    ),
  );
  return job.waitUntilFinished(getPlanMirrorQueueEvents(), 120_000) as Promise<PlanMirrorJobResult>;
}

/** The Haive data Save waits for the worker for the same reason the plan Save does. The worker
 *  answers every outcome, a refusal and a failure included, as a result, and the job throws only for
 *  a payload it cannot read or an error nobody expected. */
export async function saveHaiveData(payload: HaiveDataSavePayload): Promise<HaiveDataSaveResult> {
  const queue = getPlanMirrorQueue();
  const job = await boundedAdd(() =>
    queue.add(
      PLAN_MIRROR_JOB_NAMES.SAVE_HAIVE_DATA,
      {
        repositoryId: payload.repositoryId,
        userId: payload.userId,
        push: payload.push,
        ...(payload.pushApproval ? { pushApproval: payload.pushApproval } : {}),
        ...(payload.commitMessage ? { commitMessage: payload.commitMessage } : {}),
      } satisfies HaiveDataSavePayload,
      { removeOnComplete: 100, removeOnFail: 100 },
    ),
  );
  return job.waitUntilFinished(getPlanMirrorQueueEvents(), 120_000) as Promise<HaiveDataSaveResult>;
}
