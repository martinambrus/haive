import postgres from 'postgres';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import { BenchmarkStore, JudgeStore } from '@haive/module-benchmarks/store';
import { calculateReport } from '@haive/module-benchmarks/report';
import { fixture, hash } from './support/benchmark-fixture.js';
import { sealManifest } from '@haive/module-benchmarks/pack-codec';
import {
  contestantResult,
  judgeResult,
  requestManifest,
  storePolicy,
} from './support/benchmark-judge-fixture.js';

const url = process.env.BENCHMARK_REPORT_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_report_test')
  throw new Error('scratch database required: benchmark_report_test');
describe.skipIf(!url)('benchmark report SQL snapshot', () => {
  let pg: postgres.Sql;
  beforeAll(async () => {
    pg = postgres(url!, { max: 2, onnotice: () => {} });
    const ctx: ModuleSchemaContext = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin((tx) => run(tx)) as Promise<T>,
    };
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    await applyMigrations(ctx, await loadMigrations());
  });
  afterAll(async () => {
    if (pg) await pg.end({ timeout: 5 });
  });
  it('writes synthetic rows through stores then reads a bounded repeatable-read read-only snapshot', async () => {
    const base = fixture();
    const pack = { ...base, manifest: sealManifest(base.manifest) };
    const store = new BenchmarkStore(pg);
    const judges = new JudgeStore(pg);
    await store.insertPack(pack, 'artifact:synthetic-report');
    const e = await store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: {},
      policy: storePolicy(),
    });
    const run = await store.reserveRun(e.id, 'contestant-1');
    await store.finalizeRun(run.id, contestantResult);
    await store.appendGrade({
      runId: run.id,
      graderVersion: 's5a-v4',
      keyHash: e.keyHash,
      replayIdentity: hash('report-grade'),
      grade: {
        schemaVersion: 1,
        graderVersion: 's5a-v4',
        status: 'graded',
        score: 60,
        checks: [],
        trapRecall: null,
        precision: { value: null, provisional: true },
        unmatchedClaims: [],
        coverage: null,
        touchedTests: [],
      },
      applyBuild: null,
      graderBuild: 'synthetic',
      supersedes: null,
      artifactRef: null,
    });
    const o = await judges.reserveObservation({
      experimentId: e.id,
      slotId: 'judge-1',
      targetRunId: null,
      request: requestManifest(),
    });
    await judges.markObservationDispatched(o.id);
    await judges.finalizeObservation(o.id, judgeResult());
    const before =
      await pg`SELECT (SELECT count(*) FROM benchmark_experiments)::int AS experiments, (SELECT count(*) FROM benchmark_runs)::int AS runs, (SELECT count(*) FROM benchmark_grades)::int AS grades, (SELECT count(*) FROM benchmark_judge_observations)::int AS observations`;
    const facts: unknown[] = [];
    const snapshot = await store.readReportSnapshot([e.id], {
      onSnapshot: async (tx) => {
        facts.push(
          ...(await tx`SELECT current_setting('transaction_read_only') AS ro, current_setting('transaction_isolation') AS isolation`),
        );
        await expect(
          tx.savepoint((t) => t`UPDATE benchmark_experiments SET status = 'cancelled' WHERE false`),
        ).rejects.toMatchObject({ code: '25006' });
        // The write error aborts its savepoint only.
      },
    });
    expect(facts).toEqual([{ ro: 'on', isolation: 'repeatable read' }]);
    expect(snapshot.runs[0]!.result).not.toBeNull();
    expect(snapshot.grades[0]!.breakdown.score).toBe(60);
    expect(snapshot.ledger[0]!.reservedUsd).toBeTypeOf('string');
    const report = calculateReport(
      {
        schemaVersion: 1,
        axis: 'effort',
        arms: [e.id],
        pilotExperimentId: null,
        graderVersion: 's5a-v4',
        floor: 'pilot_range',
        confidence: 0.95,
        retainedPlans: [],
      },
      snapshot,
    );
    expect(report.calibration.observationIds).toEqual([o.id]);
    expect(report.calibration.observations).toBe(1);
    expect(report.cells[0]!.mean).toBe(60);
    expect(
      await pg`SELECT (SELECT count(*) FROM benchmark_experiments)::int AS experiments, (SELECT count(*) FROM benchmark_runs)::int AS runs, (SELECT count(*) FROM benchmark_grades)::int AS grades, (SELECT count(*) FROM benchmark_judge_observations)::int AS observations`,
    ).toEqual(before);
    const concurrent = await store.readReportSnapshot([e.id], {
      onSnapshot: async () => {
        // A separate writer commits between sizing and detail reads. The report must
        // still see the original lineage; READ COMMITTED would see two grades.
        await store.appendGrade({
          runId: run.id,
          graderVersion: 's5a-v4',
          keyHash: e.keyHash,
          replayIdentity: hash('report-concurrent-grade'),
          grade: { ...snapshot.grades[0]!.breakdown, score: 80 },
          applyBuild: null,
          graderBuild: 'synthetic',
          supersedes: {
            runId: run.id,
            graderVersion: 's5a-v4',
            keyHash: e.keyHash,
            replayIdentity: hash('report-grade'),
          },
          artifactRef: null,
        });
      },
    });
    expect(concurrent.grades).toHaveLength(1);
    expect((await store.readReportSnapshot([e.id])).grades).toHaveLength(2);
    await expect(store.readReportSnapshot([e.id], { maxRows: 1 })).rejects.toThrow('report_limit');
    await expect(store.readReportSnapshot([e.id], { maxBytes: 32 })).rejects.toThrow(
      'report_limit',
    );
  });
});
