import { liveClaims } from './task-claim-live.js';
import { publishClaimFact } from './task-claim-facts.js';
import { getTableColumns, and, desc, eq, inArray, sql } from 'drizzle-orm';
import { boundedLockWait, schema, type Database, type DbTx } from '@haive/database';
import { claimParkingEnabled } from './task-claim-planning.js';
import { claimsEnabled, CLAIM_WRITE_LIMITS, taskClaimsLockKey } from './task-claims.js';
import { logger, safeErrorDetails } from './logger/index.js';
import { fullCommitSha } from './forge/types.js';
import { MERGE_LANDED_EVENT, readLandedMerge } from './merge-left-open.js';

export interface ClaimWaiterWake {
  parkId: string;
  taskId: string;
  userId: string;
  stepId: string;
  round: number;
  epoch: number;
}
let releaseWake: ((waiter: ClaimWaiterWake) => Promise<void>) | undefined;
export function setTaskClaimReleaseWake(
  wake: ((waiter: ClaimWaiterWake) => Promise<void>) | undefined,
): void {
  releaseWake = wake;
}
/** Ledger facts are committed before this read, with no holder/repository lock held.
 * Wake only the waiter's current structural park, never expose holder identity in a job. */
export async function wakeTaskClaimWaiters(
  db: Database,
  holderTaskId: string,
  wake: (waiter: ClaimWaiterWake) => Promise<void>,
): Promise<void> {
  if (!(await claimParkingEnabled())) return;
  const waiters = await db
    .selectDistinct({
      parkId: schema.taskClaimParks.id,
      taskId: schema.tasks.id,
      userId: schema.tasks.userId,
      stepId: schema.taskSteps.stepId,
      round: schema.taskSteps.round,
      epoch: schema.tasks.orchestrationEpoch,
    })
    .from(schema.taskClaimDependencies)
    .innerJoin(
      schema.taskClaimParks,
      and(
        eq(schema.taskClaimParks.waiterTaskId, schema.taskClaimDependencies.waiterTaskId),
        eq(
          schema.taskClaimParks.planningGeneration,
          schema.taskClaimDependencies.planningGeneration,
        ),
      ),
    )
    .innerJoin(
      schema.taskSteps,
      and(
        eq(schema.taskSteps.id, schema.taskClaimParks.taskStepId),
        eq(schema.taskSteps.claimWaitId, schema.taskClaimParks.id),
      ),
    )
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaimParks.waiterTaskId))
    .where(
      and(
        eq(schema.taskClaimDependencies.holderTaskId, holderTaskId),
        eq(schema.taskClaimDependencies.state, 'unresolved'),
        inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
        eq(schema.tasks.status, 'running'),
        sql`${schema.tasks.deadAt} IS NULL`,
        sql`${schema.taskSteps.waitingStartedAt} IS NOT NULL`,
        eq(schema.tasks.currentStepId, schema.taskSteps.stepId),
        eq(schema.tasks.currentRound, schema.taskSteps.round),
      ),
    );
  for (const waiter of waiters) {
    try {
      await wake(waiter);
    } catch (error) {
      logger.warn(
        { taskId: waiter.taskId, code: safeErrorDetails(error).code ?? 'UNKNOWN' },
        'claim release wake deferred to park poll',
      );
    }
  }
}

export const CLAIM_PR_MERGED_EVENT = 'task.pr_merged';
const ended = ['completed', 'cancelled', 'failed'] as const;
type Event = { eventType: string; payload: Record<string, unknown> | null };
type Release = Pick<
  typeof schema.taskClaimReleases.$inferInsert,
  'outcome' | 'landedCommit' | 'landedBase'
>;

/** Only immutable host observations prove landing. A failed/cancelled ending always takes the
 * no-sync path, even if the task left a separate committed-merge report. Events are oldest first. */
export function deriveTaskClaimRelease(status: string, events: readonly Event[]): Release {
  const noLanding: Release = {
    outcome: 'ended_without_landing',
    landedCommit: null,
    landedBase: null,
  };
  if (status !== 'completed') return noLanding;
  let result = noLanding;
  for (const event of events) {
    if (event.eventType === MERGE_LANDED_EVENT) {
      const landed = readLandedMerge(event.payload);
      if (landed && landed.mergeStage !== 'base-sync')
        result = {
          outcome: 'landed',
          landedCommit: landed.baseShaAfter,
          landedBase: landed.landedOn,
        };
    } else if (
      event.eventType === CLAIM_PR_MERGED_EVENT &&
      event.payload?.version === 1 &&
      typeof event.payload.prUrl === 'string' &&
      event.payload.prUrl.length > 0
    ) {
      result = {
        outcome: 'landed',
        landedCommit: fullCommitSha(event.payload.mergeCommit) ?? null,
        landedBase: null,
      };
    }
  }
  return result;
}

export async function lockClaimRepository(tx: DbTx, repositoryId: string): Promise<boolean> {
  await boundedLockWait(
    tx,
    async () => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repositoryId)}, 0))`,
      );
    },
    CLAIM_WRITE_LIMITS.repositoryLockMs,
  );
  const [repo] = await boundedLockWait(
    tx,
    () =>
      tx
        .select({ id: schema.repositories.id })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .for('key share'),
    CLAIM_WRITE_LIMITS.repositoryLockMs,
  );
  return repo !== undefined;
}

/** Caller holds only the claims key and repository KEY SHARE, never task or step locks. */
export async function recordClaimReleaseIn(tx: DbTx, taskId: string): Promise<boolean> {
  const [holder] = await tx
    .select({
      ...getTableColumns(schema.taskClaims),
      userId: schema.tasks.userId,
      status: schema.tasks.status,
      // Legacy poll observations are durable task columns too. Compare at PostgreSQL precision.
      legacyPrMerged: sql<boolean>`${schema.tasks.prState} = 'merged' and ${schema.tasks.prMergedAt} >= ${schema.taskClaims.claimedAt}`,
    })
    .from(schema.taskClaims)
    .innerJoin(
      schema.tasks,
      and(
        eq(schema.tasks.id, schema.taskClaims.taskId),
        eq(schema.tasks.repositoryId, schema.taskClaims.repositoryId),
      ),
    )
    .where(
      and(
        eq(schema.taskClaims.taskId, taskId),
        eq(schema.tasks.type, 'workflow'),
        inArray(schema.tasks.status, ended),
      ),
    );
  if (!holder) return false;
  const existing = await tx.query.taskClaimReleases.findFirst({
    where: and(
      eq(schema.taskClaimReleases.repositoryId, holder.repositoryId),
      eq(schema.taskClaimReleases.claimedAt, holder.claimedAt),
    ),
    columns: { holderTaskId: true },
  });
  if (existing) return false;
  // Read only relevant landing facts, bounded independently of a task's total activity. A reset
  // never removes them; a new tenure cannot inherit them. Latest feature/squash observation wins.
  const events = await tx
    .select({ eventType: schema.taskEvents.eventType, payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        sql`(${schema.taskEvents.payload}->>'claimTenure' = ${holder.claimedAt}
        or (${schema.taskEvents.payload}->>'claimTenure' is null and ${schema.taskEvents.createdAt} >= ${holder.claimedAt}::timestamp))`,
        sql`(${schema.taskEvents.eventType} = ${CLAIM_PR_MERGED_EVENT} or
        (${schema.taskEvents.eventType} = ${MERGE_LANDED_EVENT} and coalesce(${schema.taskEvents.payload}->>'mergeStage', 'feature') = 'feature'))`,
      ),
    )
    .orderBy(desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id))
    .limit(1);
  const facts = events.reverse();
  let release = deriveTaskClaimRelease(holder.status, facts);
  if (release.outcome !== 'landed' && holder.status === 'completed' && holder.legacyPrMerged)
    release = { outcome: 'landed', landedCommit: null, landedBase: null };
  const inserted = await boundedLockWait(
    tx,
    () =>
      tx
        .insert(schema.taskClaimReleases)
        .values({
          repositoryId: holder.repositoryId,
          claimedAt: holder.claimedAt,
          holderTaskId: holder.taskId,
          ...release,
        })
        .onConflictDoNothing()
        .returning({ holder: schema.taskClaimReleases.holderTaskId }),
    CLAIM_WRITE_LIMITS.lateLockMs,
  );
  if (!inserted.length) return false;
  await boundedLockWait(
    tx,
    async () => {
      const repo = await tx.query.repositories.findFirst({
        where: eq(schema.repositories.id, holder.repositoryId),
        columns: { claimHotspots: true },
      });
      await publishClaimFact(
        tx,
        holder.repositoryId,
        holder,
        await liveClaims(tx, holder.repositoryId),
        repo?.claimHotspots ?? [],
        release.outcome,
      );
    },
    CLAIM_WRITE_LIMITS.lateLockMs,
  );
  return true;
}

/** Own short transaction AFTER terminal commit. Only the history FK takes KEY SHARE on the ended task.
 * Hook, reconciliation and revival serialize on the same repository key. */
export async function recordTaskClaimRelease(db: Database, taskId: string): Promise<boolean> {
  if (!(await claimsEnabled())) return false;
  const claim = await db.query.taskClaims.findFirst({
    where: eq(schema.taskClaims.taskId, taskId),
    columns: { repositoryId: true },
  });
  if (!claim) return false;
  const written = await db.transaction(async (tx) => {
    if (!(await lockClaimRepository(tx, claim.repositoryId)) || !(await claimsEnabled()))
      return false;
    return recordClaimReleaseIn(tx, taskId);
  });
  if (written && releaseWake) {
    try {
      if (await claimParkingEnabled()) await wakeTaskClaimWaiters(db, taskId, releaseWake);
    } catch (error) {
      logger.warn(
        { code: safeErrorDetails(error).code ?? 'UNKNOWN' },
        'claim wake read deferred to park poll',
      );
    }
  }
  return written;
}

/** Terminal transitions never await bookkeeping. A lost request is repaired at boot/minute sweep. */
export function requestTaskClaimRelease(db: Database | (() => Database), taskId: string): void {
  void Promise.resolve()
    .then(() => recordTaskClaimRelease(typeof db === 'function' ? db() : db, taskId))
    .catch((error: unknown) => {
      logger.warn(
        { taskId, code: safeErrorDetails(error).code ?? 'UNKNOWN' },
        'claim release deferred to reconciliation',
      );
    });
}
