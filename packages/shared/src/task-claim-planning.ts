import { TASK_CLAIM_TERMINAL_STATUSES } from './task-claims.js';
import { and, asc, eq, inArray, ne, notInArray } from 'drizzle-orm';
import { canonicalUuid, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService } from './config/config.service.js';
import { boundPlannerClaims } from './task-claim-planner-context.js';
import { boundClaimPaths, normalizeClaimPaths } from './task-claim-paths.js';

export interface PlannerClaims {
  files: string[];
  components: string[];
}
export const claimParkingEnabled = async () =>
  (await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true)) &&
  (await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, false));

/** A distinct projection even for the same owner: no task identity or authored task prose. */
export async function readPlannerClaims(db: Database, taskId: string): Promise<PlannerClaims> {
  const empty = { files: [], components: [] };
  if (!(await claimParkingEnabled())) return empty;
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { type: true, repositoryId: true },
  });
  if (task?.type !== 'workflow' || !task.repositoryId) return empty;
  const rows = await db
    .select({
      expected: schema.taskClaims.expectedFiles,
      actual: schema.taskClaims.actualFiles,
      components: schema.taskClaims.componentIds,
    })
    .from(schema.taskClaims)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaims.taskId))
    .where(
      and(
        eq(schema.taskClaims.repositoryId, task.repositoryId),
        eq(schema.tasks.repositoryId, task.repositoryId),
        ne(schema.tasks.id, taskId),
        eq(schema.tasks.type, 'workflow'),
        notInArray(schema.tasks.status, [...TASK_CLAIM_TERMINAL_STATUSES]),
      ),
    )
    .orderBy(asc(schema.taskClaims.claimedAt));
  const ids = [
    ...new Set(
      rows
        .flatMap((r) => (Array.isArray(r.components) ? r.components : []))
        .filter((id): id is string => typeof id === 'string')
        .map(canonicalUuid),
    ),
  ].filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id));
  const nodes = ids.length
    ? await db
        .select({ title: schema.planNodes.title })
        .from(schema.planNodes)
        .where(
          and(
            eq(schema.planNodes.repositoryId, task.repositoryId),
            inArray(schema.planNodes.id, ids),
          ),
        )
    : [];
  return boundPlannerClaims({
    files: normalizeClaimPaths(
      rows.flatMap((r) => [
        ...boundClaimPaths(r.expected).files,
        ...boundClaimPaths(r.actual).files,
      ]),
    ),
    components: [...new Set(nodes.map((n) => n.title))].sort(),
  });
}
