import { and, eq, lt, ne, notInArray, sql } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import type { SprintPlan } from './schemas/dag.js';
import {
  boundClaimPaths,
  claimOverlap,
  MAX_TASK_CLAIM_FILES,
  TASK_CLAIM_TERMINAL_STATUSES,
} from './task-claim-paths.js';

export const MAX_CLAIM_DEPENDENCY_FILES = MAX_TASK_CLAIM_FILES;
export interface ClaimPlanningUnit {
  kind: 'dag_issue' | 'single';
  key: string;
  files: string[];
  incomplete: boolean;
}
export interface SprintClaimAdmission {
  version: 1;
  planningGeneration: string;
  sourceGeneration: number;
  state: 'verified' | 'unverified';
  claimWritten: boolean;
  units: ClaimPlanningUnit[];
}
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Effective mode comes from the user's choice, not the planner's retained JSON. */
export function claimPlanningUnits(
  plan: SprintPlan,
  mode: 'single' | 'dag',
  maxFiles = MAX_TASK_CLAIM_FILES,
): ClaimPlanningUnit[] {
  const unit = (kind: ClaimPlanningUnit['kind'], key: string, hints: unknown) => {
    const { files, truncated } = boundClaimPaths(strings(hints), maxFiles);
    return { kind, key, files, incomplete: truncated || files.length === 0 };
  };
  if (mode === 'single')
    return [
      unit(
        'single',
        'spec',
        plan.mode === 'dag'
          ? plan.issues.flatMap((i) => strings(i.estimated_files))
          : plan.estimated_files,
      ),
    ];
  return plan.issues.map((i) => unit('dag_issue', i.id, i.estimated_files));
}
interface Holder {
  taskId: string;
  claimedAt: string;
  expectedFiles: string[];
  actualFiles: string[];
}
/** PostgreSQL timestamp without time zone in string mode; pad, never round through Date. */
const exactTenure = (value: string) => {
  const [whole, fraction = ''] = value.replace('T', ' ').split('.');
  return `${whole}.${fraction.padEnd(6, '0')}`;
};
export function deriveClaimDependencies(
  units: ClaimPlanningUnit[],
  waiterClaimedAt: string,
  holders: Holder[],
  hotspots: string[],
  maxFiles = MAX_CLAIM_DEPENDENCY_FILES,
) {
  return units.flatMap((unit) =>
    holders.flatMap((holder) => {
      if (exactTenure(holder.claimedAt) >= exactTenure(waiterClaimedAt)) return [];
      const overlapFiles = claimOverlap(
        unit.files,
        [
          ...boundClaimPaths(holder.expectedFiles).files,
          ...boundClaimPaths(holder.actualFiles).files,
        ],
        hotspots,
      ).slice(0, maxFiles);
      return overlapFiles.length
        ? [
            {
              unitKind: unit.kind,
              unitKey: unit.key,
              holderTaskId: holder.taskId,
              holderClaimedAt: holder.claimedAt,
              overlapFiles,
            },
          ]
        : [];
    }),
  );
}

/** Caller holds repository claim key, repository KEY SHARE, plan and owned step/task fence.
 * SQL makes the ordering decision at PostgreSQL precision. No component creates an edge. */
export async function recordClaimDependencies(
  tx: DbTx,
  taskId: string,
  repositoryId: string,
  admission: SprintClaimAdmission,
  hotspots: string[],
): Promise<{ incomplete: boolean }> {
  const [waiter] = await tx
    .select({ claimedAt: schema.taskClaims.claimedAt })
    .from(schema.taskClaims)
    .where(eq(schema.taskClaims.taskId, taskId));
  if (!waiter) throw new Error('Claim admission has no waiter tenure');
  const holders = await tx
    .select({
      taskId: schema.taskClaims.taskId,
      claimedAt: schema.taskClaims.claimedAt,
      expectedFiles: schema.taskClaims.expectedFiles,
      actualFiles: schema.taskClaims.actualFiles,
      expectedFilesTruncated: schema.taskClaims.expectedFilesTruncated,
      actualFilesTruncated: schema.taskClaims.actualFilesTruncated,
    })
    .from(schema.taskClaims)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaims.taskId))
    .where(
      and(
        eq(schema.taskClaims.repositoryId, repositoryId),
        eq(schema.tasks.repositoryId, repositoryId),
        ne(schema.taskClaims.taskId, taskId),
        eq(schema.tasks.type, 'workflow'),
        notInArray(schema.tasks.status, [...TASK_CLAIM_TERMINAL_STATUSES]),
        lt(schema.taskClaims.claimedAt, sql`${waiter.claimedAt}::timestamp`),
      ),
    )
    .orderBy(schema.taskClaims.claimedAt);
  await tx
    .update(schema.taskClaimDependencies)
    .set({ state: 'superseded', resolvedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(schema.taskClaimDependencies.waiterTaskId, taskId),
        ne(schema.taskClaimDependencies.planningGeneration, admission.planningGeneration),
        eq(schema.taskClaimDependencies.state, 'unresolved'),
      ),
    );
  // Coverage includes holders with no retained overlap: an omitted file may hide an edge.
  const incomplete = holders.some(
    (holder) =>
      holder.expectedFilesTruncated ||
      holder.actualFilesTruncated ||
      boundClaimPaths(holder.expectedFiles).truncated ||
      boundClaimPaths(holder.actualFiles).truncated,
  );
  const edges = deriveClaimDependencies(admission.units, waiter.claimedAt, holders, hotspots);
  // Repair/recovery in the same generation is idempotent and preserves resolved history.
  for (const edge of edges)
    await tx
      .insert(schema.taskClaimDependencies)
      .values({
        ...edge,
        waiterTaskId: taskId,
        repositoryId,
        planningGeneration: admission.planningGeneration,
      })
      .onConflictDoNothing();
  return { incomplete };
}
