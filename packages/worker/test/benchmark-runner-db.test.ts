import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ensureSchema from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import * as stores from '@haive/module-benchmarks/store';
import { gradeInputSchema, type Grade } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import { replayRun, type ReplayDeps, type ReplayGradeInput } from '../src/benchmark/replay.js';
import {
  finalizeIdempotent,
  recoverExperiment,
  runSlot,
  type RunDeps,
  type RunHookPoint,
  type RunSlotResult,
} from '../src/benchmark/run.js';
import { fixture, hash } from './support/benchmark-fixture.js';
import { judgeSlot, requestManifest } from './support/benchmark-judge-fixture.js';
import {
  CrashError,
  Clock,
  FakePort,
  cancelledOutcome,
  competingAdmissions,
  crashAt,
  filesContaining,
  newStats,
  okEvidence,
  recordHooks,
  removeRoots,
  runnerPolicy,
  secretValue,
  tempRoot,
  type PortStats,
} from './support/benchmark-runner-support.js';

const url = process.env.BENCHMARK_RUNNER_TEST_URL;
const redisUrl = process.env.BENCHMARK_RUNNER_REDIS_URL;
if (url && new URL(url).pathname !== '/benchmark_runner_test')
  throw new Error('scratch database required: benchmark_runner_test');
if (redisUrl) {
  const r = new URL(redisUrl);
  if (!['localhost', '127.0.0.1'].includes(r.hostname) || r.pathname !== '/10')
    throw new Error('scratch redis required: loopback database 10');
}

/** Runs `fn` with every outbound network entry point replaced by a throwing stub, restored in finally. */
async function withoutNetwork<T>(fn: () => Promise<T>): Promise<T> {
  const refuse = () => {
    throw new Error('network access during a replay');
  };
  const spies = [
    vi.spyOn(globalThis, 'fetch').mockImplementation(refuse),
    vi.spyOn(net, 'connect').mockImplementation(refuse),
    vi.spyOn(net, 'createConnection').mockImplementation(refuse),
    vi.spyOn(http, 'request').mockImplementation(refuse),
    vi.spyOn(http, 'get').mockImplementation(refuse),
    vi.spyOn(https, 'request').mockImplementation(refuse),
    vi.spyOn(https, 'get').mockImplementation(refuse),
  ];
  try {
    return await fn();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const OWNER = 's3e-runner-db';
const PLAN = hash('dry-plan');
const GRADER = 's5a-v4';

describe.skipIf(!url || !redisUrl)('benchmark runner against real Postgres and Redis', () => {
  // Collection runs this body even when skipped: nothing here may read the env.
  let pg: postgres.Sql;
  let redis: Redis;
  let ctx: ModuleSchemaContext;
  let store: stores.BenchmarkStore;
  const judge = () => new stores.JudgeStore(pg);
  const f = fixture();
  const pack = { ...f, manifest: sealManifest(f.manifest) };
  const packRef = (p: { manifest: { inputHash: string; keyHash: string } }) =>
    `artifact:pack:sha256:${sha256(canonicalJson(p.manifest))}`;
  const clock = new Clock();

  const create = (policy = runnerPolicy()) =>
    store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: { owner: OWNER },
      policy,
    });

  async function world(opts: { stats?: PortStats; root?: string } = {}) {
    const root = opts.root ?? tempRoot();
    return { root, stats: opts.stats ?? newStats() };
  }
  async function depsFor(
    root: string,
    port: FakePort,
    over: Partial<RunDeps> & { store?: RunDeps['store'] } = {},
  ): Promise<RunDeps> {
    return {
      store,
      journal: new RunJournal(root),
      artifacts: await ArtifactStore.open(root),
      port,
      loadPack: async () => pack.manifest as never,
      now: clock.now,
      monotonic: clock.monotonic,
      ...over,
    };
  }
  const input = (experimentId: string, slotId = 'contestant-1', signal?: AbortSignal) => ({
    experimentId,
    slotId,
    approvedPlanHash: PLAN,
    accountRef: 'account-synthetic',
    signal,
  });
  const finalized = (r: RunSlotResult) => {
    if (r.status !== 'finalized')
      throw new Error(`expected finalized, got ${JSON.stringify(r).slice(0, 200)}`);
    return r.result;
  };
  const runRows = (id: string) =>
    pg`SELECT * FROM benchmark_runs WHERE experiment_id = ${id} ORDER BY run_index`;
  /** Charged ledger values as exact decimal strings, plus SQL-side comparisons against the run. */
  async function ledgerOf(experimentId: string) {
    const rows = await judge().getAdmissionLedger(experimentId);
    for (const r of rows) {
      expect(typeof r.reservedTokens).toBe('string');
      expect(typeof r.chargedTokens).toBe('string');
    }
    return rows;
  }
  const chargeVsResult = async (runId: string) =>
    (
      await pg`SELECT l.charged_tokens = (r.result->'admissionUsage'->>'tokens')::numeric AS tokens_same,
        l.charged_usd = (r.result->'admissionUsage'->>'usd')::numeric AS usd_same,
        l.charged_tokens = l.reserved_tokens AS tokens_envelope,
        l.charged_usd = l.reserved_usd AS usd_envelope,
        l.charged_tokens = 0 AS tokens_zero, l.charged_usd = 0 AS usd_zero
        FROM benchmark_admission_ledger l JOIN benchmark_runs r ON r.id = l.run_id WHERE r.id = ${runId}`
    )[0]!;

  beforeAll(async () => {
    // A queue singleton created anywhere in this process lands in the database the detector reads.
    vi.stubEnv('REDIS_URL', redisUrl!);
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: 1, lazyConnect: false });
    // Ownership: the disposable database must start empty; nothing here ever flushes it.
    if ((await redis.dbsize()) !== 0) throw new Error('scratch redis database is not empty');
    pg = postgres(url!, { max: 12, onnotice: () => {} });
    ctx = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('benchmark-runner-test'))`;
          return run(tx);
        }) as Promise<T>,
    };
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    await ensureSchema(ctx);
    store = new stores.BenchmarkStore(pg);
    await store.insertPack(pack, packRef(pack));
  }, 60_000);
  afterEach(async () => {
    // No task advance: nothing in any flow below may leave a key in the queue database.
    expect(await redis.dbsize()).toBe(0);
    removeRoots();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pg) {
      await teardown({
        moduleId: 'benchmarks',
        logger: {} as never,
        openDatabase: async () => ({ ...ctx, close: async () => {} }),
      });
      await pg.end({ timeout: 5 });
    }
    redis?.disconnect();
  });

  describe('(a) slot claim race', () => {
    it('lets exactly one of 8 concurrent runSlot calls execute, sharing one journal root', async () => {
      for (let round = 0; round < 5; round += 1) {
        const e = await create();
        const w = await world();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const port = new FakePort(w.stats, async () => {
          await gate;
          return okEvidence();
        });
        let settled = 0;
        const calls = Array.from({ length: 8 }, async () =>
          runSlot(await depsFor(w.root, port), input(e.id)).finally(() => {
            // The winner is parked on the gate; the other seven return first.
            if (++settled === 7) release();
          }),
        );
        const results = await Promise.all(calls);
        expect(w.stats.executeCalls).toBe(1);
        expect(results.filter((r) => r.status === 'finalized')).toHaveLength(1);
        for (const r of results.filter((x) => x.status !== 'finalized'))
          expect(['lost_claim', 'already_finalized', 'in_flight']).toContain(r.status);
        expect(results.filter((r) => r.status === 'refused')).toHaveLength(0);
        const rows = await runRows(e.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.outcome).toBe('succeeded');
        expect(await ledgerOf(e.id)).toHaveLength(1);
      }
    });
  });

  describe('(b) the last budget between a contestant and a judge', () => {
    it.each(['contestant', 'judge'] as const)(
      'admits exactly one when the %s queues first',
      async (first) => {
        const p = runnerPolicy({
          judgeSlots: [judgeSlot('judge-1')],
          aggregate: { calls: 1, tokens: 1000, usd: 10 },
        });
        const e = await create(p);
        const w = await world();
        const port = new FakePort(w.stats);
        const contestant = async (sql: postgres.Sql) =>
          runSlot(
            await depsFor(w.root, port, { store: new stores.BenchmarkStore(sql) }),
            input(e.id),
          );
        const judging = (sql: postgres.Sql) =>
          new stores.JudgeStore(sql).reserveObservation({
            experimentId: e.id,
            slotId: 'judge-1',
            targetRunId: null,
            request: requestManifest(),
          });
        const ops: ((sql: postgres.Sql) => PromiseLike<unknown>)[] =
          first === 'contestant' ? [contestant, judging] : [judging, contestant];
        const settled = await competingAdmissions(url!, pg, e.id, ops);
        const [c, j] =
          first === 'contestant' ? [settled[0]!, settled[1]!] : [settled[1]!, settled[0]!];
        const runs = await runRows(e.id);
        const observations =
          await pg`SELECT id FROM benchmark_judge_observations WHERE experiment_id = ${e.id}`;
        expect(await ledgerOf(e.id)).toHaveLength(1);
        if (first === 'contestant') {
          expect(c.status).toBe('fulfilled');
          expect((c as PromiseFulfilledResult<RunSlotResult>).value.status).toBe('finalized');
          expect(j.status).toBe('rejected');
          expect((j as PromiseRejectedResult).reason).toMatchObject({
            code: 'admission_budget_exceeded',
          });
          expect(runs).toHaveLength(1);
          expect(observations).toHaveLength(0);
          expect(w.stats.executeCalls).toBe(1);
        } else {
          expect(j.status).toBe('fulfilled');
          expect(c.status).toBe('fulfilled');
          expect((c as PromiseFulfilledResult<RunSlotResult>).value).toMatchObject({
            status: 'refused',
            code: 'admission_budget_exceeded',
          });
          expect(runs).toHaveLength(0);
          expect(observations).toHaveLength(1);
          expect(w.stats.executeCalls).toBe(0);
        }
      },
    );
  });

  describe('(c) crash recovery at every hook point', () => {
    const cases: {
      point: RunHookPoint;
      executes: number;
      outcome: string;
      charge: 'envelope' | 'measured';
    }[] = [
      { point: 'after_reserve', executes: 1, outcome: 'succeeded', charge: 'measured' },
      { point: 'after_dispatch', executes: 0, outcome: 'unknown', charge: 'envelope' },
      { point: 'after_execute', executes: 1, outcome: 'unknown', charge: 'envelope' },
      { point: 'after_publish', executes: 1, outcome: 'succeeded', charge: 'measured' },
      { point: 'after_finalize', executes: 1, outcome: 'succeeded', charge: 'measured' },
    ];
    it.each(cases)('ends consistently after a crash at $point', async (c) => {
      const e = await create();
      const w = await world();
      const crashing = await depsFor(w.root, new FakePort(w.stats), { hooks: crashAt(c.point) });
      await expect(runSlot(crashing, input(e.id))).rejects.toBeInstanceOf(CrashError);
      // Fresh controller, same store, journal root and artifact root.
      const fresh = await depsFor(w.root, new FakePort(w.stats));
      await recoverExperiment(fresh, { experimentId: e.id });
      const after = await runSlot(fresh, input(e.id));
      const rows = await runRows(e.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe(c.outcome);
      expect(w.stats.executeCalls).toBe(c.executes);
      expect(after.status === 'finalized' || after.status === 'already_finalized').toBe(true);
      expect(await store.listUnfinalizedRuns(e.id)).toHaveLength(0);
      const ledger = await ledgerOf(e.id);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.chargedTokens).toBe(c.charge === 'envelope' ? '100' : '165');
      const same = await chargeVsResult(rows[0]!.id as string);
      if (c.charge === 'envelope') {
        expect(same.tokens_envelope).toBe(true);
        expect(same.usd_envelope).toBe(true);
      } else {
        expect(same.tokens_same).toBe(true);
        expect(same.usd_same).toBe(true);
        expect(same.usd_envelope).toBe(false);
      }
      const entry = await fresh.journal.read(rows[0]!.id as string);
      expect(entry?.phase).toBe('finalized');
    });
  });

  describe('(d) settlement rows through the controller', () => {
    const settleOne = async (port: (stats: PortStats) => FakePort, signal?: AbortSignal) => {
      const e = await create();
      const w = await world();
      const deps = await depsFor(w.root, port(w.stats));
      const r = await runSlot(deps, input(e.id, 'contestant-1', signal));
      const row = (await runRows(e.id))[0]!;
      return { e, w, r, row, ledger: await ledgerOf(e.id) };
    };

    it('charges measured tokens and billable USD of a dispatched success', async () => {
      const { r, row, ledger } = await settleOne((s) => new FakePort(s));
      const result = finalized(r);
      expect(result.outcome).toBe('succeeded');
      expect(result.admissionUsage?.tokens).toBe(165);
      expect(typeof result.admissionUsage?.usd).toBe('number');
      expect(ledger[0]!.chargedTokens).toBe('165');
      const same = await chargeVsResult(row.id as string);
      expect(same).toMatchObject({ tokens_same: true, usd_same: true });
    });
    it('charges measured tokens and the envelope USD when the cost is unknown', async () => {
      const { r, row } = await settleOne(
        (s) =>
          new FakePort(s, () =>
            okEvidence({
              provider: {
                name: 'claude-code',
                authMode: 'subscription',
                cacheTtl: '5m',
                chosen: null,
              },
            }),
          ),
      );
      const result = finalized(r);
      expect(result.admissionUsage?.tokens).toBe(165);
      expect(result.admissionUsage?.usd ?? null).toBeNull();
      const same = await chargeVsResult(row.id as string);
      expect(same.tokens_same).toBe(true);
      expect(same.usd_envelope).toBe(true);
    });
    it('keeps the envelope when the send throws', async () => {
      const { r, row, ledger } = await settleOne(
        (s) =>
          new FakePort(s, () => {
            throw new Error('transport down');
          }),
      );
      const result = finalized(r);
      expect(result.outcome).toBe('unknown');
      expect(result.admissionUsage).toBeUndefined();
      expect(ledger[0]!.chargedTokens).toBe('100');
      expect((await chargeVsResult(row.id as string)).tokens_envelope).toBe(true);
    });
    it('releases the reservation of an unsent cancellation as {0,0}', async () => {
      const e = await create();
      const w = await world();
      const crashing = await depsFor(w.root, new FakePort(w.stats), {
        hooks: crashAt('after_reserve'),
      });
      await expect(runSlot(crashing, input(e.id))).rejects.toBeInstanceOf(CrashError);
      const held = await ledgerOf(e.id);
      expect(held).toHaveLength(1);
      expect(held[0]!.chargedTokens).toBe('100');
      const abort = new AbortController();
      abort.abort();
      const fresh = await depsFor(w.root, new FakePort(w.stats));
      const result = finalized(await runSlot(fresh, input(e.id, 'contestant-1', abort.signal)));
      expect(result.outcome).toBe('cancelled');
      expect(result.admissionUsage).toEqual({ tokens: 0, usd: 0 });
      const after = await ledgerOf(e.id);
      expect(after).toHaveLength(1);
      expect(after[0]!.chargedTokens).toBe('0');
      expect(after[0]!.chargedUsd).toBe('0');
      expect(w.stats.executeCalls).toBe(0);
    });
    it('keeps the envelope when the cancellation arrives after the send', async () => {
      const abort = new AbortController();
      const { r, row } = await settleOne(
        (s) =>
          new FakePort(s, () => {
            abort.abort();
            return okEvidence({ outcome: cancelledOutcome() });
          }),
        abort.signal,
      );
      const result = finalized(r);
      expect(result.outcome).toBe('cancelled');
      expect(result.usage).toBeNull();
      expect(result.admissionUsage).toBeUndefined();
      expect((await chargeVsResult(row.id as string)).tokens_envelope).toBe(true);
    });
    it('refuses a forged stamped zero and leaves the run recoverable', async () => {
      const donor = await settleOne((s) => new FakePort(s));
      const e = await create();
      const w = await world();
      const reserved = await store.reserveRun(e.id, 'contestant-1');
      await store.markRunDispatched(reserved.id);
      const forged = { ...finalized(donor.r), admissionUsage: { tokens: 0, usd: 0 } };
      const verdict = await finalizeIdempotent(store, reserved.id, forged);
      expect(verdict).toEqual({ ok: false, code: 'finalize_refused' });
      const unchanged = (await store.getRun(reserved.id))!;
      expect(unchanged.outcome).toBeNull();
      expect(unchanged.result).toBeNull();
      const deps = await depsFor(w.root, new FakePort(w.stats));
      const report = await recoverExperiment(deps, { experimentId: e.id });
      expect(report.unknown).toEqual([reserved.id]);
      expect((await store.getRun(reserved.id))!.outcome).toBe('unknown');
      expect((await chargeVsResult(reserved.id)).tokens_envelope).toBe(true);
    });
  });

  describe('(e) duplicate finalization', () => {
    it('returns the identical row for an exact duplicate and conflict for a different one', async () => {
      const e = await create();
      const w = await world();
      const deps = await depsFor(w.root, new FakePort(w.stats));
      const first = await runSlot(deps, input(e.id));
      const result = finalized(first);
      const row = (await store.getRun(first.status === 'finalized' ? first.runId : ''))!;
      const dup = await finalizeIdempotent(store, row.id, result);
      expect(dup).toEqual({ ok: true, row });
      const other = { ...result, durationMs: (result.durationMs ?? 0) + 1 };
      expect(await finalizeIdempotent(store, row.id, other)).toEqual({
        ok: false,
        code: 'conflict',
      });
      expect(await store.getRun(row.id)).toEqual(row);
      // A redelivered slot is reported, never re-sent.
      expect(await runSlot(deps, input(e.id))).toMatchObject({ status: 'already_finalized' });
      expect(w.stats.executeCalls).toBe(1);
    });
  });

  describe('(f) secret fallback', () => {
    it('finalizes with secret_refused and keeps the secret out of every table and file', async () => {
      const secret = secretValue();
      const e = await create();
      const w = await world();
      const deps = await depsFor(
        w.root,
        new FakePort(w.stats, () => okEvidence({ answer: Buffer.from(`answer ${secret}`) })),
      );
      const r = await runSlot(deps, input(e.id));
      const result = finalized(r);
      expect(result.exclusions).toContain('secret_refused');
      expect(result.artifactRef).toBeNull();
      expect(await store.listUnfinalizedRuns(e.id)).toHaveLength(0);
      expect(await tablesContaining(secret)).toEqual([]);
      expect(filesContaining(w.root, secret)).toEqual([]);
    });
  });

  async function tablesContaining(needle: string): Promise<string[]> {
    const tables = await pg`SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS t
      FROM information_schema.tables WHERE table_type = 'BASE TABLE'
      AND table_schema NOT IN ('pg_catalog', 'information_schema') AND table_name LIKE 'benchmark\\_%'`;
    expect(tables.length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const { t } of tables) {
      const [row] = await pg.unsafe(
        `SELECT count(*)::int AS n FROM ${t as string} x WHERE x::text LIKE $1`,
        [`%${needle}%`],
      );
      if (row!.n > 0) hits.push(t as string);
    }
    return hits;
  }

  describe('(g) replay through the real store', () => {
    // The synthetic pack's key objects are not a real grading key, so the grade port is injected
    // (the S5a graders have their own tests); the real store, bundle and pack row are exercised.
    const pending = (i: ReplayGradeInput): Grade => ({
      schemaVersion: 1,
      graderVersion: i.graderVersion,
      status: 'not_run',
      score: null,
      checks: [],
      trapRecall: null,
      precision: { value: null, provisional: false },
      unmatchedClaims: [],
      coverage: { gradingStatus: 'needs_judge' },
      touchedTests: [],
    });
    it('replays twice to one grade and supersedes on a key correction with no network seam reachable', async () => {
      const revised = fixture();
      revised.manifest.key.rubric = revised.manifest.inputs.state;
      const revisedPack = { ...revised, manifest: sealManifest(revised.manifest) };
      await store.insertPack(revisedPack, packRef(revisedPack));
      const e = await create();
      const w = await world();
      const deps = await depsFor(w.root, new FakePort(w.stats));
      const run = await runSlot(deps, input(e.id));
      const runId = run.status === 'finalized' ? run.runId : '';
      finalized(run);
      const graded = vi.fn((i: ReplayGradeInput) => {
        if (i.pack.manifest.keyHash !== pack.manifest.keyHash)
          return { grade: pending(i), identity: hash('pending') };
        const grade: Grade = { ...pending(i), status: 'graded', score: 50, coverage: null };
        return { grade, identity: sha256(canonicalJson({ output: i.output })) };
      });
      const appendSpy = vi.spyOn(store, 'appendGrade');
      const byRel = new Map([
        [`packs/${sha256(canonicalJson(pack.manifest))}`, pack],
        [`packs/${sha256(canonicalJson(revisedPack.manifest))}`, revisedPack],
      ]);
      const replayDeps: ReplayDeps = {
        store,
        artifacts: deps.artifacts,
        loadPack: async (loc) => {
          const found = byRel.get(loc.rel);
          if (!found) throw new Error('absent');
          return found;
        },
        restoreBase: async () => {
          throw new Error('applyMode none never restores a base');
        },
        parseAnswer: (_f, text) => ({ text }),
        grade: graded,
        scratchParent: w.root,
        builds: { apply: null, parser: 'parser-1', grader: 'grader-1' },
      };
      const replay = (req: Parameters<typeof replayRun>[1]) =>
        withoutNetwork(() => replayRun(replayDeps, req));
      const a = await replay({ runId, graderVersion: GRADER });
      const b = await replay({ runId, graderVersion: GRADER });
      expect(a.status).toBe('appended');
      expect(b.status).toBe('unchanged');
      expect(b.gradeIdentity).toBe(a.gradeIdentity);
      expect(canonicalJson(b.grade)).toBe(canonicalJson(a.grade));
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect((await store.listGrades(runId, { limit: 10 })).items).toHaveLength(1);

      const c = await replay({
        runId,
        graderVersion: GRADER,
        keyHash: revisedPack.manifest.keyHash,
      });
      expect(c.status).toBe('appended');
      expect(c.grade.status).toBe('not_run');
      expect(c.grade.coverage).toEqual({ gradingStatus: 'needs_judge' });
      expect(appendSpy).toHaveBeenCalledTimes(2);
      const rows = await pg`SELECT key_hash, status, superseded_replay_identity, superseded_key_hash
        FROM benchmark_grades WHERE run_id = ${runId} ORDER BY created_at`;
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        key_hash: revisedPack.manifest.keyHash,
        status: 'not_run',
        superseded_replay_identity: a.gradeIdentity,
        superseded_key_hash: pack.manifest.keyHash,
      });
      gradeInputSchema.parse(appendSpy.mock.calls[0]![0]);
      appendSpy.mockRestore();
    });
  });

  describe('(h) no task advance', () => {
    it('leaves the queue database empty after a full flow (checked after every test too)', async () => {
      const e = await create(runnerPolicy({ slots: 2 }));
      const w = await world();
      const deps = await depsFor(w.root, new FakePort(w.stats));
      finalized(await runSlot(deps, input(e.id, 'contestant-1')));
      finalized(await runSlot(deps, input(e.id, 'contestant-2')));
      expect(await redis.dbsize()).toBe(0);
    });
  });

  describe('negative controls: each detector can fail', () => {
    it('the redis detector sees a BullMQ job', async () => {
      const name = `s3e-detector-${randomUUID()}`;
      const connection = new Redis(redisUrl!, { maxRetriesPerRequest: null });
      const queue = new Queue(name, { connection });
      try {
        await queue.add('probe', {});
        expect(await redis.dbsize()).toBeGreaterThan(0);
      } finally {
        const keys = await redis.keys(`bull:${name}:*`);
        if (keys.length) await redis.del(...keys);
        await queue.close();
        connection.disconnect();
        for (const k of await redis.keys(`bull:${name}:*`)) await redis.del(k);
      }
      expect(await redis.dbsize()).toBe(0);
    });
    it('the network guard fails a replay whose deps reach for fetch', async () => {
      const e = await create();
      const w = await world();
      const deps = await depsFor(w.root, new FakePort(w.stats));
      const run = await runSlot(deps, input(e.id));
      const runId = run.status === 'finalized' ? run.runId : '';
      const reaching: ReplayDeps = {
        store,
        artifacts: deps.artifacts,
        loadPack: async () => pack,
        restoreBase: async () => {
          throw new Error('applyMode none never restores a base');
        },
        parseAnswer: (_f, text) => ({ text }),
        grade: () => {
          void fetch('http://127.0.0.1:9/');
          throw new Error('unreachable under the guard');
        },
        scratchParent: w.root,
        builds: { apply: null, parser: 'parser-1', grader: 'grader-1' },
      };
      await expect(
        withoutNetwork(() => replayRun(reaching, { runId, graderVersion: GRADER })),
      ).rejects.toThrow('network access during a replay');
    });
    it('the race detector sees two executions from an unguarded dispatch claim', async () => {
      const e = await create();
      const w = await world();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let arrived = 0;
      const port = new FakePort(w.stats, async () => {
        if (++arrived === 2) release();
        await gate;
        return okEvidence();
      });
      // Both contenders hold at after_reserve (each has its run, neither has claimed) until both
      // arrived, so neither can return early through an already stamped run.
      let reserved = 0;
      let open!: () => void;
      const barrier = new Promise<void>((r) => (open = r));
      const hooks = {
        at: async (p: string) => {
          if (p !== 'after_reserve') return;
          if (++reserved === 2) open();
          await barrier;
        },
      };
      const unguarded = {
        getExperiment: store.getExperiment.bind(store),
        getPack: store.getPack.bind(store),
        reserveRun: store.reserveRun.bind(store),
        // Every caller wins the claim: no compare-and-swap.
        markRunDispatched: async (id: string) =>
          (await store.markRunDispatched(id).catch(() => store.getRun(id)))!,
        getRunBySlot: store.getRunBySlot.bind(store),
        getRun: store.getRun.bind(store),
        listUnfinalizedRuns: store.listUnfinalizedRuns.bind(store),
        finalizeRun: store.finalizeRun.bind(store),
        finishExperiment: store.finishExperiment.bind(store),
      };
      const settled = await Promise.all(
        [0, 1].map(async () =>
          // Own journal root each: two writers on one run are the very breach being simulated.
          runSlot(await depsFor(tempRoot(), port, { store: unguarded, hooks }), input(e.id)),
        ),
      );
      expect(settled).toHaveLength(2);
      expect(w.stats.executeCalls).toBe(2);
    });
    it('the secret scanner finds a planted value in a table and in a file', async () => {
      const secret = secretValue();
      await pg`CREATE TABLE benchmark_zz_detector (v text)`;
      try {
        await pg`INSERT INTO benchmark_zz_detector VALUES (${secret})`;
        expect(await tablesContaining(secret)).toEqual(['public.benchmark_zz_detector']);
      } finally {
        await pg`DROP TABLE benchmark_zz_detector`;
      }
      const root = tempRoot();
      const store2 = await ArtifactStore.open(root);
      const marker = randomUUID();
      await store2.putBlob(Buffer.from(`plain ${marker}`));
      expect(filesContaining(root, marker)).toHaveLength(1);
    });
    it('the ledger comparison tells a measured charge from an envelope charge', async () => {
      const e = await create();
      const w = await world();
      const deps = await depsFor(w.root, new FakePort(w.stats, () => okEvidence()));
      const r = await runSlot(deps, input(e.id));
      const same = await chargeVsResult(r.status === 'finalized' ? r.runId : '');
      expect(same.tokens_envelope).toBe(false);
      expect(same.tokens_same).toBe(true);
    });
    it('the hook recorder stays empty when the controller refuses before reserving', async () => {
      const e = await create();
      const w = await world();
      const rec = recordHooks();
      const deps = await depsFor(w.root, new FakePort(w.stats), { hooks: rec.hooks });
      const r = await runSlot(deps, { ...input(e.id), approvedPlanHash: hash('other-plan') });
      expect(r).toMatchObject({ status: 'refused', code: 'plan_not_approved' });
      expect(rec.reached).toEqual([]);
      const ok = recordHooks();
      await runSlot({ ...deps, hooks: ok.hooks }, input(e.id));
      expect(ok.reached).toEqual([
        'after_reserve',
        'after_dispatch',
        'after_execute',
        'after_publish',
        'after_finalize',
      ]);
    });
  });
});
