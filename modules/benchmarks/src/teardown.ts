import type { ModuleTeardownContext } from '@haive/shared/module-db';
export default async function teardown(ctx: ModuleTeardownContext): Promise<void> {
  if (ctx.moduleId !== 'benchmarks') throw new Error('Benchmark teardown context mismatch');
  const db = await ctx.openDatabase();
  // The host closes this handle. No core rows, database, or artifact directories are removed.
  await db.withSchemaLock(async (tx) => {
    await tx`DROP VIEW IF EXISTS benchmark_admission_ledger`;
    await tx`DROP TABLE IF EXISTS benchmark_call_reservations, benchmark_judge_observations, benchmark_grades, benchmark_runs, benchmark_experiments, benchmark_packs, benchmark_schema_migrations`;
    await tx`DROP FUNCTION IF EXISTS benchmark_calibration_source_insert(), benchmark_immutable(), benchmark_experiment_transition(), benchmark_run_transition(), benchmark_grade_finalized()`;
    await tx`DROP FUNCTION IF EXISTS benchmark_usage_valid(jsonb), benchmark_admission_policy_valid(jsonb), benchmark_judge_request_valid(jsonb), benchmark_judge_result_valid(jsonb,jsonb,integer), benchmark_reservation_admit(), benchmark_judge_insert(), benchmark_call_reserve(), benchmark_judge_transition(), benchmark_run_admission_lock()`;
  });
}
