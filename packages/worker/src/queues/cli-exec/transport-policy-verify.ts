import { isDeepStrictEqual } from 'node:util';
import { GEMINI_MCP_FLAG, GEMINI_MCP_SENTINEL } from '../../sandbox/gemini-mcp.js';
import { CODEX_AUTO_COMPACT } from '@haive/shared';
import {
  CLAUDE_NATIVE_WEB_TOOLS,
  CODEX_WEB_SEARCH_DISABLED,
  CODEX_WEB_SEARCH_KEY,
  TRANSPORT_MECHANISMS,
  TRANSPORT_POLICY_VERSION,
  TransportPolicyRefusal,
  isVerifiedEvidence,
  type ArgGroup,
  type PolicyCapability,
  type PolicyTransport,
  type TransportPolicyRecord,
  type TransportPolicyRefusalCode,
  type TransportPolicyStamp,
} from '../../cli-adapters/transport-policy.js';
import { CLAUDE_OWNED_SETTINGS_PATH } from './claude-project-settings.js';
import { GEMINI_OWNED_SETTINGS_PATH } from './gemini-project-settings.js';

/**
 * Final-spawn validation for an invocation built under a transport policy. It reads what is actually
 * delivered (argv, env, command, wrapper, delivered config files, the app-server turn inputs), never
 * the builder's own output, and refuses before any spawn:
 *  - a policy-sensitive flag, config key or env name the policy did not deliver (a raw override from
 *    provider cliArgs, envVars, secrets, MCP args or a settings layer);
 *  - a policy element that did not arrive;
 *  - a wrapper or an alternate executable;
 *  - a non-empty MCP inventory where the policy asked for none.
 * The home volume's own config files are opaque to a spec and are not inspected: a benchmark home must
 * be a fresh harness login (PR D).
 */

export interface DeliveredSpec {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Files delivered beside the CLI (settings policy, MCP bind file, adapter config). Undefined: a
   *  partial view (the kernel before the sandbox spawner) - file-dependent checks are deferred. */
  files?: ReadonlyArray<{ containerPath: string; content: string; rootOwned?: boolean }>;
  /** Supplied by the resolver at the final spawn, independently of the delivered file. */
  geminiServers?: Record<string, unknown>;
  /** Only a summary clears the private home and requires the sentinel. */
  emptyGeminiMcp?: boolean;
  /** A wrapper script runs around the CLI. */
  wrapper?: boolean;
  /** Codex app-server: the model and effort its JSON-RPC thread/turn start will carry. */
  appServer?: { model: string | null; effort: string | null };
}

const FLAG = /^--?[A-Za-z]/;

/** argv as flag groups, canonical spelling applied by the caller. `--flag=value` is split. A token
 *  before any flag is a positional group with flag ''. Flags in `booleans` never take a value. */
export function parseArgGroups(
  args: readonly string[],
  aliases: Readonly<Record<string, string>>,
  booleans: ReadonlySet<string>,
): ArgGroup[] {
  const groups: ArgGroup[] = [];
  let current: ArgGroup | null = null;
  for (const [i, token] of args.entries()) {
    if (token === '--') {
      // End of options: the CLI reads the rest as positionals, so none of it is a delivered flag.
      groups.push({ flag: '--', values: args.slice(i + 1) });
      break;
    }
    if (token === '-') {
      groups.push({ flag: '', values: [token] });
      current = null;
    } else if (FLAG.test(token)) {
      const eq = token.startsWith('--') ? token.indexOf('=') : -1;
      const raw = eq > 2 ? token.slice(0, eq) : token;
      const flag = aliases[raw] ?? raw;
      if (eq > 2) {
        groups.push({ flag, values: [token.slice(eq + 1)] });
        current = null;
      } else {
        current = { flag, values: [] };
        groups.push(current);
        if (booleans.has(flag)) current = null;
      }
    } else if (current) {
      current.values.push(token);
    } else {
      groups.push({ flag: '', values: [token] });
    }
  }
  return groups;
}

interface TransportRules {
  /** Alias to canonical flag. */
  aliases: Readonly<Record<string, string>>;
  booleans: ReadonlySet<string>;
  /** Canonical flags Haive's own builders put on a stamped argv and that change nothing the policy
   *  pins. A flag in neither this set nor `sensitiveFlags` is refused under a stamp: that includes
   *  provider `cliArgs` and any spelling the parser does not recognise (attached short values,
   *  single-dash long flags, camelCase), so an unknown spelling can never hide an override. */
  allowedFlags: ReadonlySet<string>;
  /** Canonical flags that can change the model, tools, MCP, settings, provider or approval of a run. */
  sensitiveFlags: ReadonlySet<string>;
  /** Env names that can change model, endpoint, home or provider. */
  sensitiveEnv(name: string): boolean;
  /** Env names that only matter while the policy pins a model. */
  modelEnv(name: string): boolean;
  /** Env names that only matter while the policy pins an effort; `effortEnv` itself must equal it. */
  effortEnvNames(name: string): boolean;
  effortEnv: string | null;
}

const CLAUDE_SENSITIVE_ENV: ReadonlySet<string> = new Set([
  'HOME',
  'ANTHROPIC_UNIX_SOCKET',
  'ANTHROPIC_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_HOST_OWNED_CONFIG_DIR',
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  'CLAUDE_CODE_REMOTE_SETTINGS_PATH',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_CLIENT_DATA_URL',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_EXTRA_BODY',
  'CLAUDE_CODE_REMOTE_MCP_CONFIG',
  'CLAUDE_CODE_REMOTE_TOOLS_MCP_ONLY',
  'CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS',
  'CLAUDE_CODE_UPFRONT_TOOLS',
  'ENABLE_TOOL_SEARCH',
]);

/** The only `CLAUDE_CODE_` names Haive's claude-family code sets that select no model, endpoint, tool,
 *  MCP or config. Every other name in the namespace is policed (closed namespace). */
const CLAUDE_CODE_BENIGN: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
  'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_EFFORT_LEVEL',
]);

/** Names that change which binary or libraries run; policed on every transport. */
const EXECUTABLE_ENV: ReadonlySet<string> = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BUN_OPTIONS',
]);

const CLAUDE_RULES: TransportRules = {
  aliases: { '--disallowed-tools': '--disallowedTools', '--allowed-tools': '--allowedTools' },
  booleans: new Set(['--strict-mcp-config', '--dangerously-skip-permissions', '--verbose', '-p']),
  allowedFlags: new Set([
    '-p',
    '--dangerously-skip-permissions',
    '--input-format',
    '--output-format',
    '--verbose',
  ]),
  sensitiveFlags: new Set([
    '--model',
    '--fallback-model',
    '--tools',
    '--allowedTools',
    '--disallowedTools',
    '--mcp-config',
    '--strict-mcp-config',
    '--settings',
    '--setting-sources',
    '--agents',
    '--agent',
    '--plugin-dir',
    '--effort',
    '--permission-mode',
  ]),
  // Names from `strings` of claude 2.1.347 (A1 notes): endpoint, provider, config home, settings
  // location, request body, MCP and tool-set switches. Name-level evidence: a new build adds names.
  sensitiveEnv: (name) =>
    CLAUDE_SENSITIVE_ENV.has(name) ||
    /^ANTHROPIC_[A-Z_]*BASE_URL$/.test(name) ||
    /^ANTHROPIC_(BEDROCK|VERTEX|FOUNDRY|AWS|GOOGLE_CLOUD)_/.test(name) ||
    name.startsWith('CLAUDE_CODE_USE_') ||
    (name.startsWith('CLAUDE_CODE_') && !CLAUDE_CODE_BENIGN.has(name)),
  // Any model-selecting name of the binary or its helpers (main, haiku/sonnet/opus aliases, sub-agent,
  // classifier, catalog, fallback and legacy remap switches): `--model` fixes the MAIN model only.
  modelEnv: (name) => /^(ANTHROPIC|CLAUDE_CODE)_/.test(name) && name.includes('MODEL'),
  effortEnvNames: (name) => /^CLAUDE_CODE_.*EFFORT/.test(name),
  effortEnv: 'CLAUDE_CODE_EFFORT_LEVEL',
};

const CODEX_RULES: TransportRules = {
  aliases: { '-m': '--model', '--config': '-c', '-p': '--profile' },
  booleans: new Set([
    '--oss',
    '--search',
    '--json',
    '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox',
    '--ignore-user-config',
  ]),
  allowedFlags: new Set([
    '--json',
    '--dangerously-bypass-approvals-and-sandbox',
    '--skip-git-repo-check',
  ]),
  sensitiveFlags: new Set([
    '--model',
    '--effort',
    '-c',
    '--enable',
    '--disable',
    '--profile',
    '--oss',
    '--local-provider',
    '--search',
    '--sandbox',
  ]),
  sensitiveEnv: (name) =>
    name === 'CODEX_HOME' ||
    name === 'CODEX_SQLITE_HOME' ||
    name === 'HOME' ||
    name === 'OPENAI_BASE_URL' ||
    name === 'CODEX_OSS_BASE_URL' ||
    name === 'CODEX_OSS_PORT' ||
    name === 'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
  modelEnv: () => false,
  effortEnvNames: () => false,
  effortEnv: null,
};

const AGY_RULES: TransportRules = {
  aliases: {},
  booleans: new Set(['--dangerously-skip-permissions', '--sandbox']),
  allowedFlags: new Set([
    '-p',
    '--prompt',
    '--dangerously-skip-permissions',
    '--log-file',
    '--print-timeout',
    '--input-format',
    '--output-format',
  ]),
  sensitiveFlags: new Set([
    '--model',
    '--settings',
    '--effort',
    '--mode',
    '--agent',
    '--sandbox',
    '--remote-agent',
  ]),
  sensitiveEnv: (name) => name === 'HOME',
  modelEnv: () => false,
  effortEnvNames: () => false,
  effortEnv: null,
};

const GEMINI_RULES: TransportRules = {
  aliases: { '-m': '--model', '-e': '--extensions' },
  booleans: new Set(['--yolo', '-y', '--sandbox', '-s']),
  allowedFlags: new Set(['-p', '--output-format', '--yolo']),
  sensitiveFlags: new Set([
    '--model',
    '--extensions',
    GEMINI_MCP_FLAG,
    '--approval-mode',
    '--sandbox',
  ]),
  sensitiveEnv: (name) =>
    name === 'GOOGLE_GEMINI_BASE_URL' ||
    name === 'GEMINI_CLI_HOME' ||
    name === 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH' ||
    name === 'GEMINI_CLI_SYSTEM_SETTINGS_PATH' ||
    name === 'GOOGLE_VERTEX_BASE_URL' ||
    name === 'CODE_ASSIST_ENDPOINT' ||
    name === 'GOOGLE_GENAI_USE_VERTEXAI' ||
    name === 'GOOGLE_GENAI_USE_GCA' ||
    name === 'HOME',
  modelEnv: (name) => name === 'GEMINI_MODEL',
  effortEnvNames: () => false,
  effortEnv: null,
};

const RULES: Record<PolicyTransport, TransportRules> = {
  'claude-code': CLAUDE_RULES,
  'ollama-claude': CLAUDE_RULES,
  'codex-exec': CODEX_RULES,
  'codex-app-server': CODEX_RULES,
  antigravity: AGY_RULES,
  gemini: GEMINI_RULES,
};

/** `-c` keys Haive's own codex builders emit with a fixed value, whatever the policy says. */
const CODEX_OWNED_CONFIG: Readonly<Record<string, RegExp>> = {
  'features.multi_agent_v2': /^false$/,
  'skills.bundled.enabled': /^false$/,
  project_doc_max_bytes: /^\d+$/,
  ...(CODEX_AUTO_COMPACT.kind === 'config-arg' ? { [CODEX_AUTO_COMPACT.key]: /^\d+$/ } : {}),
};

/** A flag token cut before any attached value (at `=`, a quote or whitespace), at most 32 chars: a
 *  refusal detail must never carry a value that could be a secret. */
function flagStem(flag: string): string {
  return flag.split(/[=\s"'`]/, 1)[0]!.slice(0, 32);
}

function groupKey(group: ArgGroup): string {
  const values =
    group.flag === '--disallowedTools' ? [...new Set(group.values)].sort() : group.values;
  return [group.flag, ...values].join('\u0000');
}

function configKey(value: string | undefined): string {
  const eq = (value ?? '').indexOf('=');
  return (eq < 0 ? (value ?? '') : (value ?? '').slice(0, eq)).trim();
}

function configValue(value: string | undefined): string {
  const eq = (value ?? '').indexOf('=');
  return eq < 0 ? '' : (value ?? '').slice(eq + 1).trim();
}

function mcpServerNames(raw: string): string[] | null {
  try {
    const parsed = JSON.parse(raw) as { mcpServers?: unknown };
    const servers = parsed?.mcpServers;
    if (servers === undefined) return [];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
    return Object.keys(servers).sort();
  } catch {
    return null;
  }
}

/** Server names in every `--mcp-config` the claude delivery names; null when one cannot be read. */
function claudeMcpInventory(
  groups: ArgGroup[],
  files: DeliveredSpec['files'],
): string[] | null | 'deferred' {
  const names: string[] = [];
  for (const group of groups) {
    if (group.flag !== '--mcp-config') continue;
    for (const value of group.values) {
      let content: string | undefined = value.trimStart().startsWith('{') ? value : undefined;
      if (content === undefined) {
        if (files === undefined) return 'deferred';
        content = files.find((file) => file.containerPath === value)?.content;
      }
      const found = content === undefined ? null : mcpServerNames(content);
      if (found === null) return null;
      names.push(...found);
    }
  }
  return [...new Set(names)].sort();
}

function observe(
  stamp: TransportPolicyStamp,
  delivered: DeliveredSpec,
  groups: ArgGroup[],
): Omit<TransportPolicyRecord, 'enforcement'> {
  const { transport } = stamp;
  const claude = transport === 'claude-code' || transport === 'ollama-claude';
  const codex = transport === 'codex-exec' || transport === 'codex-app-server';
  const last = (flag: string): string | null => {
    const found = groups.filter((group) => group.flag === flag);
    return found.length > 0 ? (found[found.length - 1]!.values[0] ?? null) : null;
  };
  const codexConfig = (key: string): string | null => {
    const found = groups.filter(
      (group) => group.flag === '-c' && configKey(group.values[0]) === key,
    );
    return found.length > 0 ? configValue(found[found.length - 1]!.values[0]) : null;
  };
  const unquote = (value: string | null) => (value === null ? null : value.replace(/^"|"$/g, ''));
  const model = delivered.appServer ? delivered.appServer.model : last('--model');
  const effort = claude
    ? (delivered.env.CLAUDE_CODE_EFFORT_LEVEL ?? null)
    : delivered.appServer
      ? delivered.appServer.effort
      : codex
        ? (last('--effort') ?? unquote(codexConfig('model_reasoning_effort')))
        : null;
  const denied = new Set(
    groups
      .filter((group) => group.flag === '--disallowedTools')
      .flatMap((group) => group.values.flatMap((value) => value.split(','))),
  );
  const nativeWebDenials = claude
    ? CLAUDE_NATIVE_WEB_TOOLS.filter((name) => denied.has(name)).sort()
    : codex && unquote(codexConfig(CODEX_WEB_SEARCH_KEY)) === CODEX_WEB_SEARCH_DISABLED
      ? [CODEX_WEB_SEARCH_KEY]
      : [];
  const toolsOff =
    claude &&
    groups.some(
      (group) => group.flag === '--tools' && group.values.length === 1 && group.values[0] === '',
    );
  // Without --strict-mcp-config the binary also reads user and project MCP config: not examined.
  let mcpInventory: string[] | null = null;
  if (claude && groups.some((group) => group.flag === '--strict-mcp-config')) {
    const inventory = claudeMcpInventory(groups, delivered.files);
    mcpInventory = Array.isArray(inventory) ? inventory : null;
  }
  return {
    version: TRANSPORT_POLICY_VERSION,
    transport,
    model,
    effort,
    nativeWebDenials,
    toolsOff,
    mcpInventory,
  };
}

/** The same observation as `verifyDeliveredPolicy` reads, without any check. */
export function observeDeliveredPolicy(
  stamp: TransportPolicyStamp,
  delivered: DeliveredSpec,
): Omit<TransportPolicyRecord, 'enforcement'> {
  const rules = RULES[stamp.transport];
  return observe(stamp, delivered, parseArgGroups(delivered.args, rules.aliases, rules.booleans));
}

/** Throws a TransportPolicyRefusal (record attached, enforcement `unverifiable`) unless the final
 *  delivery carries exactly what `stamp` expects. Returns the final record otherwise. */
export function verifyDeliveredPolicy(
  stamp: TransportPolicyStamp,
  delivered: DeliveredSpec,
): TransportPolicyRecord {
  const { transport, policy, expected } = stamp;
  const rules = RULES[transport];
  const groups = parseArgGroups(delivered.args, rules.aliases, rules.booleans);
  const observed = observe(stamp, delivered, groups);
  const refuse = (
    code: TransportPolicyRefusalCode,
    detail: string,
    capability?: PolicyCapability,
  ): never => {
    throw new TransportPolicyRefusal(code, transport, detail, capability, {
      ...observed,
      enforcement: 'unverifiable',
    });
  };

  // A stamp may only ask for what this transport can verify: a hand-built or stale stamp must not
  // read `verified` for an element nothing delivers (gemini and agy ship no web, tools or MCP claim).
  const asked: Array<[PolicyCapability, boolean]> = [
    ['model', policy.model !== null],
    ['effort', policy.effort !== null],
    ['web', policy.nativeWebDenied],
    ['toolsOff', policy.toolsOff],
    ['mcpNone', policy.toolsOff || policy.mcp === 'none'],
  ];
  for (const [capability, wanted] of asked) {
    const claim = TRANSPORT_MECHANISMS[transport][capability];
    if (wanted && !(claim && isVerifiedEvidence(claim.evidence)))
      refuse(
        'unverifiable-mechanism',
        `${capability} has no verifiable mechanism on ${transport}`,
        capability,
      );
  }

  if (delivered.command !== expected.command)
    refuse('executable-override', `command is not the default ${expected.command} executable`);
  if (delivered.wrapper === true) refuse('executable-override', 'a wrapper script is configured');

  const claude = transport === 'claude-code' || transport === 'ollama-claude';
  const codex = transport === 'codex-exec' || transport === 'codex-app-server';
  const mcpNone = expected.mcpNone;

  // --- argv: every policy-sensitive group delivered must be one the policy expects (or tolerated).
  const remaining = new Map<string, number>();
  for (const group of expected.groups) {
    const key = groupKey(group);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  if (transport === 'gemini' && delivered.geminiServers) {
    // At the kernel this flag is still a raw override. Only the final spawner has
    // both the resolver's inventory and the owned file that must carry it.
    const files = delivered.files?.filter((f) => f.containerPath === GEMINI_OWNED_SETTINGS_PATH);
    const file = files?.[0];
    if (
      delivered.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH !== GEMINI_OWNED_SETTINGS_PATH ||
      files?.length !== 1 ||
      !file?.rootOwned
    )
      refuse('not-delivered', 'Gemini MCP system settings are missing or changed');
    let servers: unknown;
    try {
      servers = JSON.parse(file!.content)?.mcpServers;
    } catch {
      refuse('not-delivered', 'Gemini MCP system settings are unreadable');
    }
    if (!isDeepStrictEqual(servers, delivered.geminiServers))
      refuse('not-delivered', 'Gemini MCP inventory changed');
    if ((delivered.emptyGeminiMcp || mcpNone) && Object.keys(delivered.geminiServers).length)
      refuse('mcp-not-empty', 'Gemini MCP inventory is not empty');
    if (delivered.emptyGeminiMcp)
      remaining.set(groupKey({ flag: GEMINI_MCP_FLAG, values: [GEMINI_MCP_SENTINEL] }), 1);
  }
  const denyDelivered = new Set<string>();
  let denyGroups = 0;
  let strictDelivered = 0;
  for (const group of groups) {
    if (
      group.flag !== '' &&
      !rules.sensitiveFlags.has(group.flag) &&
      !rules.allowedFlags.has(group.flag)
    )
      refuse('raw-override', `${flagStem(group.flag)} is not a flag the policy delivers`);
    if (!rules.sensitiveFlags.has(group.flag)) continue;
    const named = group.flag === '-c' ? `-c ${configKey(group.values[0])}` : group.flag;
    if (group.flag === '--disallowedTools') {
      denyGroups++;
      for (const value of group.values)
        for (const name of value.split(',')) denyDelivered.add(name);
      continue;
    }
    if (group.flag === '--strict-mcp-config') {
      strictDelivered++; // production MCP wiring pairs it with --mcp-config, so duplicates are fine
      continue;
    }
    const key = groupKey(group);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      continue;
    }
    if (group.flag === '--model' && policy.model === null) continue; // the policy does not pin one
    if (claude) {
      if (group.flag === '--setting-sources' && group.values.join(',') === 'user,project') continue;
      if (group.flag === '--settings' && group.values.join(',') === CLAUDE_OWNED_SETTINGS_PATH) {
        const file = delivered.files?.find((f) => f.containerPath === CLAUDE_OWNED_SETTINGS_PATH);
        if (file)
          checkClaudeSettings(
            file.content,
            { model: policy.model !== null, effort: policy.effort !== null, mcpNone },
            refuse,
          );
        continue;
      }
      if (group.flag === '--mcp-config' && !mcpNone) continue;
      if (group.flag === '--mcp-config' && mcpNone) {
        const inventory = claudeMcpInventory([group], delivered.files);
        if (inventory === 'deferred') continue; // re-checked where the files are known
        if (inventory === null || inventory.length > 0)
          refuse('mcp-not-empty', 'an --mcp-config delivers servers or cannot be read');
        continue;
      }
    }
    if (transport === 'codex-exec' && group.flag === '--effort' && policy.effort === null) continue;
    if (codex && group.flag === '-c') {
      const key = configKey(group.values[0]);
      const value = configValue(group.values[0]);
      if (Object.hasOwn(CODEX_OWNED_CONFIG, key) && CODEX_OWNED_CONFIG[key]!.test(value)) continue;
      if (key === 'model_reasoning_effort' && policy.effort === null) continue;
      if (key === CODEX_WEB_SEARCH_KEY && !policy.nativeWebDenied) continue;
    }
    refuse('raw-override', `${named} is not delivered by the policy`);
  }
  if (claude && expected.groups.some((group) => group.flag === '--disallowedTools')) {
    const want = new Set(
      expected.groups
        .filter((group) => group.flag === '--disallowedTools')
        .flatMap((g) => g.values),
    );
    for (const name of want)
      if (!denyDelivered.has(name)) refuse('not-delivered', `--disallowedTools lacks ${name}`);
    for (const name of denyDelivered)
      if (!want.has(name))
        refuse('raw-override', '--disallowedTools carries a denial the step and policy did not');
  } else if (claude && denyGroups > 0) {
    refuse('raw-override', '--disallowedTools is not delivered by the policy');
  }
  if (mcpNone && claude && strictDelivered === 0)
    refuse('not-delivered', '--strict-mcp-config is missing');
  for (const [key, count] of remaining) {
    if (count <= 0) continue;
    const [flag] = key.split('\u0000');
    if (flag === '--disallowedTools' || flag === '--strict-mcp-config') continue; // handled above
    refuse(
      'not-delivered',
      `${flag === '-c' ? `-c ${configKey(key.split('\u0000')[1])}` : flag} is missing`,
    );
  }

  // --- env: policy-sensitive names carry exactly what the builder declared.
  for (const [name, value] of Object.entries(delivered.env)) {
    if (EXECUTABLE_ENV.has(name) && expected.env[name] !== value)
      refuse('executable-override', `env ${name} is not delivered by the policy`);
    const policed =
      rules.sensitiveEnv(name) ||
      (policy.model !== null && rules.modelEnv(name)) ||
      (policy.effort !== null && rules.effortEnvNames(name));
    if (!policed) continue;
    if (name === 'GEMINI_CLI_SYSTEM_SETTINGS_PATH' && value === GEMINI_OWNED_SETTINGS_PATH)
      continue;
    if (expected.env[name] !== value)
      refuse('raw-override', `env ${name} is not delivered by the policy`);
  }
  for (const [name, value] of Object.entries(expected.env))
    if (delivered.env[name] !== value) refuse('not-delivered', `env ${name} is missing or changed`);

  // --- codex app-server turn inputs travel outside argv. A null expectation is not pinned by the
  // policy (the adapter resolves it as usual).
  if (expected.appServer) {
    const want = expected.appServer;
    const got = delivered.appServer;
    if (
      !got ||
      (want.model !== null && got.model !== want.model) ||
      (want.effort !== null && got.effort !== want.effort)
    )
      refuse('not-delivered', 'the app-server turn does not carry the policy model and effort');
  }

  // --- MCP inventory where the policy asked for none (claude: the only verifiable mechanism). A
  // readable non-empty config was refused with its group above. One this view cannot read yet
  // (partial view, no files) leaves the claim unexamined: the record says so instead of calling it
  // verified.
  const examined = !(
    mcpNone &&
    claude &&
    claudeMcpInventory(groups, delivered.files) === 'deferred'
  );
  return { ...observed, enforcement: examined ? 'verified' : 'unverifiable' };
}

/** Settings keys of claude 2.1.347 that select a model, an effort or an MCP inventory (A1 notes). */
const CLAUDE_SETTINGS_MODEL_KEYS = [
  'model',
  'modelOverrides',
  'fallbackModel',
  'availableModels',
  'deniedModels',
  'modelSettings',
];
const CLAUDE_SETTINGS_EFFORT_KEYS = ['effortLevel', 'lockedEffortLevel', 'maxEffortLevel'];
const CLAUDE_SETTINGS_MCP_KEYS = [
  'mcpServers',
  'enabledMcpjsonServers',
  'enableAllProjectMcpServers',
  'allowedMcpServers',
  'managedMcpServers',
];

/** The settings file Haive delivers beside a claude run must not select what the policy pins. The
 *  user and project files the binary also reads are opaque to a spec and are not inspected. */
function checkClaudeSettings(
  content: string,
  pins: { model: boolean; effort: boolean; mcpNone: boolean },
  refuse: (code: TransportPolicyRefusalCode, detail: string) => never,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return refuse('raw-override', 'the delivered claude settings file is not JSON');
  }
  if (!parsed || typeof parsed !== 'object') return;
  const settings = parsed as Record<string, unknown>;
  const keys: string[] = [
    ...(pins.model ? CLAUDE_SETTINGS_MODEL_KEYS : []),
    ...(pins.effort ? CLAUDE_SETTINGS_EFFORT_KEYS : []),
    ...(pins.mcpNone ? CLAUDE_SETTINGS_MCP_KEYS : []),
  ];
  for (const key of keys)
    if (key in settings) refuse('raw-override', `delivered settings set ${key}`);
  const env = settings.env;
  if (env && typeof env === 'object') {
    for (const name of Object.keys(env)) {
      if (
        CLAUDE_RULES.sensitiveEnv(name) ||
        (pins.model && CLAUDE_RULES.modelEnv(name)) ||
        (pins.effort && CLAUDE_RULES.effortEnvNames(name))
      )
        refuse('raw-override', `delivered settings set env ${name}`);
    }
  }
}
