import { liveClaims } from './task-claim-live.js';
import { claimChange, publishClaimFact } from './task-claim-facts.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { and, eq, sql } from 'drizzle-orm';
import {
  boundedLockWait,
  lockRepositoryTasksKey,
  TASK_START_LOCK_TIMEOUT_MS,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import { claimsEnabled, CLAIM_WRITE_LIMITS } from './task-claims.js';
import { lockNewWorkFenceShared } from './system/maintenance.js';
import { recordClaimReleaseIn, lockClaimRepository } from './task-claim-releases.js';

/** Shared by the allocator and revival, while holding the repository claims key. Reading the
 * ledger matters after claim deletion/rotation and a backwards wall-clock adjustment. */
export function nextTaskClaimTenure(repositoryId: string) {
  return sql`greatest(clock_timestamp()::timestamp,
    (select max(claimed_at) + interval '1 microsecond' from task_claims where repository_id = ${repositoryId}::uuid),
    (select max(claimed_at) + interval '1 microsecond' from task_claim_releases where repository_id = ${repositoryId}::uuid))`;
}

// Nested revival helpers/savepoints share the outer preparation, including the gate handoff's
// markTaskRunningWithStep. No claims key may first be acquired after that handoff locks steps.
const revivals = new AsyncLocalStorage<
  ReadonlyMap<string, 'prepared' | 'observed-live-unprepared'>
>();

/** Escape the entire transaction before taking claims locks in a fresh attempt. */
export class ClaimRevivalRaced extends Error {
  // Only the transaction owner marks exhaustion; nested wrappers must first unwind to it.
  retryExhausted = false;

  constructor(readonly taskId: string) {
    super('A terminal transition raced claim revival preparation');
    this.name = 'ClaimRevivalRaced';
  }
}

/** Call before any statement that can make an ended task live. Nested savepoints inherit
 * preparation; they must let this error escape to the transaction that observed it live. */
export function assertClaimRevivalPrepared(taskId: string): void {
  if (revivals.getStore()?.get(taskId) === 'observed-live-unprepared')
    throw new ClaimRevivalRaced(taskId);
}

function prepared<T>(taskId: string, work: () => Promise<T>): Promise<T> {
  return revivals.run(new Map([...(revivals.getStore() ?? []), [taskId, 'prepared']]), work);
}
/** Before the caller's run/step/task locks, taking its shared new-work fence first. Preserve
 * an ended tenure before step resets; rotate only after the existing fenced revival succeeds.
 * Throwing/refusing work rolls both back. Ordinary live replanning keeps its tenure. */
export async function withTaskClaimRevival<T>(
  tx: DbTx,
  taskId: string,
  work: () => Promise<T>,
  force = false,
): Promise<T> {
  if (revivals.getStore()?.has(taskId)) return work();
  const task = await tx.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { type: true, repositoryId: true, status: true },
  });
  if (task?.type !== 'workflow' || !task.repositoryId) return work();
  if (!force && !['completed', 'cancelled', 'failed'].includes(task.status)) {
    return revivals.run(
      new Map([...(revivals.getStore() ?? []), [taskId, 'observed-live-unprepared']]),
      async () => {
        const result = await work();
        // No locks on the ordinary answer path. Catch an omitted guard when an ending's
        // hook has already released the current tenure, so it cannot remain live/released.
        // The switch is read only then: with claims off the forced run could not rotate.
        const released = await tx.query.taskClaimReleases.findFirst({
          columns: { holderTaskId: true },
          where: sql`exists (select 1 from task_claims c inner join tasks t on t.id = c.task_id
            and t.repository_id = c.repository_id where c.task_id = ${taskId}::uuid
            and c.repository_id = ${schema.taskClaimReleases.repositoryId}
            and c.claimed_at = ${schema.taskClaimReleases.claimedAt}
            and t.type = 'workflow' and t.status not in ('completed','cancelled','failed'))`,
        });
        if (released && (await claimsEnabled())) throw new ClaimRevivalRaced(taskId);
        return result;
      },
    );
  }
  const initialClaim = await tx.query.taskClaims.findFirst({
    where: eq(schema.taskClaims.taskId, taskId),
    columns: { repositoryId: true, claimedAt: true },
  });
  if (!initialClaim || !(await claimsEnabled())) return prepared(taskId, work);
  await boundedLockWait(tx, () => lockNewWorkFenceShared(tx), CLAIM_WRITE_LIMITS.repositoryLockMs);
  // Deletion holds the task-creation key before deleting the repository. Take it BEFORE
  // repository KEY SHARE, or a delete and revival could each wait for the other's lock.
  await boundedLockWait(
    tx,
    () => lockRepositoryTasksKey(tx, initialClaim.repositoryId),
    TASK_START_LOCK_TIMEOUT_MS,
  );
  if (!(await lockClaimRepository(tx, initialClaim.repositoryId))) return prepared(taskId, work);
  // A prior revival can rotate and end again while this attempt waits for the claims key.
  // Only the tenure read under that key may identify the claim we will rotate.
  const claim = await tx.query.taskClaims.findFirst({
    where: and(
      eq(schema.taskClaims.taskId, taskId),
      eq(schema.taskClaims.repositoryId, initialClaim.repositoryId),
    ),
    columns: { repositoryId: true, claimedAt: true },
  });
  if (!claim) return prepared(taskId, work);
  await recordClaimReleaseIn(tx, taskId);
  const released = await tx.query.taskClaimReleases.findFirst({
    columns: { holderTaskId: true },
    where: and(
      eq(schema.taskClaimReleases.repositoryId, claim.repositoryId),
      eq(schema.taskClaimReleases.claimedAt, claim.claimedAt),
    ),
  });
  // Another revival may have left this tenure live before we acquired the claims key.
  // Only a release prepares it, including a live tenure released while claims were off.
  // Without one, a terminal read in work must unwind before retrying preparation.
  if (!released)
    return revivals.run(
      new Map([...(revivals.getStore() ?? []), [taskId, 'observed-live-unprepared']]),
      work,
    );
  return prepared(taskId, async () => {
    const result = await work();
    // The existing work took ordered step locks and its task fence. Only a winning
    // rotation can publish a new tenure.
    const [rotated] = await boundedLockWait(
      tx,
      () =>
        tx.execute<{
          task_id: string;
          claimed_at: string;
        }>(sql`update task_claims c set claimed_at = ${nextTaskClaimTenure(claim.repositoryId)}
      where c.task_id = ${taskId}::uuid and c.claimed_at = ${claim.claimedAt}::timestamp
      and exists (select 1 from task_claim_releases r where r.repository_id = c.repository_id and r.claimed_at = c.claimed_at)
      and exists (select 1 from tasks t where t.id = c.task_id and t.repository_id = c.repository_id
        and t.type = 'workflow' and t.status not in ('completed','cancelled','failed'))
      returning c.task_id, c.claimed_at::text as claimed_at`),
      CLAIM_WRITE_LIMITS.lateLockMs,
    );
    if (rotated)
      await boundedLockWait(
        tx,
        async () => {
          const rows = await liveClaims(tx, claim.repositoryId);
          const source = rows.find(
            (row) => row.taskId === rotated.task_id && row.claimedAt === rotated.claimed_at,
          );
          if (!source) throw new Error('Rotated claim missing from live claims');
          const repo = await tx.query.repositories.findFirst({
            where: eq(schema.repositories.id, claim.repositoryId),
            columns: { claimHotspots: true },
          });
          await publishClaimFact(
            tx,
            claim.repositoryId,
            source,
            rows,
            repo?.claimHotspots ?? [],
            claimChange(undefined, source),
          );
        },
        CLAIM_WRITE_LIMITS.lateLockMs,
      );
    return result;
  });
}

/** Own the transaction while retaining each caller's established row-lock order. */
export async function withClaimRevival<T>(
  db: Database | DbTx,
  taskId: string,
  work: (tx: DbTx) => Promise<T>,
): Promise<T> {
  // A nested helper must unwind its outer transaction, rather than retry after its row
  // locks. Only the owner of the observed-live preparation retries, once, after rollback.
  // A second race on the forced run escapes, still retryable at the worker/API boundary.
  const nested = revivals.getStore()?.has(taskId);
  try {
    return await db.transaction((tx) => withTaskClaimRevival(tx, taskId, () => work(tx)));
  } catch (error) {
    if (nested || !(error instanceof ClaimRevivalRaced) || error.taskId !== taskId) throw error;
    try {
      return await db.transaction((tx) => withTaskClaimRevival(tx, taskId, () => work(tx), true));
    } catch (retryError) {
      if (retryError instanceof ClaimRevivalRaced && retryError.taskId === taskId)
        retryError.retryExhausted = true;
      throw retryError;
    }
  }
}
