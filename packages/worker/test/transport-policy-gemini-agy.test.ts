import { describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '../src/cli-adapters/antigravity.js';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import {
  TRANSPORT_MECHANISMS,
  TransportPolicyRefusal,
  isVerifiedEvidence,
  type PolicyCapability,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from '../src/cli-adapters/types.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';

const provider = (over: Partial<CliProviderRecord> = {}): CliProviderRecord =>
  ({
    wrapperPath: null,
    executablePath: null,
    cliArgs: null,
    envVars: null,
    effortLevel: null,
    model: null,
    ...over,
  }) as CliProviderRecord;

const policy = (over: Partial<TransportPolicy> = {}): TransportPolicy => ({
  model: 'm-1',
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
  ...over,
});

const ADAPTERS = [
  { name: 'gemini', transport: 'gemini', make: () => new GeminiAdapter() },
  { name: 'antigravity', transport: 'antigravity', make: () => new AntigravityAdapter() },
] as const;

type Adapter = GeminiAdapter | AntigravityAdapter;
const build = (a: Adapter, p: CliProviderRecord, opts: InvokeOpts = {}): CliCommandSpec =>
  a.buildCliInvocation(p, 'do x', opts);
const refusal = (fn: () => unknown): TransportPolicyRefusal => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TransportPolicyRefusal);
    return e as TransportPolicyRefusal;
  }
  throw new Error('expected a TransportPolicyRefusal');
};
const verify = (spec: CliCommandSpec) =>
  verifyDeliveredPolicy(spec.transportPolicy!, {
    command: spec.command,
    args: spec.args,
    env: spec.env,
  });

describe('control 1: a model-only policy is delivered, stamped and verified', () => {
  for (const { name, transport, make } of ADAPTERS) {
    it(`${name}: one --model m-1, stamp and verified record`, () => {
      const spec = build(make(), provider(), { transportPolicy: policy() });
      const idx = spec.args.indexOf('--model');
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(spec.args.filter((a) => a === '--model')).toHaveLength(1);
      expect(spec.args[idx + 1]).toBe('m-1');
      expect(spec.transportPolicy?.transport).toBe(transport);
      const record = verify(spec);
      expect(record.enforcement).toBe('verified');
      expect(record.model).toBe('m-1');
    });
  }
});

describe('control 5: anything beyond the model is refused before a spec exists', () => {
  const cases: Array<[string, Partial<TransportPolicy>, PolicyCapability]> = [
    ['effort', { effort: 'high' }, 'effort'],
    ['nativeWebDenied', { nativeWebDenied: true }, 'web'],
    ['toolsOff', { toolsOff: true }, 'toolsOff'],
    ['mcp none', { mcp: 'none' }, 'mcpNone'],
  ];
  for (const { name, make } of ADAPTERS) {
    for (const [label, over, capability] of cases) {
      it(`${name}: ${label} -> unverifiable-mechanism (${capability})`, () => {
        const r = refusal(() => build(make(), provider(), { transportPolicy: policy(over) }));
        expect(r.code).toBe('unverifiable-mechanism');
        expect(r.capability).toBe(capability);
        expect(r.name).toBe('TransportPolicyRefusal');
      });
    }
  }
  it('antigravity effort is the parse-only class, gemini has no effort mechanism', () => {
    expect(TRANSPORT_MECHANISMS.antigravity.effort?.evidence).toBe('parse-only');
    expect(TRANSPORT_MECHANISMS.gemini.effort).toBeNull();
  });
});

describe('control 7: unverified claims never count as verified', () => {
  it('no none or parse-only claim of gemini or antigravity is verified', () => {
    for (const t of ['gemini', 'antigravity'] as const)
      for (const claim of Object.values(TRANSPORT_MECHANISMS[t]))
        if (claim && (claim.evidence === 'none' || claim.evidence === 'parse-only'))
          expect(isVerifiedEvidence(claim.evidence)).toBe(false);
  });
  it('a hand-built gemini web policy with a tools.exclude file is still refused', () => {
    const spec = build(new GeminiAdapter(), provider(), { transportPolicy: policy() });
    const stamp = {
      ...spec.transportPolicy!,
      policy: { ...spec.transportPolicy!.policy, nativeWebDenied: true },
    };
    const files = [
      {
        containerPath: '/haive/gemini-policy/settings.json',
        content: JSON.stringify({ tools: { exclude: ['google_web_search', 'web_fetch'] } }),
      },
    ];
    // No verified gemini web mechanism exists: the stamp cannot read verified, file or no file.
    const caught = refusal(() =>
      verifyDeliveredPolicy(stamp, {
        command: spec.command,
        args: spec.args,
        env: { ...spec.env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/haive/gemini-policy/settings.json' },
        files,
      }),
    );
    expect(caught.code).toBe('unverifiable-mechanism');
    expect(caught.capability).toBe('web');
  });
});

describe('control 2: hostile provider overrides are refused by the verifier', () => {
  const hostile: Array<[string, () => Adapter, Partial<CliProviderRecord>]> = [
    ['gemini --model other', () => new GeminiAdapter(), { cliArgs: ['--model', 'other'] }],
    ['gemini -m other', () => new GeminiAdapter(), { cliArgs: ['-m', 'other'] }],
    [
      'gemini --allowed-mcp-server-names',
      () => new GeminiAdapter(),
      { cliArgs: ['--allowed-mcp-server-names', 'x'] },
    ],
    ['gemini --approval-mode', () => new GeminiAdapter(), { cliArgs: ['--approval-mode', 'plan'] }],
    ['gemini env GEMINI_MODEL', () => new GeminiAdapter(), { envVars: { GEMINI_MODEL: 'o' } }],
    [
      'gemini env GEMINI_CLI_HOME',
      () => new GeminiAdapter(),
      { envVars: { GEMINI_CLI_HOME: '/tmp/h' } },
    ],
    [
      'gemini env GEMINI_CLI_SYSTEM_SETTINGS_PATH',
      () => new GeminiAdapter(),
      { envVars: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/tmp/x.json' } },
    ],
    ['gemini executablePath', () => new GeminiAdapter(), { executablePath: '/opt/wrap.sh' }],
    ['agy --model other', () => new AntigravityAdapter(), { cliArgs: ['--model', 'other'] }],
    ['agy --settings', () => new AntigravityAdapter(), { cliArgs: ['--settings', '{}'] }],
    ['agy --effort', () => new AntigravityAdapter(), { cliArgs: ['--effort', 'high'] }],
    ['agy --mode', () => new AntigravityAdapter(), { cliArgs: ['--mode', 'plan'] }],
    ['agy executablePath', () => new AntigravityAdapter(), { executablePath: '/opt/wrap.sh' }],
  ];
  for (const [label, make, over] of hostile)
    it(`${label}`, () => {
      const spec = build(make(), provider(over), { transportPolicy: policy() });
      expect(() => verify(spec)).toThrow(TransportPolicyRefusal);
      const r = refusal(() => verify(spec));
      expect(['raw-override', 'executable-override']).toContain(r.code);
    });
});

describe('control 3: no policy changes nothing', () => {
  for (const { name, make } of ADAPTERS) {
    it(`${name}: no --model, no stamp, same spec as transportPolicy undefined`, () => {
      const plain = build(make(), provider());
      expect(plain.args).not.toContain('--model');
      expect('transportPolicy' in plain).toBe(false);
      expect(build(make(), provider(), { transportPolicy: undefined })).toEqual(plain);
    });
    if (name === 'antigravity')
      it(`${name}: provider.model stays inert`, () => {
        expect(build(make(), provider({ model: 'x' })).args).not.toContain('--model');
      });
  }
});

describe('unsafe model ids', () => {
  for (const { name, make } of ADAPTERS)
    for (const model of ['--evil', 'a b', ''])
      it(`${name}: ${JSON.stringify(model)} -> invalid-policy`, () => {
        const r = refusal(() => build(make(), provider(), { transportPolicy: policy({ model }) }));
        expect(r.code).toBe('invalid-policy');
      });
});
