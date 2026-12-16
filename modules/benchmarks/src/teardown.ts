import type { ModuleTeardownContext } from '@haive/shared/module-db';
export default async function teardown(ctx: ModuleTeardownContext): Promise<void> {
  if (ctx.moduleId !== 'benchmarks') throw new Error('Benchmark teardown context mismatch');
  const db = await ctx.openDatabase();
  // The host closes this handle. No core rows, database, or artifact directories are removed.
  await db.withSchemaLock(async (tx) => {
    await tx`DROP TABLE IF EXISTS benchmark_grades, benchmark_runs, benchmark_experiments, benchmark_packs, benchmark_schema_migrations`;
    await tx`DROP FUNCTION IF EXISTS benchmark_immutable(), benchmark_experiment_transition(), benchmark_run_transition(), benchmark_grade_finalized()`;
  });
}
