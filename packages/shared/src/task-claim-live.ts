import { and, asc, eq, notInArray } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  boundClaimPaths,
  MAX_TASK_CLAIM_FILES,
  TASK_CLAIM_TERMINAL_STATUSES,
} from './task-claim-paths.js';

export async function liveClaims(
  db: Database | DbTx,
  repositoryId: string,
  maxFiles = MAX_TASK_CLAIM_FILES,
) {
  const rows = await db
    .select({
      taskId: schema.taskClaims.taskId,
      claimedAt: schema.taskClaims.claimedAt,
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
