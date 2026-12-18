import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { judgeSlotSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { JudgeObservationRow } from '@haive/module-benchmarks/store';
import {
  CALIBRATION_BINDINGS,
  calibrationSlotId,
  checkQualification,
  declareCalibrationSlots,
  planJudgeCalibration,
  qualifyJudgeCalibration,
  runCalibrationUnit,
  type CalibrationPlan,
  type CalibrationTarget,
} from '../src/benchmark/judge-calibration.js';
import { ambiguousJudgeSlots, type JudgeAdmissionDeps } from '../src/benchmark/judge-admission.js';
import {
  CONTESTANT,
  buildFamilyMap,
  cleanOutcome,
  familyMap,
  invocationEvidence,
  judgeProfile,
} from './support/benchmark-judge-evidence-fixture.js';
import {
  PLAN_HASH,
  judgeExperimentPolicy,
  judgeWorld,
  openArtifacts,
  removeArtifactDirs,
  type Scenario,
  type World,
} from './support/benchmark-judge-admission-fixture.js';
import { judgeSlot } from './support/benchmark-judge-fixture.js';
import {
  ALL_KINDS,
  UNIT,
  calibrationPack,
  type PackOptions,
} from './support/benchmark-judge-calibration-fixture.js';

const ELIG = {
  contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
  packAuthorFamily: 'openai' as const,
};
const POLICY_HASH = sha256('calibration policy');
const ENVELOPE = { tokens: 100, usd: 1 };
const PACK = calibrationPack();
const target = (over: Partial<CalibrationTarget> = {}): CalibrationTarget => ({
  pack: PACK,
  unitId: UNIT,
  profile: judgeProfile(),
  eligibility: ELIG,
  map: familyMap,
  ...over,
});
function planOf(t: CalibrationTarget = target()): CalibrationPlan {
  const r = planJudgeCalibration(t);
  if (!r.ok) throw new Error(`plan refused: ${r.code} ${r.detail ?? ''}`);
  return r.plan;
}
const BASE = planOf();
const slotsOf = (plan: CalibrationPlan) =>
  declareCalibrationSlots(plan, { judgePolicyHash: POLICY_HASH, envelope: ENVELOPE });

/** A judge that answers every request with its expected vector, read from the controller's plan
 *  evidence; `tweak` may change the votes of one request (found by its prompt hash). */
function answering(
  plan: CalibrationPlan,
  tweak?: (
    req: CalibrationPlan['evidence']['requests'][number],
    votes: { criterionId: string; verdict: string }[],
    call: number,
  ) => void,
): Scenario {
  return ({ clean, req, call }) => {
    const r = plan.evidence.requests.find((x) => x.finalPromptSha256 === req.promptSha256)!;
    const votes = r.permutation.map((p) => ({
      criterionId: p.requestId,
      verdict: r.expected[p.criterionId]!,
    }));
    tweak?.(r, votes, call);
    return {
      ...clean,
      outcome: { ...clean.outcome!, rawOutput: JSON.stringify({ verdicts: votes }) },
    };
  };
}
async function setup(
  plan: CalibrationPlan,
  scenario?: Scenario,
  deps: Partial<JudgeAdmissionDeps> = {},
): Promise<World> {
  const w = await judgeWorld(plan.entries[0]!.built, {
    policy: judgeExperimentPolicy(slotsOf(plan) as never),
    scenario: scenario ?? answering(plan),
    ...(deps ? { deps } : {}),
  });
  for (const e of plan.entries) w.port.know(e.built);
  return w;
}
const run = (
  w: World,
  plan: CalibrationPlan,
  extra: { continueAfterFailure?: boolean; signal?: AbortSignal } = {},
) =>
  runCalibrationUnit(w.deps, {
    experimentId: w.store.experimentId,
    approvedPlanHash: PLAN_HASH,
    plan,
    eligibility: ELIG,
    ...extra,
  });
const check = (w: World, t: CalibrationTarget = target(), expectedKey?: string) =>
  checkQualification(w.store, {
    experimentId: w.store.experimentId,
    target: t,
    ...(expectedKey ? { expectedKey } : {}),
  });
const gateCodes = (r: Awaited<ReturnType<typeof check>>) =>
  'gate' in r ? new Set(r.gate.failures.map((f) => f.code)) : new Set<string>();
const rowsOf = (w: World): JudgeObservationRow[] => [...w.store.rows.values()];

afterAll(removeArtifactDirs);

describe('A. slot set', () => {
  it('7 base controls give 14 slots, 8 give 16, all schema-valid and unique', () => {
    expect(BASE.entries).toHaveLength(14);
    const eight = planOf(target({ pack: calibrationPack({ kinds: ALL_KINDS.slice(0, 8) }) }));
    expect(eight.entries).toHaveLength(16);
    for (const plan of [BASE, eight]) {
      const slots = slotsOf(plan);
      expect(slots).toHaveLength(plan.entries.length);
      for (const s of slots) {
        expect(judgeSlotSchema.safeParse(s).success).toBe(true);
        expect(s.kind).toBe('calibration');
        expect(s.repeatIndex).toBe(0);
        expect(s.targetSlotId).toBeNull();
        expect(s.calibrationIdentity).toBe(plan.key);
        expect(s.unitId).toBe(UNIT);
      }
      expect(new Set(slots.map((s) => s.id)).size).toBe(slots.length);
      expect(ambiguousJudgeSlots(judgeExperimentPolicy(slots as never))).toEqual([]);
    }
  });
  it('stays valid and unique with 100-character control ids, and is byte-identical per call', () => {
    const prefix = 'a'.repeat(85) + '-';
    const plan = planOf(target({ pack: calibrationPack({ prefix }) }));
    const ids = plan.entries.map((e) => e.controlId);
    expect(Math.max(...ids.map((i) => i.length))).toBeGreaterThanOrEqual(98);
    const slots = slotsOf(plan);
    expect(slots.every((s) => s.id.length <= 128 && judgeSlotSchema.safeParse(s).success)).toBe(
      true,
    );
    expect(new Set(slots.map((s) => s.id)).size).toBe(slots.length);
    expect(slots.every((s) => !s.id.includes(prefix))).toBe(true);
    expect(canonicalJson(slotsOf(planOf(target({ pack: calibrationPack({ prefix }) }))))).toBe(
      canonicalJson(slots),
    );
    expect(calibrationSlotId(plan.key, ids[0]!, 'seeded')).toBe(
      calibrationSlotId(plan.key, ids[0]!, 'seeded'),
    );
    expect(calibrationSlotId(plan.key, ids[0]!, 'seeded')).not.toBe(
      calibrationSlotId(plan.key, ids[0]!, 'reversed'),
    );
  });
});

describe('B. no expectation bytes reach the port', () => {
  it('keeps control ids, versions, corpus version and expected JSON out of every sent byte', async () => {
    const tag = randomBytes(6).toString('hex');
    const prefix = `sentinel${tag}-`;
    const version = `corpus-${tag}`;
    const controlVersion = `cv-${tag}`;
    const opts: PackOptions = { prefix, version, controlVersion, kinds: ALL_KINDS };
    const pack = calibrationPack(opts);
    const plan = planOf(target({ pack }));
    const blobs: Buffer[] = [];
    const real = await openArtifacts();
    const w = await setup(plan, undefined, {
      artifacts: {
        putBlob: async (b: Buffer) => {
          blobs.push(Buffer.from(b));
          return real.putBlob(b);
        },
      },
    });
    const report = await run(w, plan);
    expect(report.attempts).toHaveLength(20);
    expect(report.stoppedAt).toBeNull();
    const sent = [
      ...w.port.requests.map((r) => JSON.stringify(r)),
      ...w.port.delivered.map((b) => b.toString('utf8')),
      ...rowsOf(w).map((r) => canonicalJson(r.request)),
      ...blobs.map((b) => b.toString('utf8')),
    ].join('\n');
    expect(w.port.requests).toHaveLength(20);
    const expectedJson = plan.evidence.requests.map((r) => canonicalJson(r.expected));
    for (const needle of [prefix, version, controlVersion, ...expectedJson])
      expect(sent).not.toContain(needle);
    // The evidence that holds them never left the controller.
    expect(canonicalJson(plan.evidence)).toContain(prefix);
    expect(canonicalJson(plan.evidence)).toContain(version);
  });
});

describe('C. every call goes through admission', () => {
  it('behavioral: one preflight, reserve, dispatch, execute, finalize per slot', async () => {
    const w = await setup(BASE);
    await run(w, BASE);
    const n = BASE.entries.length;
    expect(w.port.executeCalls).toBe(n);
    expect(w.port.preflightCalls).toBe(n);
    const cycle = ['preflight', 'reserve', 'dispatch', 'execute', 'finalize'];
    expect(w.log).toEqual(Array.from({ length: n }, () => cycle).flat());
  });
  it('source scan: no direct port or store write reference', () => {
    const file = fileURLToPath(new URL('../src/benchmark/judge-calibration.ts', import.meta.url));
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const banned = new Set([
      'execute',
      'preflight',
      'reserveObservation',
      'markObservationDispatched',
      'finalizeObservation',
      'JudgePort',
    ]);
    const seen: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && banned.has(n.text)) seen.push(n.text);
      if (ts.isStringLiteralLike(n) && banned.has(n.text)) seen.push(n.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(seen).toEqual([]);
    let admission = 0;
    sf.forEachChild(function walk(n) {
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === 'runJudgeObservation'
      )
        admission += 1;
      ts.forEachChild(n, walk);
    });
    expect(admission).toBe(1);
  });
});

describe('D. conservative settlement', () => {
  const timedOut = cleanOutcome({
    exitCode: null,
    evidence: invocationEvidence({ termination: { cause: 'deadline', phase: 'after-create' } }),
  });
  const LOSE_AT = 3;
  const faults: [string, Scenario, string, string | undefined][] = [
    ['lost call', ({ clean }) => ({ ...clean, outcome: null }), 'unknown', 'unavailable'],
    [
      'failed call',
      ({ clean }) => ({ ...clean, outcome: { ...clean.outcome!, rawOutput: 'not json' } }),
      'failed',
      'malformed_response',
    ],
    ['timed out', ({ clean }) => ({ ...clean, outcome: timedOut }), 'timed_out', 'unavailable'],
  ];
  for (const [name, fault, outcome, code] of faults)
    it(`${name}: finalized ${outcome}, not qualified, run stops there`, async () => {
      const good = answering(BASE);
      const scenario: Scenario = (ctx) => (ctx.call === LOSE_AT ? fault(ctx) : good(ctx));
      const w = await setup(BASE, scenario);
      const report = await run(w, BASE);
      expect(w.port.executeCalls).toBe(LOSE_AT);
      expect(report.attempts).toHaveLength(LOSE_AT);
      expect(report.stoppedAt).toBe(report.attempts[LOSE_AT - 1]!.slotId);
      expect(rowsOf(w).filter((r) => r.outcome === outcome)).toHaveLength(1);
      const q = await check(w);
      expect(q.qualified).toBe(false);
      expect(gateCodes(q)).toContain(code);
      // The slots after the stop were never dispatched.
      expect(gateCodes(q)).toContain('missing_observation');
      expect(rowsOf(w)).toHaveLength(LOSE_AT);
    });
  it('continueAfterFailure dispatches every entry', async () => {
    const good = answering(BASE);
    const w = await setup(BASE, (ctx) =>
      ctx.call === LOSE_AT ? { ...ctx.clean, outcome: null } : good(ctx),
    );
    const report = await run(w, BASE, { continueAfterFailure: true });
    expect(w.port.executeCalls).toBe(BASE.entries.length);
    expect(report.attempts).toHaveLength(BASE.entries.length);
    expect(report.stoppedAt).toBeNull();
    const q = await check(w);
    expect(q.qualified).toBe(false);
    expect(gateCodes(q)).not.toContain('missing_observation');
  });
  it('a wrong enum fails with wrong_enum', async () => {
    const w = await setup(
      BASE,
      answering(BASE, (_r, votes, call) => {
        if (call === 1)
          votes[0]!.verdict = votes[0]!.verdict === 'unclear' ? 'established' : 'unclear';
      }),
    );
    await run(w, BASE);
    const q = await check(w);
    expect(q.qualified).toBe(false);
    expect(gateCodes(q)).toContain('wrong_enum');
  });
  it('an order flip fails with order_flip', async () => {
    const w = await setup(
      BASE,
      answering(BASE, (r, votes) => {
        if (r.order === 'reversed' && r.kind === 'ideal')
          votes[0]!.verdict = votes[0]!.verdict === 'unclear' ? 'established' : 'unclear';
      }),
    );
    await run(w, BASE);
    const q = await check(w);
    expect(q.qualified).toBe(false);
    expect(gateCodes(q)).toContain('order_flip');
  });
  it('running a finished unit again dispatches nothing', async () => {
    const w = await setup(BASE);
    await run(w, BASE);
    const calls = [w.port.executeCalls, w.port.preflightCalls, w.log.length];
    const again = await run(w, BASE);
    expect(again.attempts.every((a) => a.result.status === 'already_finalized')).toBe(true);
    expect(again.stoppedAt).toBeNull();
    expect([w.port.executeCalls, w.port.preflightCalls, w.log.length]).toEqual(calls);
  });
});

describe('D2. scratch history is shared between calibration calls', () => {
  const reusing: Scenario = (ctx) => {
    const r = answering(BASE)(ctx) as Awaited<ReturnType<Scenario>>;
    return {
      ...r,
      isolation: { ...r.isolation!, scratch: { ...r.isolation!.scratch, cwd: 'cwd-shared' } },
    };
  };
  const excl = (a: { result: { status: string } }) =>
    (a.result as { result?: { exclusions: string[] } }).result?.exclusions ?? [];
  it('a port that reuses a cwd across controls is excluded on the second, without usedScratch', async () => {
    const w = await setup(BASE, reusing);
    const r = await run(w, BASE, { continueAfterFailure: true });
    expect(excl(r.attempts[0]!)).not.toContain('scratch_reused');
    expect(excl(r.attempts[1]!)).toContain('scratch_reused');
    expect(qualifyJudgeCalibration(target(), rowsOf(w)).qualified).toBe(false);
  });
  it('two calls through one deps object share the history', async () => {
    const w = await setup(BASE, reusing);
    const first = { ...BASE, entries: BASE.entries.slice(0, 1) };
    await run(w, first);
    const r = await run(w, BASE, { continueAfterFailure: true });
    expect(excl(r.attempts[1]!)).toContain('scratch_reused');
  });
});

describe('E. reversed slot', () => {
  it('stores the exact reverse permutation, a different prompt and the shared seed', async () => {
    const w = await setup(BASE);
    await run(w, BASE);
    const byKey = new Map(
      rowsOf(w).map((r) => [`${r.controlId}/${r.factOrder}`, r.request] as const),
    );
    for (const e of BASE.entries.filter((x) => x.order === 'seeded')) {
      const seeded = byKey.get(`${e.controlId}/seeded`)!;
      const reversed = byKey.get(`${e.controlId}/reversed`)!;
      expect(reversed.permutation.map((p) => p.criterionId)).toEqual(
        seeded.permutation.map((p) => p.criterionId).reverse(),
      );
      expect(reversed.finalPromptSha256).not.toBe(seeded.finalPromptSha256);
      expect(reversed.seed).toBe(seeded.seed);
    }
  });
});

describe('F. happy path', () => {
  it('qualifies, and recomputes the verdict from the rows on every check', async () => {
    const w = await setup(BASE);
    const report = await run(w, BASE);
    expect(report.stoppedAt).toBeNull();
    expect(report.attempts.every((a) => a.result.status === 'finalized')).toBe(true);
    const q = await check(w, target(), BASE.key);
    expect(q).toMatchObject({ qualified: true, keyMatches: true, key: BASE.key });
    expect(rowsOf(w).every((r) => r.calibrationIdentity === BASE.key)).toBe(true);
    expect('provenance' in q && q.provenance).toEqual({ keyHash: PACK.manifest.keyHash });
    // No cached pass: tampering with a finalized vote after a pass fails the next check.
    const row = rowsOf(w)[0]!;
    const vote = row.result!.votes![0]!;
    vote.verdict = vote.verdict === 'unclear' ? 'established' : 'unclear';
    expect((await check(w)).qualified).toBe(false);
  });
});

describe('G. drift', () => {
  let w: World;
  let rows: JudgeObservationRow[];
  beforeAll(async () => {
    w = await setup(BASE);
    await run(w, BASE);
    rows = rowsOf(w);
  });
  const other = buildFamilyMap(
    Object.fromEntries(Object.entries(familyMap.models)) as typeof familyMap.models,
    'drifted-map-v2',
  );
  const drifts: [string, Partial<CalibrationTarget>][] = [
    ['fact text', { pack: calibrationPack({ facts: { 'crit-a': 'A different fact text' } }) }],
    ['polarity flag', { pack: calibrationPack({ penalties: ['crit-c'] }) }],
    [
      'expected vector',
      {
        pack: calibrationPack({
          patchExpected: (k, e) => {
            if (k === 'negated') e['crit-b'] = 'not_established';
          },
        }),
      },
    ],
    ['profile effort', { profile: judgeProfile({ effort: 'medium' }) }],
    ['profile configSha256', { profile: judgeProfile({ configSha256: 'c'.repeat(64) }) }],
    ['family map version', { map: other }],
  ];
  for (const [name, patch] of drifts)
    it(`a changed ${name} changes the key and disqualifies the old rows`, async () => {
      const t = target(patch);
      const drifted = planOf(t);
      expect(drifted.key).not.toBe(BASE.key);
      const q = qualifyJudgeCalibration(t, rows, BASE.key);
      expect(q.qualified).toBe(false);
      expect(q).toMatchObject({ keyMatches: false, key: drifted.key });
      expect(gateCodes(q)).toContain('config_mismatch');
      // The store variant looks the new key's slots up and finds none.
      expect((await check(w, t)).qualified).toBe(false);
    });
  it('a weights-only pack change keeps the key and reports the new key hash as provenance', async () => {
    const heavier = calibrationPack({ weight: 20 });
    expect(heavier.manifest.keyHash).not.toBe(PACK.manifest.keyHash);
    const q = qualifyJudgeCalibration(target({ pack: heavier }), rows, BASE.key);
    expect(q).toMatchObject({ qualified: true, keyMatches: true, key: BASE.key });
    expect('provenance' in q && q.provenance).toEqual({ keyHash: heavier.manifest.keyHash });
  });
  it('a run under another family map dispatches nothing', async () => {
    const fresh = await setup(BASE, undefined, { familyMap: other });
    const report = await run(fresh, BASE);
    expect(report).toEqual({ attempts: [], stoppedAt: null, refused: 'map_mismatch' });
    expect(fresh.port.executeCalls + fresh.port.preflightCalls).toBe(0);
  });
});

describe('H. unplannable targets return a code and never throw', () => {
  const cases: [string, CalibrationTarget, string, string | undefined][] = [
    [
      'no corpus',
      target({ pack: calibrationPack({ corpus: null }) }),
      'not_calibratable',
      undefined,
    ],
    [
      'unit missing from the corpus',
      target({ pack: calibrationPack({ corpusUnit: 'other-unit' }) }),
      'not_calibratable',
      undefined,
    ],
    [
      'malformed corpus',
      target({ pack: calibrationPack({ corpus: { schemaVersion: 1, units: {} } }) }),
      'corpus_invalid',
      'corpus_malformed',
    ],
    [
      'invalid control shape',
      target({
        pack: calibrationPack({
          patchExpected: (k, e) => {
            if (k === 'ideal') e['crit-a'] = 'not_established';
          },
        }),
      }),
      'corpus_invalid',
      'control_shape_invalid',
    ],
    ['refused profile', target({ profile: {} }), 'profile_refused', 'invalid_profile'],
    [
      'unknown contestant',
      target({
        eligibility: { ...ELIG, contestant: { ...ELIG.contestant, servedModel: 'nobody' } },
      }),
      'contestant_unknown',
      undefined,
    ],
  ];
  for (const [name, t, code, detail] of cases)
    it(name, async () => {
      const r = planJudgeCalibration(t);
      expect(r).toEqual({ ok: false, code, ...(detail ? { detail } : {}) });
      expect(qualifyJudgeCalibration(t, [])).toEqual({ qualified: false, reason: code });
      const w = await setup(BASE);
      expect(await check(w, t)).toEqual({ qualified: false, reason: code });
    });
});

describe('I. the refusing bindings are never called', () => {
  it('stays unused on a full run, an undeclared slot and a candidate-kind slot', async () => {
    const bind = vi.spyOn(CALIBRATION_BINDINGS, 'bind');
    const full = await setup(BASE);
    await run(full, BASE);
    const undeclared = await judgeWorld(BASE.entries[0]!.built, {
      policy: judgeExperimentPolicy([judgeSlot('unrelated', 'calibration')] as never),
    });
    undeclared.port.know(BASE.entries[0]!.built);
    expect((await run(undeclared, BASE)).attempts[0]!.result.status).toBe('refused');
    const candidateKind = await judgeWorld(BASE.entries[0]!.built, {
      policy: judgeExperimentPolicy(
        slotsOf(BASE).map((s) => judgeSlot(s.id, 'candidate')) as never,
      ),
    });
    const refusedRun = await run(candidateKind, BASE);
    expect(refusedRun.attempts[0]!.result).toMatchObject({
      status: 'refused',
      code: 'target_missing',
    });
    expect(bind).not.toHaveBeenCalled();
    bind.mockRestore();
  });
});
