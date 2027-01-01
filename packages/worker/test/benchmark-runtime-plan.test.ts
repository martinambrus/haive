import { appendFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { experimentInputSchema } from '@haive/module-benchmarks/contracts';
import { decodeCaptureRuntime } from '../src/benchmark/payloads.js';
import { getObject } from '../src/benchmark/manifest-inputs.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import { runtimeDocumentSchema } from '../src/benchmark/runtime-document.js';
import { loadVerificationSource } from '../src/benchmark/verification-source.js';
import { limitsIdentity } from '../src/benchmark/observation-limits.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { judgeEgressHash } from '../src/benchmark/judge-port.js';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import type { PolicyTransport } from '../src/cli-adapters/transport-policy.js';
import type { CliProviderName } from '../src/cli-adapters/types.js';
import { protectGeminiProjectSettings } from '../src/queues/cli-exec/gemini-project-settings.js';
import { buildMcpConfigForCli } from '../src/sandbox/mcp-config.js';
import {
  image,
  removeRuntimeTemplate,
  runtimeFixture,
} from './support/benchmark-runtime-plan-fixture.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
afterAll(removeRuntimeTemplate);
async function setup() {
  const s = await runtimeFixture();
  dirs.push(s.vendorDir);
  return s;
}
describe('approved runtime plan', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const retrievalConflicts = [
    ['mcp none', { mcp: 'none', toolsOff: false }],
    ['tools off', { mcp: 'inherit', toolsOff: true }],
  ] as const;
  function enableRetrieval(s: Setup) {
    s.runtime.retrieval = true;
    s.runtime.contestant.transportPolicy.mcp = 'inherit';
    Object.assign(s.input.cohort.retrieval, {
      snapshotHash: sha256('snapshot'),
      chunkerHash: sha256('chunker'),
      indexHash: sha256('index'),
      textConfig: 'simple',
    });
  }
  const unsupportedRetrievalTransports = runtimeDocumentSchema.shape.transport.options.filter(
    (transport) => {
      const config = buildMcpConfigForCli(egressProfile(transport).adapter as CliProviderName, [
        { name: 'haive-rag', command: 'node', args: [] },
      ]);
      return (
        !config ||
        config.delivery !== 'bind' ||
        (!config.cliArgs?.length && transport !== 'antigravity')
      );
    },
  );
  function withTransport(s: Setup, transport: PolicyTransport) {
    const runtime = runtimeDocumentSchema.parse(s.runtime);
    runtime.transport = transport;
    if (transport === 'gemini') runtime.limits.helperCount = 1;
    const cli = runtimeDocumentSchema.shape.contestant.shape.provider.shape.name.parse(
      egressProfile(transport).adapter,
    );
    runtime.contestant.provider.name = cli;
    runtime.contestant.transportPolicy.mcp = 'inherit';
    runtime.contestant.transportPolicy.nativeWebDenied = false;
    if (cliAdapterRegistry.get(cli).effortScale === null) {
      runtime.contestant.provider.effortLevel = null;
      delete runtime.contestant.effortLevel;
      runtime.contestant.transportPolicy.effort = null;
      s.input.effort = 'none';
      s.input.effortSource = 'none';
    }
    return runtime;
  }
  it('Gemini benchmark settings use exactly one helper and no RTK image probe', async () => {
    const s = await setup();
    const run = vi.fn(async (_options: unknown) => ({
      exitCode: 0,
      stdout: JSON.stringify({ advanced: { ignoreLocalEnv: true } }),
    }));
    const inspect = vi.fn();
    const prepared = await protectGeminiProjectSettings(
      () => {
        throw new Error('unexpected database');
      },
      null,
      { source: s.vendorDir, target: '/haive/workdir', readOnly: false },
      '/haive/workdir',
      { command: 'gemini', args: [], env: {}, geminiFamily: true },
      image('b'),
      [],
      null,
      { projectSettingsPolicy: 'benchmark-managed' },
      { run, inspect } as never,
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toMatchObject({
      pull: 'never',
      network: 'none',
      env: { HAIVE_GEMINI_RTK: 'false' },
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(prepared.files).toHaveLength(1);
  });
  it('refuses Gemini with fewer helper reservations than its settings path needs', async () => {
    const s = await setup();
    const runtime = withTransport(s, 'gemini');
    runtime.limits.helperCount = 0;
    await expect(buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
    runtime.limits.helperCount = 1;
    const planned = await buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir);
    expect(planned.plan.runtime!.limits.helperCount).toBe(1);
  });

  const mismatches: [string, (s: Setup) => void][] = [
    [
      'benchmark steering',
      (s) => {
        s.runtime.contestant.steeringRequested = true;
      },
    ],
    [
      'transport adapter',
      (s) => {
        s.runtime.contestant.provider.name = 'codex';
      },
    ],
    [
      'provider model',
      (s) => {
        s.runtime.contestant.provider.model = 'other-model';
      },
    ],
    [
      'CLI version',
      (s) => {
        s.runtime.contestant.provider.cliVersion = 'other-version';
      },
    ],
    [
      'sandbox image',
      (s) => {
        Object.assign(s.input, { imageIdentity: image('1') });
      },
    ],
    [
      'policy model',
      (s) => {
        s.runtime.contestant.transportPolicy.model = 'other-model';
      },
    ],
    [
      'policy effort on a scaleless adapter',
      (s) => {
        s.runtime.transport = 'gemini';
        s.runtime.contestant.provider.name = 'gemini';
        s.runtime.contestant.provider.effortLevel = null as never;
        delete (s.runtime.contestant as Partial<typeof s.runtime.contestant>).effortLevel;
        s.input.effort = 'none';
        s.input.effortSource = 'none';
      },
    ],
    [
      'resolved effort level',
      (s) => {
        s.runtime.contestant.transportPolicy.effort = null as never;
        s.runtime.contestant.effortLevel = 'medium';
      },
    ],
    [
      'retrieval decision',
      (s) => {
        s.runtime.retrieval = true;
      },
    ],
    [
      'unsupported explicit effort',
      (s) => {
        s.runtime.transport = 'gemini';
        s.runtime.contestant.provider.name = 'gemini';
        s.runtime.contestant.transportPolicy.effort = null as never;
        s.runtime.contestant.transportPolicy.nativeWebDenied = false;
        s.runtime.contestant.transportPolicy.mcp = 'inherit';
        s.input.effort = 'none';
        s.input.effortSource = 'none';
      },
    ],
  ];
  it.each([
    ['conflicting explicit effort', 'medium', 'high'],
    ['out-of-scale policy effort', 'ultra', 'ultra'],
  ] as const)('refuses %s through the adapter policy resolver', async (_label, step, policy) => {
    const s = await setup();
    s.runtime.contestant.effortLevel = step;
    s.runtime.contestant.transportPolicy.effort = policy;
    s.input.effort = policy;
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });
  it.each(mismatches)('refuses an isolated runtime mismatch: %s', async (_label, edit) => {
    const s = await setup();
    edit(s);
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it('refuses a model author outside the canonical family set', async () => {
    const s = await setup();
    s.pack.manifest.generator.family = 'unknown-family';
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'author_family_unavailable',
    });
  });

  it('counts k=4 extra slots in judge declarations and every admission budget', async () => {
    const s = await setup();
    s.input.k = 4;
    s.runtime.admission.aggregate = { calls: 26, tokens: 22200, usd: 6.2 };
    s.runtime.admission.judge = { calls: 22, tokens: 2200, usd: 2.2 };
    const { plan } = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(plan.slots.map((slot) => slot.phase)).toEqual(['primary', 'primary', 'extra', 'extra']);
    expect(plan.judgeSlots!.filter((slot) => slot.kind === 'calibration')).toHaveLength(14);
    expect(plan.judgeSlots!.filter((slot) => slot.kind === 'candidate')).toHaveLength(8);
    for (const slot of plan.slots)
      expect(
        plan
          .judgeSlots!.filter((judge) => judge.targetSlotId === slot.id)
          .map((judge) => judge.repeatIndex),
      ).toEqual([0, 1]);
    for (const [role, field, below] of [
      ['aggregate', 'calls', 25],
      ['judge', 'calls', 21],
      ['aggregate', 'tokens', 22199],
      ['judge', 'tokens', 2199],
      ['aggregate', 'usd', 6.199999999999999],
      ['judge', 'usd', 2.1999999999999997],
    ] as const) {
      const runtime = structuredClone(s.runtime);
      runtime.admission[role][field] = below;
      await expect(
        buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir),
        `${role}.${field}`,
      ).rejects.toMatchObject({ code: 'invalid_plan' });
    }
  });

  it('refuses a secret-looking value in a known free-text field', async () => {
    const s = await setup();
    s.runtime.contestant.provider.rulesContent = 'sk-' + 'Z'.repeat(40);
    expect(runtimeDocumentSchema.safeParse(s.runtime).success).toBe(false);
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_invalid',
    });
  });

  it.each([
    [
      ['usd', 'tokens'],
      ['tokens', 'usd'],
    ],
    [['tokens', 'tokens'], ['tokens']],
  ])('normalizes runtime allowances %j before hashing', async (allow, expected) => {
    const s = await setup();
    const raw: any = structuredClone(s.runtime);
    raw.admission.allowUnbounded = allow;
    const first = await buildRuntimePlan(s.pack, s.input, raw, s.vendorDir);
    raw.admission.allowUnbounded = expected;
    const normalized = await buildRuntimePlan(s.pack, s.input, raw, s.vendorDir);
    expect(first.plan.runtime!.admission.allowUnbounded).toEqual(expected);
    expect(first.plan.admission.allowUnbounded).toEqual(expected);
    expect(first.planHash).toBe(normalized.planHash);
    expect(first.plan.cohort.compositionHash).toBe(normalized.plan.cohort.compositionHash);
  });

  it.each([
    ['family_excluded', 'judge-anthropic', 'high'],
    ['profile_refused', 'judge-served-a', 'none'],
  ] as const)('retains the closed judge refusal detail %s', async (detail, model, effort) => {
    const s = await setup();
    s.runtime.judge.profile.servedModel = model;
    s.runtime.judge.profile.effort = effort;
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'judge_plan_refused',
      detail,
    });
  });

  it('refuses a judge adapter that differs from its transport', async () => {
    const s = await setup();
    s.runtime.judge.profile.adapter = 'ollama';
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it('derives the judge egress pin through the port and checks an explicit pin', async () => {
    const s = await setup();
    const expected = judgeEgressHash(s.runtime.judge.profile.transport, s.runtime.images.gateway);
    s.runtime.judge.profile.egressHash = expected;
    const result = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(result.plan.runtime!.judge.profile.egressHash).toBe(expected);
    s.runtime.judge.profile.egressHash = sha256('wrong egress');
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it.each([
    ['scale_max', null, undefined, null, 'max'],
    ['provider', 'medium', undefined, null, 'medium'],
    ['step', 'medium', 'high', null, 'high'],
    ['step', 'medium', undefined, 'high', 'high'],
  ] as const)(
    'uses the adapter effort rule for %s',
    async (source, stored, step, policy, level) => {
      const s = await setup();
      const runtime: any = structuredClone(s.runtime);
      runtime.contestant.provider.effortLevel = stored;
      if (step === undefined) delete runtime.contestant.effortLevel;
      else runtime.contestant.effortLevel = step;
      runtime.contestant.transportPolicy.effort = policy;
      s.input.effort = level;
      s.input.effortSource = source;
      await expect(buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir)).resolves.toHaveProperty(
        'planHash',
      );
      s.input.effortSource = source === 'step' ? 'scale_max' : 'step';
      await expect(buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir)).rejects.toMatchObject({
        code: 'runtime_mismatch',
      });
    },
  );

  it('refuses an effort the adapter drops', async () => {
    const s = await setup();
    const runtime: any = structuredClone(s.runtime);
    runtime.contestant.provider.effortLevel = 'stale';
    delete runtime.contestant.effortLevel;
    runtime.contestant.transportPolicy.effort = null;
    s.input.effort = 'none';
    s.input.effortSource = 'none';
    await expect(buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it('is deterministic, derives pins and binds the normalized policy without publishing it', async () => {
    const s = await setup();
    const a = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    const b = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(a).toEqual(b);
    expect(a.plan.cohort.images).toEqual({
      agent: image('b'),
      verifier: s.plan.image,
      retrieval: image('c'),
    });
    expect(a.plan.cohort.implementation.verifierHash).toBe(
      loadVerificationSource(s.pack).verifierHash,
    );
    expect(a.plan.cohort.implementation.limitsHash).toBe(limitsIdentity(s.runtime.limits).hash);
    expect(a.plan.cohort.transport.egressHash).toBe(
      allowlistIdentity(egressProfile('claude-code'), image('a')).hash,
    );
    expect(a.plan.cohort.judge.policyHash).toBe(
      sha256(canonicalJson(a.plan.runtime!.judgingPolicy)),
    );
    expect(a.plan.cohort.compositionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(experimentInputSchema.parse(a.experimentInput).cohort).toEqual(a.plan.cohort);
  });

  it('normalizes defaults and binds vendor contents rather than their directory', async () => {
    const s = await setup();
    const other = await setup();
    await cp(s.vendorDir, other.vendorDir, { recursive: true, force: true });
    const first = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    const relocated = await buildRuntimePlan(s.pack, s.input, first.plan.runtime, other.vendorDir);
    expect(relocated.planHash).toBe(first.planHash);
    expect(first.plan.judging!.context).toBe('Neutral task context.');
    expect(JSON.stringify(first.plan)).not.toContain(s.vendorDir);
  });

  it('records normalized grader options and label recipes in the policy identity', async () => {
    const s = await setup();
    const first = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    const policy = first.plan.runtime!.judgingPolicy;
    expect(policy).toHaveProperty('graderOptions.maxExcerptChars', 64 * 1024);
    expect(policy).toHaveProperty('labels.candidateRecipe', 'target-run-and-slot-v1');
    const changed: any = structuredClone(s.runtime);
    changed.judgingPolicy.graderOptions = { maxExcerptChars: 8192 };
    const next = await buildRuntimePlan(s.pack, s.input, changed, s.vendorDir);
    expect(next.plan.cohort.judge.policyHash).not.toBe(first.plan.cohort.judge.policyHash);
    expect(next.plan.cohort.judge.calibrationHash).not.toBe(
      first.plan.cohort.judge.calibrationHash,
    );
    changed.judgingPolicy.graderOptions = { maxClaims: 129 };
    await expect(buildRuntimePlan(s.pack, s.input, changed, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_invalid',
    });
  });

  it('refuses changed family-map contents and human-authored lineage', async () => {
    const s = await setup();
    const r = structuredClone(s.runtime);
    r.judgingPolicy.familyMap = { ...r.judgingPolicy.familyMap, sha256: 'a'.repeat(64) };
    await expect(buildRuntimePlan(s.pack, s.input, r, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_invalid',
    });
    s.pack.manifest.generator = { kind: 'human', family: null, model: null };
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'author_family_unavailable',
    });
  });

  it('changes approval for every admissible image, limit, profile, account, budget and policy change', async () => {
    const s = await setup();
    const hash = (runtime: unknown) =>
      buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir).then((r) => r.planHash);
    const original = await hash(s.runtime);
    const edits: ((r: typeof s.runtime) => void)[] = [
      ...Object.keys(s.runtime.images)
        .filter((k) => k !== 'sandbox')
        .map((k) => (r: typeof s.runtime) => {
          r.images[k as keyof typeof r.images] = image('1');
        }),
      (r) => {
        r.limits.caps.memoryMb++;
      },
      (r) => {
        r.judge.profile.cliVersion = '2.1.1';
      },
      (r) => {
        r.judge.profile.credentialRef = 'ref:judge-b';
      },
      (r) => {
        r.judge.caps.memoryMb++;
      },
      (r) => {
        r.contestant.cacheTtl = '1h';
      },
      (r) => {
        r.admission.candidateEnvelope.tokens++;
      },
      (r) => {
        r.admission.aggregate.usd++;
      },
      (r) => {
        r.judgingPolicy.judgeOptions = { maxContextChars: 4095 };
      },
      (r) => {
        r.judgingPolicy.corpus = { maxAnswerBytes: 1024 };
      },
    ];
    for (const edit of edits) {
      const r = structuredClone(s.runtime);
      edit(r);
      expect(await hash(r)).not.toBe(original);
    }
  });

  it('supports retrieval-on plans with a bound image and coherent retrieval pins', async () => {
    const s = await setup();
    enableRetrieval(s);
    const result = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(result.plan.cohort.images.retrieval).toBe(s.runtime.images.retrieval);
    expect(result.plan.runtime!.retrieval).toBe(true);
    expect(result.plan.runtime!.transport).toBe('claude-code');
    expect(result.plan.runtime!.contestant.transportPolicy).toMatchObject({
      mcp: 'inherit',
      toolsOff: false,
    });
  });

  it('plans Antigravity retrieval through the real runtime-cohort delivery check without execution', async () => {
    const s = await setup();
    enableRetrieval(s);
    const runtime = withTransport(s, 'antigravity');
    const result = await buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir);
    expect(result.plan.runtime!.transport).toBe('antigravity');
    expect(result.plan.runtime!.retrieval).toBe(true);
    expect(result.plan.cohort.retrieval).toEqual(s.input.cohort.retrieval);
    expect(result.plan.cohort.images.retrieval).toBe(runtime.images.retrieval);
  });

  it('still plans Antigravity retrieval-off', async () => {
    const s = await setup();
    const runtime = withTransport(s, 'antigravity');
    const result = await buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir);
    expect(result.plan.runtime!.retrieval).toBe(false);
    expect(result.plan.runtime!.transport).toBe('antigravity');
  });

  it('covers every unsupported retrieval transport', () => {
    expect(unsupportedRetrievalTransports).toEqual(
      expect.arrayContaining(['codex-exec', 'codex-app-server', 'gemini']),
    );
  });

  it.each(unsupportedRetrievalTransports)(
    'refuses retrieval-on for unsupported delivery on %s with a valid policy',
    async (transport) => {
      const s = await setup();
      enableRetrieval(s);
      const runtime = withTransport(s, transport);
      expect(() =>
        cliAdapterRegistry.get(runtime.contestant.provider.name).resolvePolicy(transport, {
          effortLevel: runtime.contestant.effortLevel,
          transportPolicy: runtime.contestant.transportPolicy,
        }),
      ).not.toThrow();
      await expect(buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir)).rejects.toMatchObject({
        code: 'runtime_mismatch',
      });
    },
  );

  it.each(unsupportedRetrievalTransports)(
    'still plans retrieval-off for unsupported delivery on %s',
    async (transport) => {
      const s = await setup();
      const runtime = withTransport(s, transport);
      const result = await buildRuntimePlan(s.pack, s.input, runtime, s.vendorDir);
      expect(result.plan.runtime!.retrieval).toBe(false);
      expect(result.plan.runtime!.transport).toBe(transport);
    },
  );

  it.each(retrievalConflicts)('refuses retrieval-on plans with %s', async (_label, policy) => {
    const s = await setup();
    enableRetrieval(s);
    Object.assign(s.runtime.contestant.transportPolicy, policy);
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it('checks policy argument values the way delivery checks the prepared argv', async () => {
    const s = await setup();
    enableRetrieval(s);
    const adapter = cliAdapterRegistry.get(s.runtime.contestant.provider.name as CliProviderName);
    const real = adapter.resolvePolicy.bind(adapter);
    const spy = vi.spyOn(adapter, 'resolvePolicy').mockImplementation((...args) => {
      const resolved = real(...args)!;
      const groups = [
        ...resolved.stamp.expected.groups,
        { flag: '--model', values: ['mcp-config'] },
      ];
      return {
        ...resolved,
        stamp: { ...resolved.stamp, expected: { ...resolved.stamp.expected, groups } },
      };
    });
    try {
      await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject(
        {
          code: 'runtime_mismatch',
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it.each(retrievalConflicts)('still plans retrieval-off with %s', async (_label, policy) => {
    const s = await setup();
    Object.assign(s.runtime.contestant.transportPolicy, policy);
    const result = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(result.plan.runtime!.retrieval).toBe(false);
    expect(result.plan.runtime!.contestant.transportPolicy).toMatchObject(policy);
  });

  it('refuses a runtime conflict before reading the vendor tree', async () => {
    const s = await setup();
    const other = await setup();
    await appendFile(path.join(other.vendorDir, 'autoload.php'), '// changed\n');
    s.runtime.contestant.steeringRequested = true;
    await expect(
      buildRuntimePlan(s.pack, s.input, s.runtime, other.vendorDir),
    ).rejects.toMatchObject({ code: 'runtime_mismatch' });
    s.runtime.contestant.steeringRequested = false;
    s.input.cohort.images.verifier = image('1') as never;
    await expect(
      buildRuntimePlan(s.pack, s.input, s.runtime, other.vendorDir),
    ).rejects.toMatchObject({ code: 'verification_image_mismatch' });
  });

  it('refuses vendor content or verifier image mismatches', async () => {
    const s = await setup();
    const other = await setup();
    await appendFile(path.join(other.vendorDir, 'autoload.php'), '// changed\n');
    await expect(
      buildRuntimePlan(s.pack, s.input, s.runtime, other.vendorDir),
    ).rejects.toMatchObject({ code: 'vendor_mismatch' });
    s.input.cohort.images.verifier = image('1') as never;
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'verification_image_mismatch',
    });
  });

  it('refuses retrieval requested without an image, or without matching retrieval pins', async () => {
    const s = await setup();
    s.runtime.retrieval = true;
    const r = structuredClone(s.runtime);
    delete (r.images as Partial<typeof r.images>).retrieval;
    await expect(buildRuntimePlan(s.pack, s.input, r, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_invalid',
    });
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_mismatch',
    });
  });

  it('declares calibration plus two seeded candidate calls per contestant slot', async () => {
    const s = await setup();
    const { plan, experimentInput } = await buildRuntimePlan(
      s.pack,
      s.input,
      s.runtime,
      s.vendorDir,
    );
    const slots = plan.judgeSlots!;
    expect(slots.filter((x) => x.kind === 'calibration')).toHaveLength(14);
    expect(slots.filter((x) => x.kind === 'candidate')).toHaveLength(2 * plan.slots.length);
    for (const slot of plan.slots)
      expect(
        slots.filter((x) => x.targetSlotId === slot.id).map((x) => [x.repeatIndex, x.order]),
      ).toEqual([
        [0, 'seeded'],
        [1, 'seeded'],
      ]);
    expect(new Set(slots.map((x) => x.id)).size).toBe(18);
    expect(slots.every((x) => x.judgePolicyHash === plan.cohort.judge.policyHash)).toBe(true);
    expect(experimentInput.policy.admission!.judgeSlots).toEqual(slots);
    expect(plan.runtime!.judgingPolicy.context.recipe).toBe('calibration-neutral-v1');
  });

  it.each([
    'aggregate.calls',
    'judge.calls',
    'aggregate.tokens',
    'judge.tokens',
    'aggregate.usd',
    'judge.usd',
  ])('refuses underfunded %s', async (dimension) => {
    const s = await setup();
    const [role, field] = dimension.split('.') as [
      'aggregate' | 'judge',
      'calls' | 'tokens' | 'usd',
    ];
    s.runtime.admission[role][field] = 0;
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'invalid_plan',
    });
  });

  it('admits exact token and decimal USD boundaries and refuses the next lower cap', async () => {
    const s = await setup();
    s.runtime.admission.judge = { calls: 18, tokens: 1800, usd: 1.8 };
    s.runtime.admission.aggregate = { calls: 20, tokens: 11800, usd: 3.8 };
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).resolves.toHaveProperty(
      'planHash',
    );
    s.runtime.admission.aggregate.usd = 3.7999999999999994;
    await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject({
      code: 'invalid_plan',
    });
  });

  it('requires explicit unbounded caps but finite envelopes', async () => {
    const s = await setup();
    const r = structuredClone(s.runtime) as any;
    r.admission.judge.tokens = null;
    await expect(buildRuntimePlan(s.pack, s.input, r, s.vendorDir)).rejects.toMatchObject({
      code: 'unbounded_unacknowledged',
    });
    r.admission.allowUnbounded = ['tokens'];
    await expect(buildRuntimePlan(s.pack, s.input, r, s.vendorDir)).resolves.toHaveProperty(
      'planHash',
    );
    r.admission.calibrationEnvelope.tokens = null;
    await expect(buildRuntimePlan(s.pack, s.input, r, s.vendorDir)).rejects.toMatchObject({
      code: 'runtime_invalid',
    });
  });

  it('refuses unknown secret-looking fields at every structured level', async () => {
    const s = await setup();
    for (const path of [
      [],
      ['images'],
      ['contestant'],
      ['contestant', 'provider'],
      ['contestant', 'transportPolicy'],
      ['judge'],
      ['judge', 'profile'],
      ['judgingPolicy'],
      ['judgingPolicy', 'corpus'],
      ['judgingPolicy', 'context'],
      ['admission'],
    ]) {
      const raw: any = structuredClone(s.runtime);
      let node = raw;
      for (const key of path) node = node[key];
      node.apiKey = 'synthetic-secret';
      expect(runtimeDocumentSchema.safeParse(raw).success).toBe(false);
    }
  });
});

describe('capture preparation image admission', () => {
  it.each(['cohort', 'runtime', 'both'])(
    'refuses a %s image differing from preparation',
    async (which) => {
      const s = await setup();
      const captured = decodeCaptureRuntime(
        getObject(s.pack.objects, s.pack.manifest.inputs.runtime),
      );
      const preparationImage = captured.capture.preparationImageId;
      s.input.cohort.images.agent = preparationImage;
      s.runtime.images.sandbox = preparationImage;
      if (which !== 'runtime') s.input.cohort.images.agent = image('1');
      if (which !== 'cohort') s.runtime.images.sandbox = image('1');
      await expect(buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir)).rejects.toMatchObject(
        { code: 'runtime_mismatch', message: 'runtime_mismatch' },
      );
    },
  );
});
