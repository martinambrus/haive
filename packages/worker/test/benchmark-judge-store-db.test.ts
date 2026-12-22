import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { loadCalibrationSource } from '../src/benchmark/calibration-source.js';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  calibrationUnit,
  planCalibrationUnit,
  readControlCorpus,
  familyOf,
} from '@haive/module-benchmarks/judge';
import { readGradingKey } from '@haive/module-benchmarks/graders';
import { calculateReport } from '@haive/module-benchmarks/report';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import * as stores from '@haive/module-benchmarks/store';
import { experimentPolicySchema } from '@haive/module-benchmarks/contracts';
import { toGradeDto, limits } from '@haive/module-benchmarks/graders';
import { sealManifest } from '@haive/module-benchmarks/pack-codec';
import { fixture, hash } from './support/benchmark-fixture.js';
import {
  storePolicy,
  judgeSlot,
  requestManifest,
  judgeResult,
  contestantResult,
} from './support/benchmark-judge-fixture.js';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import {
  calibrationEvidenceDigest,
  validateCalibrationSource,
} from '@haive/module-benchmarks/calibration-source';
import { sourceFixture } from './support/benchmark-calibration-source-fixture.js';
import { ALL_KINDS } from './support/benchmark-judge-calibration-fixture.js';
import { waitForRowLock } from './support/benchmark-lock-barrier.js';

const url = process.env.BENCHMARK_JUDGE_STORE_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_judge_store_test')
  throw new Error('scratch database required: benchmark_judge_store_test');

describe.skipIf(!url)('judge store SQL invariants', () => {
  let pg: postgres.Sql;
  let ctx: ModuleSchemaContext;
  let store: stores.BenchmarkStore;
  const judge = () => new stores.JudgeStore(pg);
  const f = fixture();
  const pack = { ...f, manifest: sealManifest(f.manifest) };
  const policy = storePolicy;
  const create = async (p: stores.ExperimentRow['policy'] = policy()) =>
    store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: {},
      policy: p,
    });
  const reserve = (experimentId: string, slotId = 'judge-1', targetRunId: string | null = null) =>
    judge().reserveObservation({ experimentId, slotId, targetRunId, request: requestManifest() });
  const rawClone = (
    sourceId: string,
    changes: Record<string, unknown> = {},
    sql: postgres.Sql | postgres.TransactionSql = pg,
  ) =>
    sql`INSERT INTO benchmark_judge_observations
      SELECT (jsonb_populate_record(NULL::benchmark_judge_observations, to_jsonb(o) || ${sql.json({
        id: randomUUID(),
        outcome: null,
        result: null,
        dispatched_at: null,
        ended_at: null,
        ...changes,
      })})).* FROM benchmark_judge_observations o WHERE id = ${sourceId} RETURNING id`;
  // Observe the actual lock wait, never infer overlap from a timer or Promise.all.
  const waiting = (
    pid: number,
    rowId: string,
    table: 'benchmark_experiments' | 'benchmark_runs' = 'benchmark_experiments',
    timeoutMs?: number,
  ) => waitForRowLock(pg, pid, table, rowId, timeoutMs);
  async function competingAdmissions(
    experimentId: string,
    operations: ((sql: postgres.Sql) => PromiseLike<unknown>)[],
  ) {
    const clients = operations.map(() => postgres(url!, { max: 1, onnotice: () => {} }));
    let claims: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const backends = await Promise.all(clients.map((sql) => sql`SELECT pg_backend_pid() AS pid`));
      await pg.begin(async (tx) => {
        await tx`SELECT id FROM benchmark_experiments WHERE id = ${experimentId} FOR SHARE`;
        claims = Promise.allSettled(operations.map((operation, i) => operation(clients[i]!)));
        await Promise.all(backends.map(([row]) => waiting(row!.pid, experimentId)));
      });
      return await claims!;
    } finally {
      await claims;
      await Promise.all(clients.map((sql) => sql.end({ timeout: 5 })));
    }
  }
  beforeAll(async () => {
    pg = postgres(url!, { max: 4, onnotice: () => {} });
    ctx = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('benchmark-judge-test'))`;
          return run(tx);
        }) as Promise<T>,
    };
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    const migrations = await loadMigrations();
    await applyMigrations(ctx, [migrations[0]!]);
    store = new stores.BenchmarkStore(pg);
    await store.insertPack(pack, 'artifact:synthetic-pack');
    // Real 0001-era rows exist before 0002 runs.
    const old = policy();
    const { admission: _admission, ...legacy } = old;
    const e = await store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: { era: '0001' },
      policy: legacy,
    });
    const run = await store.reserveRun(e.id, 'contestant-1');
    await store.finalizeRun(run.id, contestantResult);
    await store.appendGrade({
      runId: run.id,
      graderVersion: 's5a-v4',
      keyHash: pack.manifest.keyHash,
      replayIdentity: hash('legacy-grade'),
      grade: toGradeDto({
        schemaVersion: 1,
        graderVersion: 's5a-v4',
        status: 'needs_judge',
        score: null,
        checks: [],
        trapRecall: null,
        precision: { value: null, provisional: true },
        unmatchedClaims: [],
        coverage: null,
        touchedTests: [],
        judgeItems: [],
        criteria: [],
        limits: limits(),
        verdicts: [],
        judge: null,
        identity: hash('pending'),
        unitId: 'triage-a',
        multiplier: 1,
      }),
      applyBuild: null,
      graderBuild: 'test',
      supersedes: null,
      artifactRef: null,
    });
    await applyMigrations(ctx, migrations);
  });
  afterAll(async () => {
    if (pg) await pg.end({ timeout: 5 });
  });

  it('applies additive 0002/0003 and reads 0001-era rows with unchanged pending grade status', async () => {
    expect((await loadMigrations()).map((m) => m.version)).toEqual(['0001', '0002', '0003']);
    expect((await pg`SELECT to_regclass('benchmark_judge_observations') AS name`)[0]!.name).toBe(
      'benchmark_judge_observations',
    );
    const [row] = await pg`SELECT id FROM benchmark_experiments WHERE cohort->>'era' = '0001'`;
    const stored = (await store.getExperiment(row!.id))!;
    expect(experimentPolicySchema.parse(stored.policy)).toEqual(stored.policy);
    expect(Object.hasOwn(stored.policy, 'calibrationSource')).toBe(false);
    const [run] = (await store.listRuns(row!.id, { limit: 1 })).items;
    expect((await store.getRun(run!.id))!.result!.outcome).toBe('succeeded');
    const grades = await store.listGrades(run!.id, { limit: 1 });
    const g = grades.items[0]!;
    expect(
      await store.getGrade(run!.id, g.graderVersion, g.keyHash, g.replayIdentity),
    ).toMatchObject({
      status: 'not_run',
      score: null,
      breakdown: { coverage: { gradingStatus: 'needs_judge' } },
    });
  });
  it('reads the complete calibration identity in one bounded read-only snapshot', async () => {
    const slots = [judgeSlot('read-cal-a'), { ...judgeSlot('read-cal-b'), controlId: 'empty' }];
    const e = await create(policy(slots));
    const request = {
      experimentId: e.id,
      unitId: 'triage-a',
      calibrationIdentity: slots[0]!.calibrationIdentity,
    };
    await expect(judge().readCalibrationSet(request)).resolves.toMatchObject({
      ok: false,
      code: 'control_set_incomplete',
    });
    const a = await reserve(e.id, slots[0]!.id);
    const b = await reserve(e.id, slots[1]!.id);
    await expect(judge().readCalibrationSet(request)).resolves.toMatchObject({
      ok: false,
      code: 'observation_undispatched',
    });
    await judge().markObservationDispatched(a.id);
    await judge().finalizeObservation(a.id, judgeResult());
    await judge().markObservationDispatched(b.id);
    const facts: unknown[] = [];
    const during = await judge().readCalibrationSet(request, {
      onSnapshot: async (tx) => {
        facts.push(
          ...(await tx`SELECT current_setting('transaction_read_only') AS ro, current_setting('transaction_isolation') AS isolation`),
        );
        await expect(
          tx.savepoint((t) => t`UPDATE benchmark_experiments SET status = 'cancelled' WHERE false`),
        ).rejects.toMatchObject({ code: '25006' });
        await judge().finalizeObservation(b.id, judgeResult());
      },
    });
    expect(during).toMatchObject({ ok: false, code: 'observation_unfinalized' });
    expect(facts).toEqual([{ ro: 'on', isolation: 'repeatable read' }]);
    const before =
      await pg`SELECT (SELECT count(*) FROM benchmark_judge_observations)::int AS observations, (SELECT count(*) FROM benchmark_call_reservations)::int AS reservations`;
    const loaded = await judge().readCalibrationSet(request);
    expect(loaded).toMatchObject({ ok: true, experiment: { id: e.id, policy: e.policy } });
    if (!loaded.ok) throw new Error(loaded.code);
    expect(loaded.rows.map((r) => r.id)).toEqual([b.id, a.id]); // empty then ideal
    expect(
      await pg`SELECT (SELECT count(*) FROM benchmark_judge_observations)::int AS observations, (SELECT count(*) FROM benchmark_call_reservations)::int AS reservations`,
    ).toEqual(before);
    let detail = false;
    for (const bound of [{ maxRows: 1 }, { maxBytes: 16 }]) {
      expect(
        await judge().readCalibrationSet(request, {
          ...bound,
          onSnapshot: async () => {
            detail = true;
          },
        }),
      ).toEqual({ ok: false, code: 'calibration_limit' });
    }
    expect(detail).toBe(false);
    expect(
      await judge().readCalibrationSet(request, {
        statementMs: 1,
        onSnapshot: async (tx) => {
          await tx`SELECT pg_sleep(0.05)`;
        },
      }),
    ).toMatchObject({ ok: false, code: 'calibration_timeout' });
    expect(
      await judge().readCalibrationSet({ ...request, experimentId: randomUUID() }),
    ).toMatchObject({ ok: false, code: 'source_missing' });
    expect(
      await judge().readCalibrationSet({ ...request, calibrationIdentity: hash('missing') }),
    ).toMatchObject({ ok: false, code: 'control_set_missing' });
    expect(await judge().readCalibrationSet({ ...request, experimentId: 'bad' })).toMatchObject({
      ok: false,
      code: 'request_invalid',
    });
    await expect(judge().readCalibrationSet(request, { maxRows: 0 })).rejects.toBeInstanceOf(
      RangeError,
    );
  });

  it.each(['excluded', 'cancelled'] as const)(
    'refuses a finalized %s calibration row',
    async (variant) => {
      const e = await create(policy([judgeSlot('unclean-' + variant)]));
      const o = await reserve(e.id, 'unclean-' + variant);
      await judge().markObservationDispatched(o.id);
      const result = judgeResult(variant === 'cancelled' ? 'cancelled' : 'completed');
      if (variant === 'excluded') result.exclusions.push('truncated' as never);
      await judge().finalizeObservation(o.id, result);
      expect(
        await judge().readCalibrationSet({
          experimentId: e.id,
          unitId: 'triage-a',
          calibrationIdentity: judgeSlot().calibrationIdentity,
        }),
      ).toEqual({ ok: false, code: 'observation_unclean' });
    },
  );
  it('refuses a retained row whose slot differs from its declared slot', async () => {
    const slot = judgeSlot('before-slot-drift');
    const e = await create(policy([slot]));
    const o = await reserve(e.id, slot.id);
    await judge().markObservationDispatched(o.id);
    await judge().finalizeObservation(o.id, judgeResult());
    // Model an inconsistent retained row: normal writes cannot change an immutable policy.
    // Only the scratch fixture bypasses the transition trigger, atomically re-enabling it.
    const changed = structuredClone(e.policy);
    changed.admission!.judgeSlots[0]!.id = 'after-slot-drift';
    await pg.begin(async (tx) => {
      await tx`ALTER TABLE benchmark_experiments DISABLE TRIGGER benchmark_experiment_transition`;
      await tx`UPDATE benchmark_experiments SET policy = ${tx.json(changed)} WHERE id = ${e.id}`;
      await tx`ALTER TABLE benchmark_experiments ENABLE TRIGGER benchmark_experiment_transition`;
    });
    expect(
      await judge().readCalibrationSet({
        experimentId: e.id,
        unitId: slot.unitId,
        calibrationIdentity: slot.calibrationIdentity,
      }),
    ).toEqual({ ok: false, code: 'control_set_mismatch' });
  });
  it('distinguishes an unparsable source policy from a mismatched control set', async () => {
    const e = await create();
    const id = randomUUID();
    await pg`INSERT INTO benchmark_experiments
      SELECT (jsonb_populate_record(NULL::benchmark_experiments, to_jsonb(e) || ${pg.json({ id, policy: { ...e.policy, futureUnknownField: true } })})).*
      FROM benchmark_experiments e WHERE id = ${e.id}`;
    expect(
      await judge().readCalibrationSet({
        experimentId: id,
        unitId: 'triage-a',
        calibrationIdentity: judgeSlot().calibrationIdentity,
      }),
    ).toEqual({ ok: false, code: 'source_policy_invalid' });
  });
  it('reads every possible control in both orders at the default row ceiling', async () => {
    const slots = ALL_KINDS.flatMap((kind) =>
      ['seeded', 'reversed'].map((order) => ({
        ...judgeSlot(`${kind}-${order}`),
        controlId: kind,
        order: order as 'seeded' | 'reversed',
      })),
    );
    const p = experimentPolicySchema.parse(policy([]));
    p.admission!.judgeSlots = slots;
    p.admission!.aggregate = p.admission!.judge = { calls: slots.length, tokens: null, usd: null };
    const e = await create(p);
    for (const slot of slots) {
      const o = await reserve(e.id, slot.id);
      await judge().markObservationDispatched(o.id);
      await judge().finalizeObservation(o.id, judgeResult());
    }
    const read = await judge().readCalibrationSet({
      experimentId: e.id,
      unitId: 'triage-a',
      calibrationIdentity: judgeSlot().calibrationIdentity,
    });
    expect(read.ok && read.rows.length).toBe(slots.length);
  });
  it('only permits tightening the calibration observation ceiling', async () => {
    const ceiling = ALL_KINDS.length * 2;
    await expect(
      judge().readCalibrationSet(
        { experimentId: randomUUID(), unitId: 'triage-a', calibrationIdentity: hash('missing') },
        { maxRows: ceiling + 1 },
      ),
    ).rejects.toBeInstanceOf(RangeError);
  });
  it('binds declared reuse sources on insert without creating reservations or changing legacy policy bytes', async () => {
    const f = sourceFixture();
    await store.insertPack(f.target.pack, 'artifact:synthetic-calibration-source');
    f.experiment.policy.admission.aggregate = { calls: 100, tokens: 100_000, usd: 100 };
    f.experiment.policy.admission.judge = { calls: 100, tokens: 100_000, usd: 100 };
    const source = await store.createExperiment({
      packId: f.source.scope.packId,
      inputHash: f.source.scope.inputHash,
      keyHash: f.source.scope.keyHash,
      cohort: f.experiment.cohort,
      policy: f.experiment.policy,
    });
    const root = await mkdtemp(path.join(tmpdir(), 'bench-reuse-db-'));
    const artifacts = await ArtifactStore.open(root);
    const controls = planCalibrationUnit({
      key: readGradingKey(f.target.pack),
      unitId: f.target.unitId,
      unit: calibrationUnit(readControlCorpus(f.target.pack)!, f.target.unitId),
      identityEvidence: {
        contestant: {
          servedModel: f.target.eligibility.contestant.servedModel,
          family: familyOf(f.target.eligibility.contestant.servedModel),
        },
        packAuthorFamily: f.target.eligibility.packAuthorFamily,
        runLabels: [],
      },
      judgeOptions: f.target.judgeOptions,
    });
    try {
      for (const row of f.rows) {
        const entry = controls.entries.find(
          (e) => e.controlId === row.controlId && e.order === row.factOrder,
        )!;
        row.request.artifactRef = await artifacts.putBlob(Buffer.from(entry.built.prompt));
        const response = Buffer.from(canonicalJson({ verdicts: row.result!.votes }));
        row.result!.rawResponse = {
          artifactRef: await artifacts.putBlob(response),
          sha256: sha256(response),
        };
        const reserved = await judge().reserveObservation({
          experimentId: source.id,
          slotId: row.slotId,
          targetRunId: null,
          request: row.request,
        });
        await judge().markObservationDispatched(reserved.id);
        await judge().finalizeObservation(reserved.id, row.result);
      }
      const loaded = await judge().readCalibrationSet({
        experimentId: source.id,
        unitId: f.target.unitId,
        calibrationIdentity: f.source.scope.qualificationKey,
      });
      if (!loaded.ok) throw new Error(loaded.code);
      f.source.experimentId = source.id;
      f.source.observationIds = loaded.rows.map((r) => r.id);
      f.source.evidenceDigest = calibrationEvidenceDigest(loaded.rows);
      expect(validateCalibrationSource({ ...f, experiment: source, rows: loaded.rows }).ok).toBe(
        true,
      );
      const policy = {
        ...storePolicy(
          ([0, 1] as const).map((repeatIndex) => ({
            ...f.experiment.policy.admission.judgeSlots[0]!,
            id: 'reuse-candidate-' + repeatIndex,
            kind: 'candidate',
            repeatIndex,
            order: 'seeded' as const,
            targetSlotId: 'contestant-1',
            controlId: null,
          })) as never,
        ),
        calibrationSource: f.source,
        judgeExecution: f.source.execution,
      };
      policy.cells[0]!.snapshot = { ...policy.cells[0]!.snapshot, unitId: f.source.scope.unitId };
      const before = await judge().getAdmissionLedger(source.id);
      const consumer = await store.createExperiment({
        packId: source.packId,
        inputHash: source.inputHash,
        keyHash: source.keyHash,
        cohort: { ...source.cohort, contestantEffort: 'different' },
        policy,
      });
      expect((await store.getExperiment(consumer.id))!.policy).toEqual(policy);
      expect(await judge().getAdmissionLedger(consumer.id)).toEqual([]);
      expect(await judge().getAdmissionLedger(source.id)).toEqual(before);
      const selected = await loadCalibrationSource(judge(), {
        source: f.source,
        target: f.target,
        artifacts,
      });
      expect(selected.source.evidenceDigest).toBe(f.source.evidenceDigest);
      const snapshot = await store.readReportSnapshot([consumer.id]);
      expect(snapshot.experiments.map((e) => e.id)).toEqual([consumer.id]);
      expect(snapshot.observations).toHaveLength(14);
      const report = calculateReport(
        {
          schemaVersion: 1,
          axis: 'effort',
          arms: [consumer.id],
          pilotExperimentId: null,
          graderVersion: policy.graderVersion,
          floor: 'pilot_range',
          confidence: 0.95,
        },
        snapshot,
      );
      expect(report.cells[0]!.calibration).toMatchObject({
        sourceExperimentId: source.id,
        declared: 14,
        observations: 14,
        completedClean: 14,
      });
      expect(report.calibration.observations).toBe(14);
      await expect(store.readReportSnapshot([consumer.id], { maxRows: 2 })).rejects.toThrow(
        'report_limit',
      );
      const run = await store.reserveRun(consumer.id, 'contestant-1');
      await store.finalizeRun(run.id, contestantResult);
      for (const slot of policy.admission.judgeSlots) {
        const admitted = await judge().reserveObservation({
          experimentId: consumer.id,
          slotId: slot.id,
          targetRunId: run.id,
          request: loaded.rows[0]!.request,
        });
        const claims = await Promise.allSettled([
          judge().markObservationDispatched(admitted.id),
          judge().markObservationDispatched(admitted.id),
        ]);
        expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
        expect(
          (claims.find((c) => c.status === 'rejected') as PromiseRejectedResult).reason,
        ).toMatchObject({ code: 'judge_already_dispatched' });
        const result = structuredClone(loaded.rows[0]!.result!);
        result.identity!.repeatIndex = slot.repeatIndex;
        await judge().finalizeObservation(admitted.id, result);
      }
      expect(await judge().getAdmissionLedger(source.id)).toEqual(before);
      const consumerLedger = await judge().getAdmissionLedger(consumer.id);
      expect(consumerLedger).toHaveLength(3);
      expect(consumerLedger.filter((r) => r.family === 'judge')).toHaveLength(2);
      await store.finishExperiment(consumer.id, 'completed');
      expect((await store.getExperiment(consumer.id))!.status).toBe('completed');
      const raw = (p: unknown, cohort = consumer.cohort) => pg`INSERT INTO benchmark_experiments
      SELECT (jsonb_populate_record(NULL::benchmark_experiments, to_jsonb(e) || ${pg.json({ id: randomUUID(), policy: p, cohort })})).*
      FROM benchmark_experiments e WHERE id = ${consumer.id}`;
      const edits: ((p: any) => void)[] = [
        (p) => {
          p.calibrationSource.schemaVersion = 2;
        },
        (p) => {
          p.calibrationSource.experimentId = randomUUID();
        },
        (p) => {
          p.calibrationSource.observationIds.pop();
        },
        (p) => {
          p.calibrationSource.observationIds[1] = p.calibrationSource.observationIds[0];
        },
        (p) => {
          p.calibrationSource.observationIds[0] = randomUUID();
        },
        (p) => {
          p.calibrationSource.observationIds.reverse();
        },
        (p) => {
          p.calibrationSource.execution.tmpfsBytes++;
        },
        (p) => {
          p.calibrationSource.provenance.keyHash = hash('drift');
        },
        (p) => {
          p.admission.judgeSlots.push(f.experiment.policy.admission.judgeSlots[0]);
        },
        (p) => {
          p.admission.judgeSlots.push({
            ...f.experiment.policy.admission.judgeSlots[0],
            kind: 'candidate',
            repeatIndex: 0 as const,
            order: 'seeded' as const,
            targetSlotId: 'contestant-1',
            controlId: null,
            calibrationIdentity: hash('drift'),
          });
        },
        ...[
          'packId',
          'inputHash',
          'keyHash',
          'unitId',
          'qualificationKey',
          'judgePolicyHash',
          'bindingHash',
          'familyMapHash',
        ].map((field) => (p: any) => {
          p.calibrationSource.scope[field] = hash('drift');
        }),
      ];
      for (const edit of edits) {
        const p = structuredClone(policy);
        edit(p);
        await expect(raw(p)).rejects.toMatchObject({ code: 'PB006' });
      }
      await expect(raw(policy, {})).rejects.toMatchObject({ code: 'PB006' });
      // Exercise the existing SQLSTATE mapper through its compiled sibling module.
      const { rethrowAdmissionError } =
        await import('../../../modules/benchmarks/dist/store-errors.js');
      await expect(raw(policy, {}).catch(rethrowAdmissionError)).rejects.toMatchObject({
        code: 'calibration_source_invalid',
      });
      const missing = structuredClone(policy);
      missing.calibrationSource!.experimentId = randomUUID();
      await expect(
        store.createExperiment({
          packId: source.packId,
          inputHash: source.inputHash,
          keyHash: source.keyHash,
          cohort: consumer.cohort,
          policy: missing,
        }),
      ).rejects.toMatchObject({ name: 'BenchmarkStoreError', code: 'calibration_source_invalid' });
    } finally {
      await artifacts.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses 0002 checksum edits and migration forks before any DDL', async () => {
    const migrations = await loadMigrations();
    await applyMigrations(ctx, migrations);
    await expect(
      applyMigrations(
        ctx,
        migrations.map((m) => (m.version === '0002' ? { ...m, sql: m.sql + '\n-- edit' } : m)),
      ),
    ).rejects.toThrow(/checksum/i);
    await pg`INSERT INTO benchmark_schema_migrations (version,sha256) VALUES ('9999', ${hash('fork')})`;
    try {
      await expect(
        applyMigrations(ctx, [
          ...migrations,
          { version: '0004', sql: 'CREATE TABLE benchmark_never_created(id int)' },
        ]),
      ).rejects.toThrow(/fork/i);
      expect((await pg`SELECT to_regclass('benchmark_never_created') AS name`)[0]!.name).toBeNull();
    } finally {
      await pg`DELETE FROM benchmark_schema_migrations WHERE version = '9999'`;
    }
  });
  it.each(['unknown-target', 'unit-mismatch', 'duplicate-id', 'calibration-target'])(
    'raw admission policy CHECK rejects %s without TypeScript validation',
    async (variant) => {
      const e = await create();
      const p = policy([judgeSlot('candidate', 'candidate')]);
      const slot = p.admission.judgeSlots[0]!;
      if (variant === 'unknown-target') slot.targetSlotId = 'absent';
      if (variant === 'unit-mismatch') slot.unitId = 'other';
      if (variant === 'duplicate-id') p.admission.judgeSlots.push({ ...slot });
      if (variant === 'calibration-target') {
        slot.kind = 'calibration';
        slot.controlId = 'ideal';
      }
      await expect(pg`INSERT INTO benchmark_experiments
        SELECT (jsonb_populate_record(NULL::benchmark_experiments, to_jsonb(e) ||
          ${pg.json({ id: randomUUID(), policy: p })})).*
        FROM benchmark_experiments e WHERE id = ${e.id}`).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'benchmark_admission_policy_check',
      });
    },
  );
  it('raw judge insert rejects undeclared slots in its own PB003 guard', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await expect(rawClone(o.id, { slot_id: 'undeclared' })).rejects.toMatchObject({
      code: 'PB003',
      where: expect.stringContaining('function benchmark_judge_insert()'),
    });
  });
  it('raw judge insert rejects closed experiments in its own PB005 guard', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await store.finishExperiment(e.id, 'cancelled');
    await expect(rawClone(o.id)).rejects.toMatchObject({
      code: 'PB005',
      where: expect.stringContaining('function benchmark_judge_insert()'),
    });
  });
  it('raw judge dispatch rejects closed experiments in its PB005 transition guard', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await store.finishExperiment(e.id, 'cancelled');
    await expect(pg`UPDATE benchmark_judge_observations SET dispatched_at = clock_timestamp()
      WHERE id = ${o.id}`).rejects.toMatchObject({
      code: 'PB005',
      where: expect.stringContaining('function benchmark_judge_transition()'),
    });
  });
  it.each(['undeclared-policy', 'closed-experiment'])(
    'raw reservation rejects %s in its own admission guard',
    async (variant) => {
      const p = policy();
      const { admission: _admission, ...legacy } = p;
      const e = await store.createExperiment({
        packId: pack.manifest.packId,
        inputHash: pack.manifest.inputHash,
        keyHash: pack.manifest.keyHash,
        cohort: {},
        policy: variant === 'undeclared-policy' ? legacy : p,
      });
      const r = await store.reserveRun(e.id, 'contestant-1');
      if (variant === 'closed-experiment') await store.finishExperiment(e.id, 'cancelled');
      await expect(pg`INSERT INTO benchmark_call_reservations
        (id,experiment_id,family,run_id,reserved_tokens,reserved_usd)
        VALUES (${r.id},${e.id},'contestant',${r.id},100,1)`).rejects.toMatchObject({
        code: variant === 'undeclared-policy' ? 'PB003' : 'PB005',
        where: expect.stringContaining('function benchmark_reservation_admit()'),
      });
    },
  );
  it.each(['judge', 'run'])(
    'raw experiment completion refuses an unfinished %s slot',
    async (unfinished) => {
      const e = await create();
      const run = await store.reserveRun(e.id, 'contestant-1');
      const o = await reserve(e.id);
      if (unfinished === 'judge') await store.finalizeRun(run.id, contestantResult);
      else await judge().finalizeObservation(o.id, judgeResult('cancelled'));
      await expect(pg`UPDATE benchmark_experiments SET status = 'completed',
        ended_at = clock_timestamp() WHERE id = ${e.id}`).rejects.toMatchObject({
        code: 'P0001',
        message: 'unfinished benchmark slots',
        where: expect.stringContaining('function benchmark_experiment_transition()'),
      });
    },
  );
  it('admits one declared slot once and claims the pre-send CAS once under concurrency', async () => {
    const e = await create();
    const admissions = await Promise.allSettled([reserve(e.id), reserve(e.id)]);
    expect(admissions.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (admissions.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ code: 'judge_slot_taken' });
    const row = (await judge().getObservationBySlot(e.id, 'judge-1'))!;
    expect(row).toMatchObject({
      outcome: null,
      dispatchedAt: null,
      kind: 'calibration',
      controlId: 'ideal',
    });
    const claims = await Promise.allSettled([
      judge().markObservationDispatched(row.id),
      judge().markObservationDispatched(row.id),
    ]);
    expect(claims.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (claims.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ code: 'judge_already_dispatched' });
    await judge().finalizeObservation(row.id, judgeResult('unknown'));
    await expect(judge().markObservationDispatched(row.id)).rejects.toMatchObject({
      code: 'judge_already_finalized',
    });
    expect(await judge().listUnfinalizedObservations(e.id)).toEqual([]);
  });
  it('requires dispatch before outcomes except an unsent cancellation', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await expect(judge().finalizeObservation(o.id, judgeResult())).rejects.toMatchObject({
      code: 'judge_not_dispatched',
    });
    await expect(
      pg`UPDATE benchmark_judge_observations SET outcome = 'completed', result = ${pg.json(judgeResult())}, ended_at = clock_timestamp() WHERE id = ${o.id}`,
    ).rejects.toThrow();
    await judge().finalizeObservation(o.id, judgeResult('cancelled'));
    expect((await judge().getObservation(o.id))!.dispatchedAt).toBeNull();
  });
  it.each(['completed', 'failed', 'timed_out', 'cancelled', 'unknown'] as const)(
    'refuses known-zero usage for a possibly-sent %s observation in SQL',
    async (outcome) => {
      const e = await create();
      const o = await reserve(e.id);
      await judge().markObservationDispatched(o.id);
      const result = { ...judgeResult(outcome), admissionUsage: { tokens: 0, usd: 0 } };
      await expect(pg`UPDATE benchmark_judge_observations SET outcome = ${outcome},
        result = ${pg.json(result)}, ended_at = ${result.endedAt} WHERE id = ${o.id}`).rejects.toMatchObject(
        { code: '23514', constraint_name: 'benchmark_judge_sent_usage_check' },
      );
      await expect(judge().finalizeObservation(o.id, result)).rejects.toMatchObject({
        name: 'BenchmarkStoreError',
        code: 'admission_usage_zero',
      });
      expect((await judge().getObservation(o.id))!.outcome).toBeNull();
      expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
        chargedTokens: '100',
        chargedUsd: '1',
      });
    },
  );
  it('settles known-zero usage only for an unsent cancellation', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await judge().finalizeObservation(o.id, {
      ...judgeResult('cancelled'),
      admissionUsage: { tokens: 0, usd: 0 },
    });
    expect((await judge().getObservation(o.id))!.dispatchedAt).toBeNull();
    expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
      chargedTokens: '0',
      chargedUsd: '0',
    });
  });
  it.each(['succeeded', 'failed', 'timed_out', 'cancelled', 'unknown'] as const)(
    'refuses known-zero usage for a possibly-sent %s contestant in SQL',
    async (outcome) => {
      const e = await create();
      const run = await store.reserveRun(e.id, 'contestant-1');
      await store.markRunDispatched(run.id);
      const result = { ...contestantResult, outcome, admissionUsage: { tokens: 0, usd: 0 } };
      await expect(pg`UPDATE benchmark_runs SET outcome = ${outcome},
        result = ${pg.json(result)}, ended_at = ${result.endedAt} WHERE id = ${run.id}`).rejects.toMatchObject(
        { code: '23514', constraint_name: 'benchmark_run_sent_usage_check' },
      );
      await expect(store.finalizeRun(run.id, result)).rejects.toMatchObject({
        name: 'BenchmarkStoreError',
        code: 'admission_usage_zero',
      });
      expect((await store.getRun(run.id))!.outcome).toBeNull();
      expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
        chargedTokens: '100',
        chargedUsd: '1',
      });
    },
  );
  it('settles a zero contestant only on the never-dispatched cancellation path', async () => {
    const e = await create();
    const run = await store.reserveRun(e.id, 'contestant-1');
    const result = { ...contestantResult, admissionUsage: { tokens: 0, usd: 0 } };
    await expect(store.finalizeRun(run.id, result)).rejects.toMatchObject({
      name: 'BenchmarkStoreError',
      code: 'admission_usage_zero',
    });
    await store.finalizeRun(run.id, { ...result, outcome: 'cancelled' });
    expect((await store.getRun(run.id))!.dispatchedAt).toBeNull();
    expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
      chargedTokens: '0',
      chargedUsd: '0',
    });
  });
  it.each(['succeeded', 'failed', 'timed_out', 'cancelled', 'unknown'] as const)(
    'keeps legacy S1 %s results without admissionUsage compatible',
    async (outcome) => {
      const { admission: _admission, ...legacy } = policy();
      const e = await create(legacy as ReturnType<typeof policy>);
      const run = await store.reserveRun(e.id, 'contestant-1');
      await store.markRunDispatched(run.id);
      expect(await store.finalizeRun(run.id, { ...contestantResult, outcome })).toMatchObject({
        outcome,
        result: { outcome },
      });
      expect(await judge().getAdmissionLedger(e.id)).toEqual([]);
    },
  );
  it.each(
    (['judge', 'contestant'] as const).flatMap((family) =>
      (['tokens', 'usd'] as const).flatMap((dimension) =>
        ['0', '0.0', '0e0', '-0.0'].flatMap((zero) =>
          ['null', '1'].map((other) => ({ family, dimension, zero, other })),
        ),
      ),
    ),
  )(
    'refuses $family $dimension=$zero with the other dimension $other in SQL',
    async ({ family, dimension, zero, other }) => {
      const e = await create();
      const row =
        family === 'judge' ? await reserve(e.id) : await store.reserveRun(e.id, 'contestant-1');
      if (family === 'judge') await judge().markObservationDispatched(row.id);
      else await store.markRunDispatched(row.id);
      const result =
        family === 'judge'
          ? judgeResult('timed_out')
          : { ...contestantResult, outcome: 'timed_out' };
      // Text -> jsonb preserves the raw numeric spelling, unlike JSON.stringify(numbers).
      const usage =
        dimension === 'tokens'
          ? `{"tokens":${zero},"usd":${other}}`
          : `{"tokens":${other},"usd":${zero}}`;
      const table = family === 'judge' ? 'benchmark_judge_observations' : 'benchmark_runs';
      await expect(pg`UPDATE ${pg(table)} SET outcome = 'timed_out',
      result = ${pg.json(result)} || jsonb_build_object('admissionUsage', ${usage}::text::jsonb),
      ended_at = ${result.endedAt} WHERE id = ${row.id}`).rejects.toMatchObject({
        code: '23514',
        constraint_name:
          family === 'judge'
            ? 'benchmark_judge_sent_usage_check'
            : 'benchmark_run_sent_usage_check',
      });
      const finalizeResult = { ...result, admissionUsage: JSON.parse(usage) as unknown };
      await expect(
        family === 'judge'
          ? judge().finalizeObservation(row.id, finalizeResult)
          : store.finalizeRun(row.id, finalizeResult),
      ).rejects.toMatchObject({ name: 'BenchmarkStoreError', code: 'admission_usage_zero' });
      expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
        outcome: null,
        chargedTokens: '100',
        chargedUsd: '1',
      });
    },
  );
  it.each(['completed', 'failed', 'timed_out', 'cancelled', 'unknown'] as const)(
    'finalizes %s once, accepts identical redelivery and refuses SQL mutation or delete',
    async (outcome) => {
      const e = await create();
      const o = await reserve(e.id);
      const result = judgeResult(outcome);
      await judge().markObservationDispatched(o.id);
      const first = await judge().finalizeObservation(o.id, result);
      expect(await judge().finalizeObservation(o.id, result)).toEqual(first);
      expect(await judge().getAdmissionLedger(e.id)).toHaveLength(1);
      await expect(
        judge().finalizeObservation(o.id, { ...result, exclusions: ['changed'] }),
      ).rejects.toMatchObject({ code: 'judge_already_finalized' });
      await expect(
        pg`UPDATE benchmark_judge_observations SET result = result WHERE id = ${o.id}`,
      ).rejects.toThrow();
      await expect(
        pg`UPDATE benchmark_judge_observations SET outcome = NULL, result = NULL, ended_at = NULL WHERE id = ${o.id}`,
      ).rejects.toThrow();
      await expect(
        pg`DELETE FROM benchmark_judge_observations WHERE id = ${o.id}`,
      ).rejects.toMatchObject({ code: 'P0001', message: 'benchmark history is immutable' });
    },
  );
  it('refuses observation DELETE with the history trigger even without a referencing reservation', async () => {
    const source = await create();
    const template = await reserve(source.id);
    const e = await create();
    const rollback = new Error('rollback FK-free DELETE fixture');
    await expect(
      pg.begin(async (tx) => {
        // Scratch-only setup, rolled back below: remove the FK as an alternative
        // explanation without disabling the DELETE guard under test.
        await tx`ALTER TABLE benchmark_judge_observations DISABLE TRIGGER benchmark_judge_reserve`;
        const [orphan] = await rawClone(
          template.id,
          {
            experiment_id: e.id,
            cohort_hash: e.cohortHash,
          },
          tx,
        );
        await tx`ALTER TABLE benchmark_judge_observations ENABLE TRIGGER benchmark_judge_reserve`;
        expect(
          await tx`SELECT id FROM benchmark_call_reservations WHERE observation_id = ${orphan!.id}`,
        ).toHaveLength(0);
        await expect(
          tx.savepoint(
            (sql) => sql`DELETE FROM benchmark_judge_observations WHERE id = ${orphan!.id}`,
          ),
        ).rejects.toMatchObject({ code: 'P0001', message: 'benchmark history is immutable' });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
  it('binds candidate run FK, experiment, unit, pack, input and key and calibration control', async () => {
    const e = await create(policy([judgeSlot('judge-1', 'candidate')]));
    await expect(reserve(e.id, 'judge-1', randomUUID())).rejects.toThrow();
    const other = await create();
    const foreignRun = await store.reserveRun(other.id, 'contestant-1');
    await expect(reserve(e.id, 'judge-1', foreignRun.id)).rejects.toThrow();
    const run = await store.reserveRun(e.id, 'contestant-1');
    await expect(reserve(e.id, 'judge-1')).rejects.toThrow();
    const row = await reserve(e.id, 'judge-1', run.id);
    expect(row).toMatchObject({
      targetRunId: run.id,
      controlId: null,
      unitId: 'triage-a',
      packId: run.packId,
      inputHash: run.inputHash,
      keyHash: run.keyHash,
    });
    for (const [column, value] of [
      ['unit_id', 'other'],
      ['pack_id', 'other'],
      ['input_hash', hash('other-input')],
      ['key_hash', hash('other-key')],
      ['control_id', 'ideal'],
    ] as const)
      await expect(
        pg`UPDATE benchmark_judge_observations SET ${pg(column)} = ${value} WHERE id = ${row.id}`,
      ).rejects.toThrow();
    // Keep the declared slot and reset lifecycle fields: each refusal must be its binding.
    for (const [field, value] of [
      ['unit_id', 'other'],
      ['pack_id', 'other'],
      ['input_hash', hash('input-other')],
      ['key_hash', hash('key-other')],
      ['control_id', 'ideal'],
      ['target_run_id', randomUUID()],
      ['target_run_id', foreignRun.id],
      ['kind', 'calibration'],
    ] as const)
      await expect(rawClone(row.id, { [field]: value })).rejects.toMatchObject({ code: 'PB004' });
    await expect(rawClone(row.id)).rejects.toMatchObject({
      code: '23505',
      constraint_name: 'benchmark_judge_observations_experiment_id_slot_id_key',
    });
    const foreignKeys =
      await pg`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'benchmark_judge_observations'::regclass AND contype = 'f'`;
    expect(foreignKeys.map((r) => r.definition)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('FOREIGN KEY (target_run_id) REFERENCES benchmark_runs(id)'),
        expect.stringContaining('REFERENCES benchmark_experiments'),
      ]),
    );
  });
  it('enforces calibration control and null candidate binding in raw SQL', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await expect(rawClone(o.id, { control_id: null })).rejects.toMatchObject({ code: 'PB004' });
    const run = await store.reserveRun(e.id, 'contestant-1');
    await expect(rawClone(o.id, { target_run_id: run.id })).rejects.toMatchObject({
      code: '23514',
    });
  });
  it('refuses absent manifest hashes and inconsistent vote ids at SQL and store boundaries', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await judge().markObservationDispatched(o.id);
    const invalid = { ...judgeResult(), votes: [{ criterionId: 'q0002', verdict: 'established' }] };
    await expect(judge().finalizeObservation(o.id, invalid)).rejects.toThrow();
    await expect(
      pg`UPDATE benchmark_judge_observations SET outcome = 'completed', result = ${pg.json(invalid)}, ended_at = clock_timestamp() WHERE id = ${o.id}`,
    ).rejects.toMatchObject({ code: '23514' });
    const { factsSha256: _facts, ...missingHash } = requestManifest();
    await expect(rawClone(o.id, { request: missingHash })).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'benchmark_judge_observations_request_check',
    });
    expect((await judge().getObservation(o.id))!.outcome).toBeNull();
  });
  it.each([
    'promptSha256',
    'rubricVersion',
    'repeatIndex',
    'cli',
    'adapter',
    'familyMapVersion',
    'familyMapSha256',
  ])('binds result identity %s to the request in raw SQL and the store', async (field) => {
    const e = await create();
    const o = await reserve(e.id);
    await judge().markObservationDispatched(o.id);
    const identity: Record<string, unknown> = { ...judgeResult().identity! };
    identity[field] =
      field === 'repeatIndex' ? 1 : field.endsWith('Sha256') ? hash('other') : 'other';
    const result = { ...judgeResult(), identity };
    await expect(pg`UPDATE benchmark_judge_observations SET outcome = 'completed',
        result = ${pg.json(result)}, ended_at = ${result.endedAt} WHERE id = ${o.id}`).rejects.toMatchObject(
      { code: '23514' },
    );
    await expect(judge().finalizeObservation(o.id, result)).rejects.toMatchObject({
      code: 'judge_binding_mismatch',
    });
  });
  it('refuses a completed result with null identity in raw SQL and TypeScript', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await judge().markObservationDispatched(o.id);
    const result = { ...judgeResult(), identity: null };
    await expect(pg`UPDATE benchmark_judge_observations SET outcome = 'completed',
      result = ${pg.json(result)}, ended_at = ${result.endedAt} WHERE id = ${o.id}`).rejects.toMatchObject(
      { code: '23514' },
    );
    await expect(judge().finalizeObservation(o.id, result)).rejects.toThrow(/identity/i);
  });
  it.each(['calls', 'tokens', 'usd'] as const)(
    'serializes competing admissions for the last aggregate %s budget',
    async (dimension) => {
      const p = policy([judgeSlot('a'), judgeSlot('b')]);
      p.admission.aggregate[dimension] = dimension === 'tokens' ? 100 : 1;
      const e = await create(p);
      const results = await competingAdmissions(
        e.id,
        ['a', 'b'].map(
          (slotId) => (sql) =>
            new stores.JudgeStore(sql).reserveObservation({
              experimentId: e.id,
              slotId,
              targetRunId: null,
              request: requestManifest(),
            }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
      ).toMatchObject({ code: 'admission_budget_exceeded' });
      expect(
        await pg`SELECT * FROM benchmark_call_reservations WHERE experiment_id = ${e.id}`,
      ).toHaveLength(1);
    },
  );
  it.each(['aggregate', 'judge'] as const)(
    'enforces last-slot %s admission in raw SQL at a lock barrier',
    async (scope) => {
      const source = await create();
      const template = await reserve(source.id);
      const p = policy([judgeSlot('a'), judgeSlot('b')]);
      p.admission[scope].calls = 1;
      const e = await create(p);
      const claims = await competingAdmissions(
        e.id,
        ['a', 'b'].map(
          (slotId) => (sql) =>
            rawClone(
              template.id,
              {
                experiment_id: e.id,
                cohort_hash: e.cohortHash,
                slot_id: slotId,
              },
              sql,
            ),
        ),
      );
      expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
      expect(
        (claims.find((c) => c.status === 'rejected') as PromiseRejectedResult).reason,
      ).toMatchObject({ code: 'PB001' });
      expect(await judge().getAdmissionLedger(e.id)).toHaveLength(1);
    },
  );
  it('raw run inserts lock before FK checks and admit exactly one last call without deadlock', async () => {
    const source = await create();
    const template = await store.reserveRun(source.id, 'contestant-1');
    const p = policy();
    p.slots.push({ ...p.slots[0]!, id: 'contestant-2', runIndex: 1 });
    p.limits.maxCalls = 2;
    p.admission.aggregate.calls = 1;
    const e = await create(p);
    const claims = await competingAdmissions(
      e.id,
      p.slots.map(
        (slot) => (sql) =>
          sql`INSERT INTO benchmark_runs
        SELECT (jsonb_populate_record(NULL::benchmark_runs, to_jsonb(r) || ${sql.json({
          id: randomUUID(),
          experiment_id: e.id,
          cohort_hash: e.cohortHash,
          slot_id: slot.id,
          run_index: slot.runIndex,
        })})).* FROM benchmark_runs r WHERE id = ${template.id}`,
      ),
    );
    expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
    const loser = claims.find((c) => c.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).not.toMatchObject({ code: '40P01' });
    expect(loser.reason).toMatchObject({ code: 'PB001' });
    expect(await judge().getAdmissionLedger(e.id)).toHaveLength(1);
  });
  it.each(['admission', 'legacy'] as const)(
    'raw finalized run inserts validate admissionUsage on the %s path',
    async (variant) => {
      const p = policy();
      p.slots.push({ ...p.slots[0]!, id: 'contestant-2', runIndex: 1 });
      p.limits.maxCalls = 3;
      const { admission: _admission, ...legacy } = p;
      const e = await create(variant === 'legacy' ? (legacy as typeof p) : p);
      const template = await store.reserveRun(e.id, 'contestant-1');
      await store.markRunDispatched(template.id);
      await store.finalizeRun(template.id, contestantResult);
      const clone = (admissionUsage: unknown) =>
        pg`INSERT INTO benchmark_runs
          SELECT (jsonb_populate_record(NULL::benchmark_runs, to_jsonb(r) || ${pg.json({
            id: randomUUID(),
            slot_id: 'contestant-2',
            run_index: 1,
            result: { ...contestantResult, admissionUsage },
          })})).* FROM benchmark_runs r WHERE id = ${template.id}`;
      for (const bad of [
        { tokens: -5, usd: 1 },
        { tokens: 5, usd: 'abc' },
      ]) {
        await expect(clone(bad)).rejects.toMatchObject({ code: 'PB004' });
      }
      if (variant === 'admission') {
        // Admission runs are reserved unfinalized and settle through UPDATE.
        await expect(clone({ tokens: 5, usd: 1 })).rejects.toMatchObject({
          code: 'PB004',
          message: 'admission run inserted finalized',
        });
        expect(await judge().getAdmissionLedger(e.id)).toHaveLength(1);
      } else {
        await clone({ tokens: 5, usd: 1 });
        const [row] = await pg`SELECT count(*)::int AS count FROM benchmark_runs
          WHERE experiment_id = ${e.id}`;
        expect(row!.count).toBe(2);
      }
    },
  );
  it.each(['calls', 'tokens', 'usd'] as const)(
    'enforces explicit judge %s caps independently of aggregate caps',
    async (dimension) => {
      const p = policy([judgeSlot('a'), judgeSlot('b')]);
      p.admission.judge[dimension] = dimension === 'tokens' ? 100 : 1;
      const e = await create(p);
      const claims = await competingAdmissions(
        e.id,
        ['a', 'b'].map(
          (slotId) => (sql) =>
            new stores.JudgeStore(sql).reserveObservation({
              experimentId: e.id,
              slotId,
              targetRunId: null,
              request: requestManifest(),
            }),
        ),
      );
      expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
      expect(
        (claims.find((c) => c.status === 'rejected') as PromiseRejectedResult).reason,
      ).toMatchObject({ code: 'admission_budget_exceeded' });
    },
  );
  it('charges existing reserveRun callers and judge admission to the same aggregate ledger', async () => {
    const p = policy();
    p.admission.aggregate.calls = 1;
    const e = await create(p);
    const results = await competingAdmissions(e.id, [
      (sql) => new stores.BenchmarkStore(sql).reserveRun(e.id, 'contestant-1'),
      (sql) =>
        new stores.JudgeStore(sql).reserveObservation({
          experimentId: e.id,
          slotId: 'judge-1',
          targetRunId: null,
          request: requestManifest(),
        }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ code: 'admission_budget_exceeded' });
    const ledger = await judge().getAdmissionLedger(e.id);
    expect(ledger).toHaveLength(1);
    await expect(
      pg`UPDATE benchmark_call_reservations SET reserved_tokens = 0 WHERE experiment_id = ${e.id}`,
    ).rejects.toThrow();
    await expect(
      pg`DELETE FROM benchmark_call_reservations WHERE experiment_id = ${e.id}`,
    ).rejects.toThrow();
  });
  it('holds unknown outcomes and uncertain cost envelopes while releasing known settled exposure', async () => {
    for (const uncertain of ['unknown', 'cost', 'contestant'] as const) {
      const p = policy([judgeSlot('a'), judgeSlot('b')]);
      p.admission.aggregate.usd = 1;
      const e = await create(p);
      if (uncertain === 'contestant') {
        const run = await store.reserveRun(e.id, 'contestant-1');
        await store.finalizeRun(run.id, {
          ...contestantResult,
          outcome: 'unknown',
          admissionUsage: { tokens: 1, usd: 0.1 },
        });
      } else {
        const o = await reserve(e.id, 'a');
        await judge().markObservationDispatched(o.id);
        await judge().finalizeObservation(o.id, {
          ...judgeResult(uncertain === 'unknown' ? 'unknown' : 'completed'),
          admissionUsage: { tokens: 1, usd: uncertain === 'unknown' ? 0.1 : null },
        });
      }
      expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({ chargedUsd: '1' });
      await expect(reserve(e.id, 'b')).rejects.toMatchObject({ code: 'admission_budget_exceeded' });
    }
    const p = policy([judgeSlot('a'), judgeSlot('b')]);
    p.admission.aggregate.usd = 1.25;
    const e = await create(p);
    const o = await reserve(e.id, 'a');
    await judge().markObservationDispatched(o.id);
    await judge().finalizeObservation(o.id, {
      ...judgeResult(),
      admissionUsage: { tokens: 20, usd: 0.25 },
    });
    expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
      chargedTokens: '20',
      chargedUsd: '0.25',
    });
    await reserve(e.id, 'b');
    expect(await judge().getAdmissionLedger(e.id)).toHaveLength(2);
  });
  it('reads PostgreSQL money as exact decimal strings, including sub-Number precision', async () => {
    const e = await create();
    const o = await reserve(e.id);
    await judge().markObservationDispatched(o.id);
    const result = judgeResult();
    await pg`UPDATE benchmark_judge_observations SET outcome = 'completed',
      result = ${pg.json(result)}::jsonb || jsonb_build_object('admissionUsage',
        '{"tokens":20,"usd":0.123456789012345678901}'::jsonb),
      ended_at = ${result.endedAt} WHERE id = ${o.id}`;
    expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
      reservedTokens: '100',
      reservedUsd: '1',
      chargedTokens: '20',
      chargedUsd: '0.123456789012345678901',
    });
  });
  it.each(['completed', 'unknown'] as const)(
    'retains measured overage for %s without dropping a paid result',
    async (outcome) => {
      const p = policy([judgeSlot('a'), judgeSlot('b')]);
      p.admission.aggregate.usd = 1.5;
      const e = await create(p);
      const o = await reserve(e.id, 'a');
      await judge().markObservationDispatched(o.id);
      await judge().finalizeObservation(o.id, {
        ...judgeResult(outcome),
        admissionUsage: { tokens: 200, usd: 2 },
      });
      expect((await judge().getAdmissionLedger(e.id))[0]).toMatchObject({
        chargedTokens: '200',
        chargedUsd: '2',
      });
      await expect(reserve(e.id, 'b')).rejects.toMatchObject({ code: 'admission_budget_exceeded' });
    },
  );
  it('keeps S1 dispatch claims compatible with concurrent contestant calls', async () => {
    const p = policy();
    p.slots.push({ ...p.slots[0]!, id: 'contestant-2', runIndex: 1 });
    p.limits.maxCalls = 2;
    const e = await create(p);
    const a = await store.reserveRun(e.id, 'contestant-1');
    const b = await store.reserveRun(e.id, 'contestant-2');
    const sent = await Promise.all([store.markRunDispatched(a.id), store.markRunDispatched(b.id)]);
    expect(sent.every((r) => r.dispatchedAt !== null)).toBe(true);
    expect(await judge().getAdmissionLedger(e.id)).toHaveLength(2);
  });
  it.each(['advisory', 'run', 'other-experiment'] as const)(
    'does not accept an unrelated %s wait as an experiment barrier',
    async (kind) => {
      const e = await create();
      const other = await create();
      const run = await store.reserveRun(e.id, 'contestant-1');
      const contender = postgres(url!, { max: 1, onnotice: () => {} });
      let claim: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        const [backend] = await contender`SELECT pg_backend_pid() AS pid`;
        await pg.begin(async (tx) => {
          if (kind === 'advisory') {
            await tx`SELECT pg_advisory_xact_lock(836, 5)`;
            claim = Promise.allSettled([contender`SELECT pg_advisory_xact_lock(836, 5)`]);
          } else {
            const table = kind === 'run' ? 'benchmark_runs' : 'benchmark_experiments';
            const id = kind === 'run' ? run.id : other.id;
            await tx`SELECT id FROM ${tx(table)} WHERE id = ${id} FOR UPDATE`;
            claim = Promise.allSettled([
              contender`SELECT id FROM ${contender(table)} WHERE id = ${id} FOR UPDATE`,
            ]);
          }
          // Establish that the unrelated statement really is blocked before probing.
          await expect
            .poll(
              async () => {
                const [row] = await pg`SELECT EXISTS (SELECT 1 FROM pg_locks
              WHERE pid = ${backend!.pid} AND NOT granted) AS blocked`;
                return row!.blocked;
              },
              { timeout: 10_000 },
            )
            .toBe(true);
          await expect(waiting(backend!.pid, e.id, 'benchmark_experiments', 50)).rejects.toThrow(
            'lock barrier',
          );
        });
        expect(await claim!).toMatchObject([{ status: 'fulfilled' }]);
      } finally {
        await claim;
        await contender.end({ timeout: 5 });
      }
    },
  );
  it('orders admission finalization before the run lock when dispatch holds experiment SHARE', async () => {
    const e = await create();
    const run = await store.reserveRun(e.id, 'contestant-1');
    const contender = postgres(url!, { max: 1, onnotice: () => {} });
    let finalization: Promise<PromiseSettledResult<stores.RunRow>[]> | undefined;
    try {
      const [backend] = await contender`SELECT pg_backend_pid() AS pid`;
      await pg.begin(async (tx) => {
        await tx`SELECT id FROM benchmark_experiments WHERE id = ${e.id} FOR SHARE`;
        finalization = Promise.allSettled([
          new stores.BenchmarkStore(contender).finalizeRun(run.id, {
            ...contestantResult,
            outcome: 'cancelled',
          }),
        ]);
        await waiting(backend!.pid, e.id);
        // Before the fix the waiter already held the run tuple: this completes a cycle.
        const claimed = await new stores.BenchmarkStore(
          tx as unknown as postgres.Sql,
        ).markRunDispatched(run.id);
        expect(claimed.dispatchedAt).not.toBeNull();
      });
      const [settled] = await finalization!;
      if (settled!.status === 'rejected')
        expect(settled!.reason).not.toMatchObject({ code: '40P01' });
      expect(settled!.status).toBe('fulfilled');
      await expect(store.markRunDispatched(run.id)).rejects.toMatchObject({
        code: 'run_already_finalized',
      });
    } finally {
      await finalization;
      await contender.end({ timeout: 5 });
    }
  });
  it('gives a competing dispatcher the typed refusal when admission cancellation wins', async () => {
    const e = await create();
    const run = await store.reserveRun(e.id, 'contestant-1');
    const finalizer = postgres(url!, { max: 1, onnotice: () => {} });
    const dispatcher = postgres(url!, { max: 1, onnotice: () => {} });
    let finalization: Promise<PromiseSettledResult<stores.RunRow>[]> | undefined;
    let dispatch: Promise<PromiseSettledResult<stores.RunRow>[]> | undefined;
    try {
      const [[a], [b]] = await Promise.all([
        finalizer`SELECT pg_backend_pid() AS pid`,
        dispatcher`SELECT pg_backend_pid() AS pid`,
      ]);
      await pg.begin(async (tx) => {
        // Hold only the tuple as a gate. The finalizer must hold the experiment
        // before waiting here, so the dispatcher cannot obtain experiment SHARE.
        await tx`SELECT id FROM benchmark_runs WHERE id = ${run.id} FOR UPDATE`;
        finalization = Promise.allSettled([
          new stores.BenchmarkStore(finalizer).finalizeRun(run.id, {
            ...contestantResult,
            outcome: 'cancelled',
          }),
        ]);
        await waiting(a!.pid, run.id, 'benchmark_runs');
        dispatch = Promise.allSettled([
          new stores.BenchmarkStore(dispatcher).markRunDispatched(run.id),
        ]);
        await waiting(b!.pid, e.id);
      });
      expect(await finalization!).toMatchObject([{ status: 'fulfilled' }]);
      expect(await dispatch!).toMatchObject([
        {
          status: 'rejected',
          reason: { code: 'run_already_finalized' },
        },
      ]);
    } finally {
      await Promise.all([finalization, dispatch]);
      await Promise.all([finalizer.end({ timeout: 5 }), dispatcher.end({ timeout: 5 })]);
    }
  });
  it('unknown envelopes refuse finite caps and remain null under unknown caps', async () => {
    const p = policy();
    p.admission.judgeSlots[0]!.envelope = { tokens: null, usd: null };
    const e = await create(p);
    await expect(reserve(e.id)).rejects.toMatchObject({ code: 'admission_envelope_unknown' });
    p.admission.aggregate.tokens = null;
    p.admission.aggregate.usd = null;
    const subcapped = await create(p);
    await expect(reserve(subcapped.id)).rejects.toMatchObject({
      code: 'admission_envelope_unknown',
    });
    p.admission.judge.tokens = null;
    p.admission.judge.usd = null;
    const noCap = await create(p);
    await reserve(noCap.id);
    expect((await judge().getAdmissionLedger(noCap.id))[0]).toMatchObject({
      chargedTokens: null,
      chargedUsd: null,
    });
  });
  it('cancels without losing reservations, blocks new admissions/claims and settles after close', async () => {
    const p = policy([judgeSlot('a'), judgeSlot('b')]);
    const e = await create(p);
    const run = await store.reserveRun(e.id, 'contestant-1');
    await store.finalizeRun(run.id, contestantResult);
    const o = await reserve(e.id, 'a');
    await expect(store.finishExperiment(e.id, 'completed')).rejects.toMatchObject({
      code: 'experiment_unfinished_slots',
    });
    await store.finishExperiment(e.id, 'cancelled');
    await expect(reserve(e.id, 'b')).rejects.toMatchObject({ code: 'experiment_not_open' });
    await expect(judge().markObservationDispatched(o.id)).rejects.toMatchObject({
      code: 'experiment_not_open',
    });
    await judge().finalizeObservation(o.id, judgeResult('cancelled'));
    expect(await judge().getAdmissionLedger(e.id)).toHaveLength(2);
    expect(await judge().getObservation(randomUUID())).toBeNull();
    expect(await judge().getObservationBySlot(e.id, 'missing')).toBeNull();
    await expect(reserve(e.id, 'missing')).rejects.toThrow();
  });
  it('completes only after every contestant and declared judge slot has a final outcome', async () => {
    const e = await create();
    const run = await store.reserveRun(e.id, 'contestant-1');
    await store.finalizeRun(run.id, contestantResult);
    const o = await reserve(e.id);
    await judge().finalizeObservation(o.id, judgeResult('cancelled'));
    await store.finishExperiment(e.id, 'completed');
    expect((await store.getExperiment(e.id))!.status).toBe('completed');
  });
  it('teardown removes new tables, view and functions without leftover dependencies', async () => {
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    expect(
      await pg`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'benchmark_%'`,
    ).toHaveLength(0);
    expect(
      await pg`SELECT viewname FROM pg_views WHERE schemaname = 'public' AND viewname LIKE 'benchmark_%'`,
    ).toHaveLength(0);
    expect(
      await pg`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND proname LIKE 'benchmark_%'`,
    ).toHaveLength(0);
  });
});
