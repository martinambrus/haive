import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';

/** Shared production queries; the benchmark seed reader compiles its allowlist from these builders. */
export function readPlanBuildTask(db: Database, taskId: string) {
  return db
    .select({
      repositoryId: schema.tasks.repositoryId,
      description: schema.tasks.description,
      metadata: schema.tasks.metadata,
    })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .limit(1);
}

export function readPlanBuildRepositoryName(db: Database, repositoryId: string) {
  return db
    .select({ name: schema.repositories.name })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1);
}

export function readPlanInputsRow(db: Database, taskId: string) {
  return db
    .select({ id: schema.taskSteps.id, output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, '00-plan-inputs')))
    .limit(1);
}
