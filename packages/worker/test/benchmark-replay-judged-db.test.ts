import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http, { get as httpGet, request as httpRequest } from 'node:http';
import https, { get as httpsGet, request as httpsRequest } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ensureSchema from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { FAMILY_MAP, type JudgedEvidence } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStore,
  JudgeStore,
  type JudgeObservationRow,
} from '@haive/module-benchmarks/store';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import {
  CANDIDATE_SEED_RECIPE,
  judgingPolicySchema,
  loadJudgingPolicy,
  publishJudgingPolicy,
} from '../src/benchmark/judging-policy.js';
import { replayStoredRun, type StoredReplayDeps } from '../src/benchmark/replay-routing.js';
import { readReplayHead } from '../src/benchmark/replay-head.js';
import { replayRun } from '../src/benchmark/replay.js';
import { publishRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import { contestantResult, storePolicy } from './support/benchmark-judge-fixture.js';
import { UNIT } from './support/benchmark-judge-calibration-fixture.js';
import {
  ANSWER,
  IDEAL,
  SERVED,
  SMALL,
  authoredPack,
  buildKit,
} from './support/benchmark-judged-replay-fixture.js';

const forbiddenImports = vi.hoisted(() => ({ count: 0 }));
const network = vi.hoisted(() => {
  const refuse = () => {
    throw new Error('external access forbidden');
  };
  return {
    httpRequest: vi.fn(refuse),
    httpGet: vi.fn(refuse),
    httpsRequest: vi.fn(refuse),
    httpsGet: vi.fn(refuse),
  };
});
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http') & { default: typeof http }>();
  return {
    ...actual,
    request: network.httpRequest,
    get: network.httpGet,
    default: { ...actual.default, request: network.httpRequest, get: network.httpGet },
  };
});
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https') & { default: typeof https }>();
  return {
    ...actual,
    request: network.httpsRequest,
    get: network.httpsGet,
    default: { ...actual.default, request: network.httpsRequest, get: network.httpsGet },
  };
});
vi.mock('bullmq', () => {
  forbiddenImports.count++;
  throw new Error('queue import forbidden');
});
vi.mock('ioredis', () => {
  // Shared's pure barrels re-export the factory; never load the actual Redis client.
  class Redis {
    constructor() {
      forbiddenImports.count++;
      throw new Error('Redis client forbidden');
    }
  }
  return { Redis, default: Redis };
});
vi.mock('../src/redis.js', () => {
  forbiddenImports.count++;
  throw new Error('Redis singleton import forbidden');
});
vi.mock('../src/queues/cli-exec/exec-core.js', () => {
  forbiddenImports.count++;
  throw new Error('executor import forbidden');
});
vi.mock('../src/benchmark/credential-broker.js', () => {
  forbiddenImports.count++;
  throw new Error('credential import forbidden');
});
vi.mock('../src/secrets/provider-secrets.js', () => {
  forbiddenImports.count++;
  throw new Error('provider import forbidden');
});
vi.mock('../src/benchmark/judge-exec.js', () => {
  forbiddenImports.count++;
  throw new Error('judge executor import forbidden');
});
vi.mock('../src/benchmark/judge-admission.js', () => {
  forbiddenImports.count++;
  throw new Error('judge admission import forbidden');
});

const url = process.env.BENCHMARK_REPLAY_JUDGED_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_replay_judged_test')
  throw new Error('scratch database required: benchmark_replay_judged_test');

describe.skipIf(!url)('judged replay against real Postgres', () => {
  let pg: postgres.Sql;
  let ctx: ModuleSchemaContext;
  let store: BenchmarkStore;
  let judges: JudgeStore;
  let packs: ReturnType<typeof authoredPack>[];
  let kit: ReturnType<typeof buildKit>;
  const roots: string[] = [];
  const artifactStores: ArtifactStore[] = [];
  const policy = judgingPolicySchema.parse({
    schemaVersion: 1,
    familyMap: FAMILY_MAP,
    judgeOptions: SMALL,
    corpus: {},
    context: { recipe: 'calibration-neutral-v1' },
  });
  const packRef = (key: string) => `artifact:pack:sha256:${key}`;

  beforeAll(async () => {
    pg = postgres(url!, {
      max: 4,
      connect_timeout: 5,
      connection: { statement_timeout: 5000, lock_timeout: 5000 },
      onnotice: () => {},
    });
    ctx = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('benchmark-replay-judged-test'))`;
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
    judges = new JudgeStore(pg);
    packs = [authoredPack(), authoredPack({ weights: { 'crit-a': 30 } })];
    kit = buildKit(packs[0]!);
    for (const pack of packs) await store.insertPack(pack, packRef(pack.manifest.keyHash));
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
    expect(forbiddenImports.count).toBe(0);
    for (const stub of Object.values(network)) expect(stub).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    try {
      if (ctx)
        await teardown({
          moduleId: 'benchmarks',
          logger: {} as never,
          openDatabase: async () => ({ ...ctx, close: async () => {} }),
        });
    } finally {
      const cleanup = await Promise.allSettled([
        pg?.end({ timeout: 5 }),
        ...artifactStores.map((artifacts) => artifacts.close()),
        ...roots.map((root) => rm(root, { recursive: true, force: true })),
      ]);
      const failed = cleanup.filter((result) => result.status === 'rejected');
      if (failed.length) throw new AggregateError(failed.map((result) => result.reason));
    }
  });

  async function world(options: { missingPolicy?: boolean; maxContextChars?: number } = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'benchmark-replay-judged-db-'));
    roots.push(root);
    const artifacts = await ArtifactStore.open(root);
    artifactStores.push(artifacts);
    const storedPolicy = judgingPolicySchema.parse({
      ...policy,
      judgeOptions: {
        ...policy.judgeOptions,
        ...(options.maxContextChars === undefined
          ? {}
          : { maxContextChars: options.maxContextChars }),
      },
    });
    const policyHash = options.missingPolicy
      ? sha256(randomUUID())
      : await publishJudgingPolicy(artifacts, storedPolicy);
    // Slot ids are declared before Postgres assigns the run id.
    const plannedPair = kit.candidates(randomUUID(), IDEAL);
    const planned = [...kit.calibration.values(), ...plannedPair];
    const slots = planned.map((row) => ({
      id: row.slotId,
      kind: row.kind,
      unitId: row.unitId,
      targetSlotId: row.kind === 'candidate' ? 'contestant-1' : null,
      controlId: row.controlId,
      repeatIndex: row.repeatIndex,
      order: row.factOrder,
      judgePolicyHash: policyHash,
      calibrationIdentity: row.calibrationIdentity,
      envelope: { tokens: 100, usd: 1 },
    }));
    const baseline = storePolicy();
    const caps = { calls: slots.length + 1, tokens: 10000, usd: 100 };
    const experiment = await store.createExperiment({
      packId: packs[0]!.manifest.packId,
      inputHash: packs[0]!.manifest.inputHash,
      keyHash: packs[0]!.manifest.keyHash,
      cohort: {
        judge: {
          policyHash,
          familyMapHash: policy.familyMap.sha256,
          bindingHash: sha256(
            canonicalJson({ context: kit.unit.context, seedRecipe: CANDIDATE_SEED_RECIPE }),
          ),
        },
      },
      policy: {
        ...baseline,
        cells: [
          {
            ...baseline.cells[0]!,
            snapshot: {
              ...baseline.cells[0]!.snapshot,
              unitId: UNIT,
              providerSnapshot: { cli: 'claude' },
            },
          },
        ],
        admission: { ...baseline.admission, aggregate: caps, judge: caps, judgeSlots: slots },
      },
    });
    const run = await store.reserveRun(experiment.id, 'contestant-1');
    const bundle = await publishRunBundle(artifacts, {
      runId: run.id,
      members: [
        {
          name: RUN_MEMBER.answer,
          bytes: Buffer.from(JSON.stringify(ANSWER)),
          mediaType: 'text/plain',
          complete: true,
        },
      ],
    });
    await store.markRunDispatched(run.id);
    await store.finalizeRun(run.id, {
      ...contestantResult,
      servedModel: SERVED,
      outcome: 'succeeded',
      endedAt: new Date().toISOString(),
      artifactRef: bundle,
    });
    const deps: StoredReplayDeps = {
      store,
      judges,
      artifacts,
      scratchParent: root,
      builds: { apply: null, parser: 'synthetic-parser-v1', grader: 'synthetic-grader-v1' },
      parseAnswer: (_fixture, answer) => JSON.parse(answer),
      loadPack: async (location) =>
        packs.find((pack) => location.rel.endsWith(pack.manifest.keyHash))!,
      restoreBase: async () => {
        throw new Error('answer-only fixture must not restore a tree');
      },
    };
    const req = { runId: run.id, graderVersion: GRADER_VERSION };
    const pending = await replayRun(deps, req);
    expect(pending.status).toBe('appended');
    expect(pending.grade).toMatchObject({
      status: 'not_run',
      score: null,
      coverage: { gradingStatus: 'needs_judge' },
    });
    const pair = kit.candidates(run.id, IDEAL);
    for (const [index, row] of pair.entries()) row.slotId = plannedPair[index]!.slotId;
    async function reserve(row: JudgeObservationRow, targetRunId = row.targetRunId) {
      return judges.reserveObservation({
        experimentId: experiment.id,
        slotId: row.slotId,
        targetRunId,
        request: row.request,
      });
    }
    async function persist(row: JudgeObservationRow, state: 'completed' | 'unsent' | 'failed') {
      const reserved = await reserve(row);
      if (state === 'unsent') return reserved;
      await judges.markObservationDispatched(reserved.id);
      return judges.finalizeObservation(reserved.id, {
        ...row.result!,
        outcome: state,
        startedAt: null,
        endedAt: new Date().toISOString(),
        durationMs: null,
        ...(state === 'failed' ? { votes: null, identity: null, rawResponse: null } : {}),
      });
    }
    async function evidence(
      companion: 'completed' | 'unsent' | 'failed' = 'completed',
      companionIndex: 0 | 1 = 1,
      votes = IDEAL,
    ) {
      for (const row of kit.calibration.values()) await persist(row, 'completed');
      const voted = kit.candidates(run.id, votes);
      for (const [index, row] of pair.entries()) row.result = voted[index]!.result;
      return [
        await persist(pair[0], companionIndex === 0 ? companion : 'completed'),
        await persist(pair[1], companionIndex === 1 ? companion : 'completed'),
      ];
    }
    const replay = (keyHash?: string) =>
      replayStoredRun(deps, { ...req, ...(keyHash ? { keyHash } : {}) });
    const grades = () => store.listGrades(run.id, { limit: 100 });
    return {
      artifacts,
      deps,
      req,
      run,
      pending,
      pair,
      evidence,
      replay,
      grades,
      reserve,
      policyHash,
    };
  }

  it('chains pending K1, combined K1 and corrected K2, keeping the head unless K1 is explicit', async () => {
    const w = await world();
    const observations = await w.evidence('completed', 1, {
      ...IDEAL,
      'crit-a': 'not_established',
    });
    const k1 = await w.replay();
    const k2 = await w.replay(packs[1]!.manifest.keyHash);
    expect(k1).toMatchObject({ status: 'appended', judged: { state: 'combined' } });
    expect(k2).toMatchObject({ status: 'appended', judged: { state: 'combined' } });
    expect(k1.grade.score).toBeCloseTo(200 / 3);
    expect(k2.grade.score).toBe(40);
    expect(k2.grade.score).not.toBe(k1.grade.score);
    const storedK1 = await store.getGrade(w.run.id, GRADER_VERSION, k1.keyHash, k1.gradeIdentity);
    const storedK2 = await store.getGrade(w.run.id, GRADER_VERSION, k2.keyHash, k2.gradeIdentity);
    expect(storedK1).toMatchObject({
      supersededKeyHash: w.pending.keyHash,
      supersededReplayIdentity: w.pending.gradeIdentity,
    });
    expect(storedK2).toMatchObject({
      supersededKeyHash: k1.keyHash,
      supersededReplayIdentity: k1.gradeIdentity,
    });
    expect(storedK1!.breakdown.score).toBeCloseTo(200 / 3);
    expect(storedK2!.breakdown.score).toBe(40);
    const evidenceK1 = storedK1!.breakdown.coverage!.judged as unknown as JudgedEvidence;
    const evidenceK2 = storedK2!.breakdown.coverage!.judged as unknown as JudgedEvidence;
    expect(evidenceK1.observationIds).toEqual(observations.map((row) => row.id));
    expect(evidenceK2.observationIds).toEqual(evidenceK1.observationIds);
    expect(evidenceK2.verdictSetSha256).toBe(evidenceK1.verdictSetSha256);
    expect(await w.replay()).toMatchObject({
      status: 'unchanged',
      keyHash: packs[1]!.manifest.keyHash,
      headIdentity: k2.gradeIdentity,
    });
    expect(await w.replay(packs[0]!.manifest.keyHash)).toMatchObject({
      status: 'historical',
      keyHash: packs[0]!.manifest.keyHash,
      gradeIdentity: k1.gradeIdentity,
      headIdentity: k2.gradeIdentity,
    });
    expect((await w.grades()).items).toHaveLength(3);
  });

  it('returns unchanged for the completed same-key identity without appending', async () => {
    const w = await world();
    await w.evidence();
    const first = await w.replay();
    const before = (await w.grades()).items;
    expect(await w.replay()).toMatchObject({
      status: 'unchanged',
      gradeIdentity: first.gradeIdentity,
      headIdentity: first.gradeIdentity,
    });
    expect((await w.grades()).items).toEqual(before);
    expect(before).toHaveLength(2);
  });

  it('serializes competing replay appends at the real store head guard', async () => {
    const w = await world();
    await w.evidence();
    const append = store.appendGrade.bind(store);
    const gate = Promise.withResolvers<void>();
    let arrivals = 0;
    const timer = setTimeout(() => gate.reject(new Error('append barrier timeout')), 5000);
    const spy = vi.spyOn(store, 'appendGrade').mockImplementation(async (grade, guard) => {
      if (++arrivals === 2) gate.resolve();
      await gate.promise;
      return append(grade, guard);
    });
    let results: PromiseSettledResult<Awaited<ReturnType<typeof replayStoredRun>>>[];
    try {
      results = await Promise.allSettled(
        ['parser-a', 'parser-b'].map((parser) =>
          replayStoredRun({ ...w.deps, builds: { ...w.deps.builds, parser } }, w.req),
        ),
      );
    } finally {
      clearTimeout(timer);
      spy.mockRestore();
    }
    expect(arrivals).toBe(2);
    const [counts] = await pg`SELECT count(*)::int AS grades,
      count(*) FILTER (WHERE NOT EXISTS (
        SELECT 1 FROM benchmark_grades s WHERE s.run_id = g.run_id
        AND s.superseded_grader_version = g.grader_version
        AND s.superseded_key_hash = g.key_hash
        AND s.superseded_replay_identity = g.replay_identity
      ))::int AS heads FROM benchmark_grades g WHERE g.run_id = ${w.run.id}`;
    expect(counts).toEqual({ grades: 2, heads: 1 });
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'fulfilled')).toMatchObject({
      value: { status: 'appended', judged: { state: 'combined' } },
    });
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'grade_head_changed' },
    });
    expect((await readReplayHead(store, w.run.id, GRADER_VERSION)).head).not.toBeNull();
  });

  it.each([
    ['unsent', 0, 'observation_missing'],
    ['unsent', 1, 'observation_missing'],
    ['failed', 0, 'observations_invalid'],
    ['failed', 1, 'observations_invalid'],
  ] as const)(
    'refuses partial evidence with a %s companion at repeat %i without a plain append',
    async (state, index, code) => {
      const w = await world();
      await w.evidence(state, index);
      const before = (await w.grades()).items;
      const plain = vi.fn(() => {
        throw new Error('plain fallback forbidden');
      });
      await expect(replayStoredRun({ ...w.deps, grade: plain }, w.req)).rejects.toMatchObject({
        code,
      });
      expect(plain).not.toHaveBeenCalled();
      expect((await w.grades()).items).toEqual(before);
      expect(before).toHaveLength(1);
    },
  );

  it('round-trips the nondefault judging policy through its artifact blob and stored cohort', async () => {
    const w = await world();
    const experiment = await store.getExperiment(w.run.experimentId);
    expect(experiment!.cohort.judge).toMatchObject({ policyHash: w.policyHash });
    expect(await loadJudgingPolicy(w.artifacts, w.policyHash)).toEqual(policy);
    const read = vi.spyOn(w.artifacts, 'getBlob');
    await w.evidence();
    expect(await w.replay()).toMatchObject({ judged: { state: 'combined' } });
    expect(read).toHaveBeenCalledWith(`artifact:blob:sha256:${w.policyHash}`);
  });

  it('enforces the stored policy context limit when replaying the corpus', async () => {
    const w = await world({ maxContextChars: kit.unit.context.length - 1 });
    await w.evidence();
    const before = (await w.grades()).items;
    await expect(w.replay()).rejects.toMatchObject({ code: 'corpus_invalid' });
    expect((await w.grades()).items).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('refuses a missing policy blob without appending', async () => {
    const w = await world({ missingPolicy: true });
    await w.evidence();
    const before = (await w.grades()).items;
    await expect(w.replay()).rejects.toMatchObject({ code: 'judging_policy_missing' });
    expect((await w.grades()).items).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('round-trips JSONB evidence and binds observation ids to the correct run and experiment', async () => {
    const w = await world();
    const other = await world();
    await expect(w.reserve(w.pair[0], other.run.id)).rejects.toMatchObject({
      code: 'judge_binding_mismatch',
    });
    await expect(w.reserve(w.pair[0], randomUUID())).rejects.toMatchObject({
      code: 'judge_binding_mismatch',
    });
    const observations = await w.evidence();
    const result = await w.replay();
    const grade = await store.getGrade(
      w.run.id,
      GRADER_VERSION,
      result.keyHash,
      result.gradeIdentity,
    );
    expect(grade!.breakdown).toEqual(result.grade);
    const evidence = grade!.breakdown.coverage!.judged as unknown as JudgedEvidence;
    expect(evidence.observationIds).toEqual(observations.map((row) => row.id));
    expect(evidence.calibration.pass).toBe(true);
    for (const row of observations) {
      expect(await judges.getObservation(row.id)).toEqual(row);
      expect(row).toMatchObject({
        targetRunId: w.run.id,
        experimentId: w.run.experimentId,
        packId: w.run.packId,
        inputHash: w.run.inputHash,
        keyHash: w.run.keyHash,
        cohortHash: w.run.cohortHash,
      });
    }
    const types = await pg`SELECT jsonb_typeof(o.request) AS request,
      jsonb_typeof(o.result) AS result, jsonb_typeof(g.breakdown) AS grade
      FROM benchmark_judge_observations o JOIN benchmark_runs r ON r.id = o.target_run_id
      JOIN benchmark_grades g ON g.run_id = r.id AND g.replay_identity = ${result.gradeIdentity}
      WHERE o.id IN ${pg(observations.map((row) => row.id))}
      AND o.experiment_id = r.experiment_id`;
    expect([...types]).toEqual([
      { request: 'object', result: 'object', grade: 'object' },
      { request: 'object', result: 'object', grade: 'object' },
    ]);
  });

  it('replays with provider, model, queue, Redis and credential entry points forbidden', async () => {
    const w = await world();
    await w.evidence();
    const refuse = () => {
      throw new Error('external access forbidden');
    };
    const spies = [
      vi.spyOn(globalThis, 'fetch').mockImplementation(refuse),
      ...Object.values(network),
    ];
    expect(await w.replay()).toMatchObject({ status: 'appended', judged: { state: 'combined' } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(forbiddenImports.count).toBe(0);
  });

  it('controls: HTTP stubs refuse both named and default exports', () => {
    expect(httpRequest).toBe(http.request);
    expect(httpGet).toBe(http.get);
    expect(httpsRequest).toBe(https.request);
    expect(httpsGet).toBe(https.get);
    for (const call of [httpRequest, httpGet, httpsRequest, httpsGet])
      expect(() => call('http://127.0.0.1')).toThrow('external access forbidden');
    for (const stub of Object.values(network)) {
      expect(stub).toHaveBeenCalledOnce();
      stub.mockClear();
    }
  });
});
