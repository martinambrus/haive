import type { ProofRefusalDetail } from './run.js';

export const EGRESS_REFUSAL_CODES = [
  'egress_profile_unknown',
  'egress_allowlist_invalid',
  'egress_image_unpinned',
  'egress_image_missing',
  'egress_config_nonconforming',
  'egress_network_create_failed',
  'egress_gateway_unready',
  'egress_construction_invalid',
  'egress_host_reachable',
  'egress_probe_blind',
  'egress_probe_unavailable',
  'egress_mismatch',
  'egress_endpoint_not_allowlisted',
  'egress_proxy_env_mismatch',
  'egress_deadline',
  'egress_cleanup_unverified',
] as const;
export type EgressRefusalCode = (typeof EGRESS_REFUSAL_CODES)[number];

const PROOF_DETAIL: Record<EgressRefusalCode, ProofRefusalDetail> = {
  egress_profile_unknown: 'egress_mismatch',
  egress_allowlist_invalid: 'egress_mismatch',
  egress_config_nonconforming: 'egress_mismatch',
  egress_mismatch: 'egress_mismatch',
  egress_endpoint_not_allowlisted: 'egress_mismatch',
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

export const toProofDetail = (code: EgressRefusalCode): ProofRefusalDetail => PROOF_DETAIL[code];

/** The code is the contract; `detail` is a non-secret fact (a token, a field path), never a tool's error message. */
export class EgressRefusal extends Error {
  readonly proof: ProofRefusalDetail;
  constructor(
    readonly code: EgressRefusalCode,
    readonly detail?: string,
    proof?: ProofRefusalDetail,
  ) {
    super(detail === undefined ? code : `${code} ${detail}`);
    this.name = 'EgressRefusal';
    this.proof = proof ?? toProofDetail(code);
  }
}
