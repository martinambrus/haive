import { isIP } from 'node:net';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import type { CliProviderName } from '../cli-adapters/types.js';
import { renderSquidConfig } from '../sandbox/squid-config.js';
import { EgressRefusal } from './egress-refusal.js';

export const EGRESS_PROFILE_VERSION = 1;
export const EGRESS_ACL_POLICY_VERSION = 1;
export const GATEWAY_RENDER_OPTIONS = { accessLog: true, dnsV4First: true } as const;

export interface EgressProfile {
  version: number;
  transport: string;
  adapter: string;
  domains: string[];
}

const ADAPTER_BY_TRANSPORT: Record<string, CliProviderName> = {
  'claude-code': 'claude-code',
  'ollama-claude': 'ollama',
  'codex-exec': 'codex',
  'codex-app-server': 'codex',
  antigravity: 'antigravity',
  gemini: 'gemini',
};

const HOSTNAME = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

const canonicalDomains = (domains: readonly string[]): string[] =>
  Array.from(new Set(domains.map((d) => d.toLowerCase()))).sort();

export function assertEgressProfile(profile: EgressProfile): void {
  if (profile.domains.length === 0) throw new EgressRefusal('egress_allowlist_invalid', 'empty');
  for (const token of profile.domains) {
    const lower = token.toLowerCase();
    if (isIP(lower) !== 0 || !HOSTNAME.test(lower)) {
      throw new EgressRefusal('egress_allowlist_invalid', token);
    }
  }
}

export function egressProfile(transport: string): EgressProfile {
  const adapter = Object.hasOwn(ADAPTER_BY_TRANSPORT, transport)
    ? ADAPTER_BY_TRANSPORT[transport]
    : undefined;
  if (!adapter) throw new EgressRefusal('egress_profile_unknown', transport);
  const profile: EgressProfile = {
    version: EGRESS_PROFILE_VERSION,
    transport,
    adapter,
    domains: canonicalDomains(cliAdapterRegistry.get(adapter).defaultEgressDomains),
  };
  assertEgressProfile(profile);
  return profile;
}

const gatewayConfig = (domains: string[]): string =>
  renderSquidConfig({ domains, ips: [], ...GATEWAY_RENDER_OPTIONS });

export function allowlistPayload(profile: EgressProfile, gatewayImageId: string) {
  assertEgressProfile(profile);
  if (!IMAGE_ID.test(gatewayImageId)) throw new EgressRefusal('egress_image_unpinned');
  const domains = canonicalDomains(profile.domains);
  return {
    profileVersion: profile.version,
    transport: profile.transport,
    adapter: profile.adapter,
    domains,
    squidConfSha256: sha256(gatewayConfig(domains)),
    gatewayImageId,
    aclPolicyVersion: EGRESS_ACL_POLICY_VERSION,
    renderOptions: { ...GATEWAY_RENDER_OPTIONS },
  };
}

export function allowlistIdentity(profile: EgressProfile, gatewayImageId: string) {
  const payload = allowlistPayload(profile, gatewayImageId);
  const config = gatewayConfig(payload.domains);
  return {
    hash: sha256(canonicalJson(payload)),
    config,
    configSha256: payload.squidConfSha256,
    payload,
  };
}
