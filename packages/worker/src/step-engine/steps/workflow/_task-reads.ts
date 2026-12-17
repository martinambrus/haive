import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';

/** Shared production query/projections; offline readers compile their allowlist from these
 * same builders rather than maintaining copies of SQL or its positional wire columns. */
export function readTriageTask(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: {
      title: true,
      description: true,
      metadata: true,
      repositoryId: true,
      derivedRunPlan: true,
      executionPath: true,
      broadAudit: true,
    },
  });
}
export function readImplementationTask(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true },
  });
}
export function readTaskEnvTemplateId(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { envTemplateId: true },
  });
}
export function readRoleTaskColumns(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { dataEdgePlan: true, executionPath: true, runListSnapshot: true },
  });
}
export function readPlanImpactTask(db: Database, taskId: string) {
  return db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .limit(1);
}
export function readPlanNodeLinks(db: Database, taskId: string) {
  return db
    .select({ nodeId: schema.planNodeTasks.nodeId, title: schema.planNodes.title })
    .from(schema.planNodeTasks)
    .innerJoin(schema.planNodes, eq(schema.planNodes.id, schema.planNodeTasks.nodeId))
    .where(eq(schema.planNodeTasks.taskId, taskId));
}
export function readImplementationRepository(db: Database, repositoryId: string) {
  return db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { checksInImplementation: true },
  });
}
