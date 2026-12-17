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
export function readImplementationRepository(db: Database, repositoryId: string) {
  return db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { checksInImplementation: true },
  });
}
