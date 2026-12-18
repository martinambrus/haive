import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '@haive/module-benchmarks/ensure-schema';
import teardown from '@haive/module-benchmarks/teardown';
import * as stores from '@haive/module-benchmarks/store';
import type { JudgeItem } from '@haive/module-benchmarks/graders';
import { buildJudgePrompt, type JudgeResult } from '@haive/module-benchmarks/judge';
import { canonicalJson, sealManifest } from '@haive/module-benchmarks/pack-codec';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { fixture, hash } from './support/benchmark-fixture.js';
import { storePolicy, judgeSlot, contestantResult } from './support/benchmark-judge-fixture.js';
import {
  CONTESTANT,
  cleanOutcome,
  execEvidence,
  familyMap,
  invocationEvidence,
  isolationFacts,
  judgeProfile,
  replyFor,
  responseOf,
  row as priceRow,
  settlementInput,
  usage as tokenUsage,
} from './support/benchmark-judge-evidence-fixture.js';
import { buildJudgeManifest } from '../src/benchmark/judge-manifest.js';
import {
  settleJudge,
  settleJudgeLost,
  settleJudgeUnsent,
} from '../src/benchmark/judge-evidence.js';
import type { JudgeExecEvidence, JudgeSettlementInput } from '../src/benchmark/judge-exec.js';
import type { SettledOutcome } from '../src/benchmark/settlement.js';

const url = process.env.BENCHMARK_JUDGE_EXEC_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_judge_exec_test')
  throw new Error('scratch database required: benchmark_judge_exec_test');

const RUBRIC = 'rubric-1';
const STAMP = '2026-01-01T00:00:00.000Z';
const END = '2026-01-01T00:01:00.000Z';

function item(id: string, fact: string, excerpt: string, identifier: string): JudgeItem {
  const bytes = Buffer.byteLength(excerpt);
  const sourceSha256 = hash(`source of ${id}`);
  return {
    criterionId: id,
    fact,
    penalty: false,
    grounding: { paths: [], identifiers: [identifier] },
    excerpt,
    truncated: false,
    originalChars: excerpt.length,
    sourceSha256,
    fields: [
      {
        field: '$.excerpt',
        sourceSha256,
        originalChars: excerpt.length,
        originalBytes: bytes,
        sourceStartByte: 0,
        sourceEndByte: bytes,
        excerptStartByte: 0,
        excerptEndByte: bytes,
      },
    ],
  };
}
const ITEMS: JudgeItem[] = [
  item('crit-a', 'The summary names the tokenizer step', 'The tokenizer step splits input.', 'a1'),
  item('crit-b', 'The summary mentions a retry limit', 'Retries stop after three attempts.', 'b1'),
];
const built = buildJudgePrompt(
  {
    context: 'Neutral task context.',
    items: ITEMS,
    seed: 'seed-for-exec-db',
    identityEvidence: {
      contestant: { servedModel: CONTESTANT, family: 'anthropic' },
      packAuthorFamily: 'openai',
      runLabels: [],
    },
  },
  {},
  familyMap,
);
const reply = replyFor(built);
const profile = judgeProfile();
const manifestOf = () =>
  buildJudgeManifest({
    built,
    items: ITEMS,
    profile,
    map: familyMap,
    rubricVersion: RUBRIC,
    artifactRef: 'artifact:judge-request',
  });

/** One settlement input whose prompt, reply, response and isolation agree with `built`. */
function input(
  o: {
    raw?: string;
    outcome?: Partial<SettledOutcome>;
    evidence?: Partial<JudgeExecEvidence> | null;
    over?: Partial<JudgeSettlementInput>;
  } = {},
): JudgeSettlementInput {
  const raw = o.raw ?? reply;
  return settlementInput({
    dispatchedAt: STAMP,
    endedAt: END,
    built: { promptSha256: built.promptSha256, permutation: built.permutation },
    response: responseOf(raw),
    evidence:
      o.evidence === null
        ? null
        : execEvidence({
            outcome: cleanOutcome({ rawOutput: raw, ...o.outcome }),
            isolation: isolationFacts({ delivered: { promptSha256: built.promptSha256 } }),
            ...o.evidence,
          }),
    ...o.over,
  });
}
const terminated = (cause: 'deadline' | 'cancel') =>
  invocationEvidence({ termination: { cause, phase: 'after-create' } });
const zeroRateRow = {
  ...priceRow,
  rates: { ...priceRow.rates, inputRate: 0, outputRate: 0, cacheReadRate: 0, cacheWriteRate: 0 },
};

interface Shape {
  name: string;
  /** Null: the observation is never stamped. */
  settle: (() => JudgeResult) | null;
  outcome: JudgeResult['outcome'];
  usage: { tokens: number | null; usd: number | null };
  /** The exact ledger decimal strings; the envelope is 100 tokens and 1 usd. */
  charged: { tokens: string; usd: string };
  retained?: boolean;
}
const RESERVED = { tokens: '100', usd: '1' };
// The fixture's rates apply per token: 100*3 + 50*15 + 10*0.3 + 5*3.75 = 1071.75 (> the 1 usd envelope)
const MEASURED = { tokens: 165, usd: 1071.75 };
const SHAPES: Shape[] = [
  {
    name: 'completed',
    settle: () => settleJudge(input()),
    outcome: 'completed',
    usage: MEASURED,
    charged: { tokens: '165', usd: '1071.75' },
  },
  {
    name: 'failed with violations keeps response and usage',
    settle: () => settleJudge(input({ raw: 'not a verdict list' })),
    outcome: 'failed',
    usage: MEASURED,
    charged: { tokens: '165', usd: '1071.75' },
  },
  {
    name: 'timed_out',
    settle: () => settleJudge(input({ outcome: { evidence: terminated('deadline') } })),
    outcome: 'timed_out',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
  {
    name: 'cancelled after send keeps usage',
    settle: () => settleJudge(input({ outcome: { evidence: terminated('cancel') } })),
    outcome: 'cancelled',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
  {
    name: 'unknown from a thrown execute',
    settle: () => settleJudge(input({ evidence: null })),
    outcome: 'unknown',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
  {
    name: 'unknown from settleJudgeLost',
    settle: () => settleJudgeLost({ dispatchedAt: STAMP, endedAt: END }),
    outcome: 'unknown',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
  {
    name: 'cancelled unsent {0,0}',
    settle: null,
    outcome: 'cancelled',
    usage: { tokens: 0, usd: 0 },
    charged: { tokens: '0', usd: '0' },
  },
  {
    name: 'subscription: tokens measured, usd null',
    settle: () =>
      settleJudge(
        input({
          evidence: {
            provider: {
              name: 'claude-code',
              authMode: 'subscription',
              cacheTtl: '5m',
              chosen: priceRow,
            },
          },
        }),
      ),
    outcome: 'completed',
    usage: { tokens: 165, usd: null },
    charged: { tokens: '165', usd: '1' },
  },
  {
    name: 'sent with null usage',
    settle: () => settleJudge(input({ outcome: { tokenUsage: null } })),
    outcome: 'failed',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
  {
    name: 'secret-refused',
    settle: () => settleJudge(input({ over: { secretRefused: true } })),
    outcome: 'failed',
    usage: { tokens: null, usd: null },
    charged: RESERVED,
  },
];
/** Zero-valued measurements the settle layer must turn into null, never into a sent zero. */
const ZERO_SHAPES: { name: string; settle: () => JudgeResult }[] = [
  {
    name: 'zero token counts',
    settle: () =>
      settleJudge(
        input({
          outcome: {
            tokenUsage: tokenUsage({
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            }),
          },
        }),
      ),
  },
  {
    name: 'zero-rate price row',
    settle: () =>
      settleJudge(
        input({
          evidence: {
            provider: {
              name: 'claude-code',
              authMode: 'api_key',
              cacheTtl: '5m',
              chosen: zeroRateRow,
            },
          },
        }),
      ),
  },
  {
    name: 'zero timed_out',
    settle: () =>
      settleJudge(
        input({
          outcome: {
            evidence: terminated('deadline'),
            tokenUsage: tokenUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
          },
        }),
      ),
  },
  { name: 'refused output', settle: () => settleJudge(input({ over: { outputRefused: true } })) },
];

describe.skipIf(!url)('judge executor over real SQL', () => {
  let pg: postgres.Sql;
  let ctx: ModuleSchemaContext;
  let store: stores.BenchmarkStore;
  let judge: stores.JudgeStore;
  const f = fixture();
  const pack = { ...f, manifest: sealManifest(f.manifest) };
  const create = async (p = storePolicy()) =>
    store.createExperiment({
      packId: pack.manifest.packId,
      inputHash: pack.manifest.inputHash,
      keyHash: pack.manifest.keyHash,
      cohort: { test: randomUUID() },
      policy: p,
    });
  const reserve = (experimentId: string, slotId = 'judge-1', request: unknown = manifestOf()) =>
    judge.reserveObservation({ experimentId, slotId, targetRunId: null, request });
  /** Reserve, stamp (unless unsent) and finalize one observation. */
  async function settled(result: JudgeResult, stamp = true) {
    const e = await create();
    const o = await reserve(e.id);
    if (stamp) await judge.markObservationDispatched(o.id);
    return { e, o, final: await judge.finalizeObservation(o.id, result) };
  }
  const rawClone = (sourceId: string, changes: Record<string, unknown>) =>
    pg`INSERT INTO benchmark_judge_observations
      SELECT (jsonb_populate_record(NULL::benchmark_judge_observations, to_jsonb(o) || ${pg.json({
        id: randomUUID(),
        outcome: null,
        result: null,
        dispatched_at: null,
        ended_at: null,
        ...changes,
      } as never)})).* FROM benchmark_judge_observations o WHERE id = ${sourceId} RETURNING id`;

  beforeAll(async () => {
    pg = postgres(url!, { max: 4, onnotice: () => {} });
    ctx = {
      moduleId: 'benchmarks',
      sql: pg,
      withSchemaLock: <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        pg.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('benchmark-judge-exec-test'))`;
          return run(tx);
        }) as Promise<T>,
    };
    await teardown({
      moduleId: 'benchmarks',
      logger: {} as never,
      openDatabase: async () => ({ ...ctx, close: async () => {} }),
    });
    await applyMigrations(ctx, await loadMigrations());
    store = new stores.BenchmarkStore(pg);
    judge = new stores.JudgeStore(pg);
    await store.insertPack(pack, 'artifact:synthetic-pack');
  });
  afterAll(async () => {
    if (pg) await pg.end({ timeout: 5 });
  });

  describe('A1/A2 every settlement shape is accepted, round-trips and charges the ledger', () => {
    it.each(SHAPES)('$name', async (shape) => {
      const result = shape.settle ? shape.settle() : settleJudgeUnsent({ endedAt: END });
      expect(result.outcome).toBe(shape.outcome);
      expect(result.admissionUsage).toEqual(shape.usage);
      const { e, o, final } = await settled(result, shape.settle !== null);
      const stored = (await judge.getObservation(o.id))!;
      expect(canonicalJson(stored.result)).toBe(canonicalJson(result));
      expect(canonicalJson(final.result)).toBe(canonicalJson(result));
      expect(stored.outcome).toBe(shape.outcome);
      expect(stored.dispatchedAt === null).toBe(shape.settle === null);
      expect((await judge.getAdmissionLedger(e.id))[0]).toMatchObject({
        outcome: shape.outcome,
        reservedTokens: RESERVED.tokens,
        reservedUsd: RESERVED.usd,
        chargedTokens: shape.charged.tokens,
        chargedUsd: shape.charged.usd,
      });
    });
    it('keeps the response, usage and cost of a failed paid call', async () => {
      const result = SHAPES[1]!.settle!();
      expect(result.rawResponse).not.toBeNull();
      expect(result.usage).not.toBeNull();
      expect(result.cost).not.toBeNull();
      expect(result.exclusions).toContain('reply_invalid');
    });
  });

  describe('A3 no zero reaches a sent observation', () => {
    it.each([...SHAPES.filter((s) => s.settle).map((s) => ({ ...s })), ...ZERO_SHAPES])(
      'settleJudge never reports zero and the store accepts: $name',
      async (shape) => {
        const result = (shape.settle as () => JudgeResult)();
        expect(result.admissionUsage.tokens).not.toBe(0);
        expect(result.admissionUsage.usd).not.toBe(0);
        const { o } = await settled(result);
        expect((await judge.getObservation(o.id))!.outcome).toBe(result.outcome);
      },
    );
    it.each([
      { tokens: 0, usd: null },
      { tokens: null, usd: 0 },
      { tokens: 0, usd: 0 },
      { tokens: 5, usd: 0 },
      { tokens: 0, usd: 0.25 },
    ])('refuses a hand-built zero usage %o on a dispatched call', async (admissionUsage) => {
      const e = await create();
      const o = await reserve(e.id);
      await judge.markObservationDispatched(o.id);
      const result = { ...settleJudge(input()), admissionUsage };
      await expect(judge.finalizeObservation(o.id, result)).rejects.toMatchObject({
        code: 'admission_usage_zero',
      });
      expect((await judge.getObservation(o.id))!.outcome).toBeNull();
    });
    it.each([
      ['completed', () => settleJudge(input())],
      ['failed', () => settleJudge(input({ raw: 'not a verdict list' }))],
      ['unknown', () => settleJudgeLost({ dispatchedAt: STAMP, endedAt: END })],
    ] as const)('refuses an unsent %s result', async (_name, make) => {
      const e = await create();
      const o = await reserve(e.id);
      await expect(judge.finalizeObservation(o.id, make())).rejects.toMatchObject({
        code: 'judge_not_dispatched',
      });
      expect((await judge.getObservation(o.id))!.outcome).toBeNull();
    });
    it.each([
      ['repeatIndex', 1],
      ['promptSha256', hash('other')],
      ['cli', 'other'],
      ['adapter', 'other'],
      ['familyMapVersion', 'other'],
      ['familyMapSha256', hash('other-map')],
      ['rubricVersion', 'other'],
    ] as const)('refuses a result identity with a wrong %s', async (field, value) => {
      const e = await create();
      const o = await reserve(e.id);
      await judge.markObservationDispatched(o.id);
      const good = settleJudge(input());
      expect(good.identity).not.toBeNull();
      const result = { ...good, identity: { ...good.identity!, [field]: value } };
      await expect(judge.finalizeObservation(o.id, result)).rejects.toMatchObject({
        code: 'judge_binding_mismatch',
      });
      await expect(pg`UPDATE benchmark_judge_observations SET outcome = 'completed',
        result = ${pg.json(result as never)}, ended_at = ${result.endedAt} WHERE id = ${o.id}`).rejects.toMatchObject(
        { code: '23514' },
      );
    });
    it('rejects votes with an id outside the permutation in the store and in SQL', async () => {
      const e = await create();
      const o = await reserve(e.id);
      await judge.markObservationDispatched(o.id);
      const good = settleJudge(input());
      const ids = built.permutation.map((p) => p.requestId);
      const votes = [
        { criterionId: ids[0]!, verdict: 'established' as const },
        { criterionId: 'q9999', verdict: 'established' as const },
      ];
      await expect(judge.finalizeObservation(o.id, { ...good, votes })).rejects.toThrow();
      await expect(pg`UPDATE benchmark_judge_observations SET outcome = 'completed',
        result = ${pg.json({ ...good, votes } as never)}, ended_at = ${good.endedAt}
        WHERE id = ${o.id}`).rejects.toMatchObject({ code: '23514' });
      expect((await judge.getObservation(o.id))!.outcome).toBeNull();
    });
    it('returns the stored row on identical redelivery and refuses a different result', async () => {
      const result = settleJudge(input());
      const { o, final } = await settled(result);
      expect(await judge.finalizeObservation(o.id, result)).toEqual(final);
      await expect(
        judge.finalizeObservation(o.id, settleJudge(input({ raw: 'not a verdict list' }))),
      ).rejects.toMatchObject({ code: 'judge_already_finalized' });
    });
  });

  describe('A4 the built manifest on SQL', () => {
    it('is accepted and returned unchanged, spans included', async () => {
      const manifest = manifestOf();
      expect(manifest.excerpts.every((x) => x.spans.length > 0)).toBe(true);
      const e = await create();
      const o = await reserve(e.id, 'judge-1', manifest);
      expect(canonicalJson(o.request)).toBe(canonicalJson(manifest));
      expect(canonicalJson((await judge.getObservation(o.id))!.request)).toBe(
        canonicalJson(manifest),
      );
    });
    const edits: [string, (m: ReturnType<typeof manifestOf>) => void][] = [
      ['a malformed requestId', (m) => void (m.permutation[0]!.requestId = 'x1')],
      [
        'a duplicate requestId',
        (m) => void (m.permutation[1]!.requestId = m.permutation[0]!.requestId),
      ],
      [
        'a permutation criterion with no excerpt',
        (m) => void (m.permutation[0]!.criterionId = 'gone'),
      ],
      [
        'a duplicate excerpt criterion',
        (m) => void (m.excerpts[1]!.criterionId = m.excerpts[0]!.criterionId),
      ],
      ['a missing excerpt', (m) => void m.excerpts.pop()],
      ['a bad artifactRef', (m) => void (m.artifactRef = 'file:///tmp/x')],
    ];
    it.each(edits)('refuses %s in raw SQL', async (_name, edit) => {
      const e = await create();
      const o = await reserve(e.id);
      const manifest = structuredClone(manifestOf());
      edit(manifest);
      await expect(rawClone(o.id, { request: manifest })).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'benchmark_judge_observations_request_check',
      });
    });
  });

  describe('A5 contestant admission usage through BenchmarkStore', () => {
    async function twoRuns() {
      const p = storePolicy();
      p.slots.push({ ...p.slots[0]!, id: 'contestant-2', runIndex: 1 });
      p.limits.maxCalls = 2;
      const e = await create(p);
      const a = await store.reserveRun(e.id, 'contestant-1');
      const b = await store.reserveRun(e.id, 'contestant-2');
      await store.markRunDispatched(a.id);
      await store.markRunDispatched(b.id);
      return { e, a, b };
    }
    it('accepts dispatched runs with measured usage and charges exactly those', async () => {
      const { e, a, b } = await twoRuns();
      await store.finalizeRun(a.id, {
        ...contestantResult,
        admissionUsage: { tokens: 20, usd: 0.25 },
      });
      await store.finalizeRun(b.id, {
        ...contestantResult,
        admissionUsage: { tokens: 5, usd: null },
      });
      const ledger = await judge.getAdmissionLedger(e.id);
      expect(ledger.find((r) => r.runId === a.id)).toMatchObject({
        outcome: 'succeeded',
        chargedTokens: '20',
        chargedUsd: '0.25',
      });
      expect(ledger.find((r) => r.runId === b.id)).toMatchObject({
        outcome: 'succeeded',
        chargedTokens: '5',
        chargedUsd: '1',
      });
    });
    it.each([
      { tokens: 0, usd: 0.25 },
      { tokens: 20, usd: 0 },
    ])('refuses zero usage %o on a dispatched run', async (admissionUsage) => {
      const { e, a } = await twoRuns();
      await expect(
        store.finalizeRun(a.id, { ...contestantResult, admissionUsage }),
      ).rejects.toMatchObject({ code: 'admission_usage_zero' });
      expect((await store.getRun(a.id))!.outcome).toBeNull();
      expect((await judge.getAdmissionLedger(e.id))[0]).toMatchObject({
        outcome: null,
        chargedTokens: '100',
        chargedUsd: '1',
      });
    });
  });

  describe('A6 reject branches of the request and admission policy CHECKs', () => {
    type Req = any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const requestEdits: [string, (m: Req) => void][] = [
      ['schemaVersion 2', (m) => void (m.schemaVersion = 2)],
      ['a malformed groundingSha256', (m) => void (m.groundingSha256 = 'xyz')],
      ['an empty protocolVersion', (m) => void (m.protocolVersion = '')],
      ['a 257 character seed', (m) => void (m.seed = 'x'.repeat(257))],
      ['an empty permutation and excerpts', (m) => void ((m.permutation = []), (m.excerpts = []))],
      ['a non-array permutation', (m) => void (m.permutation = {})],
      ['an excerpt without spans', (m) => void (m.excerpts[0]!.spans = [])],
      ['a malformed excerpt sourceSha256', (m) => void (m.excerpts[0]!.sourceSha256 = 'abc')],
      ['an empty span field', (m) => void (m.excerpts[0]!.spans[0]!.field = '')],
      [
        'a span sourceSha256 that is not a hash',
        (m) => void (m.excerpts[0]!.spans[0]!.sourceSha256 = 'abc'),
      ],
      ['a non-integer span offset', (m) => void (m.excerpts[0]!.spans[0]!.originalChars = 1.5)],
      ['a negative span offset', (m) => void (m.excerpts[0]!.spans[0]!.sourceStartByte = -1)],
      [
        'a span ending before it starts',
        (m) => {
          const span = m.excerpts[0]!.spans[0]!;
          span.sourceStartByte = span.sourceEndByte + 1;
          span.excerptStartByte = span.excerptEndByte + 1;
        },
      ],
      [
        'a span ending past originalBytes',
        (m) => void (m.excerpts[0]!.spans[0]!.originalBytes = 1),
      ],
      [
        'a source span longer than its excerpt span',
        (m) => void (m.excerpts[0]!.spans[0]!.excerptEndByte = 1),
      ],
      ['an empty dispatch cli', (m) => void (m.dispatch.cli = '')],
      ['a malformed dispatch configSha256', (m) => void (m.dispatch.configSha256 = 'abc')],
      [
        'a malformed dispatch toolsPolicySha256',
        (m) => void (m.dispatch.toolsPolicySha256 = 'abc'),
      ],
      ['a malformed dispatch familyMapSha256', (m) => void (m.dispatch.familyMapSha256 = 'abc')],
    ];
    it.each(requestEdits)('request CHECK refuses %s', async (_name, edit) => {
      const e = await create();
      const o = await reserve(e.id);
      const manifest = structuredClone(manifestOf()) as Req;
      edit(manifest);
      await expect(rawClone(o.id, { request: manifest })).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'benchmark_judge_observations_request_check',
      });
    });

    type Pol = any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const policyEdits: [string, (p: Pol) => void][] = [
      ['schemaVersion 2', (p) => void (p.admission.schemaVersion = 2)],
      ['a malformed planHash', (p) => void (p.admission.planHash = 'abc')],
      ['a negative contestant envelope', (p) => void (p.admission.contestantEnvelope.tokens = -1)],
      ['judgeSlots that is not an array', (p) => void (p.admission.judgeSlots = {})],
      ['fractional aggregate calls', (p) => void (p.admission.aggregate.calls = 1.5)],
      ['missing judge calls', (p) => void delete p.admission.judge.calls],
      ['a malformed slot id', (p) => void (p.admission.judgeSlots[0]!.id = '-bad')],
      ['a malformed slot unitId', (p) => void (p.admission.judgeSlots[0]!.unitId = '')],
      [
        'a malformed judgePolicyHash',
        (p) => void (p.admission.judgeSlots[0]!.judgePolicyHash = 'abc'),
      ],
      [
        'a malformed calibrationIdentity',
        (p) => void (p.admission.judgeSlots[0]!.calibrationIdentity = 'abc'),
      ],
      ['repeatIndex 2', (p) => void (p.admission.judgeSlots[0]!.repeatIndex = 2)],
      ['an unknown fact order', (p) => void (p.admission.judgeSlots[0]!.order = 'sideways')],
      [
        'a non-numeric slot envelope',
        (p) => void (p.admission.judgeSlots[0]!.envelope.usd = 'abc'),
      ],
      ['an unknown slot kind', (p) => void (p.admission.judgeSlots[0]!.kind = 'other')],
      [
        'a calibration slot without a control id',
        (p) => void (p.admission.judgeSlots[0]!.controlId = null),
      ],
      [
        'a candidate slot with a control id',
        (p) => {
          p.admission.judgeSlots = [judgeSlot('judge-1', 'candidate')];
          p.admission.judgeSlots[0]!.controlId = 'ideal';
        },
      ],
    ];
    it.each(policyEdits)('admission policy CHECK refuses %s', async (_name, edit) => {
      const e = await create();
      const p = structuredClone(storePolicy()) as Pol;
      edit(p);
      await expect(pg`INSERT INTO benchmark_experiments
        SELECT (jsonb_populate_record(NULL::benchmark_experiments, to_jsonb(e) ||
          ${pg.json({ id: randomUUID(), policy: p } as never)})).*
        FROM benchmark_experiments e WHERE id = ${e.id}`).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'benchmark_admission_policy_check',
      });
    });
  });
});
