import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { claimsEnabled } from './task-claims.js';
import { logger, safeErrorDetails } from './logger/index.js';
import { recordTaskClaimRelease } from './task-claim-releases.js';
export const CLAIM_RELEASE_BATCH_SIZE = 100;
const ended = ['completed', 'cancelled', 'failed'] as const;
export async function reconcileTaskClaimReleases(
  db: Database,
  { batchSize = CLAIM_RELEASE_BATCH_SIZE } = {},
): Promise<number> {
  if (!(await claimsEnabled())) return 0;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new RangeError('batchSize must be a positive integer');
  const candidates = await db
    .select({ taskId: schema.taskClaims.taskId })
    .from(schema.taskClaims)
    .innerJoin(
      schema.tasks,
      and(
        eq(schema.tasks.id, schema.taskClaims.taskId),
        eq(schema.tasks.repositoryId, schema.taskClaims.repositoryId),
      ),
    )
    .innerJoin(schema.repositories, eq(schema.repositories.id, schema.taskClaims.repositoryId))
    .leftJoin(
      schema.taskClaimReleases,
      and(
        eq(schema.taskClaimReleases.repositoryId, schema.taskClaims.repositoryId),
        eq(schema.taskClaimReleases.claimedAt, schema.taskClaims.claimedAt),
      ),
    )
    .where(
      and(
        eq(schema.tasks.type, 'workflow'),
        inArray(schema.tasks.status, ended),
        isNull(schema.taskClaimReleases.holderTaskId),
      ),
    )
    .orderBy(asc(schema.tasks.completedAt), asc(schema.taskClaims.taskId))
    .limit(batchSize);
  let written = 0;
  for (const { taskId } of candidates) {
    try {
      if (await recordTaskClaimRelease(db, taskId)) written++;
    } catch (error) {
      logger.warn(
        { taskId, code: safeErrorDetails(error).code ?? 'UNKNOWN' },
        'claim release reconciliation deferred',
      );
    }
  }
  return written;
}

export async function reconcileTaskClaimReleasesBestEffort(db: Database): Promise<void> {
  try {
    await reconcileTaskClaimReleases(db);
  } catch (error) {
    logger.warn(
      { code: safeErrorDetails(error).code ?? 'UNKNOWN' },
      'claim release sweep deferred',
    );
  }
}
