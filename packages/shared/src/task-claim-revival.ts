import { AsyncLocalStorage } from 'node:async_hooks';
import { eq, sql } from 'drizzle-orm';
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
const revivals = new AsyncLocalStorage<ReadonlySet<string>>();
/** Before the caller's run/step/task locks, taking its shared new-work fence first. Preserve
 * an ended tenure before step resets; rotate only after the existing fenced revival succeeds.
 * Throwing/refusing work rolls both back. Ordinary live replanning keeps its tenure. */
export async function withTaskClaimRevival<T>(
  tx: DbTx,
  taskId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (revivals.getStore()?.has(taskId)) return work();
  const task = await tx.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { type: true, repositoryId: true, status: true },
  });
  if (
    task?.type !== 'workflow' ||
    !task.repositoryId ||
    !['completed', 'cancelled', 'failed'].includes(task.status)
  )
    return work();
  const claim = await tx.query.taskClaims.findFirst({
    where: eq(schema.taskClaims.taskId, taskId),
    columns: { repositoryId: true, claimedAt: true },
  });
  if (!claim || !(await claimsEnabled())) return work();
  await boundedLockWait(tx, () => lockNewWorkFenceShared(tx), CLAIM_WRITE_LIMITS.repositoryLockMs);
  // Deletion holds the task-creation key before deleting the repository. Take it BEFORE
  // repository KEY SHARE, or a delete and revival could each wait for the other's lock.
  await boundedLockWait(
    tx,
    () => lockRepositoryTasksKey(tx, claim.repositoryId),
    TASK_START_LOCK_TIMEOUT_MS,
  );
  if (!(await lockClaimRepository(tx, claim.repositoryId))) return work();
  await recordClaimReleaseIn(tx, taskId);
  return revivals.run(new Set([...(revivals.getStore() ?? []), taskId]), async () => {
    const result = await work();
    // The existing work took ordered step locks and its task fence; the claim leaf goes LAST.
    await boundedLockWait(
      tx,
      () =>
        tx.execute(sql`update task_claims c set claimed_at = ${nextTaskClaimTenure(claim.repositoryId)}
      where c.task_id = ${taskId}::uuid and c.claimed_at = ${claim.claimedAt}::timestamp
      and exists (select 1 from task_claim_releases r where r.repository_id = c.repository_id and r.claimed_at = c.claimed_at)
      and exists (select 1 from tasks t where t.id = c.task_id and t.repository_id = c.repository_id
        and t.type = 'workflow' and t.status not in ('completed','cancelled','failed'))`),
      CLAIM_WRITE_LIMITS.lateLockMs,
    );
    return result;
  });
}

/** Own the transaction while retaining each caller's established row-lock order. */
export function withClaimRevival<T>(
  db: Database | DbTx,
  taskId: string,
  work: (tx: DbTx) => Promise<T>,
): Promise<T> {
  return db.transaction((tx) => withTaskClaimRevival(tx, taskId, () => work(tx)));
}
