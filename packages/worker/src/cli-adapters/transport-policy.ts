import type { EffortScale } from './types.js';

/**
 * Per-invocation transport policy (T836 S3 PR C): the exact model, effort, native web denial, tools-off
 * and MCP inventory ONE invocation must run with, delivered through the CLI's own mechanism and refused
 * before any spawn where this build cannot verify one. Opt-in: an invocation that passes no
 * `InvokeOpts.transportPolicy` is built and delivered exactly as before.
 *
 * Pure: no IO, no logging. The builders call `resolveTransportPolicy`; the last spawn seam calls
 * `verifyDeliveredPolicy` (transport-policy-verify.ts) on what is actually delivered.
 */

export const TRANSPORT_POLICY_VERSION = 1;

/** One value per FINAL delivery shape, not per provider name: the claude binary behind ollama is its
 *  own row, and codex exec and the app-server differ in how model and effort travel. The one-shot and
 *  stream-json-input forms of a claude run share a row: both carry the same argv. */
export type PolicyTransport =
  'claude-code' | 'ollama-claude' | 'codex-exec' | 'codex-app-server' | 'antigravity' | 'gemini';

export interface TransportPolicy {
  /** Exact model to select. null: the policy does not select one. */
  model: string | null;
  /** Reasoning effort on the adapter's own scale. null: the adapter resolves it as usual. */
  effort: string | null;
  /** Deny the CLI's own native web tools. Added to the step's denials, never replacing them. */
  nativeWebDenied: boolean;
  /** No built-in tools. Implies an empty MCP inventory. */
  toolsOff: boolean;
  /** `none` delivers an empty MCP inventory; `inherit` keeps whatever the dispatch wires. */
  mcp: 'inherit' | 'none';
}

export type PolicyCapability = 'model' | 'effort' | 'web' | 'toolsOff' | 'mcpNone';

/** How a mechanism's spelling and meaning were established. VOLATILE per CLI release: re-read after a
 *  bump. Only the first five count as verification. `parse-only` is the trap this exists for: codex
 *  accepts any `-c key=value` and ignores an unknown key, so a flag that parses proves nothing. */
export type EvidenceClass =
  | 'recorder'
  | 'production-measured'
  | 'shipped-schema'
  | 'shipped-source'
  | 'shipped-help'
  | 'parse-only'
  | 'none';

const VERIFIED_EVIDENCE: ReadonlySet<EvidenceClass> = new Set([
  'recorder',
  'production-measured',
  'shipped-schema',
  'shipped-source',
  'shipped-help',
]);

export function isVerifiedEvidence(evidence: EvidenceClass): boolean {
  return VERIFIED_EVIDENCE.has(evidence);
}

export interface MechanismClaim {
  /** The delivery, as it appears in argv, env or JSON-RPC. */
  spelling: string;
  evidence: EvidenceClass;
  /** CLI build the evidence was read from. */
  pinned: string;
  /** Where to look it up again. */
  ref: string;
}

export type TransportMechanisms = Record<PolicyCapability, MechanismClaim | null>;

const CLAUDE_PINNED = 'claude 2.1.347';
const CODEX_PINNED = 'codex-cli 0.167.2';
const GEMINI_PINNED = 'gemini 0.29.5';
const AGY_PINNED = 'agy 1.5.32';

const claudeMechanisms = (modelSpelling: string): TransportMechanisms => ({
  // The flag fixes the MAIN session model only. Its order against env ANTHROPIC_MODEL and settings
  // `model` is bytecode, not readable offline: the verifier therefore refuses every other model
  // source in the final env and in the settings file Haive delivers, and the user and project
  // settings files stay an unexamined layer (only the recorder settles what was applied).
  model: {
    spelling: modelSpelling,
    evidence: 'shipped-help',
    pinned: CLAUDE_PINNED,
    ref: '`claude --help`: --model "Model for the current session"; A1 notes Q2/Q3',
  },
  // The env var overrides in-session /effort and picker defaults (shipped text). A level the model
  // does not offer silently falls to the nearest one below, so delivered is not applied.
  effort: {
    spelling: 'env CLAUDE_CODE_EFFORT_LEVEL',
    evidence: 'production-measured',
    pinned: CLAUDE_PINNED,
    ref: 'packages/worker/src/cli-adapters/claude-code.ts effortEnv; docs/architecture/cli-adapters.md',
  },
  web: {
    spelling: '--disallowedTools WebSearch WebFetch',
    evidence: 'shipped-help',
    pinned: CLAUDE_PINNED,
    ref: '`claude --help`: --disallowedTools <tools...>; in production use for the mining Agent denial (steering.ts)',
  },
  toolsOff: {
    spelling: "--tools ''",
    evidence: 'production-measured',
    pinned: CLAUDE_PINNED,
    ref: '`claude --help`: --tools "" for none; steering.ts claudeFamilyArgs disableTools',
  },
  mcpNone: {
    spelling: '--strict-mcp-config with no non-empty --mcp-config',
    evidence: 'shipped-help',
    pinned: CLAUDE_PINNED,
    ref: '`claude --help`: --strict-mcp-config "Only use MCP servers from --mcp-config, ignoring all other MCP configurations"',
  },
});

const CODEX_NO_TOOLS_OFF: MechanismClaim = {
  spelling: 'none: no flag or key turns every built-in tool off',
  evidence: 'none',
  pinned: CODEX_PINNED,
  ref: 'codex-exec --help; Config.tools has only web_search; per-feature --disable switches are not "all tools"',
};

/** What each transport can deliver and how that was established. A capability with null (or evidence
 *  that is not verified) is refused, never approximated: an unverifiable transport stays unverifiable. */
export const TRANSPORT_MECHANISMS: Readonly<Record<PolicyTransport, TransportMechanisms>> = {
  'claude-code': claudeMechanisms('--model <id>'),
  'ollama-claude': claudeMechanisms('--model <id> and env ANTHROPIC_MODEL'),
  'codex-exec': {
    model: {
      spelling: '--model <id>',
      evidence: 'shipped-help',
      pinned: CODEX_PINNED,
      ref: '`codex exec --help`: -m, --model <MODEL>',
    },
    effort: {
      spelling: '--effort <level> or legacy -c model_reasoning_effort="<level>"',
      evidence: 'shipped-schema',
      pinned: `${CODEX_PINNED}, codex-cli 0.180.0`,
      ref: '`codex exec --help`: --effort <LEVEL> (0.180.0), `codex app-server generate-json-schema`: Config.model_reasoning_effort (0.167.2)',
    },
    web: {
      spelling: '-c web_search="disabled"',
      evidence: 'shipped-schema',
      pinned: CODEX_PINNED,
      ref: 'Config.web_search is WebSearchMode [disabled, cached, indexed, live]; `codex app-server --strict-config --print-startup-config -c web_search="disabled"` accepts it and rejects an unknown value (A1 notes Q4)',
    },
    toolsOff: CODEX_NO_TOOLS_OFF,
    // exec has no read-back of its MCP inventory and --ignore-user-config covers the user layer only.
    mcpNone: {
      spelling: 'none: no inventory read-back on exec',
      evidence: 'none',
      pinned: CODEX_PINNED,
      ref: 'A1 notes Q7; `mcpServerStatus/list` exists on the app-server only',
    },
  },
  'codex-app-server': {
    model: {
      spelling: 'thread/start.model and turn/start.model',
      evidence: 'shipped-schema',
      pinned: CODEX_PINNED,
      ref: '`codex app-server generate-json-schema`: ThreadStartParams.model, TurnStartParams.model',
    },
    effort: {
      spelling: 'turn/start.effort',
      evidence: 'shipped-schema',
      pinned: CODEX_PINNED,
      ref: '`codex app-server generate-json-schema`: TurnStartParams.effort',
    },
    web: {
      spelling: 'app-server argv -c web_search="disabled"',
      evidence: 'shipped-schema',
      pinned: CODEX_PINNED,
      ref: '`codex app-server --help` takes -c; Config.web_search in the generated schema; thread/start.config is a free object this build never sends (A1 notes Q5)',
    },
    toolsOff: CODEX_NO_TOOLS_OFF,
    // Verifiable only with an `mcpServerStatus/list` read-back the executor does not make.
    mcpNone: {
      spelling: 'none: needs an mcpServerStatus/list read-back and an empty CODEX_HOME',
      evidence: 'none',
      pinned: CODEX_PINNED,
      ref: 'A1 notes Q7; `-c mcp_servers={}` merges, it does not clear',
    },
  },
  antigravity: {
    model: {
      spelling: '--model <id>',
      evidence: 'shipped-help',
      pinned: AGY_PINNED,
      ref: '`agy --help`: --model "Model for the current CLI session"; the valid ids are server-side',
    },
    // The flag and its vocabulary are shipped, but which level a model takes, and whether an
    // unsupported one errors or is clamped, is not: a flag that may parse and do nothing.
    effort: {
      spelling: '--effort <none|low|medium|high|xhigh|max>',
      evidence: 'parse-only',
      pinned: AGY_PINNED,
      ref: '`agy --help`: --effort; per-model validity and invalid-value behaviour not shipped offline',
    },
    web: {
      spelling: 'none: settings.json permissions grammar for search_web is not shipped',
      evidence: 'none',
      pinned: AGY_PINNED,
      ref: '`agy --help`: --settings; the key list is only at the vendor docs URL',
    },
    toolsOff: {
      spelling: 'none: no flag or key found',
      evidence: 'none',
      pinned: AGY_PINNED,
      ref: '`agy --help`: --mode is accept-edits|auto|plan, --sandbox restricts the terminal only',
    },
    mcpNone: {
      spelling: 'none: `agy mcp disable <name>` is a per-name write to saved state',
      evidence: 'none',
      pinned: AGY_PINNED,
      ref: '`agy mcp --help`; no global off switch or per-invocation key found',
    },
  },
  gemini: {
    model: {
      spelling: '--model <id>',
      evidence: 'shipped-help',
      pinned: GEMINI_PINNED,
      ref: '`gemini --help`: -m, --model; flag beats env GEMINI_MODEL beats settings model.name',
    },
    // gemini has no effort knob: only a per-model thinkingBudget override Haive would have to invent.
    effort: null,
    // 0.29.5 source shows `tools.exclude` in the system settings file removes google_web_search and
    // web_fetch, but production runs other builds, the file only exists while project-settings
    // protection is on and a repository is mounted, and nothing was observed running.
    web: {
      spelling: 'system settings tools.exclude [google_web_search, web_fetch]',
      evidence: 'none',
      pinned: GEMINI_PINNED,
      ref: 'gemini-cli-core tools/tool-names.js, config/settingsSchema.js tools.exclude (0.29.5 only)',
    },
    toolsOff: {
      spelling: 'system settings tools.core []',
      evidence: 'none',
      pinned: GEMINI_PINNED,
      ref: 'registers no built-in tool only; MCP, discovered and extension tools stay (0.29.5 only)',
    },
    mcpNone: {
      spelling: '--allowed-mcp-server-names <sentinel>',
      evidence: 'none',
      pinned: GEMINI_PINNED,
      ref: 'a name allowlist with a sentinel, not an off switch; an empty allowlist means allow all',
    },
  },
};

/** The native web tools of the claude family, by the names `--disallowedTools` takes. */
export const CLAUDE_NATIVE_WEB_TOOLS: readonly string[] = ['WebSearch', 'WebFetch'];
/** The codex config key that switches its native web search, and the value that disables it. */
export const CODEX_WEB_SEARCH_KEY = 'web_search';
export const CODEX_WEB_SEARCH_DISABLED = 'disabled';

/** An argv flag and the values that follow it, with the flag in its canonical spelling. */
export interface ArgGroup {
  flag: string;
  values: string[];
}

/** What the final delivery must carry for the policy, written down at build time. The verifier
 *  compares the FINAL delivered spec against it, never the builder's own output. */
export interface ExpectedDelivery {
  /** Basename of the transport's default executable: no wrapper or alternate executable. */
  command: string;
  /** The policy-sensitive argv groups the delivery must carry, and no others. */
  groups: ArgGroup[];
  /** The policy-sensitive env the delivery must carry, and no other such key. */
  env: Record<string, string>;
  /** An empty MCP inventory is required. */
  mcpNone: boolean;
  /** Codex app-server only: the model and effort its JSON-RPC thread/turn start carries. */
  appServer?: { model: string | null; effort: string | null };
}

/** Rides on the CliCommandSpec of an invocation built under a policy. Never persisted. */
export interface TransportPolicyStamp {
  version: typeof TRANSPORT_POLICY_VERSION;
  transport: PolicyTransport;
  policy: TransportPolicy;
  expected: ExpectedDelivery;
}

/** What was found in the final delivered spec. `enforcement: 'verified'` means every element the policy
 *  asked for was found in the final delivery, through a mechanism whose spelling is verified from the
 *  pinned CLI (see EvidenceClass). It is NOT an attestation that the live endpoint behaves: that needs
 *  the pinned-image request recorder. */
export interface TransportPolicyRecord {
  version: typeof TRANSPORT_POLICY_VERSION;
  transport: PolicyTransport;
  model: string | null;
  effort: string | null;
  nativeWebDenials: string[];
  toolsOff: boolean;
  /** Server names in the delivered MCP config. [] is verified empty, null was not examined. */
  mcpInventory: string[] | null;
  enforcement: 'verified' | 'unverifiable';
}

export type TransportPolicyRefusalCode =
  | 'unsupported-transport'
  | 'unverifiable-mechanism'
  | 'invalid-policy'
  | 'raw-override'
  | 'not-delivered'
  | 'executable-override'
  | 'mcp-not-empty';

/** Refused before any spawn. Deliberately NOT a ProviderBuildError: the dispatcher skips a failing
 *  implicit candidate for the next provider, and a pinned transport must never be swapped for another. */
export class TransportPolicyRefusal extends Error {
  constructor(
    readonly code: TransportPolicyRefusalCode,
    readonly transport: string,
    readonly detail: string,
    readonly capability?: PolicyCapability,
    /** What was found in the final delivery, with enforcement `unverifiable`. Null before any spec
     *  existed (build-time refusals) and for a transport this module does not know. */
    readonly record: TransportPolicyRecord | null = null,
  ) {
    super(`transport policy refused (${code}) on ${transport}: ${detail}`);
    this.name = 'TransportPolicyRefusal';
  }
}

/** A model id travels as one argv value or one JSON string and must never read as a flag. */
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;

export function isSafeModelId(model: string): boolean {
  return SAFE_MODEL.test(model);
}

/** The step's own denials (step, mining, vision) with the policy's added: the union, order kept, never
 *  fewer entries than the step had. */
export function unionDenials(
  step: readonly string[] | undefined,
  added: readonly string[],
): string[] {
  const out: string[] = [];
  for (const name of [...(step ?? []), ...added]) if (!out.includes(name)) out.push(name);
  return out;
}

export function codexEffortGroup(level: string, useFlag: boolean): ArgGroup {
  return useFlag
    ? { flag: '--effort', values: [level] }
    : { flag: '-c', values: [`model_reasoning_effort=${JSON.stringify(level)}`] };
}

export interface PolicyBuildContext {
  codexEffortFlag?: boolean;
  /** The adapter's effort scale; null when the CLI has no effort knob. */
  effortScale: EffortScale | null;
  /** Denials the dispatch already merged: step, mining and vision. */
  stepDenials?: readonly string[];
  /** The step's own disable-tools preference. */
  stepDisableTools?: boolean;
  /** Basename of the adapter's default executable. */
  command: string;
  /** Policy-sensitive env the adapter itself sets (an ollama-backed run's ANTHROPIC_BASE_URL):
   *  declared here so the verifier accepts exactly these values and no others. */
  ownEnv?: Readonly<Record<string, string>>;
}

export interface ResolvedTransportPolicy {
  stamp: TransportPolicyStamp;
  model: string | null;
  effort: string | null;
  /** claude family: the exact `--disallowedTools` set (step denials plus the policy's). */
  denials: string[];
  /** claude family: `--tools ''`, whether the policy or the step asked. */
  toolsOff: boolean;
  mcpNone: boolean;
  webDenied: boolean;
}

function requireMechanism(
  transport: PolicyTransport,
  capability: PolicyCapability,
  what: string,
): void {
  const claim = TRANSPORT_MECHANISMS[transport][capability];
  if (claim && isVerifiedEvidence(claim.evidence)) return;
  throw new TransportPolicyRefusal(
    'unverifiable-mechanism',
    transport,
    `${what}: no verifiable native mechanism for this transport`,
    capability,
  );
}

/** The policy may arrive as parsed JSON: the TS type proves nothing. Names the field, never a value. */
function assertPolicyShape(transport: PolicyTransport, policy: unknown): void {
  const bad = (field: string, capability?: PolicyCapability): never => {
    throw new TransportPolicyRefusal(
      'invalid-policy',
      transport,
      `${field} is malformed`,
      capability,
    );
  };
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) bad('policy');
  const p = policy as Record<string, unknown>;
  const want = ['model', 'effort', 'nativeWebDenied', 'toolsOff', 'mcp'];
  const keys = Object.keys(p);
  if (keys.length !== want.length || !want.every((k) => Object.hasOwn(p, k))) bad('policy keys');
  if (p.model !== null && typeof p.model !== 'string') bad('model', 'model');
  if (p.effort !== null && typeof p.effort !== 'string') bad('effort', 'effort');
  if (typeof p.nativeWebDenied !== 'boolean') bad('nativeWebDenied', 'web');
  if (typeof p.toolsOff !== 'boolean') bad('toolsOff', 'toolsOff');
  if (p.mcp !== 'none' && p.mcp !== 'inherit') bad('mcp', 'mcpNone');
}

/** Validate `policy` against what `transport` can deliver and plan its delivery. Throws a typed
 *  refusal for anything this build cannot verify; never degrades a request to something weaker. */
export function resolveTransportPolicy(
  transport: PolicyTransport,
  policy: TransportPolicy,
  ctx: PolicyBuildContext,
): ResolvedTransportPolicy {
  assertPolicyShape(transport, policy);
  const claude = transport === 'claude-code' || transport === 'ollama-claude';
  const codex = transport === 'codex-exec' || transport === 'codex-app-server';
  const toolsOff = policy.toolsOff;
  const mcpNone = policy.mcp === 'none' || policy.toolsOff;
  const model = policy.model;
  const effort = policy.effort;

  if (model !== null) {
    if (!isSafeModelId(model))
      throw new TransportPolicyRefusal(
        'invalid-policy',
        transport,
        'model id is not a safe value',
        'model',
      );
    requireMechanism(transport, 'model', 'exact model selection');
  }
  if (effort !== null) {
    requireMechanism(transport, 'effort', 'effort selection');
    if (!ctx.effortScale || !ctx.effortScale.values.includes(effort))
      throw new TransportPolicyRefusal(
        'invalid-policy',
        transport,
        'effort is not on this adapter scale',
        'effort',
      );
  }
  if (policy.nativeWebDenied) requireMechanism(transport, 'web', 'native web denial');
  if (toolsOff) requireMechanism(transport, 'toolsOff', 'tools-off');
  if (mcpNone) requireMechanism(transport, 'mcpNone', 'empty MCP inventory');

  const groups: ArgGroup[] = [];
  const env: Record<string, string> = { ...ctx.ownEnv };
  const denials = claude
    ? unionDenials(ctx.stepDenials, policy.nativeWebDenied ? CLAUDE_NATIVE_WEB_TOOLS : [])
    : [];
  const stepToolsOff = ctx.stepDisableTools === true && claude;
  if (claude) {
    if (denials.length > 0) groups.push({ flag: '--disallowedTools', values: denials });
    if (toolsOff || stepToolsOff) groups.push({ flag: '--tools', values: [''] });
    if (mcpNone) groups.push({ flag: '--strict-mcp-config', values: [] });
    if (effort !== null) env.CLAUDE_CODE_EFFORT_LEVEL = effort;
    if (transport === 'ollama-claude' && model !== null) env.ANTHROPIC_MODEL = model;
  }
  // The app-server takes model and effort in JSON-RPC (`appServer` below), not argv.
  if (model !== null && transport !== 'codex-app-server')
    groups.push({ flag: '--model', values: [model] });
  if (codex) {
    if (effort !== null && transport === 'codex-exec')
      groups.push(codexEffortGroup(effort, ctx.codexEffortFlag === true));
    if (policy.nativeWebDenied)
      groups.push({
        flag: '-c',
        values: [`${CODEX_WEB_SEARCH_KEY}="${CODEX_WEB_SEARCH_DISABLED}"`],
      });
  }
  const expected: ExpectedDelivery = {
    command: ctx.command,
    groups,
    env,
    mcpNone,
    ...(transport === 'codex-app-server' ? { appServer: { model, effort } } : {}),
  };
  return {
    stamp: { version: TRANSPORT_POLICY_VERSION, transport, policy, expected },
    model,
    effort,
    denials,
    toolsOff: toolsOff || stepToolsOff,
    mcpNone,
    webDenied: policy.nativeWebDenied,
  };
}

function samePolicy(a: TransportPolicy, b: TransportPolicy): boolean {
  return (
    a.model === b.model &&
    a.effort === b.effort &&
    a.nativeWebDenied === b.nativeWebDenied &&
    a.toolsOff === b.toolsOff &&
    a.mcp === b.mcp
  );
}

/** A policy was requested: the spec the adapter returned must carry the stamp of THAT policy. An
 *  adapter that never learned policies returns an unstamped spec, which would otherwise look honoured. */
export function assertPolicyStamped(
  policy: TransportPolicy | undefined,
  spec: { transportPolicy?: TransportPolicyStamp },
  providerName: string,
): void {
  if (policy === undefined) return;
  const stamp = spec.transportPolicy;
  if (!stamp)
    throw new TransportPolicyRefusal(
      'unsupported-transport',
      providerName,
      'this adapter does not implement transport policies',
    );
  if (!samePolicy(stamp.policy, policy))
    throw new TransportPolicyRefusal(
      'not-delivered',
      stamp.transport,
      'the spec carries the stamp of a different policy',
    );
}

/** A dispatch path that builds no CLI spec of its own (sub-agent splitting) cannot carry a policy. */
export function refuseUnpolicedPath(providerName: string, path: string): never {
  throw new TransportPolicyRefusal(
    'unsupported-transport',
    providerName,
    `${path} does not carry a transport policy`,
  );
}
