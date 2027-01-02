export { projectTaskClaimEvent, type TaskClaimEventView } from './task-claim-events.js';
export {
  claimParkEnvelopeSchema,
  supersedeClaimParks,
  foldClaimParkWait,
  claimParkSourceMatches,
} from './task-claim-park.js';
export * from './task-claim-continuation.js';
export {
  boundPlannerClaims,
  buildPlannerClaimContext,
  PLANNER_CLAIM_CONTEXT_LIMITS,
} from './task-claim-planner-context.js';
export {
  claimPlanningUnits,
  recordClaimDependencies,
  type ClaimPlanningUnit,
  type SprintClaimAdmission,
} from './task-claim-dependencies.js';
export {
  readPlannerClaims,
  claimParkingEnabled,
  type PlannerClaims,
} from './task-claim-planning.js';
import { nextTaskClaimTenure } from './task-claim-revival.js';
export {
  setTaskClaimReleaseWake,
  wakeTaskClaimWaiters,
  deriveTaskClaimRelease,
  recordTaskClaimRelease,
  requestTaskClaimRelease,
  CLAIM_PR_MERGED_EVENT,
} from './task-claim-releases.js';
export {
  reconcileTaskClaimReleases,
  reconcileTaskClaimReleasesBestEffort,
  CLAIM_RELEASE_BATCH_SIZE,
} from './task-claim-reconciliation.js';
export {
  withTaskClaimRevival,
  withClaimRevival,
  assertClaimRevivalPrepared,
  ClaimRevivalRaced,
} from './task-claim-revival.js';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  boundedLockWait,
  canonicalUuid,
  LATE_LOCK_WAIT_MS,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import { CONFIG_KEYS, configService } from './config/config.service.js';
import {
  boundClaimPaths,
  CLAIM_COMPONENT_ID,
  claimOverlap,
  CLAIM_NEW_OVERLAP_EVENT,
  isClaimHotspot,
  MAX_TASK_CLAIM_FILES,
  TASK_CLAIM_TERMINAL_STATUSES,
  type TaskClaimView,
} from './task-claim-paths.js';
import { recordClaimDependencies, type SprintClaimAdmission } from './task-claim-dependencies.js';
import { logger } from './logger/index.js';

/** Durable protocol states, exported at the existing claims entry point.
 * Infer from storage to keep the closed unions identical without a database → shared cycle. */
export type TaskClaimDependencyState = typeof schema.taskClaimDependencies.$inferSelect.state;
export type TaskClaimUnitKind = typeof schema.taskClaimDependencies.$inferSelect.unitKind;
export type TaskClaimReleaseOutcome = typeof schema.taskClaimReleases.$inferSelect.outcome;
export type TaskClaimParkState = typeof schema.taskClaimParks.$inferSelect.state;

export const CLAIM_WRITE_LIMITS = {
  repositoryLockMs: 1000,
  lateLockMs: LATE_LOCK_WAIT_MS,
  maxFiles: MAX_TASK_CLAIM_FILES,
} as const;
export type ClaimWriteLimits = { [K in keyof typeof CLAIM_WRITE_LIMITS]: number };
export const CLAIM_OVERLAP_EVENT = 'task.claim_overlap_observed';
export { CLAIM_NEW_OVERLAP_EVENT, TASK_CLAIM_TERMINAL_STATUSES };
export const claimsEnabled = () =>
  configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true);

export function taskClaimsLockKey(repositoryId: string): string {
  return `task-claims:${canonicalUuid(repositoryId)}`;
}

async function liveClaims(
  db: Database | DbTx,
  repositoryId: string,
  maxFiles = MAX_TASK_CLAIM_FILES,
) {
  const rows = await db
    .select({
      taskId: schema.taskClaims.taskId,
      userId: schema.tasks.userId,
      title: schema.tasks.title,
      expectedFiles: schema.taskClaims.expectedFiles,
      actualFiles: schema.taskClaims.actualFiles,
      expectedFilesTruncated: schema.taskClaims.expectedFilesTruncated,
      actualFilesTruncated: schema.taskClaims.actualFilesTruncated,
      componentIds: schema.taskClaims.componentIds,
    })
    .from(schema.taskClaims)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaims.taskId))
    .where(
      and(
        eq(schema.taskClaims.repositoryId, repositoryId),
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.type, 'workflow'),
        notInArray(schema.tasks.status, [...TASK_CLAIM_TERMINAL_STATUSES]),
      ),
    )
    .orderBy(asc(schema.taskClaims.claimedAt));
  // Bound legacy rows too, before either overlap evaluation or API projection.
  return rows.map((row) => {
    const expected = boundClaimPaths(row.expectedFiles, maxFiles);
    const actual = boundClaimPaths(row.actualFiles, maxFiles);
    return {
      ...row,
      expectedFiles: expected.files,
      actualFiles: actual.files,
      expectedFilesTruncated: row.expectedFilesTruncated || expected.truncated,
      actualFilesTruncated: row.actualFilesTruncated || actual.truncated,
    };
  });
}

/** A stable event key, so a replay or a recurring identical set adds no row. */
function claimEventId(eventType: string, taskId: string, otherTaskId: string, files: string[]) {
  const hex = createHash('sha256')
    .update(JSON.stringify([eventType, taskId, otherTaskId, files]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function recordOverlaps(
  tx: DbTx,
  repositoryId: string,
  taskId: string,
  hotspots: string[],
  maxFiles: number,
) {
  const claims = await liveClaims(tx, repositoryId, maxFiles);
  const mutatedId = canonicalUuid(taskId);
  const index = claims.findIndex((claim) => claim.taskId === mutatedId);
  const mutated = claims[index];
  if (!mutated) return;
  // Observe this mutation against its peers, preserving the claimed_at direction:
  // the later expected files meet the earlier expected + actual files.
  // A hotspot edit or revived claim is observed only when one member of a pair is next written.
  for (let peerIndex = 0; peerIndex < claims.length; peerIndex++) {
    if (peerIndex === index) continue;
    const peer = claims[peerIndex]!;
    const [later, earlier] = peerIndex < index ? [mutated, peer] : [peer, mutated];
    const files = claimOverlap(
      later.expectedFiles,
      [...earlier.expectedFiles, ...earlier.actualFiles],
      hotspots,
    );
    if (!files.length) continue;
    // The payload retains no other user's identity: the task's ordinary Activity endpoint serves it.
    await tx
      .insert(schema.taskEvents)
      .values({
        id: claimEventId(CLAIM_OVERLAP_EVENT, later.taskId, earlier.taskId, files),
        taskId: later.taskId,
        eventType: CLAIM_OVERLAP_EVENT,
        payload: { version: 1, files, readOnly: true },
      })
      .onConflictDoNothing();
  }
}

/** One row on each task of a pair for the changed files this write newly made them share. */
async function recordNewOverlaps(
  tx: DbTx,
  repositoryId: string,
  taskId: string,
  added: string[],
  hotspots: string[],
  maxFiles: number,
) {
  if (!added.length) return;
  const claims = await liveClaims(tx, repositoryId, maxFiles);
  const mutatedId = canonicalUuid(taskId);
  const mutated = claims.find((claim) => claim.taskId === mutatedId);
  if (!mutated) return;
  for (const peer of claims) {
    if (peer === mutated) continue;
    const files = claimOverlap(added, peer.actualFiles, hotspots);
    if (!files.length) continue;
    for (const [row, other] of [
      [mutated, peer],
      [peer, mutated],
    ] as const) {
      await tx
        .insert(schema.taskEvents)
        .values({
          id: claimEventId(CLAIM_NEW_OVERLAP_EVENT, row.taskId, other.taskId, files),
          taskId: row.taskId,
          eventType: CLAIM_NEW_OVERLAP_EVENT,
          payload: {
            version: 1,
            files,
            // Another user's task stays anonymous: paths only.
            ...(row.userId === other.userId
              ? { otherTask: { id: other.taskId, title: other.title } }
              : {}),
          },
        })
        .onConflictDoNothing();
    }
  }
}

/** Steps 1 and 2 of the claim write order, inside the caller's transaction and before its plan
 * write: the repository key, then the repository row (KEY SHARE). Null when the row is gone. */
export async function lockTaskClaimRepository(
  tx: DbTx,
  repositoryId: string,
  waitMs: number,
): Promise<string[] | null> {
  await boundedLockWait(
    tx,
    async () => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repositoryId)}, 0))`,
      );
    },
    waitMs,
  );
  const [repo] = await boundedLockWait(
    tx,
    () =>
      tx
        .select({ hotspots: schema.repositories.claimHotspots })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .for('key share'),
    waitMs,
  );
  return repo?.hotspots ?? null;
}

/** Step 5 for units a release revisit moved to other paths, under lockTaskClaimRepository and the
 * caller's ownership fence. The claim only grows and keeps its tenure and components. */
export async function admitAdjustedClaimUnits(
  tx: DbTx,
  taskId: string,
  repositoryId: string,
  admission: SprintClaimAdmission,
  units: { kind: TaskClaimUnitKind; key: string; estimatedFiles: string[] }[],
  hotspots: string[],
  parking: boolean,
): Promise<void> {
  const leaf = <T>(take: () => Promise<T>) => boundedLockWait(tx, take, LATE_LOCK_WAIT_MS);
  const [claim] = await leaf(() =>
    tx
      .select({
        expectedFiles: schema.taskClaims.expectedFiles,
        truncated: schema.taskClaims.expectedFilesTruncated,
      })
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, taskId))
      .for('no key update'),
  );
  if (!claim) {
    logger.warn({ taskId }, 'adjusted claim paths not admitted: the task has no claim');
    return;
  }
  const adjusted = units.map((unit) => {
    const { files, truncated } = boundClaimPaths(unit.estimatedFiles);
    return { kind: unit.kind, key: unit.key, files, incomplete: truncated || !files.length };
  });
  const held = boundClaimPaths(claim.expectedFiles);
  const paths = boundClaimPaths(units.flatMap((unit) => unit.estimatedFiles));
  const added = paths.files.filter((file) => !held.files.includes(file));
  // Cut the additions, not the union: a sorted cap would drop paths the task already holds.
  const room = MAX_TASK_CLAIM_FILES - held.files.length;
  await leaf(() =>
    tx
      .update(schema.taskClaims)
      .set({
        expectedFiles: boundClaimPaths([...held.files, ...added.slice(0, room)]).files,
        expectedFilesTruncated:
          claim.truncated || held.truncated || paths.truncated || added.length > room,
      })
      .where(eq(schema.taskClaims.taskId, taskId)),
  );
  if (parking)
    await leaf(() =>
      recordClaimDependencies(
        tx,
        taskId,
        repositoryId,
        { ...admission, units: adjusted },
        hotspots,
      ),
    );
  await leaf(() => recordOverlaps(tx, repositoryId, taskId, hotspots, MAX_TASK_CLAIM_FILES));
}

type ClaimInput = {
  taskId: string;
  expectedFiles: string[];
  componentIds: string[];
  /** Recovery may have only the retained bounded files, but must keep their omission visible. */
  expectedFilesTruncated?: boolean;
};
type Guard = (tx: DbTx) => Promise<void>;

/** Repository key -> repository KEY SHARE -> caller's owned step/task -> claim/event rows.
 * Callers can persist the sprint plan in beforeWrite, in this same transaction. */
async function mutateClaim(
  db: Database,
  taskId: string,
  write: (tx: DbTx, repositoryId: string) => Promise<void>,
  beforeWrite: Guard | undefined,
  limits: ClaimWriteLimits,
  afterWrite?: (tx: DbTx, repositoryId: string, hotspots: string[]) => Promise<void>,
) {
  if (!(await claimsEnabled())) return;
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, type: true },
  });
  if (!task?.repositoryId || task.type !== 'workflow') return;
  const repositoryId = task.repositoryId;
  await db.transaction(async (tx) => {
    const hotspots = await lockTaskClaimRepository(tx, repositoryId, limits.repositoryLockMs);
    if (!hotspots || !(await claimsEnabled())) return;
    // The planning callback takes the step/task fence and writes DAG rows; bound each wait
    // so a concurrent task delete or Retry cannot pin the repository observation transaction.
    if (beforeWrite) await boundedLockWait(tx, () => beforeWrite(tx), limits.lateLockMs);
    const current = await tx.query.tasks.findFirst({
      where: and(
        eq(schema.tasks.id, taskId),
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.type, 'workflow'),
        notInArray(schema.tasks.status, [...TASK_CLAIM_TERMINAL_STATUSES]),
      ),
      columns: { id: true },
    });
    if (!current) return;
    await boundedLockWait(tx, () => write(tx, repositoryId), limits.lateLockMs);
    if (afterWrite)
      await boundedLockWait(tx, () => afterWrite(tx, repositoryId, hotspots), limits.lateLockMs);
    // Foreign task event FKs must not wait indefinitely behind a concurrent task deletion.
    await boundedLockWait(
      tx,
      () => recordOverlaps(tx, repositoryId, taskId, hotspots, limits.maxFiles),
      limits.lateLockMs,
    );
  });
}

/** Called under the repository claims key on both replanning and actual-file refresh. */
function currentOrNextTaskClaimTenure(repositoryId: string) {
  return sql`case when exists (select 1 from task_claim_releases r
    where r.repository_id = task_claims.repository_id and r.claimed_at = task_claims.claimed_at)
    then ${nextTaskClaimTenure(repositoryId)} else task_claims.claimed_at end`;
}

export async function writeTaskClaim(
  db: Database,
  input: ClaimInput,
  beforeWrite?: Guard,
  limits: Partial<ClaimWriteLimits> = {},
  afterWrite?: (tx: DbTx, repositoryId: string, hotspots: string[]) => Promise<void>,
): Promise<void> {
  const maxFiles = limits.maxFiles ?? MAX_TASK_CLAIM_FILES;
  await mutateClaim(
    db,
    input.taskId,
    async (tx, repositoryId) => {
      const { files: expectedFiles, truncated } = boundClaimPaths(input.expectedFiles, maxFiles);
      const expectedFilesTruncated = input.expectedFilesTruncated === true || truncated;
      const componentIds = [...new Set(input.componentIds.map(canonicalUuid))].sort();
      await tx
        .insert(schema.taskClaims)
        .values({
          taskId: input.taskId,
          repositoryId,
          expectedFiles,
          expectedFilesTruncated,
          componentIds,
          claimedAt: nextTaskClaimTenure(repositoryId),
        })
        .onConflictDoUpdate({
          target: schema.taskClaims.taskId,
          set: {
            expectedFiles,
            expectedFilesTruncated,
            componentIds,
            claimedAt: currentOrNextTaskClaimTenure(repositoryId),
          },
        });
    },
    beforeWrite,
    { ...CLAIM_WRITE_LIMITS, ...limits },
    afterWrite,
  );
}

export async function refreshTaskClaim(
  db: Database,
  taskId: string,
  files: string[],
  readAt: Date,
  beforeWrite?: Guard,
  limits: Partial<ClaimWriteLimits> = {},
): Promise<void> {
  if (!(await claimsEnabled())) return;
  const claim = await db.query.taskClaims.findFirst({
    where: eq(schema.taskClaims.taskId, taskId),
    columns: { taskId: true },
  });
  if (!claim) return;
  const maxFiles = limits.maxFiles ?? MAX_TASK_CLAIM_FILES;
  const actual = boundClaimPaths(files, maxFiles);
  let added: string[] = [];
  await mutateClaim(
    db,
    taskId,
    async (tx, repositoryId) => {
      const [previous] = await tx
        .select({ actualFiles: schema.taskClaims.actualFiles })
        .from(schema.taskClaims)
        .where(eq(schema.taskClaims.taskId, taskId));
      const before = new Set(boundClaimPaths(previous?.actualFiles ?? [], maxFiles).files);
      added = actual.files.filter((file) => !before.has(file));
      await tx
        .update(schema.taskClaims)
        .set({
          claimedAt: currentOrNextTaskClaimTenure(repositoryId),
          actualFiles: actual.files,
          actualFilesTruncated: actual.truncated,
          actualFilesReadAt: readAt,
        })
        .where(eq(schema.taskClaims.taskId, taskId));
    },
    beforeWrite,
    { ...CLAIM_WRITE_LIMITS, ...limits },
    (tx, repositoryId, hotspots) =>
      recordNewOverlaps(tx, repositoryId, taskId, added, hotspots, maxFiles),
  );
}

/** Only this projection crosses the API boundary. No foreign task or component identifiers. */
export async function readTaskClaims(
  db: Database,
  taskId: string,
  userId: string,
  maxFiles = MAX_TASK_CLAIM_FILES,
): Promise<TaskClaimView[]> {
  if (!(await claimsEnabled())) return [];
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)),
    columns: { repositoryId: true, type: true },
  });
  if (!task?.repositoryId || task.type !== 'workflow') return [];
  const [claims, repo] = await Promise.all([
    liveClaims(db, task.repositoryId, maxFiles),
    db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { claimHotspots: true },
    }),
  ]);
  const ids = [...new Set(claims.flatMap((c) => c.componentIds).map(canonicalUuid))].filter((id) =>
    CLAIM_COMPONENT_ID.test(id),
  );
  const nodes = ids.length
    ? await db
        .select({ id: schema.planNodes.id, title: schema.planNodes.title })
        .from(schema.planNodes)
        .where(
          and(
            eq(schema.planNodes.repositoryId, task.repositoryId),
            inArray(schema.planNodes.id, ids),
          ),
        )
    : [];
  const names = new Map(nodes.map((n) => [n.id, n.title]));
  const componentNames = (nodeIds: string[]) =>
    nodeIds.map(canonicalUuid).flatMap((id) => (names.has(id) ? [names.get(id)!] : []));
  const selfIndex = claims.findIndex((c) => c.taskId === taskId);
  const self = claims[selfIndex];
  return claims.flatMap((other, index) => {
    if (other.taskId === taskId) return [];
    const earlier = selfIndex >= 0 && index < selfIndex;
    const overlapIncomplete = self
      ? self.expectedFilesTruncated ||
        other.expectedFilesTruncated ||
        (earlier ? other.actualFilesTruncated : self.actualFilesTruncated)
      : false;
    const files = self
      ? earlier
        ? claimOverlap(
            self.expectedFiles,
            [...other.expectedFiles, ...other.actualFiles],
            repo?.claimHotspots ?? [],
          )
        : claimOverlap(
            other.expectedFiles,
            [...self.expectedFiles, ...self.actualFiles],
            repo?.claimHotspots ?? [],
          )
      : [];
    return [
      {
        ...(other.userId === userId ? { task: { id: other.taskId, title: other.title } } : {}),
        expectedFiles: other.expectedFiles,
        actualFiles: other.actualFiles,
        expectedFilesTruncated: other.expectedFilesTruncated,
        actualFilesTruncated: other.actualFilesTruncated,
        overlapIncomplete,
        components: componentNames(other.componentIds),
        overlappingFiles: files,
        sharedComponents: componentNames(
          other.componentIds.filter((id) => self?.componentIds.includes(id)),
        ),
        priority: self
          ? earlier
            ? ('earlier' as const)
            : ('later' as const)
          : ('unclaimed' as const),
      },
    ];
  });
}

/** What one later claim changed, as the holder's agent may see it. No ids, and a title only for the
 * reader's own task. */
export interface WaiterChange {
  title?: string;
  files: string[];
  truncated: boolean;
}

/** Changes by claims made after this task's, waiters that touched a file it claims first. */
export async function readWaiterChanges(
  db: Database,
  taskId: string,
  maxFiles = MAX_TASK_CLAIM_FILES,
): Promise<WaiterChange[]> {
  if (!(await claimsEnabled())) return [];
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, type: true, userId: true },
  });
  if (!task?.repositoryId || task.type !== 'workflow') return [];
  const claims = await liveClaims(db, task.repositoryId, maxFiles);
  const id = canonicalUuid(taskId);
  const index = claims.findIndex((claim) => claim.taskId === id);
  const self = claims[index];
  if (!self) return [];
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { claimHotspots: true },
  });
  const mine = new Set([...self.expectedFiles, ...self.actualFiles]);
  return claims
    .slice(index + 1)
    .flatMap((waiter) => {
      const files = waiter.actualFiles.filter(
        (file) => !isClaimHotspot(file, repo?.claimHotspots ?? []),
      );
      if (!files.length) return [];
      const shared = files.filter((file) => mine.has(file));
      return [
        {
          shared: shared.length > 0,
          change: {
            ...(waiter.userId === task.userId ? { title: waiter.title } : {}),
            files: [...shared, ...files.filter((file) => !mine.has(file))],
            truncated: waiter.actualFilesTruncated,
          },
        },
      ];
    })
    .sort((a, b) => Number(b.shared) - Number(a.shared))
    .map((entry) => entry.change);
}

export { enqueueClaimParkPoll } from './task-claim-park.js';

export {
  holderWaitingOnPerson,
  holderIdleThresholdMinutes,
  readHolderPersonWaits,
} from './task-claim-holder-idle.js';
export {
  readTaskClaimPark,
  claimParkStateSql,
  withClaimParkStates,
} from './task-claim-park-view.js';
