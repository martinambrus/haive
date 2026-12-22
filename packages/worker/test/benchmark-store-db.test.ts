import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import ensureSchema, {
  applyMigrations,
  loadMigrations,
} from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import { BenchmarkStore } from '@haive/module-benchmarks/store';
import { sealManifest } from '@haive/module-benchmarks/pack-codec';
import { fixture, hash } from './support/benchmark-fixture.js';
import {
  openModuleDatabase,
  moduleDatabaseName,
  type ModuleSchemaContext,
} from '@haive/shared/module-db';
import type { Database } from '@haive/database';

const url = process.env.BENCHMARK_STORE_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_store_test')
  throw new Error('scratch database required: benchmark_store_test');
describe.skipIf(!url)('benchmark store SQL invariants', () => {
  let pg: postgres.Sql;
  let ctx: ModuleSchemaContext;
  let store: BenchmarkStore;
  const f = fixture();
  const pack = { ...f, manifest: sealManifest(f.manifest) };
  let experimentId: string;
  let runId: string;
  let revisedKeyHash: string;
  const snapshot = {
    stepId: '00-triage',
    fixtureId: 'triage-a',
    unitId: 'triage-a',
    agentId: null,
    seat: null,
    build: 'commit:' + 'a'.repeat(40),
    sourceHash: hash('step'),
    sourcePromptHash: hash('source'),
    finalPromptHash: hash('final'),
    fixtureHash: hash('fixture'),
    providerSnapshot: { cli: 'codex', authMode: 'subscription' },
    requestedModel: 'test-model',
    effort: 'none',
    effortSource: 'step',
    cliVersion: null,
    imageIdentity: null,
  };
  const policy = {
    cells: [{ id: 'cell', snapshot }],
    slots: [
      { id: 'slot-1', cellId: 'cell', phase: 'pilot', runIndex: 0 },
      { id: 'slot-2', cellId: 'cell', phase: 'pilot', runIndex: 1 },
    ],
    limits: { maxCalls: 2, wallMs: 1000 },
    graderVersion: 'test@1',
  };
  const grade = {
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
  };
  beforeAll(async () => {
    pg = postgres(url!, { max: 3, onnotice: () => {} });
    ctx = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('benchmarks-test'))`;
          return run(tx);
        }) as Promise<T>,
    };
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    await ensureSchema(ctx);
    store = new BenchmarkStore(pg);
  });
  afterAll(async () => {
    if (pg) await pg.end({ timeout: 5 });
  });
  it('ensures twice and refuses an edited checksum atomically', async () => {
    await ensureSchema(ctx);
    expect((await pg`SELECT * FROM benchmark_schema_migrations`).length).toBe(
      (await loadMigrations()).length,
    );
    const migrations = await loadMigrations();
    await expect(
      applyMigrations(ctx, [{ ...migrations[0]!, sql: migrations[0]!.sql + '\n-- edit' }]),
    ).rejects.toThrow(/checksum/i);
    expect((await pg`SELECT * FROM benchmark_schema_migrations`).length).toBe(
      (await loadMigrations()).length,
    );
  });
  it('rolls failed DDL and its journal entry back together', async () => {
    const migrations = await loadMigrations();
    await expect(
      applyMigrations(ctx, [
        ...migrations,
        { version: '0004', sql: 'CREATE TABLE benchmark_atomic_probe (id integer); SELECT 1 / 0;' },
      ]),
    ).rejects.toThrow();
    expect((await pg`SELECT to_regclass('benchmark_atomic_probe') AS name`)[0]!.name).toBeNull();
    expect((await pg`SELECT * FROM benchmark_schema_migrations`).length).toBe(
      (await loadMigrations()).length,
    );
  });
  it('inserts immutable pack versions, and rejects duplicate versions', async () => {
    await store.insertPack(pack, 'artifact:pack-1');
    await expect(store.insertPack(pack, 'artifact:pack-1')).rejects.toThrow();
    const revised = fixture();
    revised.manifest.key.rubric = revised.manifest.inputs.state;
    revisedKeyHash = sealManifest(revised.manifest).keyHash;
    await store.insertPack(
      { ...revised, manifest: sealManifest(revised.manifest) },
      'artifact:pack-2',
    );
    const packs = (await store.listPacks({ limit: 10 })).items;
    expect(packs).toHaveLength(2);
    expect(packs[0]).not.toHaveProperty('manifest');
    expect(
      (await store.getPack(pack.manifest.packId, pack.manifest.inputHash, pack.manifest.keyHash))!
        .manifest,
    ).toEqual(pack.manifest);
    expect(
      await store.getPack('missing', pack.manifest.inputHash, pack.manifest.keyHash),
    ).toBeNull();
  });
  it('refuses experiments with missing packs, invalid slot budgets and duplicate slots without writes', async () => {
    const base = {
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: { toolPolicy: 'offline' },
      policy,
    };
    await expect(store.createExperiment({ ...base, packId: 'missing' })).rejects.toThrow();
    await expect(
      store.createExperiment({
        ...base,
        policy: { ...policy, limits: { ...policy.limits, maxCalls: 1 } },
      }),
    ).rejects.toThrow();
    await expect(
      store.createExperiment({
        ...base,
        policy: { ...policy, slots: [policy.slots[0], policy.slots[0]] },
      }),
    ).rejects.toThrow();
    expect((await pg`SELECT * FROM benchmark_experiments`).length).toBe(0);
    experimentId = (await store.createExperiment(base)).id;
  });
  it('accepts 3 policy slots and reports the injected cap at 4', async () => {
    const limitedStore = new BenchmarkStore(pg, { maxSlots: 3 });
    const slots = Array.from({ length: 3 }, (_, runIndex) => ({
      id: `boundary-${runIndex}`,
      cellId: 'cell',
      phase: 'pilot',
      runIndex,
    }));
    const input = {
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: {},
      policy: { ...policy, slots, limits: { ...policy.limits, maxCalls: 3 } },
    };
    expect((await limitedStore.createExperiment(input)).policy.slots).toHaveLength(3);
    await expect(
      limitedStore.createExperiment({
        ...input,
        policy: {
          ...input.policy,
          slots: [...slots, { ...slots[0], id: 'one-too-many' }],
        },
      }),
    ).rejects.toMatchObject({
      name: 'ZodError',
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'too_big', maximum: 3, path: ['policy', 'slots'] }),
      ]),
    });
    await expect(
      limitedStore.createExperiment({
        ...input,
        policy: {
          ...input.policy,
          limits: { ...input.policy.limits, maxCalls: 4 },
        },
      }),
    ).rejects.toMatchObject({
      name: 'ZodError',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'too_big',
          maximum: 3,
          path: ['policy', 'limits', 'maxCalls'],
        }),
      ]),
    });
    await expect(
      limitedStore.createExperiment({
        ...input,
        policy: {
          ...input.policy,
          cells: [
            {
              id: 'cell',
              snapshot: { ...snapshot, providerSnapshot: { values: Array(257).fill(0) } },
            },
          ],
        },
      }),
    ).rejects.toThrow(/JSON entry limit/);
    await expect(
      limitedStore.createExperiment({ ...input, cohort: { values: Array(257).fill(0) } }),
    ).rejects.toThrow(/JSON entry limit/);
  });
  it('atomically reserves only declared slots once, including concurrent claims', async () => {
    const results = await Promise.allSettled([
      store.reserveRun(experimentId, 'slot-1'),
      store.reserveRun(experimentId, 'slot-1'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ code: 'slot_taken' });
    runId = (
      results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ id: string }>
    ).value.id;
    await expect(store.reserveRun(experimentId, 'extra-paid-slot')).rejects.toMatchObject({
      name: 'BenchmarkStoreError',
      code: 'slot_undeclared',
    });
    await expect(store.reserveRun(randomUUID(), 'slot-1')).rejects.toMatchObject({
      code: 'experiment_missing',
    });
    expect((await pg`SELECT * FROM benchmark_runs`).length).toBe(1);
    expect(await store.getRun(runId)).toMatchObject({
      outcome: null,
      snapshot: { cliVersion: null, effortSource: 'step' },
    });
  });
  it('refuses finalization atomically then preserves unknowns and refuses overwrite', async () => {
    const result = {
      outcome: 'unknown',
      exclusions: ['transport_unknown'],
      startedAt: null,
      endedAt: new Date().toISOString(),
      durationMs: null,
      servedModel: null,
      effortDecision: null,
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: null,
      preApplyHash: null,
      postApplyHash: null,
    };
    await expect(store.finalizeRun(runId, { ...result, durationMs: -1 })).rejects.toThrow();
    expect((await store.getRun(runId))!.outcome).toBeNull();
    await store.finalizeRun(runId, result);
    await expect(store.finalizeRun(runId, result)).rejects.toMatchObject({
      code: 'run_already_finalized',
    });
    await expect(store.finalizeRun(randomUUID(), result)).rejects.toMatchObject({
      code: 'run_missing',
    });
    expect(await store.getRun(runId)).toMatchObject({
      outcome: 'unknown',
      result: { usage: null, cost: null, servedModel: null },
    });
  });
  it('appends grades with key lineage; never overwrites a model observation', async () => {
    const input = {
      runId,
      graderVersion: 'test@1',
      keyHash: pack.manifest.keyHash,
      replayIdentity: hash('replay'),
      grade,
      applyBuild: null,
      graderBuild: 'commit:test',
      supersedes: null,
      artifactRef: null,
    };
    await store.appendGrade(input);
    await expect(
      store.appendGrade({
        ...input,
        replayIdentity: hash('self-revision'),
        supersedes: {
          runId,
          graderVersion: input.graderVersion,
          keyHash: input.keyHash,
          replayIdentity: hash('self-revision'),
        },
      }),
    ).rejects.toThrow();
    await expect(store.appendGrade(input)).rejects.toMatchObject({
      name: 'BenchmarkStoreError',
      code: 'grade_exists',
    });
    await expect(store.appendGrade({ ...input, runId: randomUUID() })).rejects.toMatchObject({
      code: 'run_missing',
    });
    await expect(
      store.appendGrade({ ...input, replayIdentity: hash('bad'), grade: { ...grade, score: 101 } }),
    ).rejects.toThrow();
    await expect(
      store.appendGrade({
        ...input,
        replayIdentity: hash('missing-key'),
        keyHash: hash('missing'),
      }),
    ).rejects.toThrow();
    const first = (await store.listGrades(runId, { limit: 10 })).items[0]!;
    expect(first).not.toHaveProperty('breakdown');
    expect(
      (await store.getGrade(runId, input.graderVersion, input.keyHash, input.replayIdentity))!
        .breakdown,
    ).toEqual(grade);
    expect(
      await store.getGrade(randomUUID(), input.graderVersion, input.keyHash, input.replayIdentity),
    ).toBeNull();
    await store.appendGrade({
      ...input,
      replayIdentity: hash('regrade'),
      supersedes: {
        runId,
        graderVersion: 'test@1',
        keyHash: input.keyHash,
        replayIdentity: input.replayIdentity,
      },
    });
    expect((await store.listGrades(runId, { limit: 10 })).items).toHaveLength(2);
    expect((await store.listGrades(runId, { limit: 10 })).items).toContainEqual(first);
    await expect(
      pg`UPDATE benchmark_grades SET score = 50 WHERE run_id = ${runId}`,
    ).rejects.toThrow();
    await expect(pg`DELETE FROM benchmark_grades WHERE run_id = ${runId}`).rejects.toThrow();
    await store.appendGrade({
      ...input,
      keyHash: revisedKeyHash,
      replayIdentity: hash('key-correction'),
      supersedes: {
        runId,
        graderVersion: input.graderVersion,
        keyHash: input.keyHash,
        replayIdentity: input.replayIdentity,
      },
    });
    expect((await store.listGrades(runId, { limit: 10 })).items).toHaveLength(3);
    expect((await pg`SELECT * FROM benchmark_runs`).length).toBe(1);
  });
  it('refuses self-superseding grades in SQL', async () => {
    await expect(pg`INSERT INTO benchmark_grades
      (run_id,grader_version,key_hash,replay_identity,pack_id,input_hash,status,score,breakdown,grader_build,
       superseded_grader_version,superseded_key_hash,superseded_replay_identity)
      SELECT run_id,grader_version,key_hash,${hash('sql-self')},pack_id,input_hash,status,score,breakdown,grader_build,
        grader_version,key_hash,${hash('sql-self')}
      FROM benchmark_grades WHERE run_id = ${runId} LIMIT 1`).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'benchmark_grade_not_self_superseding',
    });
  });
  it('pins pack and cohort identities with foreign keys and immutable experiment policy', async () => {
    await expect(
      pg`UPDATE benchmark_experiments SET policy = '{}'::jsonb WHERE id = ${experimentId}`,
    ).rejects.toThrow();
    await expect(
      pg`UPDATE benchmark_runs SET cohort_hash = ${hash('other')} WHERE id = ${runId}`,
    ).rejects.toThrow();
    await expect(pg`DELETE FROM benchmark_packs`).rejects.toThrow();
  });
  it('returns stable bounded pages and null on missing identities', async () => {
    await store.reserveRun(experimentId, 'slot-2');
    const page = await store.listRuns(experimentId, { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).not.toHaveProperty('result');
    expect(page.items[0]).not.toHaveProperty('snapshot');
    expect(page.nextCursor).not.toBeNull();
    const next = await store.listRuns(experimentId, { limit: 1, cursor: page.nextCursor! });
    expect(next.items).toHaveLength(1);
    expect(next.items[0]!.id).not.toBe(page.items[0]!.id);
    expect(next.nextCursor).toBeNull();
    expect(await store.getExperiment(randomUUID())).toBeNull();
    expect(await store.getRun(randomUUID())).toBeNull();
    await expect(store.listPacks({ limit: 101 })).rejects.toThrow();
    await expect(store.listPacks({ limit: 1, cursor: 'bad' })).rejects.toThrow();
  });
  it('recovers slots and distinguishes never dispatched from dispatched without a result', async () => {
    const exp = await store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: {},
      policy,
    });
    const run = await store.reserveRun(exp.id, 'slot-1');
    expect(await store.getRunBySlot(exp.id, 'absent')).toBeNull();
    expect(await store.getRunBySlot(exp.id, 'slot-1')).toMatchObject({
      id: run.id,
      dispatchedAt: null,
    });
    expect(await store.listUnfinalizedRuns(exp.id)).toMatchObject([
      { id: run.id, dispatchedAt: null },
    ]);
    const marks = await Promise.allSettled([
      store.markRunDispatched(run.id),
      store.markRunDispatched(run.id),
    ]);
    expect(marks.filter((mark) => mark.status === 'fulfilled')).toHaveLength(1);
    expect(
      (marks.find((mark) => mark.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ name: 'BenchmarkStoreError', code: 'run_already_dispatched' });
    const winner = (
      marks.find((mark) => mark.status === 'fulfilled') as PromiseFulfilledResult<{
        dispatchedAt: string;
      }>
    ).value;
    expect(winner.dispatchedAt).toEqual(expect.any(String));
    await expect(store.markRunDispatched(run.id)).rejects.toMatchObject({
      code: 'run_already_dispatched',
    });
    expect(await store.listUnfinalizedRuns(exp.id)).toMatchObject([
      { id: run.id, dispatchedAt: winner.dispatchedAt },
    ]);
    await store.finalizeRun(run.id, {
      outcome: 'unknown',
      exclusions: ['transport_unknown'],
      startedAt: null,
      endedAt: new Date().toISOString(),
      durationMs: null,
      servedModel: null,
      effortDecision: null,
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: null,
      preApplyHash: null,
      postApplyHash: null,
    });
    expect(await store.listUnfinalizedRuns(exp.id)).toEqual([]);
    await expect(store.markRunDispatched(run.id)).rejects.toMatchObject({
      code: 'run_already_finalized',
    });
    await expect(store.markRunDispatched(randomUUID())).rejects.toMatchObject({
      code: 'run_missing',
    });
    expect((await store.getRun(run.id))!.dispatchedAt).toBe(winner.dispatchedAt);
  });
  it('pages runs and lists pending runs in run-index/slot order', async () => {
    const slots = [
      { id: 'later', runIndex: 2 },
      { id: 'b', runIndex: 0 },
      { id: 'a', runIndex: 0 },
    ].map((s) => ({ ...s, cellId: 'cell', phase: 'pilot' }));
    const exp = await store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: {},
      policy: { ...policy, slots, limits: { ...policy.limits, maxCalls: 3 } },
    });
    for (const slot of slots) await store.reserveRun(exp.id, slot.id);
    const first = await store.listRuns(exp.id, { limit: 1 });
    const second = await store.listRuns(exp.id, { limit: 1, cursor: first.nextCursor! });
    const third = await store.listRuns(exp.id, { limit: 1, cursor: second.nextCursor! });
    expect([first, second, third].map((p) => p.items[0]!.slotId)).toEqual(['a', 'b', 'later']);
    expect(third.nextCursor).toBeNull();
    expect((await store.listUnfinalizedRuns(exp.id)).map((r) => r.slotId)).toEqual([
      'a',
      'b',
      'later',
    ]);
  });
  it.each(['second finalization', 'un-finalization'])('refuses raw SQL %s', async (transition) => {
    const update =
      transition === 'second finalization'
        ? pg`UPDATE benchmark_runs SET result = result WHERE id = ${runId}`
        : pg`UPDATE benchmark_runs SET outcome = NULL, result = NULL, ended_at = NULL WHERE id = ${runId}`;
    await expect(update).rejects.toMatchObject({ code: 'P0001' });
  });
  it('refuses inconsistent finalization through a DB constraint, atomically', async () => {
    const pending = (await store.listUnfinalizedRuns(experimentId))[0]!;
    await expect(pg`UPDATE benchmark_runs SET outcome = 'unknown', result = '{"outcome":"failed"}'::jsonb,
      ended_at = clock_timestamp() WHERE id = ${pending.id}`).rejects.toMatchObject({
      code: '23514',
    });
    expect((await store.getRun(pending.id))!.outcome).toBeNull();
  });
  it('refuses a raw SQL grade on an unfinalized run', async () => {
    const pending = (await store.listUnfinalizedRuns(experimentId))[0]!;
    await expect(pg`INSERT INTO benchmark_grades
      (run_id,grader_version,key_hash,replay_identity,pack_id,input_hash,status,score,breakdown,grader_build)
      SELECT ${pending.id},grader_version,key_hash,${hash('sql-unfinalized')},pack_id,input_hash,status,score,breakdown,grader_build
      FROM benchmark_grades WHERE run_id = ${runId} LIMIT 1`).rejects.toMatchObject({
      code: 'P0001',
    });
  });
  it('serializes concurrent ensures through real openModuleDatabase locks', async () => {
    // Same throwaway server as the guarded URL; the extra database belongs only to this test.
    vi.stubEnv('DATABASE_URL', url!);
    vi.stubEnv(
      'HAIVE_INSTALL_ID',
      'benchmark_test_' + randomUUID().replaceAll('-', '').slice(0, 12),
    );
    const name = moduleDatabaseName('benchmarks');
    const handles: Awaited<ReturnType<typeof openModuleDatabase>>[] = [];
    try {
      await pg.unsafe(`CREATE DATABASE "${name}"`);
      // createIfMissing:false ensures even a broken test cannot use an ambient core handle.
      for (let i = 0; i < 2; i++)
        handles.push(
          await openModuleDatabase({} as Database, 'benchmarks', { createIfMissing: false }),
        );
      await Promise.all(handles.map((db) => ensureSchema({ moduleId: 'benchmarks', ...db })));
      const rows = await handles[0]!.sql`SELECT version, sha256 FROM benchmark_schema_migrations`;
      const migrations = await loadMigrations();
      expect(rows).toHaveLength(migrations.length);
      expect(rows).toEqual(
        expect.arrayContaining(
          migrations.map((m) => ({ version: m.version, sha256: hash(m.sql) })),
        ),
      );
    } finally {
      await Promise.all(handles.map((db) => db.close()));
      await pg.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
      vi.unstubAllEnvs();
    }
  });
  it('refuses grades on unfinished runs and invalid lifecycle transitions', async () => {
    const run = (await store.listRuns(experimentId, { limit: 10 })).items.find(
      (r) => r.outcome === null,
    )!;
    await expect(
      store.appendGrade({
        runId: run.id,
        graderVersion: 'test@1',
        keyHash: pack.manifest.keyHash,
        replayIdentity: hash('unfinished'),
        grade,
        applyBuild: null,
        graderBuild: 'commit:test',
        supersedes: null,
        artifactRef: null,
      }),
    ).rejects.toMatchObject({ code: 'grade_on_unfinalized_run' });
    await expect(store.finishExperiment(experimentId, 'completed')).rejects.toMatchObject({
      code: 'experiment_unfinished_slots',
    });
    await store.finishExperiment(experimentId, 'cancelled');
    await expect(store.markRunDispatched(run.id)).rejects.toMatchObject({
      code: 'experiment_not_open',
    });
    expect((await store.getRun(run.id))!.dispatchedAt).toBeNull();
    await store.finalizeRun(run.id, {
      ...(await store.getRun(runId))!.result!,
      outcome: 'cancelled',
    });
    await expect(store.reserveRun(experimentId, 'slot-2')).rejects.toMatchObject({
      code: 'experiment_not_open',
    });
    await expect(store.finishExperiment(experimentId, 'cancelled')).rejects.toMatchObject({
      code: 'experiment_not_open',
    });
  });
  it('loads numbered fixture migrations in order and applies future 0004 with its checksum', async () => {
    const root = await mkdtemp(join(tmpdir(), 'benchmark-migrations-'));
    const existing = await loadMigrations();
    const second = 'CREATE TABLE migration_fixture_probe (id integer PRIMARY KEY);';
    try {
      await mkdir(join(root, 'migrations'));
      await writeFile(join(root, 'migrations/0004_future.sql'), second);
      for (const migration of existing)
        await writeFile(join(root, `migrations/${migration.version}_existing.sql`), migration.sql);
      await writeFile(join(root, 'migrations/README.md'), 'ignored');
      const migrations = await loadMigrations(root);
      expect(migrations.map((m) => m.version)).toEqual(['0001', '0002', '0003', '0004']);
      await applyMigrations(ctx, migrations);
      expect(
        (await pg`SELECT sha256 FROM benchmark_schema_migrations WHERE version = '0004'`)[0]!
          .sha256,
      ).toBe(hash(second));
      expect((await pg`SELECT to_regclass('migration_fixture_probe') AS name`)[0]!.name).toBe(
        'migration_fixture_probe',
      );
      await writeFile(join(root, 'migrations/0004_future.sql'), second + '\n-- changed');
      await expect(applyMigrations(ctx, await loadMigrations(root))).rejects.toThrow(/checksum/i);
    } finally {
      await pg`DROP TABLE IF EXISTS migration_fixture_probe`;
      await rm(root, { recursive: true, force: true });
    }
  });
  it('tears down a populated database without leaving module tables or functions', async () => {
    expect((await pg`SELECT count(*)::int AS n FROM benchmark_runs`)[0]!.n).toBeGreaterThan(0);
    const teardownCtx = {
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    };
    await teardown(teardownCtx);
    expect(
      await pg`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'benchmark_%'`,
    ).toHaveLength(0);
    expect(
      await pg`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND proname LIKE 'benchmark_%'`,
    ).toHaveLength(0);
    await teardown(teardownCtx);
  });
});
