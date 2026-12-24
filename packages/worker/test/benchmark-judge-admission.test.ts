import { CohortRefusal } from '../src/benchmark/cohort.js';
import { ArtifactRefusal, type ArtifactStore } from '../src/benchmark/artifacts.js';
import { ChildLaunchError } from '../src/benchmark/isolated-runtime.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { reduceObservations, type BuiltJudgePrompt } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { experimentPolicySchema } from '@haive/module-benchmarks/contracts';
import {
  JUDGE_LABEL_LIMIT,
  JudgeRecoveryInputError,
  JudgeRefusalTally,
  ambiguousJudgeSlots,
  buildBlindJudgePrompt,
  cancelJudgeObservations,
  recoverJudgeObservations,
  runJudgeObservation,
  type JudgeObservationResult,
} from '../src/benchmark/judge-admission.js';
import { buildJudgeManifest } from '../src/benchmark/judge-manifest.js';
import {
  CONTESTANT,
  SERVED,
  cleanToolUsage,
  invocationEvidence,
  replyFor,
  usage,
} from './support/benchmark-judge-evidence-fixture.js';
import {
  CrashError,
  SLOTS,
  eligibility,
  familyMap,
  judgeBuilt,
  judgeExperimentPolicy,
  judgeItems,
  judgeProfile,
  judgeWorld,
  openArtifacts,
  removeArtifactDirs,
  type Scenario,
  type World,
} from './support/benchmark-judge-admission-fixture.js';
import { judgeSlot, storePolicy } from './support/benchmark-judge-fixture.js';

const built: BuiltJudgePrompt = judgeBuilt();
afterAll(removeArtifactDirs);

const world = (scenario?: Scenario, opts: Parameters<typeof judgeWorld>[1] = {}) =>
  judgeWorld(built, { scenario, ...opts });
const run = (w: World, over: Parameters<World['input']>[0] = {}) =>
  runJudgeObservation(w.deps, w.input(over));
const only = (w: World) => [...w.store.rows.values()];
const resultOf = (w: World) => only(w)[0]!.result!;
const finalized = (r: JudgeObservationResult) => {
  if (r.status !== 'finalized') throw new Error(`expected finalized, got ${r.status}`);
  return r.result;
};
const code = (r: JudgeObservationResult) => (r.status === 'refused' ? r.code : r.status);
const notZero = (r: { admissionUsage: { tokens: number | null; usd: number | null } }) =>
  expect(r.admissionUsage.tokens === 0 || r.admissionUsage.usd === 0).toBe(false);
const withOutcome =
  (over: object): Scenario =>
  ({ clean }) => ({ ...clean, outcome: { ...clean.outcome!, ...over } });
const withFacts =
  (over: object): Scenario =>
  ({ clean }) => ({ ...clean, isolation: { ...clean.isolation!, ...over } as never });
const ending = (cause: 'deadline' | 'cancel' | 'overflow'): Scenario =>
  withOutcome({
    exitCode: cause === 'deadline' ? null : 143,
    evidence: invocationEvidence({ termination: { cause, phase: 'after-create' } }),
  });
const refusedBeforeSpend = (w: World) => {
  expect(w.store.rows.size).toBe(0);
  expect(w.port.executeCalls).toBe(0);
  expect(w.log).not.toContain('reserve');
};

describe('A exact bytes, one call', () => {
  it('persists the port model duration rather than its startup-inclusive execute span', async () => {
    const w = await world(({ clean }) => ({ ...clean, durationMs: 5_000 }));
    expect(finalized(await run(w)).durationMs).toBe(5_000);
  });

  it('accepts a measured zero and falls back only for absent or invalid port durations', async () => {
    for (const [durationMs, expected] of [
      [0, 0],
      [undefined, 7],
      [-1, 7],
      [Number.NaN, 7],
    ] as const) {
      const w = await world(({ clean }) => ({ ...clean, durationMs }));
      expect(finalized(await run(w)).durationMs).toBe(expected);
    }
  });

  it('A1 happy candidate path: one preflight, one execute, exact bytes, ordered effects', async () => {
    const w = await world();
    const res = await run(w);
    expect(finalized(res).outcome).toBe('completed');
    expect(w.port.executeCalls).toBe(1);
    expect(w.port.preflightCalls).toBe(1);
    expect(w.port.delivered[0]!.equals(Buffer.from(built.prompt))).toBe(true);
    expect(only(w)[0]!.request.finalPromptSha256).toBe(built.promptSha256);
    const at = (e: string) => w.log.indexOf(e);
    expect(w.log).toEqual(['preflight', 'reserve', 'dispatch', 'execute', 'finalize']);
    expect(at('preflight')).toBeLessThan(at('reserve'));
    const r = resultOf(w);
    expect(r.votes).toHaveLength(2);
    notZero(r);
  });
  it('A1 a prompt larger than 65536 bytes is delivered byte-exact through stdin', async () => {
    const items = judgeItems(6);
    const big = judgeBuilt(items);
    expect(Buffer.byteLength(big.prompt)).toBeGreaterThan(65536);
    const w = await judgeWorld(big);
    const res = await runJudgeObservation(w.deps, w.input({ items }));
    expect(finalized(res).outcome).toBe('completed');
    expect(w.port.requests[0]!.spec.stdinPrompt).toBeDefined();
    expect(w.port.delivered[0]!.equals(Buffer.from(big.prompt))).toBe(true);
  });
  it('A2 two repeats: identical bytes, distinct empty scratch ids, reduceObservations accepts', async () => {
    const w = await world();
    const r0 = finalized(await run(w, { slotId: SLOTS.c0 }));
    const r1 = finalized(await run(w, { slotId: SLOTS.c1 }));
    expect(r0.outcome).toBe('completed');
    expect(r1.outcome).toBe('completed');
    expect(w.port.delivered[0]!.equals(w.port.delivered[1]!)).toBe(true);
    const ids = w.port.scratchIds.flat();
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(w.port.facts.every((f) => f.scratch.empty)).toBe(true);
    const rows = only(w);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    const envelope = (i: number) => ({
      identity: rows[i]!.result!.identity,
      observedModels: rows[i]!.result!.observedModels,
      reply: JSON.parse(replyFor(built)) as unknown,
    });
    const verdicts = reduceObservations(
      built,
      [envelope(0), envelope(1)],
      { judge: { servedModel: SERVED, cli: 'claude', observedModels: [SERVED] }, ...eligibility },
      familyMap,
    );
    expect(verdicts).toHaveLength(2);
  });
  it('A3 sibling_mismatch when repeat 1 is given a different prompt', async () => {
    const w = await world();
    await run(w, { slotId: SLOTS.c0 });
    const other = judgeBuilt(judgeItems(), 'seed-2');
    expect(other.promptSha256).not.toBe(built.promptSha256);
    w.port.know(other);
    const res = await run(w, { slotId: SLOTS.c1, built: other });
    expect(res).toMatchObject({ status: 'refused', code: 'sibling_mismatch' });
    expect(w.port.executeCalls).toBe(1);
    expect(only(w)).toHaveLength(1);
  });
  it('A3b a sibling reserved with other bytes after the pre-check refuses sibling_mismatch', async () => {
    const w = await world();
    const other = judgeBuilt(judgeItems(), 'seed-2');
    w.port.know(other);
    // The sibling slips in between this call's sibling read and its reservation.
    const preflight = w.port.preflight.bind(w.port);
    let raced = false;
    w.port.preflight = async (req) => {
      if (!raced) {
        raced = true;
        await run(w, { slotId: SLOTS.c0, built: other });
      }
      return preflight(req);
    };
    const res = await run(w, { slotId: SLOTS.c1 });
    expect(res).toMatchObject({ status: 'refused', code: 'sibling_mismatch' });
    expect(only(w).map((r) => r.slotId)).toEqual([SLOTS.c0]);
    expect(w.port.executeCalls).toBe(1);
  });
  it('A4 ambiguousJudgeSlots groups exactly the colliding slots', () => {
    const cand = (id: string, repeatIndex: 0 | 1, order: 'seeded' | 'reversed') => ({
      ...judgeSlot(id, 'candidate'),
      repeatIndex,
      order,
    });
    const cal = (id: string, controlId: string, repeatIndex: 0 | 1) => ({
      ...judgeSlot(id, 'calibration'),
      controlId,
      repeatIndex,
    });
    const policy = (slots: ReturnType<typeof cand>[]) =>
      experimentPolicySchema.parse(storePolicy(slots as never));
    expect(ambiguousJudgeSlots(judgeExperimentPolicy())).toEqual([]);
    expect(ambiguousJudgeSlots(policy([cand('a', 0, 'seeded'), cand('b', 1, 'seeded')]))).toEqual(
      [],
    );
    expect(ambiguousJudgeSlots(policy([cand('a', 0, 'seeded'), cand('b', 0, 'reversed')]))).toEqual(
      [],
    );
    expect(
      ambiguousJudgeSlots(
        policy([cand('a', 0, 'seeded'), cand('b', 0, 'seeded'), cand('c', 1, 'seeded')]),
      ),
    ).toEqual(['a', 'b']);
    expect(
      ambiguousJudgeSlots(
        policy([cal('a', 'ideal', 0), cal('b', 'ideal', 0), cal('c', 'other', 0)]),
      ),
    ).toEqual(['a', 'b']);
    expect(ambiguousJudgeSlots({ ...policy([]), admission: undefined })).toEqual([]);
  });
  it('A4 two identical (target, repeat, order) slots are both refused, nothing reserved', async () => {
    const policy = experimentPolicySchema.parse(
      storePolicy([judgeSlot('dup-a', 'candidate'), judgeSlot('dup-b', 'candidate')]),
    );
    const w = await world(undefined, { policy });
    for (const slotId of ['dup-a', 'dup-b'])
      expect(await run(w, { slotId })).toMatchObject({ status: 'refused', code: 'slot_ambiguous' });
    refusedBeforeSpend(w);
  });
  it('A5b the target run must have been served by the contestant the caller names', async () => {
    const w = await world();
    const differs = w.store.addRun({ result: { servedModel: 'another-model' } as never });
    const unserved = w.store.addRun({ result: { servedModel: null } as never });
    const noResult = w.store.addRun({ result: null as never });
    for (const targetRunId of [differs.id, unserved.id, noResult.id]) {
      expect(code(await run(w, { targetRunId }))).toBe('contestant_mismatch');
      refusedBeforeSpend(w);
    }
    expect(finalized(await run(w)).outcome).toBe('completed');
  });
  it('A5 a candidate needs a finalized run of its own target; a calibration slot needs none', async () => {
    const w = await world();
    const other = w.store.addRun({ slotId: 'someone-else' });
    const foreign = w.store.addRun({ experimentId: randomUUID() });
    const running = w.store.addRun({ outcome: null });
    const cancelled = w.store.addRun({ outcome: 'cancelled' });
    const failed = w.store.addRun({ outcome: 'failed' });
    const table: [string, string | null, string][] = [
      ['null target', null, 'target_missing'],
      ['unknown run', randomUUID(), 'target_missing'],
      ['other slot', other.id, 'target_mismatch'],
      ['other experiment', foreign.id, 'target_mismatch'],
      ['not finalized', running.id, 'target_not_finalized'],
      ['cancelled', cancelled.id, 'target_not_succeeded'],
      ['failed', failed.id, 'target_not_succeeded'],
    ];
    for (const [, targetRunId, expected] of table) {
      expect(code(await run(w, { targetRunId }))).toBe(expected);
      refusedBeforeSpend(w);
    }
    expect(code(await run(w, { slotId: SLOTS.cal, targetRunId: w.target }))).toBe(
      'target_unexpected',
    );
    refusedBeforeSpend(w);
    expect(finalized(await run(w)).outcome).toBe('completed');
    expect(finalized(await run(w, { slotId: SLOTS.cal })).outcome).toBe('completed');
  });
});

describe('B identity, tools and isolation through the flow', () => {
  const served = (...models: string[]) =>
    models.map((model) => ({ channel: 'served' as const, model, source: 'stream-json' as const }));
  const identity = (s: string | null) => ({
    requested: SERVED,
    served: s,
    billed: [],
    source: 'stream-json' as const,
    match: 'exact' as const,
  });
  const cases: [string, Scenario, string][] = [
    [
      'mixed transcript ending on the profile model',
      withOutcome({
        evidence: invocationEvidence({ models: served('judge-served-b', SERVED) }),
        modelIdentity: identity(SERVED),
      }),
      'mixed_model',
    ],
    [
      'unknown served model',
      withOutcome({
        evidence: invocationEvidence({ models: served('mystery-model') }),
        modelIdentity: identity('mystery-model'),
      }),
      'unknown_model',
    ],
    [
      'reroute',
      withOutcome({
        evidence: invocationEvidence({ models: served('judge-served-b') }),
        modelIdentity: identity('judge-served-b'),
      }),
      'reroute',
    ],
    [
      'null serving identity',
      withOutcome({ evidence: invocationEvidence({ models: [] }), modelIdentity: identity(null) }),
      'identity_unknown',
    ],
    [
      'tool_use frame',
      withOutcome({ toolUsage: { ...cleanToolUsage(), tools: { Bash: 1 } } }),
      'tools_used',
    ],
    ['MCP server loaded', withFacts({ mcp: { configured: ['srv'] } }), 'mcp_not_empty'],
    [
      'bind mount',
      withFacts({ mounts: [{ kind: 'bind', source: '/etc', target: '/mnt', readOnly: true }] }),
      'mount_forbidden',
    ],
    [
      'two created containers',
      ({ clean }) => ({
        ...clean,
        isolation: {
          ...clean.isolation!,
          created: { ...clean.isolation!.created, containers: ['a', 'b'] },
        },
      }),
      'not_single_call',
    ],
    [
      'delivered hash differs',
      withFacts({ delivered: { promptSha256: sha256('x') } }),
      'prompt_mismatch',
    ],
  ];
  for (const [name, scenario, exclusion] of cases)
    it(`B ${name} -> failed ${exclusion}, no vote, one execute`, async () => {
      const w = await world(scenario);
      const r = finalized(await run(w));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain(exclusion);
      expect(r.votes).toBeNull();
      expect(r.identity).toBeNull();
      expect(r.rawResponse).not.toBeNull();
      expect(r.usage).not.toBeNull();
      expect(w.port.executeCalls).toBe(1);
      expect(only(w)).toHaveLength(1);
      notZero(r);
    });
  it('B a scratch id reused across two calls through the same deps is scratch_reused', async () => {
    const w = await world(({ clean }) => ({
      ...clean,
      isolation: {
        ...clean.isolation!,
        scratch: { ...clean.isolation!.scratch, cwd: 'cwd-fixed' },
      },
    }));
    expect(finalized(await run(w, { slotId: SLOTS.c0 })).outcome).toBe('completed');
    const second = finalized(await run(w, { slotId: SLOTS.c1 }));
    expect(second.outcome).toBe('failed');
    expect(second.exclusions).toContain('scratch_reused');
    expect(second.votes).toBeNull();
  });
  it('B a caller-provided scratch set is used as is and a fresh deps object starts empty', async () => {
    const fixed = { cwd: 'cwd-shared', home: 'home-x', session: 'session-x', empty: true };
    const scenario: Scenario = ({ clean }) => ({
      ...clean,
      isolation: { ...clean.isolation!, scratch: fixed },
    });
    const w = await world(scenario, { deps: { usedScratch: new Set(['cwd-shared']) } });
    expect(finalized(await run(w)).exclusions).toContain('scratch_reused');
    const fresh = await world(scenario);
    expect(finalized(await run(fresh)).outcome).toBe('completed');
  });
  it('B a contestant of the judge family is refused before any reservation', async () => {
    const w = await world();
    const sameFamily = w.store.addRun({ result: { servedModel: 'judge-same-family' } as never });
    const res = await run(w, {
      targetRunId: sameFamily.id,
      eligibility: {
        contestant: {
          servedModel: 'judge-same-family',
          cli: 'claude',
          observedModels: ['judge-same-family'],
        },
        packAuthorFamily: 'openai',
      },
    });
    expect(res).toMatchObject({ status: 'refused', code: 'family_excluded' });
    refusedBeforeSpend(w);
  });
  it('B a judge of the pack author family is refused before any reservation', async () => {
    const w = await world();
    const res = await run(w, { eligibility: { ...eligibility, packAuthorFamily: 'zai' } });
    expect(res).toMatchObject({ status: 'refused', code: 'family_excluded' });
    refusedBeforeSpend(w);
  });
});

describe('C bounds', () => {
  it('C timeout -> timed_out with response and usage retained', async () => {
    const w = await world(ending('deadline'));
    const r = finalized(await run(w));
    expect(r.outcome).toBe('timed_out');
    expect(r.rawResponse).not.toBeNull();
    expect(r.usage).not.toBeNull();
    expect(r.votes).toBeNull();
    notZero(r);
  });
  it('C output overflow -> failed output_overflow', async () => {
    const r = finalized(await run(await world(ending('overflow'))));
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toContain('output_overflow');
  });
  it('C unverified cleanup and a foreign removal are excluded', async () => {
    const unverified = finalized(
      await run(
        await world(
          withOutcome({
            evidence: invocationEvidence({ cleanup: { status: 'unknown', id: 'ctr-1' } }),
          }),
        ),
      ),
    );
    expect(unverified.exclusions).toContain('cleanup_unverified');
    expect(unverified.votes).toBeNull();
    const foreign = finalized(
      await run(
        await world(({ clean }) => ({
          ...clean,
          isolation: {
            ...clean.isolation!,
            removed: {
              ...clean.isolation!.removed,
              containers: [...clean.isolation!.removed.containers, 'ctr-foreign'],
            },
          },
        })),
      ),
    );
    expect(foreign.exclusions).toContain('cleanup_foreign');
    expect(foreign.votes).toBeNull();
  });
  it('C a port that throws settles unknown with {null,null} and is never retried', async () => {
    const w = await world(() => {
      throw new Error('port down');
    });
    const r = finalized(await run(w));
    expect(r.outcome).toBe('unknown');
    expect(r.admissionUsage).toEqual({ tokens: null, usd: null });
    expect(w.port.executeCalls).toBe(1);
  });
  it('C a signal aborted during execute -> cancelled, usage not zero', async () => {
    const ac = new AbortController();
    const w = await world((ctx) => {
      ac.abort();
      return ending('cancel')(ctx);
    });
    const res = await run(w, { signal: ac.signal });
    const r = finalized(res);
    expect(r.outcome).toBe('cancelled');
    notZero(r);
    expect(w.port.executeCalls).toBe(1);
  });
  it('C a signal aborted after the reservation -> cancelled {0,0}, execute never called', async () => {
    const ac = new AbortController();
    const w = await world(undefined, {
      deps: {
        hooks: {
          at: (p) => {
            if (p === 'after_reserve') ac.abort();
          },
        },
      },
    });
    const r = finalized(await run(w, { signal: ac.signal }));
    expect(r.outcome).toBe('cancelled');
    expect(r.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    expect(w.port.executeCalls).toBe(0);
    expect(only(w)[0]!.dispatchedAt).toBeNull();
    expect(w.log).not.toContain('dispatch');
  });
  it('C a signal aborted before the call -> refused aborted, no row, no preflight, no execute', async () => {
    const ac = new AbortController();
    ac.abort();
    const w = await world();
    expect(code(await run(w, { signal: ac.signal }))).toBe('aborted');
    refusedBeforeSpend(w);
    expect(w.port.preflightCalls).toBe(0);
  });
  it.each([true, false])(
    'T871-review-2 abort during preflight (ready=%s) reserves nothing',
    async (ok) => {
      const ac = new AbortController();
      const w = await world();
      w.port.preflight = async () => {
        ac.abort();
        return ok ? { ok: true } : { ok: false, code: 'blocked' };
      };
      expect(code(await run(w, { signal: ac.signal }))).toBe('aborted');
      refusedBeforeSpend(w);
    },
  );
});

describe('D storage', () => {
  it('D the stored request is the authenticated manifest of the sources', async () => {
    const w = await world();
    await run(w);
    const expected = buildJudgeManifest({
      built,
      items: judgeItems(),
      profile: judgeProfile(),
      map: familyMap,
      rubricVersion: GRADER_VERSION,
      artifactRef: `artifact:blob:sha256:${built.promptSha256}`,
    });
    expect(canonicalJson(only(w)[0]!.request)).toBe(canonicalJson(expected));
  });
  it('D tampered items are refused as manifest_refused before any reservation', async () => {
    const w = await world();
    const mutate = (edit: (i: ReturnType<typeof judgeItems>) => void) => {
      const items = judgeItems();
      edit(items);
      return items;
    };
    const tampered: [string, ReturnType<typeof judgeItems>, string][] = [
      ['fact', mutate((i) => (i[0]!.fact = 'another fact')), 'request_mismatch'],
      [
        'grounding',
        mutate((i) => (i[1]!.grounding = { paths: ['x.ts'], identifiers: [] })),
        'request_mismatch',
      ],
      ['excerpt', mutate((i) => (i[0]!.excerpt = 'changed excerpt')), 'excerpt_mismatch'],
    ];
    for (const [, items, detail] of tampered) {
      expect(await run(w, { items })).toMatchObject({
        status: 'refused',
        code: 'manifest_refused',
        detail,
      });
      refusedBeforeSpend(w);
    }
  });
  it('D a rubric version other than the grader version is refused', async () => {
    const w = await world();
    expect(await run(w, { rubricVersion: 'rubric-x' })).toMatchObject({
      code: 'manifest_refused',
      detail: 'rubric_version',
    });
    refusedBeforeSpend(w);
  });
  it('D subscription evidence stores tokens with usd null; null usage stores {null,null}', async () => {
    const sub = finalized(
      await run(
        await world(({ clean }) => ({
          ...clean,
          provider: { ...clean.provider, authMode: 'subscription' },
        })),
      ),
    );
    expect(sub.admissionUsage.tokens).toBeGreaterThan(0);
    expect(sub.admissionUsage.usd).toBeNull();
    const none = finalized(await run(await world(withOutcome({ tokenUsage: null }))));
    expect(none.admissionUsage).toEqual({ tokens: null, usd: null });
  });
  it('D a sent observation never stores a zero over many evidence shapes', async () => {
    const shapes: Scenario[] = [
      withOutcome({ tokenUsage: usage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }) }),
      withOutcome({ tokenUsage: null }),
      ending('deadline'),
      ending('cancel'),
      ending('overflow'),
      withFacts({ network: 'host' as never }),
      ({ clean }) => ({ ...clean, provider: { ...clean.provider, chosen: null } }),
      () => {
        throw new Error('port down');
      },
    ];
    for (const s of shapes) notZero(finalized(await run(await world(s))));
  });
  describe('D replies', () => {
    const ids = () => built.permutation.map((p) => p.requestId);
    const reply = (verdicts: unknown) => JSON.stringify({ verdicts });
    const cases: [string, string][] = [
      ['invalid JSON', '{"verdicts":['],
      ['prose', 'I think they are all established.'],
      ['truncated', replyFor(built).slice(0, -8)],
      ['a missing id', reply([{ criterionId: ids()[0], verdict: 'established' }])],
      [
        'an extra id',
        reply([
          ...ids().map((criterionId) => ({ criterionId, verdict: 'established' })),
          { criterionId: 'q9999', verdict: 'established' },
        ]),
      ],
      [
        'an unknown verdict',
        reply(ids().map((criterionId) => ({ criterionId, verdict: 'maybe' }))),
      ],
    ];
    for (const [name, raw] of cases)
      it(`D ${name} -> failed reply_invalid, raw response retained`, async () => {
        const w = await world(withOutcome({ rawOutput: raw }));
        const r = finalized(await run(w));
        expect(r.outcome).toBe('failed');
        expect(r.exclusions).toContain('reply_invalid');
        expect(r.votes).toBeNull();
        expect(r.rawResponse).toEqual({
          artifactRef: `artifact:blob:sha256:${sha256(Buffer.from(raw))}`,
          sha256: sha256(Buffer.from(raw)),
        });
      });
    it('D an empty reply has nothing to retain and is failed, never a vote', async () => {
      const r = finalized(await run(await world(withOutcome({ rawOutput: '' }))));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain('environment_unverifiable');
      expect(r.rawResponse).toBeNull();
      expect(r.votes).toBeNull();
    });
    it('D an `unclear` verdict inside a valid reply is a stored vote', async () => {
      const raw = reply(ids().map((criterionId) => ({ criterionId, verdict: 'unclear' })));
      const r = finalized(await run(await world(withOutcome({ rawOutput: raw }))));
      expect(r.outcome).toBe('completed');
      expect(r.votes!.every((v) => v.verdict === 'unclear')).toBe(true);
    });
    it('D a reply over the injected replyLimits is failed', async () => {
      const w = await world(undefined, { deps: { replyLimits: { maxResponseBytes: 10 } } });
      const r = finalized(await run(w));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain('reply_invalid');
    });
    it('D a secret in the reply is secret_refused with no response and no trace', async () => {
      const secret = ['sk', '-', randomBytes(24).toString('hex')].join('');
      const w = await world(withOutcome({ rawOutput: `${replyFor(built)} ${secret}` }));
      const r = finalized(await run(w));
      expect(r.exclusions).toContain('secret_refused');
      expect(r).toMatchObject({
        secretRefusal: { rule: 'provider key', line: expect.any(Number) },
      });
      expect(r.rawResponse).toBeNull();
      expect(r.votes).toBeNull();
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(JSON.stringify(only(w))).not.toContain(secret);
    });
    it('D an oversized reply is output_overflow with no response', async () => {
      const artifacts = await openArtifacts({ blobBytes: Buffer.byteLength(built.prompt) + 64 });
      const raw = 'x'.repeat(Buffer.byteLength(built.prompt) + 128);
      const w = await world(withOutcome({ rawOutput: raw }), { artifacts });
      const r = finalized(await run(w));
      expect(r.exclusions).toContain('output_overflow');
      expect(r.rawResponse).toBeNull();
    });
  });
  it('D a reply store failure that is not a refusal still settles the paid observation', async () => {
    const real = await openArtifacts();
    let calls = 0;
    const flaky = {
      putBlob: async (bytes: Buffer) => {
        calls += 1;
        if (calls > 1) throw new Error('disk gone');
        return real.putBlob(bytes);
      },
    } as unknown as typeof real;
    const w = await world(undefined, { deps: { artifacts: flaky } });
    const r = finalized(await run(w));
    expect(r.exclusions).toContain('output_overflow');
    expect(r.rawResponse).toBeNull();
    expect(only(w)[0]!.result).not.toBeNull();
  });
  it('D the credential reference appears nowhere in what is stored, sent or published', async () => {
    const credentialRef = `ref-${randomBytes(16).toString('hex')}`;
    const artifacts = await openArtifacts();
    const w = await world(undefined, { artifacts });
    const res = await run(w, { profile: judgeProfile({ credentialRef }) });
    expect(finalized(res).outcome).toBe('completed');
    const row = only(w)[0]!;
    const spec = w.port.requests[0]!.spec;
    expect(JSON.stringify(row)).not.toContain(credentialRef);
    expect(JSON.stringify([spec.args, spec.env])).not.toContain(credentialRef);
    for (const ref of [row.request.artifactRef, row.result!.rawResponse!.artifactRef])
      expect((await artifacts.getBlob(ref)).toString('utf8')).not.toContain(credentialRef);
  });
});

describe('refusals before any spend', () => {
  it('experiment, slot, plan and profile checks', async () => {
    const w = await world();
    expect(
      code(await runJudgeObservation(w.deps, { ...w.input(), experimentId: randomUUID() })),
    ).toBe('experiment_missing');
    expect(code(await run(w, { slotId: 'nope' }))).toBe('slot_undeclared');
    expect(code(await run(w, { approvedPlanHash: 'f'.repeat(64) }))).toBe('plan_not_approved');
    expect(await run(w, { profile: {} })).toMatchObject({
      code: 'profile_refused',
      detail: 'invalid_profile',
    });
    w.store.status = 'cancelled';
    expect(code(await run(w))).toBe('experiment_not_open');
    refusedBeforeSpend(w);
    const bare = await world(undefined, {
      policy: { ...judgeExperimentPolicy(), admission: undefined },
    });
    expect(code(await run(bare))).toBe('admission_missing');
    refusedBeforeSpend(bare);
  });
  it('a spec the adapter cannot deliver tools-off is spec_refused', async () => {
    const w = await world();
    const res = await run(w, { profile: judgeProfile({ adapter: 'codex', cli: 'codex' }) });
    expect(res).toMatchObject({ status: 'refused', code: 'spec_refused' });
    refusedBeforeSpend(w);
  });
  it('a prompt the artifact store refuses is prompt_refused', async () => {
    const artifacts = await openArtifacts({ blobBytes: 100 });
    const w = await world(undefined, { artifacts });
    expect(await run(w)).toMatchObject({ code: 'prompt_refused', detail: 'too_large' });
    refusedBeforeSpend(w);
  });
  it('a prompt the secret scan refuses names the rule', async () => {
    const artifacts = {
      putBlob: async () => {
        throw new ArtifactRefusal('secret', undefined, { rule: 'provider key', line: 1 });
      },
    } as unknown as ArtifactStore;
    const w = await world(undefined, { artifacts });
    expect(await run(w)).toMatchObject({ code: 'prompt_refused', detail: 'secret_provider_key' });
    refusedBeforeSpend(w);
  });
  it('a preflight refusal leaves no reservation and no spend', async () => {
    const w = await world();
    w.port.preflightResult = { ok: false, code: 'no_auth' };
    expect(await run(w)).toMatchObject({
      status: 'refused',
      code: 'preflight_refused',
      detail: 'no_auth',
    });
    refusedBeforeSpend(w);
    expect(w.port.preflightCalls).toBe(1);
  });
});

describe('E redelivery, crash and recovery', () => {
  const crash = async (w: World, at: NonNullable<World['crashAt']>) => {
    w.crashAt = at;
    await expect(run(w)).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    w.deps = w.restart();
  };
  it('E a finalized slot is already_finalized and not sent again, whatever the status or plan', async () => {
    const w = await world();
    await run(w);
    w.store.status = 'cancelled';
    for (const over of [{}, { approvedPlanHash: 'f'.repeat(64) }]) {
      const res = await run(w, over);
      expect(res.status).toBe('already_finalized');
    }
    expect(w.port.executeCalls).toBe(1);
  });
  it('E crash at after_reserve: the rerun resumes the same reservation and sends once', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    expect(only(w)).toHaveLength(1);
    const id = only(w)[0]!.id;
    expect(w.port.executeCalls).toBe(0);
    const res = await run(w);
    expect(res).toMatchObject({ status: 'finalized', observationId: id });
    expect(w.port.executeCalls).toBe(1);
    expect(only(w)).toHaveLength(1);
  });
  for (const at of ['after_dispatch', 'after_execute', 'after_publish'] as const)
    it(`E crash at ${at}: never re-sent, the rerun is in_flight and recovery settles unknown`, async () => {
      const w = await world();
      await crash(w, at);
      const executed = at === 'after_dispatch' ? 0 : 1;
      expect(w.port.executeCalls).toBe(executed);
      expect(await run(w)).toMatchObject({ status: 'in_flight' });
      expect(w.port.executeCalls).toBe(executed);
      const report = await recoverJudgeObservations(w.deps, { experimentId: w.store.experimentId });
      expect(report.unknown).toEqual([only(w)[0]!.id]);
      const r = resultOf(w);
      expect(r.outcome).toBe('unknown');
      expect(r.admissionUsage).toEqual({ tokens: null, usd: null });
      expect(w.port.executeCalls).toBe(executed);
    });
  it('E two concurrent runs of one slot send exactly once', async () => {
    const w = await world();
    const results = await Promise.all([
      runJudgeObservation(w.restart(), w.input()),
      runJudgeObservation(w.restart(), w.input()),
    ]);
    expect(w.port.executeCalls).toBe(1);
    expect(results.filter((r) => r.status === 'finalized')).toHaveLength(1);
    expect(
      results.filter((r) => ['lost_claim', 'in_flight', 'already_finalized'].includes(r.status)),
    ).toHaveLength(1);
  });
  it('E recovery skips an unstamped row, never dispatches, counts a racing finalize', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    const report = await recoverJudgeObservations(w.deps, { experimentId: w.store.experimentId });
    expect(report).toEqual({
      finalized: [],
      unknown: [],
      skipped: [only(w)[0]!.id],
      live: [],
    });
    expect(w.log).not.toContain('dispatch');
    expect(only(w)[0]!.outcome).toBeNull();
    const racing = await world();
    await crash(racing, 'after_dispatch');
    racing.store.failNext('finalize', 'judge_already_finalized');
    const rep = await recoverJudgeObservations(racing.deps, {
      experimentId: racing.store.experimentId,
    });
    expect(rep.finalized).toEqual([only(racing)[0]!.id]);
    expect(rep.unknown).toEqual([]);
  });
  it('E recovery with a cutoff leaves a row stamped at or after it to its runner', async () => {
    const w = await world();
    await crash(w, 'after_dispatch');
    const row = only(w)[0]!;
    const report = await recoverJudgeObservations(w.deps, {
      experimentId: w.store.experimentId,
      stampedBefore: row.dispatchedAt!,
    });
    expect(report).toEqual({ finalized: [], unknown: [], skipped: [], live: [row.id] });
    expect(only(w)[0]!.outcome).toBeNull();
    const later = await recoverJudgeObservations(w.deps, {
      experimentId: w.store.experimentId,
      stampedBefore: new Date(Date.parse(row.dispatchedAt!) + 1).toISOString(),
    });
    expect(later).toEqual({ finalized: [], unknown: [row.id], skipped: [], live: [] });
    expect(resultOf(w).outcome).toBe('unknown');
  });
  it('E recovery refuses a malformed cutoff before reading any row', async () => {
    const w = await world();
    await crash(w, 'after_dispatch');
    for (const stampedBefore of ['', 'not-a-date']) {
      await expect(
        recoverJudgeObservations(w.deps, { experimentId: w.store.experimentId, stampedBefore }),
      ).rejects.toBeInstanceOf(JudgeRecoveryInputError);
    }
    expect(only(w)[0]!.outcome).toBeNull();
  });
  it('E cancel finalizes only unstamped rows as cancelled {0,0} and leaves the experiment open', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    w.crashAt = 'after_dispatch';
    await expect(run(w, { slotId: SLOTS.c1 })).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const res = await cancelJudgeObservations(w.deps, { experimentId: w.store.experimentId });
    expect(res).toEqual({ cancelled: 1 });
    const [unsent, stamped] = [
      only(w).find((r) => r.slotId === SLOTS.c0)!,
      only(w).find((r) => r.slotId === SLOTS.c1)!,
    ];
    expect(unsent.result!.outcome).toBe('cancelled');
    expect(unsent.result!.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    expect(stamped.outcome).toBeNull();
    expect(w.store.status).toBe('open');
    expect(w.port.executeCalls).toBe(0);
  });
  it('E cancel skips a row stamped since it was listed', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    const stale = await w.store.listUnfinalizedObservations(w.store.experimentId);
    await w.store.markObservationDispatched(stale[0]!.id);
    w.store.listUnfinalizedObservations = async () => stale;
    expect(await cancelJudgeObservations(w.deps, { experimentId: w.store.experimentId })).toEqual({
      cancelled: 0,
    });
  });
  it('E a stale read then judge_slot_taken re-classifies: resume sends once, stamped is in_flight', async () => {
    const stale = async (w: World) => {
      const real = w.store.getObservationBySlot.bind(w.store);
      let first = true;
      w.store.getObservationBySlot = async (e, s) => (first ? ((first = false), null) : real(e, s));
    };
    const a = await world();
    await crash(a, 'after_reserve');
    await stale(a);
    expect(finalized(await run(a)).outcome).toBe('completed');
    expect(a.port.executeCalls).toBe(1);
    const b = await world();
    await crash(b, 'after_dispatch');
    await stale(b);
    expect(await run(b)).toMatchObject({ status: 'in_flight' });
    expect(b.port.executeCalls).toBe(0);
  });
  it('E budget, envelope and status errors from reserve are refusals with their code', async () => {
    for (const c of [
      'admission_budget_exceeded',
      'admission_envelope_unknown',
      'experiment_not_open',
      'experiment_missing',
      'judge_slot_undeclared',
    ] as const) {
      const w = await world();
      w.store.failNext('reserve', c);
      expect(code(await run(w))).toBe(c);
      expect(w.port.executeCalls).toBe(0);
    }
  });
  it('E dispatch errors: lost claim, finalized elsewhere, experiment closed', async () => {
    const lost = await world();
    lost.store.failNext('dispatch', 'judge_already_dispatched');
    expect(code(await run(lost))).toBe('lost_claim');
    const done = await world();
    done.store.failNext('dispatch', 'judge_already_finalized');
    expect(code(await run(done))).toBe('already_finalized');
    const closed = await world();
    closed.store.failNext('dispatch', 'experiment_not_open');
    expect(code(await run(closed))).toBe('experiment_not_open');
    for (const w of [lost, done, closed]) expect(w.port.executeCalls).toBe(0);
  });
  it('E finalize errors: a stored different result is a conflict, a refused binding stays stamped', async () => {
    const conflict = await world();
    conflict.store.failNext('finalize', 'judge_already_finalized');
    expect(code(await run(conflict))).toBe('conflict');
    for (const c of ['judge_binding_mismatch', 'admission_usage_zero', 'judge_missing'] as const) {
      const w = await world();
      w.store.failNext('finalize', c);
      expect(await run(w)).toMatchObject({
        status: 'refused',
        code: 'finalize_refused',
        detail: c,
      });
      expect(only(w)[0]!.outcome).toBeNull();
      expect(w.port.executeCalls).toBe(1);
      await recoverJudgeObservations(w.deps, { experimentId: w.store.experimentId });
      expect(resultOf(w).outcome).toBe('unknown');
    }
  });
  it('E resuming with a different stored manifest is a conflict and sends nothing', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    const other = judgeBuilt(judgeItems(), 'seed-2');
    w.port.know(other);
    expect(await run(w, { built: other })).toMatchObject({ status: 'refused', code: 'conflict' });
    expect(w.port.executeCalls).toBe(0);
  });
  it('E resuming a reservation for a different target is a conflict and sends nothing', async () => {
    const w = await world();
    await crash(w, 'after_reserve');
    const b = w.store.addRun();
    expect(b.id).not.toBe(w.target);
    expect(await run(w, { targetRunId: b.id })).toMatchObject({
      status: 'refused',
      code: 'conflict',
    });
    expect(w.port.executeCalls).toBe(0);
    expect(only(w)[0]!.dispatchedAt).toBeNull();
  });
});

describe('F carry 40/42: the blind prompt wrapper', () => {
  const input = (over: Record<string, unknown> = {}) => ({
    context: 'synthetic context',
    seed: 'seed-1',
    identityEvidence: {
      contestant: { servedModel: CONTESTANT, family: 'anthropic' as const },
      packAuthorFamily: 'openai' as const,
      runLabels: [] as string[],
    },
    items: judgeItems(),
    ...over,
  });
  it('F a refusal is counted per cell and never thrown', () => {
    const tally = new JudgeRefusalTally();
    const unblinded = input({
      items: judgeItems().map((i, n) => (n === 0 ? { ...i, excerpt: 'asked claude about it' } : i)),
    });
    expect(buildBlindJudgePrompt(unblinded, { cellId: 'c1', tally, map: familyMap })).toEqual({
      ok: false,
      code: 'prompt_refused',
      reason: 'unblinded',
    });
    expect(
      buildBlindJudgePrompt(input(), {
        cellId: 'c1',
        tally,
        map: familyMap,
        options: { maxItems: 1 },
      }),
    ).toEqual({ ok: false, code: 'prompt_refused', reason: 'size' });
    expect(buildBlindJudgePrompt(input(), { cellId: 'c2', tally, map: familyMap }).ok).toBe(true);
    expect(tally.counts()).toEqual({ c1: { prompt_refused: 2 } });
  });
  it('F too many labels is labels_unbounded before C1 is called; hidden labels count too', () => {
    const tally = new JudgeRefusalTally();
    const labelled = input({
      identityEvidence: { ...input().identityEvidence, runLabels: ['alpha', 'beta'] },
    });
    expect(
      buildBlindJudgePrompt(labelled, { cellId: 'c1', tally, map: familyMap, maxLabels: 1 }),
    ).toEqual({
      ok: false,
      code: 'labels_unbounded',
    });
    expect(
      buildBlindJudgePrompt(input({ hiddenLabels: ['a', 'b'] }), {
        cellId: 'c1',
        tally,
        map: familyMap,
        maxLabels: 1,
      }),
    ).toEqual({ ok: false, code: 'labels_unbounded' });
    expect(
      buildBlindJudgePrompt(labelled, { cellId: 'c1', tally, map: familyMap, maxLabels: 2 }).ok,
    ).toBe(true);
    expect(tally.counts()).toEqual({ c1: { labels_unbounded: 2 } });
  });
  it('F JUDGE_LABEL_LIMIT is 64', () => {
    expect(JUDGE_LABEL_LIMIT).toBe(64);
  });
  it('F a programming fault is rethrown, not counted', () => {
    const tally = new JudgeRefusalTally();
    expect(() =>
      buildBlindJudgePrompt(input({ seed: undefined }), { cellId: 'c1', tally, map: familyMap }),
    ).toThrow(TypeError);
    expect(tally.counts()).toEqual({});
  });
});

it.each(['runtime_mismatch', 'child_refused', 'child_ready_timeout'] as const)(
  'judge admission persists and reports %s without child text',
  async (code) => {
    const w = await world(() => {
      throw code === 'runtime_mismatch'
        ? new CohortRefusal(code, ['process.node'])
        : new ChildLaunchError(code, 'private child text');
    });
    const result = await run(w);
    expect(result).toMatchObject({ status: 'refused', code });
    expect(resultOf(w).exclusions).toContain(code);
    expect(JSON.stringify(result)).not.toContain('private child text');
  },
);
