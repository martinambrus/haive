import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import { CodexAdapter } from '../src/cli-adapters/codex.js';
import { OllamaAdapter } from '../src/cli-adapters/ollama.js';
import {
  OLLAMA_CLOUD_URL,
  OLLAMA_THINKING_PROXY_URL,
} from '../src/cli-adapters/ollama-thinking-proxy.js';
import {
  TransportPolicyRefusal,
  assertPolicyStamped,
  resolveTransportPolicy,
  type PolicyTransport,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';
import type { CliProviderRecord, InvokeOpts } from '../src/cli-adapters/types.js';
import {
  verifyDeliveredPolicy,
  type DeliveredSpec,
} from '../src/queues/cli-exec/transport-policy-verify.js';

const provider = (over: Record<string, unknown> = {}): CliProviderRecord =>
  ({
    id: 'p',
    label: 'test',
    name: 'test',
    wrapperPath: null,
    executablePath: null,
    cliArgs: null,
    envVars: null,
    effortLevel: null,
    model: null,
    ...over,
  }) as unknown as CliProviderRecord;

const NONE: TransportPolicy = {
  model: null,
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
};
const LOW: TransportPolicy = { ...NONE, effort: 'low' };

const claudeAdapter = new ClaudeCodeAdapter();
const ollamaAdapter = new OllamaAdapter();
const codexAdapter = new CodexAdapter();
const claudeBuild = (opts: InvokeOpts) => claudeAdapter.buildCliInvocation(provider(), 'p', opts);
const ollamaProv = (over: Record<string, unknown> = {}) => provider({ model: 'qwen3:8b', ...over });
const ollamaBuild = (opts: InvokeOpts, prov = ollamaProv()) =>
  ollamaAdapter.buildCliInvocation(prov, 'p', opts);
const codexProv = provider({ model: 'gpt-provider', cliVersion: '0.154.0' });
const codexBuild = (opts: InvokeOpts) => codexAdapter.buildCliInvocation(codexProv, 'p', opts);

function codexEffortArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length - 1; i++)
    if (args[i] === '-c' && args[i + 1]!.startsWith('model_reasoning_effort='))
      return args[i + 1]!.slice('model_reasoning_effort='.length).replaceAll('"', '');
  return undefined;
}

function refusalOf(fn: () => unknown): TransportPolicyRefusal {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransportPolicyRefusal);
    return err as TransportPolicyRefusal;
  }
  throw new Error('expected a refusal');
}

describe('G1: the recorded effort is the delivered effort', () => {
  it('claude-code', () => {
    const opts = { transportPolicy: LOW };
    const spec = claudeBuild(opts);
    expect(claudeAdapter.effortDecision(provider(), opts)).toEqual({
      level: 'low',
      source: 'step',
    });
    expect(spec.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
  });
  it('ollama', () => {
    const opts = { transportPolicy: LOW };
    const spec = ollamaBuild(opts);
    expect(ollamaAdapter.effortDecision(ollamaProv(), opts)).toEqual({
      level: 'low',
      source: 'step',
    });
    expect(spec.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
  });
  it('codex-exec', () => {
    const opts = { transportPolicy: LOW };
    const spec = codexBuild(opts);
    expect(codexAdapter.effortDecision(codexProv, opts)).toEqual({ level: 'low', source: 'step' });
    expect(codexEffortArg(spec.args)).toBe('low');
  });
  it('no policy and effort null policy keep scale_max', () => {
    for (const [adapter, prov] of [
      [claudeAdapter, provider()],
      [ollamaAdapter, ollamaProv()],
      [codexAdapter, codexProv],
    ] as const) {
      const base = adapter.effortDecision(prov, {});
      expect(base.source).toBe('scale_max');
      expect(adapter.effortDecision(prov, { transportPolicy: NONE })).toEqual(base);
    }
  });
});

describe('G2: the thinking-disable route under an effort pin', () => {
  const cloud = (disableThinking: boolean) =>
    ollamaProv({ model: 'deepseek-v4-pro:cloud', disableThinking });
  it('refuses an effort pin through the sidecar', () => {
    const err = refusalOf(() => ollamaBuild({ transportPolicy: LOW }, cloud(true)));
    expect(err.code).toBe('raw-override');
    expect(err.capability).toBe('effort');
  });
  it('refuses an explicit envVar naming the sidecar', () => {
    const prov = ollamaProv({ envVars: { ANTHROPIC_BASE_URL: OLLAMA_THINKING_PROXY_URL } });
    const err = refusalOf(() => ollamaBuild({ transportPolicy: LOW }, prov));
    expect(err.code).toBe('raw-override');
  });
  it('an effort null policy builds and verifies', () => {
    const spec = ollamaBuild({ transportPolicy: NONE }, cloud(true));
    expect(spec.env.ANTHROPIC_BASE_URL).toBe(OLLAMA_THINKING_PROXY_URL);
    expect(spec.transportPolicy).toBeDefined();
    expect(
      verifyDeliveredPolicy(spec.transportPolicy!, {
        command: spec.command,
        args: spec.args,
        env: spec.env,
      }).enforcement,
    ).toBe('verified');
  });
  it('disableThinking false with an effort pin goes to the cloud', () => {
    const spec = ollamaBuild({ transportPolicy: LOW }, cloud(false));
    expect(spec.env.ANTHROPIC_BASE_URL).toBe(OLLAMA_CLOUD_URL);
  });
  it('no policy keeps the sidecar and stamps nothing', () => {
    const spec = ollamaBuild({}, cloud(true));
    expect(spec.env.ANTHROPIC_BASE_URL).toBe(OLLAMA_THINKING_PROXY_URL);
    expect(spec.transportPolicy).toBeUndefined();
  });
});

describe('G4: inherited property names never reach a bare TypeError', () => {
  const SCALE = { values: ['low', 'medium', 'high'], max: 'high' } as const;
  const stampFor = (t: PolicyTransport, command: string) =>
    resolveTransportPolicy(t, NONE, { effortScale: SCALE, command }).stamp;
  const CFG = [
    '-c',
    'features.multi_agent_v2=false',
    '-c',
    'skills.bundled.enabled=false',
    '-c',
    'project_doc_max_bytes=131072',
  ];
  const execSpec = (extra: string[]): DeliveredSpec => ({
    command: 'codex',
    args: ['exec', '--json', ...CFG, ...extra],
    env: {},
  });
  const appSpec = (extra: string[]): DeliveredSpec => ({
    command: 'codex',
    args: ['app-server', ...CFG, ...extra],
    env: {},
    appServer: { model: null, effort: null },
  });
  const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];
  it.each(names.flatMap((n) => [['exec', n] as const, ['app-server', n] as const]))(
    'codex %s -c %s=1 is a typed raw-override',
    (form, name) => {
      const stamp = stampFor(form === 'exec' ? 'codex-exec' : 'codex-app-server', 'codex');
      const spec = (form === 'exec' ? execSpec : appSpec)(['-c', `${name}=1`]);
      const err = refusalOf(() => verifyDeliveredPolicy(stamp, spec));
      expect(err.code).toBe('raw-override');
    },
  );

  const transports: Array<[PolicyTransport, string]> = [
    ['claude-code', 'claude'],
    ['ollama-claude', 'claude'],
    ['codex-exec', 'codex'],
    ['codex-app-server', 'codex'],
    ['antigravity', 'agy'],
    ['gemini', 'gemini'],
  ];
  // Inherited names are not own policy env: each resolves to either a typed refusal or a pass,
  // never a TypeError. The outcome is not pinned here, only its type.
  it.each(transports.flatMap(([t, c]) => names.map((n) => [t, c, n] as const)))(
    '%s (%s) env %s',
    (transport, command, name) => {
      const stamp = stampFor(transport, command);
      const env = { ['__proto__']: 'x', [name]: 'x' } as Record<string, string>;
      try {
        verifyDeliveredPolicy(stamp, { command, args: [], env });
      } catch (err) {
        expect(err).toBeInstanceOf(TransportPolicyRefusal);
      }
    },
  );
});

describe('G6: strict policy shape at the resolver', () => {
  const SCALE = { values: ['low', 'medium', 'high'], max: 'high' } as const;
  const TRANSPORTS: Array<[PolicyTransport, string]> = [
    ['claude-code', 'claude'],
    ['ollama-claude', 'claude'],
    ['codex-exec', 'codex'],
    ['codex-app-server', 'codex'],
    ['antigravity', 'agy'],
    ['gemini', 'gemini'],
  ];
  const bad: Array<[string, unknown]> = [
    ["mcp 'None'", { ...NONE, mcp: 'None' }],
    ["mcp 'NONE '", { ...NONE, mcp: 'NONE ' }],
    ['mcp undefined', { ...NONE, mcp: undefined }],
    ["toolsOff 'false'", { ...NONE, toolsOff: 'false' }],
    ["nativeWebDenied 'false'", { ...NONE, nativeWebDenied: 'false' }],
    ['model 5', { ...NONE, model: 5 }],
    ['effort {}', { ...NONE, effort: {} }],
    ['empty object', {}],
    ['extra key', { ...NONE, extra: 1 }],
    ['null', null],
    ['array', []],
  ];
  const resolve = (t: PolicyTransport, c: string, p: unknown) =>
    resolveTransportPolicy(t, p as TransportPolicy, { effortScale: SCALE, command: c });
  it.each(TRANSPORTS.flatMap(([t, c]) => bad.map(([n, p]) => [t, c, n, p] as const)))(
    '%s (%s) %s is invalid-policy',
    (t, c, _n, p) => {
      expect(refusalOf(() => resolve(t, c, p)).code).toBe('invalid-policy');
    },
  );
  it('the detail never carries the offending value', () => {
    const err = refusalOf(() => resolve('claude-code', 'claude', { ...NONE, mcp: 'NONE ' }));
    expect(err.detail).not.toContain('NONE ');
    expect(err.detail).toContain('mcp');
  });
  it.each(TRANSPORTS)('%s: a well-formed policy resolves', (t, c) => {
    expect(resolve(t, c, NONE).stamp.transport).toBe(t);
  });
  it('an adapter build refuses a malformed policy before any spec', () => {
    const opts = { transportPolicy: { ...NONE, mcp: 'None' } as unknown as TransportPolicy };
    const err = refusalOf(() => claudeBuild(opts));
    expect(err.code).toBe('invalid-policy');
  });
});

describe('a supplied falsy transportPolicy is malformed, never absent', () => {
  it.each([[false], [0], [''], [null]])('claude build refuses %j', (bad) => {
    const err = refusalOf(() => claudeBuild({ transportPolicy: bad as never }));
    expect(err.code).toBe('invalid-policy');
  });
  it.each([[false], [0], [''], [null]])('assertPolicyStamped refuses %j unstamped', (bad) => {
    refusalOf(() => assertPolicyStamped(bad as never, {}, 'p'));
  });
});
