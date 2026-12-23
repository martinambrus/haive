import { z } from 'zod';
import type { AuthMode, CacheTtl, LivePriceRow } from '@haive/shared';
import { effortSchema, type SecretLocation } from '@haive/module-benchmarks/contracts';
import { familyOf } from '@haive/module-benchmarks/judge';
import { assertSafeData, canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type {
  BuiltJudgePrompt,
  FamilyMap,
  JudgeEligibility,
  JudgeRequestManifest,
  JudgeResult,
} from '@haive/module-benchmarks/judge';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import {
  assertPolicyStamped,
  TransportPolicyRefusal,
  type PolicyTransport,
  type TransportPolicy,
} from '../cli-adapters/transport-policy.js';
import type {
  CliCommandSpec,
  CliProviderName,
  CliProviderRecord,
  EffortDecision,
  InvokeOpts,
} from '../cli-adapters/types.js';
import { verifyDeliveredPolicy } from '../queues/cli-exec/transport-policy-verify.js';
import type { SettledOutcome } from './settlement.js';
import type { ProofRefusalDetail } from './run.js';

/**
 * S5c C3: the contracts of the isolated, tools-off judge executor. One judge observation is
 * exactly one CLI call through the S3 observation runtime (`executePreparedInvocation` inside owned
 * sandbox resources); this module builds and checks what goes in, and checks what comes out. It
 * starts no process, opens no store and makes no model call. The runtime itself is a `JudgePort`
 * (not wired in production: owned runs have no egress yet) so a fake controller can stand in.
 */

/** Only transports whose tools-off delivery is verified from the pinned CLI (TRANSPORT_MECHANISMS). */
export const JUDGE_TRANSPORTS = [
  'claude-code',
  'ollama-claude',
] as const satisfies readonly PolicyTransport[];
export type JudgeTransport = (typeof JUDGE_TRANSPORTS)[number];

export type JudgeEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface JudgeExecLimits {
  /** Wall limit of the one CLI call: the runtime kills the container and AWAITS verified removal. */
  timeoutMs: number;
  /** Cap on the raw stream bytes the runtime keeps; beyond it the run ends as an overflow. */
  maxOutputBytes: number;
}
export const JUDGE_EXEC_LIMITS: Readonly<JudgeExecLimits> = Object.freeze({
  timeoutMs: 300_000,
  maxOutputBytes: 4 * 1024 * 1024,
});

/** The reviewed, pinned description of one judge configuration. It never carries a credential. */
export interface JudgeProfile {
  transport: JudgeTransport;
  /** The manifest's dispatch.cli and dispatch.adapter; the identity binding checks both. */
  cli: string;
  adapter: string;
  /** Sent to the CLI as --model. */
  requestedModel: string;
  /** The ONE exact served string the CLI must report for the whole transcript (the reviewed
   *  requested-to-served binding of a wrapper or gateway). It must be in the family map. */
  servedModel: string;
  effort: JudgeEffort;
  effortSource: 'step' | 'provider' | 'scale_max' | 'none';
  cliVersion: string;
  /** Immutable image id, `sha256:<64 hex>`. */
  imageIdentity: string;
  build: string;
  configSha256: string;
  /** Opaque reference the runtime resolves into one fresh credential lease per call. Never a secret. */
  credentialRef: string;
  limits: JudgeExecLimits;
  /** sha256 of the allowlist profile the call must run through; compared with the measured `allowlistHash`. */
  egressHash?: string;
}

export type JudgeProfileRefusalCode =
  'invalid_profile' | 'unsupported_transport' | 'unknown_served_model' | 'effort_dropped';

/** What the runtime receives: the spec was built and asserted here, the port runs exactly this. */
export interface JudgeExecRequest {
  /** The JudgeStore row id. */
  observationId: string;
  slotId: string;
  repeatIndex: 0 | 1;
  profile: JudgeProfile;
  spec: CliCommandSpec;
  /** sha256 of the exact prompt bytes inside `spec`; equals the C1 prompt hash. */
  promptSha256: string;
  limits: JudgeExecLimits;
}

export interface JudgePreflightRequest {
  profile: JudgeProfile;
  repeatIndex: 0 | 1;
  /** Null before the reservation: preflight never has an observation id. */
  observationId: string | null;
}

/** Every field is what the runtime MEASURED (inspect), not what it intended; `internal` and
 *  `hostAddress` are reported as observed so a weak scope can be named. */
export interface JudgeGatewayNetwork {
  mode: 'gateway';
  network: string;
  internal: boolean;
  hostAddress: 'inhibited' | 'present';
  gatewayContainerId: string;
  allowlistHash: string;
  proxyEnv: Readonly<Record<string, string>>;
}

export type JudgeNetworkFact = { mode: 'none' } | JudgeGatewayNetwork;

/** Facts of the one call that the spec alone cannot prove; filled by the runtime from what it
 *  actually created (docker options, lease volumes, container ids), never from what it intended. */
export interface JudgeIsolationFacts {
  /** Fresh per call. `empty` is true only when the cwd and home held nothing at start. */
  scratch: { cwd: string; home: string; session: string; empty: boolean };
  steering: { steerable: boolean; stdinInitial: boolean; interactive: boolean };
  /** MCP servers present in the final delivered configuration. */
  mcp: { configured: readonly string[] };
  /** Docker network the container ran with. */
  network: JudgeNetworkFact;
  mounts: readonly {
    kind: 'volume' | 'bind' | 'tmpfs';
    source: string | null;
    target: string;
    readOnly: boolean;
  }[];
  /** sha256 of the prompt bytes the runtime actually handed to the CLI (argv element or stdin
   *  bytes), measured from the spawn it made; null = not measured. */
  delivered: { promptSha256: string | null };
  /** Judge sandbox ids only; legacy facts use `created.containers` for this count. */
  sandboxContainers?: readonly string[];
  /** Exact ids the call created and exact ids it removed: nothing else may be removed. */
  created: {
    containers: readonly string[];
    volumes: readonly string[];
    networks?: readonly string[];
  };
  removed: {
    containers: readonly string[];
    volumes: readonly string[];
    networks?: readonly string[];
  };
  /** Measured by the runtime from the created container's image id and the digest of the config
   *  it mounted; null = not measured. Compared with the profile, never taken from it. */
  image: { id: string | null; configSha256: string | null };
}

export interface JudgeExecEvidence {
  /** The model span measured from the run-frame write, excluding child startup. */
  durationMs?: number;
  /** Null when the runtime lost the call: settled as unknown with the envelope retained. */
  outcome: SettledOutcome | null;
  observedCliVersion: string | null;
  effortDecision: EffortDecision | null;
  provider: {
    name: string | null;
    authMode: AuthMode;
    cacheTtl: CacheTtl;
    chosen: LivePriceRow | null;
  };
  isolation: JudgeIsolationFacts | null;
}

export const JUDGE_PROOF_RELEASE_MS = 60_000;

export interface JudgeProof {
  /** Idempotent teardown; a correct port never rejects. */
  release(): Promise<void>;
}

export type JudgeCleanupCode = 'lease_finish_unverified' | 'recover_required';

export interface JudgePort {
  /** Runtime, auth availability and transport acceptance; never a model call, never writes. */
  preflight(req: JudgePreflightRequest): Promise<{ ok: true } | { ok: false; code: string }>;
  /** Builds and measures the scope and takes the credential lease after reservation, before the
   *  dispatch stamp. A refusal leaves the observation reserved and unstamped, so the slot resumes
   *  on the next run or cancel settles it. A throwing prove must tear down what it built before
   *  throwing. A port without prove runs as before. */
  prove?(
    req: JudgeExecRequest,
    opts: { signal?: AbortSignal },
  ): Promise<
    | { ok: true; proof: JudgeProof }
    | { ok: false; code: ProofRefusalDetail; cleanupCode?: JudgeCleanupCode }
  >;
  /** The single send: called only after the dispatch claim was won, never retried. */
  execute(
    req: JudgeExecRequest,
    opts: { signal?: AbortSignal; proof?: JudgeProof },
  ): Promise<JudgeExecEvidence>;
}

/** Codes that exclude an otherwise finished call from counting as a judge vote. */
export const JUDGE_VIOLATIONS = Object.freeze([
  'identity_unknown',
  'unknown_model',
  'reroute',
  'mixed_model',
  'family_excluded',
  'tools_used',
  'tools_loaded',
  'tools_unverified',
  'mcp_not_empty',
  'steering_present',
  'mount_forbidden',
  'network_open',
  'scratch_reused',
  'scratch_not_empty',
  'isolation_missing',
  'cleanup_foreign',
  'cleanup_unverified',
  'reply_invalid',
  'prompt_mismatch',
  'not_single_call',
  'image_mismatch',
  'config_mismatch',
  'egress_mismatch',
  'host_reachable',
] as const);
export type JudgeViolation = (typeof JUDGE_VIOLATIONS)[number];

export type JudgeEligibilityInput = Pick<JudgeEligibility, 'contestant' | 'packAuthorFamily'>;

export type JudgeIdentityVerdict =
  | {
      ok: true;
      identity: NonNullable<JudgeResult['identity']>;
      observedModels: string[];
    }
  | { ok: false; violations: JudgeViolation[]; observedModels: string[] };

/** Everything settlement needs about one finished (or lost) judge call. */
export interface JudgeSettlementInput {
  /** The store's dispatch stamp is the only authority on "sent". */
  dispatchedAt: string | null;
  endedAt: string;
  durationMs: number | null;
  controllerLost: boolean;
  cancelRequested: boolean;
  /** Null when `execute` threw or the controller was lost. */
  evidence: JudgeExecEvidence | null;
  profile: JudgeProfile;
  built: Pick<BuiltJudgePrompt, 'promptSha256' | 'permutation'>;
  repeatIndex: 0 | 1;
  rubricVersion: string;
  eligibility: JudgeEligibilityInput;
  familyMap: FamilyMap;
  /** The published raw reply, or null when it was not (or could not be) published. */
  response: { artifactRef: string; sha256: string } | null;
  secretRefused: boolean;
  secretRefusal?: SecretLocation;
  outputRefused: boolean;
  /** Scratch ids already used by earlier calls in this process; a repeat must not reuse one. */
  usedScratch: ReadonlySet<string>;
  /** Names of the volumes the runtime may mount read-only without having created them (caches). */
  sharedReadOnlyVolumes: readonly string[];
}

export class JudgeSpecRefusal extends Error {
  constructor(
    readonly code:
      | 'invalid_profile'
      | 'unsupported_transport'
      | 'raw_override'
      | 'prompt_not_delivered'
      | 'steering_present'
      | 'mcp_not_empty'
      | 'tools_not_off'
      | 'secret_in_spec'
      | 'policy_unstamped'
      | 'spec_field',
    detail?: string,
  ) {
    super(detail ?? `judge spec refused: ${code}`);
    this.name = 'JudgeSpecRefusal';
  }
}

const text = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Sane ceilings so a profile cannot ask for an unbounded call. */
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const judgeProfileSchema = z.strictObject({
  transport: z.enum(JUDGE_TRANSPORTS),
  cli: text,
  adapter: text,
  requestedModel: text,
  servedModel: text,
  effort: effortSchema,
  effortSource: z.enum(['step', 'provider', 'scale_max', 'none']),
  cliVersion: text,
  imageIdentity: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  build: text,
  configSha256: hash,
  credentialRef: text,
  limits: z.strictObject({
    timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS),
    maxOutputBytes: z.number().int().positive().max(MAX_OUTPUT_BYTES),
  }),
  egressHash: hash.optional(),
});

/** Strict parse of an untrusted profile; unknown keys (raw args, env, wrapper or executable
 *  overrides) are refused, the transport must be one of JUDGE_TRANSPORTS. */
export function checkJudgeProfile(
  profile: unknown,
  map: FamilyMap,
): { ok: true; profile: JudgeProfile } | { ok: false; code: JudgeProfileRefusalCode } {
  const transport =
    profile !== null && typeof profile === 'object'
      ? (profile as { transport?: unknown }).transport
      : undefined;
  if (typeof transport === 'string' && !(JUDGE_TRANSPORTS as readonly string[]).includes(transport))
    return { ok: false, code: 'unsupported_transport' };
  const parsed = judgeProfileSchema.safeParse(profile);
  if (!parsed.success) return { ok: false, code: 'invalid_profile' };
  const value: JudgeProfile = parsed.data;
  const adapter = adapterOf(value.adapter);
  if (adapter) {
    // `none` means no effort level: only an adapter without a scale can deliver it.
    const scale = adapter.effortScale;
    const delivered =
      value.effort === 'none' ? scale === null : scale?.values.includes(value.effort);
    if (!delivered) return { ok: false, code: 'effort_dropped' };
  }
  try {
    familyOf(value.servedModel, map);
  } catch {
    return { ok: false, code: 'unknown_served_model' };
  }
  return { ok: true, profile: value };
}

function adapterOf(name: string) {
  return cliAdapterRegistry.has(name as CliProviderName)
    ? cliAdapterRegistry.get(name as CliProviderName)
    : null;
}

/** The transport policy this judge runs under: exact model, effort, native web denied, tools off,
 *  empty MCP. */
export function judgeTransportPolicy(profile: JudgeProfile): TransportPolicy {
  return {
    model: profile.requestedModel,
    effort: profile.effort === 'none' ? null : profile.effort,
    nativeWebDenied: true,
    toolsOff: true,
    mcp: 'none',
  };
}

/** sha256 of the canonical JSON of the transport policy (the manifest's toolsPolicySha256). */
export function judgeToolsPolicySha256(profile: JudgeProfile): string {
  return sha256(canonicalJson(judgeTransportPolicy(profile)));
}

/** The manifest's pinned `dispatch` block for this profile and family map. */
export function judgeDispatchManifest(
  profile: JudgeProfile,
  map: FamilyMap,
): JudgeRequestManifest['dispatch'] {
  return {
    requestedModel: profile.requestedModel,
    cli: profile.cli,
    adapter: profile.adapter,
    cliVersion: profile.cliVersion,
    imageIdentity: profile.imageIdentity,
    build: profile.build,
    effort: profile.effort,
    effortSource: profile.effortSource,
    configSha256: profile.configSha256,
    toolsPolicySha256: judgeToolsPolicySha256(profile),
    familyMapVersion: map.version,
    familyMapSha256: map.sha256,
    // Part of the qualification identity only when set, so a profile without one keeps its key.
    ...(profile.egressHash === undefined ? {} : { egressHash: profile.egressHash }),
  };
}

type RefusalCode = JudgeSpecRefusal['code'];

/** The ollama adapter's fixed placeholder token for a local daemon (ollama.ts): not a credential. */
const OLLAMA_PLACEHOLDER_TOKEN = 'ollama';
const OLLAMA_TOKEN_ENV = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

/** Maps a policy refusal by its CODE, never its message. */
function specCodeOf(err: TransportPolicyRefusal): RefusalCode {
  switch (err.code) {
    case 'unsupported-transport':
    case 'unverifiable-mechanism':
      return 'unsupported_transport';
    case 'invalid-policy':
      return 'invalid_profile';
    case 'raw-override':
    case 'executable-override':
      return 'raw_override';
    case 'mcp-not-empty':
      return 'mcp_not_empty';
    default:
      return 'tools_not_off';
  }
}

/** Synthetic provider like benchmark preparation's: no wrapper, executable, raw args or env. */
function syntheticProvider(profile: JudgeProfile): CliProviderRecord {
  return {
    name: profile.adapter,
    label: profile.adapter,
    enabled: true,
    model: profile.requestedModel,
    effortLevel: null,
    envVars: null,
    cliArgs: null,
    executablePath: null,
    wrapperPath: null,
    wrapperContent: null,
    networkPolicy: { mode: 'none', domains: [], ips: [] },
    egressDomains: [],
    disableThinking: false,
    autoCompactWindow: null,
    autoCompactPercent: null,
    modelLimits: null,
  } as unknown as CliProviderRecord;
}

/** Builds the CLI spec through the adapter registry (never resolveDispatch: it adapts the prompt,
 *  and the delivered bytes must equal the C1 prompt) and asserts it. Throws JudgeSpecRefusal. */
export function buildJudgeSpec(input: {
  built: Pick<BuiltJudgePrompt, 'prompt' | 'promptSha256'>;
  profile: JudgeProfile;
}): CliCommandSpec {
  const { built, profile } = input;
  if (!(JUDGE_TRANSPORTS as readonly string[]).includes(profile.transport))
    throw new JudgeSpecRefusal('unsupported_transport');
  const adapter = adapterOf(profile.adapter);
  if (!adapter) throw new JudgeSpecRefusal('unsupported_transport');
  const provider = syntheticProvider(profile);
  const opts: InvokeOpts = { transportPolicy: judgeTransportPolicy(profile) };
  let spec: CliCommandSpec;
  let decision: EffortDecision;
  try {
    spec = adapter.buildCliInvocation(provider, built.prompt, opts);
    decision = adapter.effortDecision(provider, opts);
    try {
      assertPolicyStamped(opts.transportPolicy, spec, profile.adapter);
    } catch (err) {
      if (err instanceof TransportPolicyRefusal) throw new JudgeSpecRefusal('policy_unstamped');
      throw err;
    }
  } catch (err) {
    if (err instanceof TransportPolicyRefusal) throw new JudgeSpecRefusal(specCodeOf(err));
    throw err;
  }
  if (
    decision.source === 'dropped' ||
    (profile.effort !== 'none' && decision.level !== profile.effort)
  )
    throw new JudgeSpecRefusal('invalid_profile');
  assertJudgeSpec(spec, built, profile);
  return spec;
}

/** The defined keys of a spec built by either judge adapter (sorted). Any other defined key is
 *  refused as `spec_field`, so a field a future adapter starts setting cannot pass unseen. */
export const JUDGE_SPEC_KEYS: readonly string[] = Object.freeze([
  'args',
  'autoCompactLever',
  'claudeFamily',
  'command',
  'env',
  'outputFormat',
  'stdinPrompt',
  'transportPolicy',
]);

/** Asserts a final spec: prompt bytes delivered verbatim and hash-equal, policy stamped and
 *  verified, tools off, MCP empty, no steering, no raw override, no secret. Throws JudgeSpecRefusal. */
export function assertJudgeSpec(
  spec: CliCommandSpec,
  built: Pick<BuiltJudgePrompt, 'prompt' | 'promptSha256'>,
  profile: JudgeProfile,
): void {
  const stamp = spec.transportPolicy;
  if (
    !stamp ||
    stamp.transport !== profile.transport ||
    canonicalJson(stamp.policy) !== canonicalJson(judgeTransportPolicy(profile))
  )
    throw new JudgeSpecRefusal('policy_unstamped');
  if (spec.steerable || spec.stdinInitial !== undefined || spec.steerFlag)
    throw new JudgeSpecRefusal('steering_present');
  if (spec.cwd !== undefined) throw new JudgeSpecRefusal('raw_override');
  for (const [key, value] of Object.entries(spec))
    if (value !== undefined && !JUDGE_SPEC_KEYS.includes(key))
      throw new JudgeSpecRefusal('spec_field');
  if (sha256(built.prompt) !== built.promptSha256)
    throw new JudgeSpecRefusal('prompt_not_delivered');
  const inArgv = spec.args.filter((a) => a === built.prompt).length;
  const viaStdin = spec.stdinPrompt !== undefined;
  if (
    spec.promptFile !== undefined ||
    (viaStdin ? inArgv !== 0 || spec.stdinPrompt !== built.prompt : inArgv !== 1)
  )
    throw new JudgeSpecRefusal('prompt_not_delivered');
  try {
    // The prompt is the one element allowed to be arbitrary text; everything else is scanned.
    const env = Object.fromEntries(
      Object.entries(spec.env).filter(
        ([k, v]) => !(OLLAMA_TOKEN_ENV.includes(k) && v === OLLAMA_PLACEHOLDER_TOKEN),
      ),
    );
    assertSafeData({ args: spec.args.filter((a) => a !== built.prompt), env });
  } catch {
    throw new JudgeSpecRefusal('secret_in_spec');
  }
  try {
    const record = verifyDeliveredPolicy(stamp, {
      command: spec.command,
      args: spec.args,
      env: spec.env,
      files: spec.configFiles ?? [],
    });
    if (record.enforcement !== 'verified' || !record.toolsOff)
      throw new JudgeSpecRefusal('tools_not_off');
    if (record.mcpInventory === null || record.mcpInventory.length !== 0)
      throw new JudgeSpecRefusal('mcp_not_empty');
  } catch (err) {
    if (err instanceof TransportPolicyRefusal) throw new JudgeSpecRefusal(specCodeOf(err));
    throw err;
  }
}
