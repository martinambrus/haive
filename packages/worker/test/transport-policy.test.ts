import { afterEach, describe, expect, it } from 'vitest';
import {
  TRANSPORT_MECHANISMS,
  TransportPolicyRefusal,
  assertPolicyStamped,
  isSafeModelId,
  isVerifiedEvidence,
  refuseUnpolicedPath,
  resolveTransportPolicy,
  unionDenials,
  type EvidenceClass,
  type PolicyCapability,
  type PolicyTransport,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';

const SCALE = { values: ['low', 'medium', 'high'], max: 'high' } as const;
const CAPS: PolicyCapability[] = ['model', 'effort', 'web', 'toolsOff', 'mcpNone'];
const TRANSPORTS = Object.keys(TRANSPORT_MECHANISMS) as PolicyTransport[];
const NONE: TransportPolicy = {
  model: null,
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
};
const ctx = (over: Record<string, unknown> = {}) => ({
  effortScale: SCALE,
  command: 'claude',
  ...over,
});

/** A policy asking for exactly one capability. */
function policyFor(cap: PolicyCapability): TransportPolicy {
  switch (cap) {
    case 'model':
      return { ...NONE, model: 'm-1' };
    case 'effort':
      return { ...NONE, effort: 'high' };
    case 'web':
      return { ...NONE, nativeWebDenied: true };
    case 'toolsOff':
      return { ...NONE, toolsOff: true };
    case 'mcpNone':
      return { ...NONE, mcp: 'none' };
  }
}

function refusal(fn: () => unknown): TransportPolicyRefusal {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransportPolicyRefusal);
    return err as TransportPolicyRefusal;
  }
  throw new Error('expected a TransportPolicyRefusal');
}

describe('control 5: registry', () => {
  it('only the five measured evidence classes count as verified', () => {
    const verified: EvidenceClass[] = [
      'recorder',
      'production-measured',
      'shipped-schema',
      'shipped-source',
      'shipped-help',
    ];
    for (const e of verified) expect(isVerifiedEvidence(e)).toBe(true);
    expect(isVerifiedEvidence('parse-only')).toBe(false);
    expect(isVerifiedEvidence('none')).toBe(false);
  });

  const rows = TRANSPORTS.flatMap((t) => CAPS.map((c) => [t, c] as const));
  it.each(rows)('%s / %s resolves iff its claim is verified', (transport, cap) => {
    const claim = TRANSPORT_MECHANISMS[transport][cap];
    const run = () => resolveTransportPolicy(transport, policyFor(cap), ctx());
    if (claim && isVerifiedEvidence(claim.evidence)) {
      expect(run).not.toThrow();
    } else {
      const r = refusal(run);
      expect(r.code).toBe('unverifiable-mechanism');
      expect(r.capability).toBe(cap);
      expect(r.transport).toBe(transport);
    }
  });

  it('every claim documents spelling, pinned build and ref', () => {
    for (const t of TRANSPORTS)
      for (const c of CAPS) {
        const claim = TRANSPORT_MECHANISMS[t][c];
        if (!claim) continue;
        expect(claim.spelling.length, `${t}/${c} spelling`).toBeGreaterThan(0);
        expect(claim.pinned.length, `${t}/${c} pinned`).toBeGreaterThan(0);
        expect(claim.ref.length, `${t}/${c} ref`).toBeGreaterThan(0);
      }
  });

  it('matches the documented verified matrix', () => {
    const verifiedCaps = (t: PolicyTransport) =>
      CAPS.filter((c) => {
        const claim = TRANSPORT_MECHANISMS[t][c];
        return claim !== null && isVerifiedEvidence(claim.evidence);
      });
    expect(verifiedCaps('claude-code')).toEqual(CAPS);
    expect(verifiedCaps('ollama-claude')).toEqual(CAPS);
    expect(verifiedCaps('codex-exec')).toEqual(['model', 'effort', 'web']);
    expect(verifiedCaps('codex-app-server')).toEqual(['model', 'effort', 'web']);
    expect(verifiedCaps('antigravity')).toEqual(['model']);
    expect(verifiedCaps('gemini')).toEqual(['model']);
    expect(TRANSPORT_MECHANISMS.antigravity.effort?.evidence).toBe('parse-only');
  });
});

describe('control 7: negative control', () => {
  const claim = TRANSPORT_MECHANISMS['claude-code'].web!;
  const original = claim.evidence;
  afterEach(() => {
    claim.evidence = original;
  });

  it('downgrading a verified claim to parse-only makes the resolver refuse it', () => {
    expect(() => resolveTransportPolicy('claude-code', policyFor('web'), ctx())).not.toThrow();
    claim.evidence = 'parse-only';
    const r = refusal(() => resolveTransportPolicy('claude-code', policyFor('web'), ctx()));
    expect(r.code).toBe('unverifiable-mechanism');
    expect(r.capability).toBe('web');
  });

  it('the codex web claim is the exact web_search key, not look-alike spellings', () => {
    const r = resolveTransportPolicy('codex-exec', policyFor('web'), ctx({ command: 'codex' }));
    expect(r.stamp.expected.groups).toEqual([{ flag: '-c', values: ['web_search="disabled"'] }]);
    for (const wrong of ['web_search_enabled="false"', 'tools.web_search=false'])
      expect(r.stamp.expected.groups[0]!.values).not.toContain(wrong);
  });
});

describe('resolve', () => {
  it('union keeps step denials first, adds WebSearch/WebFetch and dedupes', () => {
    expect(unionDenials(['Agent', 'WebFetch'], ['WebSearch', 'WebFetch'])).toEqual([
      'Agent',
      'WebFetch',
      'WebSearch',
    ]);
    expect(unionDenials(undefined, ['WebSearch'])).toEqual(['WebSearch']);
    const r = resolveTransportPolicy(
      'claude-code',
      policyFor('web'),
      ctx({ stepDenials: ['Agent'] }),
    );
    expect(r.denials).toEqual(['Agent', 'WebSearch', 'WebFetch']);
    expect(r.stamp.expected.groups).toContainEqual({
      flag: '--disallowedTools',
      values: ['Agent', 'WebSearch', 'WebFetch'],
    });
  });

  it('step denials survive a policy that denies no web', () => {
    const r = resolveTransportPolicy('claude-code', NONE, ctx({ stepDenials: ['Agent'] }));
    expect(r.denials).toEqual(['Agent']);
  });

  it('step disableTools alone yields --tools ""', () => {
    const r = resolveTransportPolicy('claude-code', NONE, ctx({ stepDisableTools: true }));
    expect(r.toolsOff).toBe(true);
    expect(r.mcpNone).toBe(false);
    expect(r.stamp.expected.groups).toContainEqual({ flag: '--tools', values: [''] });
  });

  it('toolsOff implies mcpNone', () => {
    const r = resolveTransportPolicy('claude-code', policyFor('toolsOff'), ctx());
    expect(r.mcpNone).toBe(true);
    expect(r.stamp.expected.mcpNone).toBe(true);
    expect(r.stamp.expected.groups).toContainEqual({ flag: '--strict-mcp-config', values: [] });
  });

  it.each(['--x', 'a b', 'a"b', "a'b", '', 'a'.repeat(201)])('refuses unsafe model %j', (model) => {
    expect(isSafeModelId(model)).toBe(false);
    const r = refusal(() => resolveTransportPolicy('claude-code', { ...NONE, model }, ctx()));
    expect(r.code).toBe('invalid-policy');
  });

  it('accepts ordinary model ids, 200 chars at most', () => {
    for (const m of ['claude-opus-4-7', 'gpt-5.1-codex', 'a/b:c@d', 'a'.repeat(200)])
      expect(isSafeModelId(m)).toBe(true);
  });

  it('refuses an effort off the scale or with no scale', () => {
    const off = refusal(() =>
      resolveTransportPolicy('claude-code', { ...NONE, effort: 'ultra' }, ctx()),
    );
    expect(off.code).toBe('invalid-policy');
    const noScale = refusal(() =>
      resolveTransportPolicy(
        'claude-code',
        { ...NONE, effort: 'high' },
        ctx({ effortScale: null }),
      ),
    );
    expect(noScale.code).toBe('invalid-policy');
  });

  it('allows a null model and a null effort', () => {
    const r = resolveTransportPolicy('claude-code', NONE, ctx({ effortScale: null }));
    expect(r.model).toBeNull();
    expect(r.effort).toBeNull();
    expect(r.stamp.expected.groups).toEqual([]);
    expect(r.stamp.expected.env).toEqual({});
  });

  it('expected.appServer exists only for codex-app-server', () => {
    const pol = { ...NONE, model: 'm-1', effort: 'high' };
    const app = resolveTransportPolicy('codex-app-server', pol, ctx({ command: 'codex' }));
    expect(app.stamp.expected.appServer).toEqual({ model: 'm-1', effort: 'high' });
    expect(app.stamp.expected.groups).toEqual([]);
    const exec = resolveTransportPolicy('codex-exec', pol, ctx({ command: 'codex' }));
    expect(exec.stamp.expected.appServer).toBeUndefined();
    expect(exec.stamp.expected.groups).toEqual([
      { flag: '--model', values: ['m-1'] },
      { flag: '-c', values: ['model_reasoning_effort="high"'] },
    ]);
    const claude = resolveTransportPolicy('claude-code', pol, ctx());
    expect(claude.stamp.expected.appServer).toBeUndefined();
  });

  it('ollama-claude adds ANTHROPIC_MODEL, claude-code does not', () => {
    const pol = { ...NONE, model: 'm-1', effort: 'high' };
    const o = resolveTransportPolicy(
      'ollama-claude',
      pol,
      ctx({ ownEnv: { ANTHROPIC_BASE_URL: 'http://ollama:11434' } }),
    );
    expect(o.stamp.expected.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://ollama:11434',
      ANTHROPIC_MODEL: 'm-1',
      CLAUDE_CODE_EFFORT_LEVEL: 'high',
    });
    const c = resolveTransportPolicy('claude-code', pol, ctx());
    expect(c.stamp.expected.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'high' });
  });

  it('the stamp carries version, transport and the policy', () => {
    const pol = policyFor('model');
    const r = resolveTransportPolicy('gemini', pol, ctx({ command: 'gemini' }));
    expect(r.stamp).toMatchObject({ version: 1, transport: 'gemini', policy: pol });
  });
});

describe('assertPolicyStamped', () => {
  const pol = policyFor('model');
  const stamped = resolveTransportPolicy('claude-code', pol, ctx()).stamp;

  it('does nothing without a policy', () => {
    expect(() => assertPolicyStamped(undefined, {}, 'p')).not.toThrow();
  });
  it('refuses an unstamped spec as unsupported-transport', () => {
    expect(refusal(() => assertPolicyStamped(pol, {}, 'p')).code).toBe('unsupported-transport');
  });
  it('refuses the stamp of another policy as not-delivered', () => {
    const r = refusal(() =>
      assertPolicyStamped({ ...pol, model: 'other' }, { transportPolicy: stamped }, 'p'),
    );
    expect(r.code).toBe('not-delivered');
  });
  it('accepts the stamp of the same policy', () => {
    expect(() => assertPolicyStamped({ ...pol }, { transportPolicy: stamped }, 'p')).not.toThrow();
  });
  it('refuseUnpolicedPath throws unsupported-transport and is not a ProviderBuildError', () => {
    const r = refusal(() => refuseUnpolicedPath('p', 'sub-agent split'));
    expect(r.code).toBe('unsupported-transport');
    expect(r.name).toBe('TransportPolicyRefusal');
  });
});
