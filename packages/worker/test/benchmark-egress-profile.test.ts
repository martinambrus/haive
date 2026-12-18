import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { PROOF_REFUSAL_DETAILS } from '../src/benchmark/run.js';
import {
  EGRESS_REFUSAL_CODES,
  EgressRefusal,
  type EgressRefusalCode,
} from '../src/benchmark/egress-refusal.js';
import {
  allowlistIdentity,
  allowlistPayload,
  egressProfile,
  EGRESS_ACL_POLICY_VERSION,
  GATEWAY_RENDER_OPTIONS,
  type EgressProfile,
} from '../src/benchmark/egress-profile.js';
import { checkSquidConformance } from '../src/benchmark/egress-conformance.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const TRANSPORTS = [
  'claude-code',
  'ollama-claude',
  'codex-exec',
  'codex-app-server',
  'antigravity',
  'gemini',
] as const;

const codeOf = (fn: () => unknown): { code: string; detail?: string } | null => {
  try {
    fn();
  } catch (error) {
    if (error instanceof EgressRefusal) return { code: error.code, detail: error.detail };
    throw error;
  }
  return null;
};

describe('egress profile', () => {
  it('lists the domains per transport', () => {
    expect(egressProfile('claude-code').domains).toEqual(['api.anthropic.com']);
    expect(egressProfile('ollama-claude').domains).toEqual(['*.ollama.com', 'ollama.com']);
  });

  it.each(TRANSPORTS)('builds %s and renders a conforming config', (transport) => {
    const profile = egressProfile(transport);
    expect(profile.domains.length).toBeGreaterThan(0);
    const identity = allowlistIdentity(profile, IMAGE);
    expect(checkSquidConformance(identity.config)).toEqual({ ok: true });
    expect(identity.configSha256).toBe(sha256(identity.config));
  });

  it('refuses an unknown transport', () => {
    expect(codeOf(() => egressProfile('nope'))).toEqual({
      code: 'egress_profile_unknown',
      detail: 'nope',
    });
  });

  const base = egressProfile('claude-code');
  it.each([
    ['an IP', '10.0.0.1'],
    ['an IPv6', '::1'],
    ['a wildcard', '*'],
    ['a double wildcard', '*.*'],
    ['a space', 'a b.com'],
    ['no dot', 'localhost'],
  ])('refuses %s', (_label, token) => {
    const profile: EgressProfile = { ...base, domains: [token] };
    expect(codeOf(() => allowlistIdentity(profile, IMAGE))).toEqual({
      code: 'egress_allowlist_invalid',
      detail: token,
    });
    expect(codeOf(() => allowlistPayload(profile, IMAGE))?.code).toBe('egress_allowlist_invalid');
  });

  it('refuses an empty list', () => {
    expect(codeOf(() => allowlistIdentity({ ...base, domains: [] }, IMAGE))).toEqual({
      code: 'egress_allowlist_invalid',
      detail: 'empty',
    });
  });

  it('refuses an image that is not a pinned id', () => {
    for (const image of ['latest', 'sha256:abc', `sha256:${'A'.repeat(64)}`]) {
      expect(codeOf(() => allowlistIdentity(base, image))?.code).toBe('egress_image_unpinned');
    }
  });

  it('hashes the same under reordered, duplicated and upper-case domains', () => {
    const a: EgressProfile = { ...base, domains: ['b.example.com', 'a.example.com'] };
    const b: EgressProfile = {
      ...base,
      domains: ['A.example.com', 'b.EXAMPLE.com', 'a.example.com'],
    };
    expect(allowlistIdentity(a, IMAGE).hash).toBe(allowlistIdentity(b, IMAGE).hash);
  });

  it('changes the hash when any payload field changes', () => {
    const identity = allowlistIdentity(base, IMAGE);
    const original = identity.hash;
    const payload = identity.payload;
    expect(original).toBe(sha256(canonicalJson(payload)));
    const mutations: Record<string, unknown>[] = [
      { domains: [...payload.domains, 'extra.example.com'] },
      { transport: 'other' },
      { adapter: 'other' },
      { gatewayImageId: `sha256:${'b'.repeat(64)}` },
      { squidConfSha256: sha256(`${identity.config}# x\n`) },
      { aclPolicyVersion: EGRESS_ACL_POLICY_VERSION + 1 },
      { profileVersion: payload.profileVersion + 1 },
      { renderOptions: { ...GATEWAY_RENDER_OPTIONS, accessLog: false } },
      { renderOptions: { ...GATEWAY_RENDER_OPTIONS, dnsV4First: false } },
    ];
    for (const change of mutations) {
      expect(sha256(canonicalJson({ ...payload, ...change }))).not.toBe(original);
    }
  });

  it('hashes differ across transports', () => {
    expect(allowlistIdentity(egressProfile('claude-code'), IMAGE).hash).not.toBe(
      allowlistIdentity(egressProfile('ollama-claude'), IMAGE).hash,
    );
  });
});

describe('EgressRefusal', () => {
  const expected: Record<EgressRefusalCode, string> = {
    egress_profile_unknown: 'egress_mismatch',
    egress_allowlist_invalid: 'egress_mismatch',
    egress_config_nonconforming: 'egress_mismatch',
    egress_mismatch: 'egress_mismatch',
    egress_image_unpinned: 'image_mismatch',
    egress_image_missing: 'image_mismatch',
    egress_network_create_failed: 'network_create_failed',
    egress_gateway_unready: 'network_create_failed',
    egress_deadline: 'network_create_failed',
    egress_cleanup_unverified: 'network_create_failed',
    egress_construction_invalid: 'network_not_isolated',
    egress_probe_blind: 'network_not_isolated',
    egress_probe_unavailable: 'network_not_isolated',
    egress_host_reachable: 'host_reachable',
    egress_proxy_env_mismatch: 'proxy_env_mismatch',
  };

  it('has exactly the documented codes', () => {
    expect([...EGRESS_REFUSAL_CODES].sort()).toEqual(Object.keys(expected).sort());
    expect(EGRESS_REFUSAL_CODES).toHaveLength(15);
  });

  it.each(EGRESS_REFUSAL_CODES)('maps %s to its proof detail', (code) => {
    const refusal = new EgressRefusal(code);
    expect(refusal.proof).toBe(expected[code]);
    expect(PROOF_REFUSAL_DETAILS as readonly string[]).toContain(refusal.proof);
    expect(refusal.message).toBe(code);
  });

  it('carries the detail in the message and an explicit proof', () => {
    const refusal = new EgressRefusal('egress_deadline', 'probe', 'host_reachable');
    expect(refusal.message).toBe('egress_deadline probe');
    expect(refusal.detail).toBe('probe');
    expect(refusal.proof).toBe('host_reachable');
  });
});
