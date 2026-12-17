import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { BenchmarkStore, JudgeStore } from '../src/store.js';
import { rethrowAdmissionError } from '../src/store-errors.js';
import { contestantResult, judgeResult } from './fixtures/judge-store.js';
import { hash } from './fixture.js';

// The transaction seam delivers actual postgres error instances without a real server.
function failingStore(error: Error) {
  const begin = vi.fn().mockRejectedValue(error);
  return new BenchmarkStore({ begin } as unknown as postgres.Sql);
}
const gradeInput = () => ({
  runId: randomUUID(),
  graderVersion: 'test@1',
  keyHash: hash('key'),
  replayIdentity: hash('replay'),
  grade: {
    schemaVersion: 1,
    graderVersion: 'test@1',
    status: 'unavailable',
    score: null,
    checks: [],
    trapRecall: null,
    precision: { value: null, provisional: true },
    unmatchedClaims: [],
    coverage: null,
    touchedTests: [],
  },
  applyBuild: null,
  graderBuild: 'commit:test',
  supersedes: null,
  artifactRef: null,
});

describe('constraint-specific store errors', () => {
  it.each(['benchmark_run_sent_usage_check', 'benchmark_judge_sent_usage_check'])(
    'maps %s through both finalizer rethrow paths',
    async (constraint_name) => {
      const error = new postgres.PostgresError({ code: '23514', constraint_name });
      await expect(
        failingStore(error).finalizeRun(randomUUID(), contestantResult),
      ).rejects.toMatchObject({ name: 'BenchmarkStoreError', code: 'admission_usage_zero' });
      const sql = { begin: vi.fn().mockRejectedValue(error) } as unknown as postgres.Sql;
      await expect(
        new JudgeStore(sql).finalizeObservation(randomUUID(), judgeResult()),
      ).rejects.toMatchObject({
        name: 'BenchmarkStoreError',
        code: 'admission_usage_zero',
      });
    },
  );
  it.each([
    { code: '23514', constraint_name: 'benchmark_judge_observations_check1' },
    { code: '23514', constraint_name: undefined },
    { code: '23505', constraint_name: 'benchmark_run_sent_usage_check' },
  ])('preserves unrelated constraint errors: $code/$constraint_name', (fields) => {
    const error = new postgres.PostgresError(fields);
    expect(() => rethrowAdmissionError(error)).toThrow(error);
    try {
      rethrowAdmissionError(error);
    } catch (caught) {
      expect(caught).toBe(error);
    }
  });

  it('maps only the run slot uniqueness constraint to slot_taken', async () => {
    const error = new postgres.PostgresError({
      code: '23505',
      constraint_name: 'benchmark_runs_experiment_id_slot_id_key',
    });
    await expect(failingStore(error).reserveRun(randomUUID(), 'slot-1')).rejects.toMatchObject({
      name: 'BenchmarkStoreError',
      code: 'slot_taken',
    });
  });
  it('maps only the grade primary key to grade_exists', async () => {
    const error = new postgres.PostgresError({
      code: '23505',
      constraint_name: 'benchmark_grades_pkey',
    });
    await expect(failingStore(error).appendGrade(gradeInput())).rejects.toMatchObject({
      name: 'BenchmarkStoreError',
      code: 'grade_exists',
    });
  });
  it.each([
    'benchmark_runs_pkey',
    'benchmark_runs_id_pack_id_input_hash_key',
    'future_unique_constraint',
    undefined,
  ])('preserves unrelated unique violations: %s', async (constraint_name) => {
    const error = new postgres.PostgresError({ code: '23505', constraint_name });
    const store = failingStore(error);
    await expect(store.reserveRun(randomUUID(), 'slot-1')).rejects.toBe(error);
    await expect(store.appendGrade(gradeInput())).rejects.toBe(error);
  });
  it.each(['23503', '08006'])('preserves other postgres errors: %s', async (code) => {
    const error = new postgres.PostgresError({
      code,
      constraint_name: 'benchmark_grades_pkey',
    });
    const store = failingStore(error);
    await expect(store.reserveRun(randomUUID(), 'slot-1')).rejects.toBe(error);
    await expect(store.appendGrade(gradeInput())).rejects.toBe(error);
  });
  it('preserves ordinary errors', async () => {
    const error = new Error('transaction unavailable');
    const store = failingStore(error);
    await expect(store.reserveRun(randomUUID(), 'slot-1')).rejects.toBe(error);
    await expect(store.appendGrade(gradeInput())).rejects.toBe(error);
  });
});
