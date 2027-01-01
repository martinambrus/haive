import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  judgeResultSchema,
  observationIdentitySchema,
  type JudgeResult,
} from '@haive/module-benchmarks/judge';
import { idSchema } from '@haive/module-benchmarks/contracts';
import { assertSafeData } from '@haive/module-benchmarks/pack-codec';
import {
  JUDGE_VIOLATIONS,
  checkJudgeProfile,
  type JudgeIsolationFacts,
  type JudgeViolation,
} from '../src/benchmark/judge-exec.js';
import {
  judgeServedModels,
  settleJudge,
  settleJudgeLost,
  settleJudgeSafely,
  settleJudgeUnsent,
  verifyJudgeCleanup,
  verifyJudgeIdentity,
  verifyJudgeIsolation,
  verifyJudgeTools,
} from '../src/benchmark/judge-evidence.js';
import { buildModelIdentity } from '../src/queues/cli-exec/model-identity.js';
import type { SettledOutcome } from '../src/benchmark/settlement.js';
import {
  CONTESTANT,
  END,
  SERVED,
  SHARED_VOLUME,
  STAMP,
  buildFamilyMap,
  builtPrompt,
  cleanOutcome,
  cleanToolUsage,
  execEvidence,
  familyMap,
  inputWith,
  inputWithReply,
  invocationEvidence,
  isolationFacts,
  judgeProfile,
  replyFor,
  responseOf,
  settlementInput,
  usage,
  verifiedPolicy,
} from './support/benchmark-judge-evidence-fixture.js';

beforeAll(() => {
  builtPrompt();
});

it('T871-G judge settlement prices the requested model when served is absent', () => {
  const outcome = cleanOutcome();
  outcome.modelIdentity = { ...outcome.modelIdentity!, served: null, requested: 'cli-default' };
  const input = settlementInput({ evidence: execEvidence({ outcome }) });
  const result = settleJudge(input);
  expect(result.cost).toMatchObject({ cost: { modelKey: input.profile.requestedModel } });
});

const ctx = () => ({
  profile: judgeProfile(),
  usedScratch: new Set<string>(),
  sharedReadOnlyVolumes: [SHARED_VOLUME],
  promptSha256: builtPrompt().promptSha256,
});
const identityInput = (outcome: SettledOutcome, over: Record<string, unknown> = {}) => ({
  profile: judgeProfile(),
  outcome,
  map: familyMap,
  promptSha256: builtPrompt().promptSha256,
  rubricVersion: 'rubric-1',
  repeatIndex: 0 as const,
  eligibility: {
    contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
    packAuthorFamily: 'openai' as const,
  },
  ...over,
});
const served = (...models: string[]) =>
  models.map((model) => ({ channel: 'served' as const, model, source: 'stream-json' as const }));
const sorted = (xs: string[]) => [...new Set(xs)].sort();
function parsed(r: JudgeResult): JudgeResult {
  return judgeResultSchema.parse(r);
}

describe('identity (I1-I8)', () => {
  it('I1 exact match is ok and binds identity fields and the family map hash', () => {
    const v = verifyJudgeIdentity(identityInput(cleanOutcome()));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(() => observationIdentitySchema.parse(v.identity)).not.toThrow();
    expect(v.identity).toEqual({
      servedModel: SERVED,
      family: 'zai',
      familyMapVersion: familyMap.version,
      familyMapSha256: familyMap.sha256,
      cli: 'claude',
      adapter: 'claude-code',
      promptSha256: builtPrompt().promptSha256,
      rubricVersion: 'rubric-1',
      repeatIndex: 0,
    });
    expect(v.observedModels).toEqual([SERVED]);
  });
  it('I2 a served model outside the map is unknown_model', () => {
    const o = cleanOutcome({
      evidence: invocationEvidence({ models: served('mystery-model') }),
      modelIdentity: {
        requested: SERVED,
        served: 'mystery-model',
        billed: [],
        source: 'stream-json',
        match: 'exact',
      },
    });
    const v = verifyJudgeIdentity(identityInput(o));
    expect(v).toMatchObject({ ok: false, violations: ['unknown_model'] });
  });
  it('I3 a known but different model is reroute', () => {
    const o = cleanOutcome({
      evidence: invocationEvidence({ models: served('judge-served-b') }),
      modelIdentity: {
        requested: SERVED,
        served: 'judge-served-b',
        billed: [],
        source: 'stream-json',
        match: 'exact',
      },
    });
    expect(verifyJudgeIdentity(identityInput(o))).toMatchObject({
      ok: false,
      violations: ['reroute'],
    });
  });
  it('I3b a different served string with match differs is reroute', () => {
    const o = cleanOutcome({
      evidence: invocationEvidence({ models: served(CONTESTANT) }),
      modelIdentity: buildModelIdentity({
        stream: { requested: 'judge-requested-a', served: CONTESTANT, billed: [] },
      }),
    });
    expect(o.modelIdentity?.match).toBe('differs');
    expect(verifyJudgeIdentity(identityInput(o))).toMatchObject({
      ok: false,
      violations: ['reroute'],
    });
    const r = parsed(settleJudge(settlementInput({ evidence: execEvidence({ outcome: o }) })));
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toContain('reroute');
  });
  it('I3c the reviewed requested-to-served binding is not a reroute', () => {
    const o = cleanOutcome({
      modelIdentity: buildModelIdentity({
        stream: { requested: 'judge-requested-a', served: SERVED, billed: [] },
      }),
    });
    expect(o.modelIdentity?.match).toBe('differs');
    expect(verifyJudgeIdentity(identityInput(o))).toMatchObject({ ok: true });
    const r = parsed(settleJudge(settlementInput({ evidence: execEvidence({ outcome: o }) })));
    expect(r.outcome).toBe('completed');
    expect(r.exclusions).not.toContain('reroute');
  });
  it('I4 requested-only, billed-only and label-only transcripts never earn a family', () => {
    for (const channel of ['requested', 'billed', 'label', 'used'] as const) {
      const o = cleanOutcome({
        evidence: invocationEvidence({
          models: [{ channel, model: SERVED, source: 'stream-json' }],
        }),
        modelIdentity: {
          requested: SERVED,
          served: null,
          billed: [],
          source: 'provider-config',
          match: 'unknown',
        } as never,
      });
      expect(verifyJudgeIdentity(identityInput(o)), channel).toMatchObject({
        ok: false,
        violations: ['identity_unknown'],
      });
    }
  });
  it('I5 a mixed transcript is refused even when the LAST served model matches', () => {
    const o = cleanOutcome({
      evidence: invocationEvidence({ models: served('judge-served-b', SERVED) }),
    });
    expect(o.modelIdentity?.served).toBe(SERVED);
    const v = verifyJudgeIdentity(identityInput(o));
    expect(v).toMatchObject({ ok: false, violations: ['mixed_model'] });
    expect(v.observedModels).toEqual(['judge-served-b', SERVED]);
  });
  it('I6 modelIdentity.served null with the served entry in evidence is ok', () => {
    const o = cleanOutcome({
      modelIdentity: {
        requested: SERVED,
        served: null,
        billed: [],
        source: 'stream-json',
        match: 'unknown',
      } as never,
    });
    expect(verifyJudgeIdentity(identityInput(o)).ok).toBe(true);
  });
  it('I7 zero served entries and a null modelIdentity.served is identity_unknown', () => {
    const o = cleanOutcome({
      evidence: invocationEvidence({ models: [] }),
      modelIdentity: {
        requested: SERVED,
        served: null,
        billed: [],
        source: 'stream-json',
        match: 'unknown',
      } as never,
    });
    expect(verifyJudgeIdentity(identityInput(o))).toMatchObject({
      ok: false,
      violations: ['identity_unknown'],
      observedModels: [],
    });
  });
  it('I8 family excluded: not allowed, same as contestant, same as pack author', () => {
    const asServed = (m: string) =>
      cleanOutcome({
        evidence: invocationEvidence({ models: served(m) }),
        modelIdentity: {
          requested: m,
          served: m,
          billed: [],
          source: 'stream-json',
          match: 'exact',
        },
      });
    const notAllowed = verifyJudgeIdentity(
      identityInput(asServed('judge-anthropic'), {
        profile: judgeProfile({ servedModel: 'judge-anthropic' }),
      }),
    );
    expect(notAllowed).toMatchObject({ ok: false, violations: ['family_excluded'] });
    const sameContestant = verifyJudgeIdentity(
      identityInput(cleanOutcome(), {
        eligibility: {
          contestant: {
            servedModel: 'contestant-zai',
            cli: 'claude',
            observedModels: ['contestant-zai'],
          },
          packAuthorFamily: 'openai',
        },
      }),
    );
    expect(sameContestant).toMatchObject({ ok: false, violations: ['family_excluded'] });
    const sameAuthor = verifyJudgeIdentity(
      identityInput(cleanOutcome(), {
        eligibility: {
          contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
          packAuthorFamily: 'zai',
        },
      }),
    );
    expect(sameAuthor).toMatchObject({ ok: false, violations: ['family_excluded'] });
  });
  it('I9 a changed family map hash is refused as unknown_model, never granted', () => {
    const tampered = { ...familyMap, sha256: 'd'.repeat(64) };
    expect(verifyJudgeIdentity(identityInput(cleanOutcome(), { map: tampered }))).toMatchObject({
      ok: false,
      violations: ['unknown_model'],
    });
  });
  it('judgeServedModels: whole transcript, first-seen order, plus modelIdentity.served when new', () => {
    expect(judgeServedModels(null)).toEqual([]);
    const o = cleanOutcome({
      evidence: invocationEvidence({
        models: [
          ...served('x', 'y', 'x'),
          { channel: 'billed', model: 'z', source: 'stream-json' },
        ],
      }),
    });
    expect(judgeServedModels(o)).toEqual(['x', 'y', SERVED]);
  });
});

describe('tools (T1-T7)', () => {
  const tools = (over: Record<string, unknown>) =>
    cleanOutcome({ toolUsage: { ...cleanToolUsage(), ...over } as never });
  it('T1 clean passes; null outcome is unverified', () => {
    expect(verifyJudgeTools(cleanOutcome())).toEqual([]);
    expect(verifyJudgeTools(null)).toEqual(['tools_unverified']);
  });
  it('T2 a Read in tools is tools_used', () => {
    expect(verifyJudgeTools(tools({ tools: { Read: 1 } }))).toEqual(['tools_used']);
  });
  it('T3 loaded.toolCount 3 is tools_loaded', () => {
    const loaded = { agents: [], skills: [], mcpServers: [], toolCount: 3 };
    expect(verifyJudgeTools(tools({ loaded }))).toEqual(['tools_loaded']);
  });
  it('T4 an mcp call, a loaded mcp server and a non-empty inventory are each mcp_not_empty', () => {
    expect(verifyJudgeTools(tools({ mcp: [{ server: 's', tool: 't', calls: 1 }] }))).toContain(
      'mcp_not_empty',
    );
    const loaded = { agents: [], skills: [], mcpServers: ['s'], toolCount: 0 };
    expect(verifyJudgeTools(tools({ loaded }))).toEqual(['mcp_not_empty']);
    const o = cleanOutcome({ transportPolicy: { ...verifiedPolicy(), mcpInventory: ['s'] } });
    expect(verifyJudgeTools(o)).toEqual(['mcp_not_empty']);
  });
  it('T5 subagents, skills and agents touched are tools_used', () => {
    expect(verifyJudgeTools(tools({ subagents: [{ type: null, calls: 1 }] }))).toEqual([
      'tools_used',
    ]);
    expect(
      verifyJudgeTools(tools({ skills: { invoked: [{ id: 'a', calls: 1 }], read: [] } })),
    ).toEqual(['tools_used']);
    expect(
      verifyJudgeTools(tools({ agents: { assigned: [], read: [{ id: 'a', reads: 1 }] } })),
    ).toEqual(['tools_used']);
  });
  it('T6 coverage none, toolUsage null or absent, loaded null are tools_unverified', () => {
    expect(verifyJudgeTools(tools({ coverage: 'none' }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(tools({ coverage: 'partial' }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(cleanOutcome({ toolUsage: null }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(cleanOutcome({ toolUsage: undefined }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(tools({ loaded: null }))).toEqual(['tools_unverified']);
  });
  it('T7 policy proof missing or weak is tools_unverified', () => {
    const weak = (over: Record<string, unknown>) =>
      cleanOutcome({ transportPolicy: { ...verifiedPolicy(), ...over } as never });
    expect(verifyJudgeTools(weak({ enforcement: 'unverifiable' }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(weak({ toolsOff: false }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(weak({ mcpInventory: null }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(weak({ nativeWebDenials: [] }))).toEqual(['tools_unverified']);
    expect(verifyJudgeTools(cleanOutcome({ transportPolicy: undefined }))).toEqual([
      'tools_unverified',
    ]);
  });
});

describe('sandbox call count', () => {
  it('counts explicit sandbox ids separately from leaked support containers', () => {
    const facts = isolationFacts({
      sandboxContainers: ['ctr-1'],
      created: { containers: ['ctr-1', 'store-1'], volumes: ['lease-vol-1'] },
    });
    expect(verifyJudgeIsolation(facts, ctx())).toEqual([]);
    expect(verifyJudgeCleanup(cleanOutcome(), facts)).toEqual(['cleanup_unverified']);
  });

  it.each([[], ['ctr-1', 'ctr-1'], ['foreign']])(
    'refuses a missing, repeated or uncreated sandbox: %j',
    (...sandboxContainers) => {
      const facts = isolationFacts({ sandboxContainers });
      expect(verifyJudgeIsolation(facts, ctx())).toContain('not_single_call');
    },
  );
});

describe('cleanup (C1-C4)', () => {
  const facts = () => isolationFacts();
  it('C1 clean passes; null outcome yields nothing', () => {
    expect(verifyJudgeCleanup(cleanOutcome(), facts())).toEqual([]);
    expect(verifyJudgeCleanup(null, facts())).toEqual([]);
  });
  it('C2 cleanup not verified-absent or a cleanup failure is cleanup_unverified', () => {
    const unknown = cleanOutcome({
      evidence: invocationEvidence({ cleanup: { status: 'unknown', id: 'ctr-1' } }),
    });
    expect(verifyJudgeCleanup(unknown, facts())).toEqual(['cleanup_unverified']);
    const failed = cleanOutcome({
      evidence: invocationEvidence({ cleanupFailures: ['runtime-cleanup'] }),
    });
    expect(verifyJudgeCleanup(failed, facts())).toEqual(['cleanup_unverified']);
    expect(verifyJudgeCleanup(cleanOutcome({ evidence: undefined }), null)).toEqual([
      'cleanup_unverified',
    ]);
  });
  it('C3 a verified container the call did not create, or a removed id it did not create, is cleanup_foreign', () => {
    const foreign = cleanOutcome({
      evidence: invocationEvidence({ cleanup: { status: 'verified-absent', id: 'other' } }),
    });
    expect(verifyJudgeCleanup(foreign, facts())).toEqual(['cleanup_foreign']);
    const removedExtra = isolationFacts({
      removed: { containers: ['ctr-1', 'other'], volumes: ['lease-vol-1'] },
    });
    expect(verifyJudgeCleanup(cleanOutcome(), removedExtra)).toEqual(['cleanup_foreign']);
    const volExtra = isolationFacts({
      removed: { containers: ['ctr-1'], volumes: ['lease-vol-1', 'haive-keys'] },
    });
    expect(verifyJudgeCleanup(cleanOutcome(), volExtra)).toEqual(['cleanup_foreign']);
  });
  it('C5 a verified-absent proof that names no container is cleanup_unverified, not a pass', () => {
    const idless = cleanOutcome({
      evidence: invocationEvidence({ cleanup: { status: 'verified-absent' } }),
    });
    const one = isolationFacts({
      created: { containers: ['c1'], volumes: ['lease-vol-1'] },
      removed: { containers: ['c1'], volumes: ['lease-vol-1'] },
    });
    expect(verifyJudgeCleanup(idless, one)).toEqual(['cleanup_unverified']);
    const r = settleJudge(
      settlementInput({ evidence: execEvidence({ outcome: idless, isolation: one }) }),
    );
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toEqual(['cleanup_unverified']);
    expect(r.votes).toBeNull();
  });
  it('C4 a created container or volume that was not removed is cleanup_unverified', () => {
    const keptVol = isolationFacts({ removed: { containers: ['ctr-1'], volumes: [] } });
    expect(verifyJudgeCleanup(cleanOutcome(), keptVol)).toEqual(['cleanup_unverified']);
    const keptCtr = isolationFacts({ removed: { containers: [], volumes: ['lease-vol-1'] } });
    expect(verifyJudgeCleanup(cleanOutcome(), keptCtr)).toEqual(['cleanup_unverified']);
  });
});

describe('isolation (O1-O8)', () => {
  const mutate = (over: Partial<JudgeIsolationFacts>) =>
    verifyJudgeIsolation(isolationFacts(over), ctx());
  it('O1 clean facts pass and the context is not mutated', () => {
    const c = ctx();
    const before = JSON.stringify([[...c.usedScratch], c.sharedReadOnlyVolumes]);
    expect(verifyJudgeIsolation(isolationFacts(), c)).toEqual([]);
    expect(JSON.stringify([[...c.usedScratch], c.sharedReadOnlyVolumes])).toBe(before);
  });
  it('O2 null facts are isolation_missing', () => {
    expect(verifyJudgeIsolation(null, ctx())).toEqual(['isolation_missing']);
  });
  it('O3 each steering flag is steering_present', () => {
    for (const k of ['steerable', 'stdinInitial', 'interactive'] as const) {
      const steering = { steerable: false, stdinInitial: false, interactive: false, [k]: true };
      expect(mutate({ steering }), k).toEqual(['steering_present']);
    }
  });
  it('O4 configured mcp is mcp_not_empty and an open network is network_open', () => {
    expect(mutate({ mcp: { configured: ['s'] } })).toEqual(['mcp_not_empty']);
    expect(mutate({ network: 'bridge' as never })).toEqual(['network_open']);
  });
  it('O5 a non-empty scratch is scratch_not_empty', () => {
    const base = isolationFacts();
    expect(mutate({ scratch: { ...base.scratch, empty: false } })).toEqual(['scratch_not_empty']);
  });
  it('O6 scratch ids reused across two calls are scratch_reused (cwd, home and session each)', () => {
    const first = isolationFacts();
    const used = new Set([first.scratch.cwd, first.scratch.home, first.scratch.session]);
    for (const k of ['cwd', 'home', 'session'] as const) {
      const next = isolationFacts();
      const reuse = { ...next, scratch: { ...next.scratch, [k]: first.scratch[k] } };
      expect(
        verifyJudgeIsolation(reuse, {
          ...ctx(),
          usedScratch: used,
          sharedReadOnlyVolumes: [],
          promptSha256: builtPrompt().promptSha256,
        }),
        k,
      ).toEqual(['scratch_reused']);
    }
    expect(
      verifyJudgeIsolation(isolationFacts(), {
        ...ctx(),
        usedScratch: used,
        sharedReadOnlyVolumes: [],
        promptSha256: builtPrompt().promptSha256,
      }),
    ).toEqual([]);
  });
  it('O7 binds and foreign volumes are mount_forbidden; tmpfs, created and shared RO volumes pass', () => {
    const m = (kind: 'bind' | 'volume' | 'tmpfs', source: string | null, readOnly = false) => ({
      kind,
      source,
      target: '/x',
      readOnly,
    });
    expect(mutate({ mounts: [m('bind', '/srv/keys')] })).toEqual(['mount_forbidden']);
    expect(mutate({ mounts: [m('bind', '/srv/keys', true)] })).toEqual(['mount_forbidden']);
    expect(mutate({ mounts: [m('volume', 'haive-artifacts')] })).toEqual(['mount_forbidden']);
    expect(mutate({ mounts: [m('volume', SHARED_VOLUME, false)] })).toEqual(['mount_forbidden']);
    expect(mutate({ mounts: [m('volume', SHARED_VOLUME, true), m('tmpfs', null)] })).toEqual([]);
    expect(mutate({ mounts: [m('volume', null)] })).toEqual(['mount_forbidden']);
  });
  it('O9 the delivered prompt hash must equal the built one; null or different is prompt_mismatch', () => {
    expect(mutate({ delivered: { promptSha256: 'e'.repeat(64) } })).toEqual(['prompt_mismatch']);
    expect(mutate({ delivered: { promptSha256: null } })).toEqual(['prompt_mismatch']);
    expect(mutate({})).toEqual([]);
  });
  it('O10 exactly one created container: two or zero is not_single_call', () => {
    const base = isolationFacts();
    expect(
      mutate({ created: { containers: ['ctr-1', 'ctr-2'], volumes: base.created.volumes } }),
    ).toEqual(['not_single_call']);
    expect(mutate({ created: { containers: [], volumes: base.created.volumes } })).toEqual([
      'not_single_call',
    ]);
    expect(JUDGE_VIOLATIONS.at(-1)).toBe('host_reachable');
  });
  it('O11 the created image id and config digest must equal the profile; null or different is a mismatch', () => {
    const p = judgeProfile();
    const other = 'f'.repeat(64);
    expect(mutate({ image: { id: `sha256:${other}`, configSha256: p.configSha256 } })).toEqual([
      'image_mismatch',
    ]);
    expect(mutate({ image: { id: null, configSha256: p.configSha256 } })).toEqual([
      'image_mismatch',
    ]);
    expect(mutate({ image: { id: p.imageIdentity, configSha256: other } })).toEqual([
      'config_mismatch',
    ]);
    expect(mutate({ image: { id: p.imageIdentity, configSha256: null } })).toEqual([
      'config_mismatch',
    ]);
  });
  it('O12 an image or config mismatch settles failed with that exclusion and no vote', () => {
    const p = judgeProfile();
    const cases = [
      ['image_mismatch', { id: `sha256:${'f'.repeat(64)}`, configSha256: p.configSha256 }],
      ['image_mismatch', { id: null, configSha256: p.configSha256 }],
      ['config_mismatch', { id: p.imageIdentity, configSha256: 'f'.repeat(64) }],
      ['config_mismatch', { id: p.imageIdentity, configSha256: null }],
    ] as const;
    for (const [code, image] of cases) {
      const r = settleJudge(
        settlementInput({ evidence: execEvidence({ isolation: isolationFacts({ image }) }) }),
      );
      expect(r.outcome, code).toBe('failed');
      expect(r.exclusions, code).toEqual([code]);
      expect(r.votes, code).toBeNull();
    }
  });
  it('O8 violations are unique and in JUDGE_VIOLATIONS order', () => {
    const base = isolationFacts();
    const r = verifyJudgeIsolation(
      isolationFacts({
        network: 'host' as never,
        mcp: { configured: ['s'] },
        steering: { steerable: true, stdinInitial: true, interactive: true },
        scratch: { ...base.scratch, empty: false },
        mounts: [
          { kind: 'bind', source: '/a', target: '/a', readOnly: false },
          { kind: 'bind', source: '/b', target: '/b', readOnly: false },
        ],
      }),
      ctx(),
    );
    expect(r).toEqual(
      [
        'steering_present',
        'mount_forbidden',
        'network_open',
        'scratch_not_empty',
        'mcp_not_empty',
      ].sort(
        (a, b) =>
          JUDGE_VIOLATIONS.indexOf(a as JudgeViolation) -
          JUDGE_VIOLATIONS.indexOf(b as JudgeViolation),
      ),
    );
  });
});

describe('gateway network fact (G1-G5)', () => {
  const hex = () => randomBytes(32).toString('hex');
  const egressHash = hex();
  const gateway = (over: Record<string, unknown> = {}) => ({
    mode: 'gateway' as const,
    network: 'judge-net-1',
    internal: true,
    hostAddress: 'inhibited' as const,
    gatewayContainerId: hex(),
    allowlistHash: egressHash,
    proxyEnv: { HTTPS_PROXY: 'http://gw:3128' },
    ...over,
  });
  const gctx = (profile = judgeProfile({ egressHash })) => ({ ...ctx(), profile });
  const verify = (network: unknown, c = gctx()) =>
    verifyJudgeIsolation(isolationFacts({ network: network as never }), c);
  it('G1 a correct gateway fact and mode none verify clean', () => {
    expect(verify(gateway())).toEqual([]);
    expect(verify({ mode: 'none' })).toEqual([]);
  });
  it('G2 each weak or malformed network fact gives exactly its code', () => {
    expect(verify(gateway({ internal: false }))).toEqual(['network_open']);
    expect(verify(gateway({ hostAddress: 'present' }))).toEqual(['host_reachable']);
    expect(verify(gateway({ allowlistHash: hex() }))).toEqual(['egress_mismatch']);
    expect(verify(gateway(), gctx(judgeProfile()))).toEqual(['egress_mismatch']);
    expect(verify('bridge')).toEqual(['network_open']);
    expect(verify('none')).toEqual(['network_open']);
    expect(verify(null)).toEqual(['network_open']);
    expect(verify({ mode: 'other' })).toEqual(['network_open']);
    const { gatewayContainerId: _omitted, ...missing } = gateway();
    expect(verify(missing)).toEqual(['network_open']);
  });
  it.each([
    ['an empty network name', { network: '' }],
    ['a non-boolean internal', { internal: 'yes' }],
    ['an unknown hostAddress', { hostAddress: 'maybe' }],
    ['a gateway id that is not a sha256 hex', { gatewayContainerId: 'gw-1' }],
    ['an allowlist hash that is not a sha256 hex', { allowlistHash: 'abc' }],
    ['a proxyEnv value that is not a string', { proxyEnv: { HTTPS_PROXY: 1 } }],
    ['a proxyEnv that is an array', { proxyEnv: [] }],
    ['a proxyEnv that is null', { proxyEnv: null }],
    ['an unknown mode with every field present', { mode: 'tunnel' }],
  ])('G2b %s is network_open', (_name, over) => {
    expect(verify(gateway(over))).toEqual(['network_open']);
  });
  it('G3 created and removed networks follow the container and volume rules', () => {
    const base = isolationFacts();
    const kept = isolationFacts({ created: { ...base.created, networks: ['net-1'] } });
    expect(verifyJudgeCleanup(cleanOutcome(), kept)).toEqual(['cleanup_unverified']);
    const foreign = isolationFacts({ removed: { ...base.removed, networks: ['net-1'] } });
    expect(verifyJudgeCleanup(cleanOutcome(), foreign)).toEqual(['cleanup_foreign']);
    const both = isolationFacts({
      created: { ...base.created, networks: ['net-1'] },
      removed: { ...base.removed, networks: ['net-1'] },
    });
    expect(verifyJudgeCleanup(cleanOutcome(), both)).toEqual([]);
    expect(verifyJudgeCleanup(cleanOutcome(), base)).toEqual([]);
  });
  it('G4 through settleJudge an open gateway fails and a clean one adds no exclusion', () => {
    const run = (network: unknown) =>
      parsed(
        settleJudge(
          settlementInput({
            profile: judgeProfile({ egressHash }),
            evidence: execEvidence({ isolation: isolationFacts({ network: network as never }) }),
          }),
        ),
      );
    const open = run(gateway({ internal: false }));
    expect(open.outcome).toBe('failed');
    expect(open.exclusions).toContain('network_open');
    const clean = run(gateway());
    expect(clean.exclusions).not.toContain('network_open');
    expect(clean.exclusions).not.toContain('host_reachable');
    expect(clean.exclusions).not.toContain('egress_mismatch');
  });
  it('G5 the profile validator accepts a valid egressHash, refuses a malformed one', () => {
    const base = judgeProfile();
    expect(checkJudgeProfile({ ...base, egressHash }, familyMap)).toEqual({
      ok: true,
      profile: { ...base, egressHash },
    });
    expect(checkJudgeProfile({ ...base, egressHash: 'abc' }, familyMap)).toEqual({
      ok: false,
      code: 'invalid_profile',
    });
    expect(checkJudgeProfile(base, familyMap)).toEqual({ ok: true, profile: base });
  });
});

describe('settlement (R1-R13)', () => {
  const anyZero = (r: JudgeResult) => r.admissionUsage.tokens === 0 || r.admissionUsage.usd === 0;
  it('R1 a clean call completes with votes keyed by request id, identity bound and measurements kept', () => {
    const e = settlementInput();
    const r = parsed(settleJudge(e));
    expect(r.outcome).toBe('completed');
    expect(r.exclusions).toEqual([]);
    expect(r.votes).toEqual(
      builtPrompt().permutation.map((p) => ({ criterionId: p.requestId, verdict: 'established' })),
    );
    expect(r.votes!.every((v) => /^q\d{4}$/.test(v.criterionId))).toBe(true);
    expect(r.identity).toMatchObject({
      servedModel: SERVED,
      familyMapSha256: familyMap.sha256,
      promptSha256: builtPrompt().promptSha256,
      repeatIndex: 0,
    });
    expect(r.rawResponse).toEqual(e.response);
    expect(r.observedModels).toEqual([SERVED]);
    expect(r.startedAt).toBe(STAMP);
    expect(r.usage).not.toBeNull();
    expect(r.cost).not.toBeNull();
    expect(r.tools).toMatchObject({
      toolUsage: { coverage: 'full' },
      transportPolicy: { toolsOff: true },
    });
    expect(r.effortDecision).toEqual({ level: 'high', source: 'step' });
  });
  it('R2 metered, subscription and tokens-only admission', () => {
    const metered = settleJudge(settlementInput());
    expect(metered.admissionUsage.tokens).toBeGreaterThan(0);
    expect(metered.admissionUsage.usd).toBeGreaterThan(0);
    const sub = settleJudge(
      settlementInput({
        evidence: execEvidence({
          provider: {
            name: 'claude-code',
            authMode: 'subscription',
            cacheTtl: '5m',
            chosen: execEvidence().provider.chosen,
          },
        }),
      }),
    );
    expect(sub.admissionUsage.tokens).toBeGreaterThan(0);
    expect(sub.admissionUsage.usd).toBeNull();
    const tokensOnly = settleJudge(
      settlementInput({
        evidence: execEvidence({
          provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: null },
        }),
      }),
    );
    expect(tokensOnly.admissionUsage.tokens).toBeGreaterThan(0);
    expect(tokensOnly.admissionUsage.usd).toBeNull();
  });
  const ending = (cause: 'deadline' | 'cancel' | 'overflow', over = {}) =>
    inputWith({
      exitCode: cause === 'deadline' ? null : 143,
      evidence: invocationEvidence({ termination: { cause, phase: 'after-create' }, ...over }),
    });
  it('R3 a sent call never reports a zero admission, over every outcome class', () => {
    const table: [string, ReturnType<typeof settlementInput>][] = [
      ['succeeded', settlementInput()],
      [
        'succeeded with known zero output',
        inputWith({
          tokenUsage: usage({
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          }),
        }),
      ],
      ['failed', inputWith({ exitCode: 1, errorMessage: 'boom' })],
      ['timed_out', ending('deadline')],
      ['cancelled', ending('cancel')],
      [
        'unknown',
        ending('cancel', {
          raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
        }),
      ],
      ['controller lost', settlementInput({ controllerLost: true })],
      ['lost helper', { __lost: true } as never],
      ['evidence null', settlementInput({ evidence: null, durationMs: null })],
      ['overflow', ending('overflow')],
      ['secret refused', settlementInput({ secretRefused: true })],
      ['output refused', settlementInput({ outputRefused: true })],
    ];
    for (const [name, input] of table) {
      const r = parsed(
        name === 'lost helper'
          ? settleJudgeLost({ dispatchedAt: STAMP, endedAt: END })
          : settleJudge(input),
      );
      expect(anyZero(r), name).toBe(false);
      expect(r.startedAt, name).toBe(STAMP);
    }
    expect(parsed(settleJudge(table[1]![1])).admissionUsage).toEqual({ tokens: null, usd: null });
  });
  it('R4 an unsent call is always cancelled with {0,0}', () => {
    for (const over of [
      { cancelRequested: false, evidence: null },
      { cancelRequested: true, evidence: null },
      { cancelRequested: false },
      { controllerLost: true },
    ]) {
      const r = parsed(
        settleJudge(settlementInput({ dispatchedAt: null, durationMs: null, ...over })),
      );
      expect(r).toMatchObject({
        outcome: 'cancelled',
        startedAt: null,
        durationMs: null,
        admissionUsage: { tokens: 0, usd: 0 },
        rawResponse: null,
        votes: null,
        identity: null,
        usage: null,
        cost: null,
        tools: null,
        observedModels: null,
        billedModel: null,
        exclusions: [],
      });
    }
  });
  it('R5 deadline is timed_out with verified cleanup, unknown without', () => {
    const t = parsed(settleJudge(ending('deadline')));
    expect(t.outcome).toBe('timed_out');
    expect(t.admissionUsage).toEqual({ tokens: null, usd: null });
    const u = parsed(
      settleJudge(ending('deadline', { cleanup: { status: 'unknown', id: 'ctr-1' } })),
    );
    expect(u.outcome).toBe('unknown');
    expect(u.exclusions).toContain('cleanup_unverified');
  });
  it('R6 cancel is cancelled when complete and verified, unknown when incomplete', () => {
    expect(parsed(settleJudge(ending('cancel'))).outcome).toBe('cancelled');
    const raw = { frames: [], retainedBytes: 0, observedBytes: 0, complete: false };
    expect(parsed(settleJudge(ending('cancel', { raw }))).outcome).toBe('unknown');
  });
  it('R7 overflow fails with output_overflow and keeps the response', () => {
    const e = ending('overflow');
    const r = parsed(settleJudge(e));
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toContain('output_overflow');
    expect(r.rawResponse).toEqual(e.response);
    expect(r.votes).toBeNull();
    expect(r.identity).toBeNull();
  });
  describe('R8 invalid replies', () => {
    const good = () => replyFor(builtPrompt());
    const ids = () => builtPrompt().permutation.map((p) => p.requestId);
    const one = (id: string, verdict = 'established') => ({ criterionId: id, verdict });
    const variants: [string, string][] = [
      ['not json', 'the answer is yes'],
      ['fenced json with trailing prose', '```json\n' + good() + '\n```\nextra'],
      ['missing id', JSON.stringify({ verdicts: [one(ids()[0]!)] })],
      ['extra id', JSON.stringify({ verdicts: [...ids().map((i) => one(i)), one('q0099')] })],
      ['extra key', JSON.stringify({ verdicts: ids().map((i) => one(i)), note: 'x' })],
      ['wrong verdict word', JSON.stringify({ verdicts: ids().map((i) => one(i, 'yes')) })],
      [
        'duplicate key',
        '{"verdicts":[],"verdicts":' + JSON.stringify(ids().map((i) => one(i))) + '}',
      ],
    ];
    it.each(variants)('%s', (_name, raw) => {
      const e = inputWithReply(raw);
      const r = parsed(settleJudge(e));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toEqual(['reply_invalid']);
      expect(r.rawResponse).toEqual(e.response);
      expect(r.usage).not.toBeNull();
      expect(r.identity).toBeNull();
      expect(r.votes).toBeNull();
    });
    it('an empty output is never a vote (the run itself is not a known success)', () => {
      const r = parsed(settleJudge(inputWithReply('')));
      expect(r.outcome).toBe('failed');
      expect(r.votes).toBeNull();
      expect(r.identity).toBeNull();
    });
    it('a response over an injected small limit is reply_invalid; the default is pinned', () => {
      const e = settlementInput();
      const small = parsed(settleJudge(e, { reply: { maxResponseBytes: 10 } }));
      expect(small.exclusions).toEqual(['reply_invalid']);
      expect(small.outcome).toBe('failed');
      expect(parsed(settleJudge(e)).outcome).toBe('completed');
      expect(Buffer.byteLength(good())).toBeLessThan(128 * 1024);
    });
  });
  it('R9 a response hash or ref mismatch is reply_invalid', () => {
    const base = settlementInput();
    const other = responseOf('something else');
    for (const response of [
      { ...base.response!, sha256: other.sha256 },
      { ...base.response!, artifactRef: other.artifactRef },
      { artifactRef: other.artifactRef, sha256: other.sha256 },
      null,
    ]) {
      const r = parsed(settleJudge(settlementInput({ response })));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toEqual(['reply_invalid']);
      expect(r.votes).toBeNull();
    }
  });
  describe('R10 each violation on an otherwise perfect call', () => {
    const toolsWith = (over: Record<string, unknown>) =>
      inputWith({ toolUsage: { ...cleanToolUsage(), ...over } as never });
    const withIso = (over: Partial<JudgeIsolationFacts>) =>
      settlementInput({ evidence: execEvidence({ isolation: isolationFacts(over) }) });
    const cases: [JudgeViolation, ReturnType<typeof settlementInput>][] = [
      ['tools_used', toolsWith({ tools: { Read: 1 } })],
      [
        'tools_loaded',
        toolsWith({ loaded: { agents: [], skills: [], mcpServers: [], toolCount: 3 } }),
      ],
      ['tools_unverified', toolsWith({ coverage: 'none' })],
      ['mcp_not_empty', toolsWith({ mcp: [{ server: 's', tool: 't', calls: 1 }] })],
      [
        'unknown_model',
        inputWith({
          evidence: invocationEvidence({ models: served('mystery') }),
          modelIdentity: {
            requested: SERVED,
            served: 'mystery',
            billed: [],
            source: 'stream-json',
            match: 'exact',
          },
        }),
      ],
      [
        'family_excluded',
        settlementInput({
          eligibility: {
            contestant: {
              servedModel: 'contestant-zai',
              cli: 'claude',
              observedModels: ['contestant-zai'],
            },
            packAuthorFamily: 'openai',
          },
        }),
      ],
      [
        'identity_unknown',
        inputWith({
          evidence: invocationEvidence({ models: [] }),
          modelIdentity: {
            requested: SERVED,
            served: null,
            billed: [],
            source: 'stream-json',
            match: 'unknown',
          } as never,
        }),
      ],
      [
        'reroute',
        inputWith({
          evidence: invocationEvidence({ models: served(CONTESTANT) }),
          modelIdentity: {
            requested: SERVED,
            served: CONTESTANT,
            billed: [],
            source: 'stream-json',
            match: 'differs',
          },
        }),
      ],
      [
        'mixed_model',
        inputWith({ evidence: invocationEvidence({ models: served('judge-served-b', SERVED) }) }),
      ],
      ['network_open', withIso({ network: 'bridge' as never })],
      [
        'mount_forbidden',
        withIso({ mounts: [{ kind: 'bind', source: '/srv/keys', target: '/k', readOnly: true }] }),
      ],
      [
        'steering_present',
        withIso({ steering: { steerable: true, stdinInitial: false, interactive: false } }),
      ],
      ['scratch_not_empty', withIso({ scratch: { ...isolationFacts().scratch, empty: false } })],
      ['prompt_mismatch', withIso({ delivered: { promptSha256: 'e'.repeat(64) } })],
      [
        'not_single_call',
        withIso({
          created: { containers: ['ctr-1', 'ctr-2'], volumes: ['lease-vol-1'] },
          removed: { containers: ['ctr-1', 'ctr-2'], volumes: ['lease-vol-1'] },
        }),
      ],
      ['isolation_missing', settlementInput({ evidence: execEvidence({ isolation: null }) })],
      [
        'cleanup_foreign',
        withIso({ removed: { containers: ['ctr-1', 'x'], volumes: ['lease-vol-1'] } }),
      ],
      ['cleanup_unverified', withIso({ removed: { containers: ['ctr-1'], volumes: [] } })],
    ];
    it.each(cases)('%s', (code, input) => {
      const r = parsed(settleJudge(input));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain(code);
      expect(JUDGE_VIOLATIONS).toContain(code);
      for (const x of r.exclusions) expect(() => idSchema.parse(x)).not.toThrow();
      expect(r.rawResponse).toEqual(input.response);
      expect(r.usage).not.toBeNull();
      expect(r.identity).toBeNull();
      expect(r.votes).toBeNull();
    });
    it('scratch_reused', () => {
      const e = settlementInput();
      const iso = e.evidence!.isolation!;
      const r = parsed(settleJudge({ ...e, usedScratch: new Set([iso.scratch.home]) }));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain('scratch_reused');
    });
    it('a violation never turns an unknown into a failure', () => {
      const r = parsed(
        settleJudge(
          settlementInput({ controllerLost: true, evidence: execEvidence({ isolation: null }) }),
        ),
      );
      expect(r.outcome).toBe('unknown');
      expect(r.exclusions).toContain('isolation_missing');
    });
  });
  it('R11 secret and output refusal drop every measurement and artifact', () => {
    const s = parsed(settleJudge(settlementInput({ secretRefused: true })));
    expect(s).toMatchObject({
      outcome: 'failed',
      rawResponse: null,
      usage: null,
      cost: null,
      tools: null,
      observedModels: null,
      votes: null,
      identity: null,
      admissionUsage: { tokens: null, usd: null },
    });
    expect(s.exclusions).toContain('secret_refused');
    const o = parsed(settleJudge(settlementInput({ outputRefused: true })));
    expect(o).toMatchObject({
      outcome: 'failed',
      rawResponse: null,
      usage: null,
      cost: null,
      tools: null,
      votes: null,
      identity: null,
      admissionUsage: { tokens: null, usd: null },
    });
    expect(o.exclusions).toContain('output_overflow');
    expect(o.exclusions).not.toContain('reply_invalid');
    expect(s.exclusions).not.toContain('reply_invalid');
  });
  it('R11b settleJudgeSafely degrades when the data carries a credential-shaped string', () => {
    const credential = 'gh' + 'p_' + randomBytes(18).toString('hex');
    const e = settlementInput({
      evidence: execEvidence({
        outcome: cleanOutcome({ transportPolicy: { ...verifiedPolicy(), model: credential } }),
      }),
    });
    expect(() => settleJudge(e)).not.toThrow();
    const safe = parsed(settleJudgeSafely(e));
    expect(safe.outcome).toBe('failed');
    expect(safe.exclusions).toContain('secret_refused');
    expect(safe.tools).toBeNull();
    expect(safe.rawResponse).toBeNull();
    expect(JSON.stringify(safe)).not.toContain(credential);
    expect(settleJudgeSafely(settlementInput()).outcome).toBe('completed');
  });
  it('R11c a credential-shaped single billed model degrades to a result assertSafeData accepts', () => {
    const credential = 'gh' + 'p_' + randomBytes(18).toString('hex');
    const e = settlementInput({
      evidence: execEvidence({
        outcome: cleanOutcome({
          modelIdentity: {
            requested: SERVED,
            served: SERVED,
            billed: [credential],
            source: 'stream-json',
            match: 'exact',
          },
        }),
      }),
    });
    const safe = settleJudgeSafely(e);
    expect(() => assertSafeData(safe)).not.toThrow();
    expect(parsed(safe).billedModel).toBeNull();
    expect(safe.exclusions).toContain('secret_refused');
  });
  it('R12 an observed CLI version that differs is version_mismatch and not completed', () => {
    const r = parsed(
      settleJudge(settlementInput({ evidence: execEvidence({ observedCliVersion: '9.9.9' }) })),
    );
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toContain('version_mismatch');
    expect(r.identity).toBeNull();
  });
  it('R13 exclusions are sorted and unique', () => {
    const r = parsed(
      settleJudge(
        inputWith(
          {
            evidence: invocationEvidence({ models: served('judge-served-b', SERVED) }),
            toolUsage: { ...cleanToolUsage(), tools: { Read: 1 } } as never,
          },
          { isolation: isolationFacts({ network: 'bridge' as never }) },
        ),
      ),
    );
    expect(r.exclusions.length).toBeGreaterThan(2);
    expect(r.exclusions).toEqual(sorted(r.exclusions));
    expect(r.exclusions.filter((x) => x === 'mixed_model')).toHaveLength(1);
  });
  it('R14 billedModel is the single distinct billed model, else null', () => {
    const billed = (...m: string[]) =>
      settleJudge(
        inputWith({
          evidence: invocationEvidence({
            models: [
              ...served(SERVED),
              ...m.map((model) => ({
                channel: 'billed' as const,
                model,
                source: 'stream-json' as const,
              })),
            ],
          }),
        }),
      );
    expect(billed('b1', 'b1').billedModel).toBe('b1');
    expect(billed('b1', 'b2').billedModel).toBeNull();
    expect(billed().billedModel).toBeNull();
  });
  it('R15 a custom family map is bound by hash in the stored identity', () => {
    const map = buildFamilyMap({ [SERVED]: 'zai', [CONTESTANT]: 'anthropic' }, 'other-v2');
    const r = settleJudge(settlementInput({ familyMap: map }));
    expect(r.identity).toMatchObject({ familyMapVersion: 'other-v2', familyMapSha256: map.sha256 });
  });
  it('R16 settleJudgeUnsent is cancelled {0,0} and equals the unsent settleJudge result', () => {
    const r = parsed(settleJudgeUnsent({ endedAt: END }));
    expect(r).toEqual({
      outcome: 'cancelled',
      startedAt: null,
      endedAt: END,
      durationMs: null,
      rawResponse: null,
      votes: null,
      exclusions: [],
      identity: null,
      billedModel: null,
      observedModels: null,
      effortDecision: null,
      tools: null,
      usage: null,
      cost: null,
      admissionUsage: { tokens: 0, usd: 0 },
    });
    expect(settleJudge(settlementInput({ dispatchedAt: null, durationMs: null }))).toEqual(r);
  });
  it('R17 settleJudgeLost is unknown, keeps the stamp, never a zero, clamps a early end', () => {
    const r = parsed(settleJudgeLost({ dispatchedAt: STAMP, endedAt: END }));
    expect(r).toMatchObject({
      outcome: 'unknown',
      startedAt: STAMP,
      durationMs: null,
      rawResponse: null,
      votes: null,
      identity: null,
      usage: null,
      cost: null,
      tools: null,
      admissionUsage: { tokens: null, usd: null },
    });
    const early = parsed(settleJudgeLost({ dispatchedAt: END, endedAt: STAMP }));
    expect(early.startedAt).toBe(END);
    expect(Date.parse(early.endedAt)).toBeGreaterThanOrEqual(Date.parse(END));
  });
});

it('judge identity resolves Antigravity labels and retains all unknown observations', () => {
  const o = cleanOutcome({
    modelIdentity: {
      requested: 'gemini-4-neon-high',
      served: 'gemini-4-neon-high',
      source: 'antigravity-log',
      match: 'exact',
      billed: [],
    },
    evidence: invocationEvidence({
      models: [
        { channel: 'label', model: 'Gemini Neon (High)', source: 'antigravity-log' },
        { channel: 'label', model: 'Gemini Helium (High)', source: 'antigravity-log' },
      ],
    }),
  });
  expect(judgeServedModels(o, 'antigravity')).toEqual([
    'gemini-4-neon-high',
    'Gemini Helium (High)',
  ]);
  expect(judgeServedModels(o, 'gemini')).toEqual(['gemini-4-neon-high']);
});
