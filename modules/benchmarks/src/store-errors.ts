import postgres from 'postgres';

export type BenchmarkStoreErrorCode =
  | 'experiment_missing'
  | 'experiment_not_open'
  | 'experiment_unfinished_slots'
  | 'slot_undeclared'
  | 'slot_taken'
  | 'run_missing'
  | 'run_already_finalized'
  | 'run_already_dispatched'
  | 'grade_on_unfinalized_run'
  | 'grade_exists'
  | 'grade_head_changed'
  | 'judge_missing'
  | 'judge_slot_taken'
  | 'judge_slot_undeclared'
  | 'judge_sibling_mismatch'
  | 'judge_binding_mismatch'
  | 'calibration_source_invalid'
  | 'judge_already_finalized'
  | 'judge_already_dispatched'
  | 'judge_not_dispatched'
  | 'admission_budget_exceeded'
  | 'admission_usage_zero'
  | 'admission_envelope_unknown';
/** Codes are the caller contract; messages are display copy only. */
export class BenchmarkStoreError extends Error {
  override readonly name = 'BenchmarkStoreError';
  constructor(readonly code: BenchmarkStoreErrorCode) {
    super(code);
  }
}

const admissionErrors: Readonly<Record<string, BenchmarkStoreErrorCode | undefined>> = {
  PB001: 'admission_budget_exceeded',
  PB002: 'admission_envelope_unknown',
  PB003: 'judge_slot_undeclared',
  PB004: 'judge_binding_mismatch',
  PB005: 'experiment_not_open',
  PB006: 'calibration_source_invalid',
};
/** Only SQLSTATEs/constraint names are decisions; database text is display copy. */
export function rethrowAdmissionError(error: unknown): never {
  if (error instanceof postgres.PostgresError) {
    if (
      error.code === '23514' &&
      (error.constraint_name === 'benchmark_run_sent_usage_check' ||
        error.constraint_name === 'benchmark_judge_sent_usage_check')
    )
      throw new BenchmarkStoreError('admission_usage_zero');
    const code = admissionErrors[error.code];
    if (code) throw new BenchmarkStoreError(code);
  }
  throw error;
}
