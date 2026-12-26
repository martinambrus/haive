import {
  CODEX_AUTO_COMPACT,
  configArgValue,
  isCliVersionBelow,
  normalizeCliArgsArray,
} from '@haive/shared';
import { BaseCliAdapter } from './base-adapter.js';
import type {
  CliCommandSpec,
  CliProviderRecord,
  EffortScale,
  InvokeOpts,
  SteeringTransportContext,
} from './types.js';
import { deliverPrompt } from './prompt-delivery.js';
import { isCodexAppServerSupported } from './codex-app-server-verdict.js';
import {
  codexEffortGroup,
  CODEX_WEB_SEARCH_DISABLED,
  CODEX_WEB_SEARCH_KEY,
  type ResolvedTransportPolicy,
  TransportPolicyRefusal,
} from './transport-policy.js';

// Mirrors shared/catalog's CODEX_EFFORT_SCALE. Duplicated here because the
// adapter layer reads the scale directly off itself (effortScale is on every
// adapter), and we don't want worker code importing shared/catalog just for
// one constant. Keep the two in sync when adding/removing levels. `minimal` is
// omitted (it disables web search); `max`/`ultra` are the newest, highest
// levels and are model-dependent, so an unsupported model rejects the run.
const CODEX_EFFORT_SCALE: EffortScale = {
  values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  max: 'ultra',
};

/** Codex's own multi-agent/subagent system stays off: Haive owns fan-out, retries and synthesis
 *  (supportsSubagents=false — the sub-agent emulator emits a sequential script instead), so a run
 *  spawning its own agents only duplicates work and burns tokens.
 *
 *  A config override, NOT `--disable multi_agent_v2`, although codex's help calls the two
 *  equivalent. MEASURED: `--disable` validates the feature name and `-c` does not — 0.154.0
 *  answers `--disable no_such_feature` with "Error: Unknown feature flag" and exit 1, and 0.78.0,
 *  which predates `multi_agent_v2`, refused every exec and app-server start that way. The
 *  override is accepted for a name the binary does not know, so a renamed or retired feature
 *  cannot break every codex run. It is the same switch: `codex features list` on 0.154.0 reports
 *  `multi_agent_v2` false under `=false` and true under `=true`; it defaults to false there, and
 *  this pins it. */
const CODEX_MULTI_AGENT_OFF: readonly string[] = ['-c', 'features.multi_agent_v2=false'];

/** Codex's own bundled "system" skills stay out of every run. On start codex installs imagegen,
 *  openai-docs, plugin-creator, skill-creator and skill-installer into `$CODEX_HOME/skills/.system`
 *  and lists them beside the repo's `.agents/skills`. MEASURED on 0.154.0: 2,083 chars of every
 *  request, and `skill-creator` was pulled into 30 runs of `09_5-skill-generation` and 3 of
 *  `09_5b-skill-repair`, where its file-writing workflow competes with the JSON-only contract.
 *  With this override the catalog holds the repo's skills alone (4,557 -> 2,430 chars) and
 *  `.system` is never installed. A `-c` override like CODEX_MULTI_AGENT_OFF, not a validated
 *  flag: honoured from 0.114.0 (openai/codex#13792), accepted and ignored by older builds, and
 *  verified on every offered build (0.149.1-0.155.1), exec and app-server alike. */
const CODEX_BUNDLED_SKILLS_OFF: readonly string[] = ['-c', 'skills.bundled.enabled=false'];

/** Codex cuts AGENTS.md at 32 KiB by default, mid-file and without a warning, and Haive's own regions
 *  sit after the repository's text, so they were the part lost. MEASURED on 0.179.0 with `codex debug
 *  prompt-input` and a 45,104-byte file: the end is missing by default and present with this. */
const CODEX_PROJECT_DOC_LIMIT: readonly string[] = ['-c', 'project_doc_max_bytes=131072'];

/** Native web denial, spelled with the key this build recognizes (see transport-policy.ts). */
const CODEX_WEB_DENIED: readonly string[] = [
  '-c',
  `${CODEX_WEB_SEARCH_KEY}="${CODEX_WEB_SEARCH_DISABLED}"`,
];

/** `codex app-server` takes the same overrides as `codex exec` (see execBaseArgs). Approvals,
 *  sandbox, model, effort and the prompt are NOT flags here: they travel in the JSON-RPC requests
 *  (cli-executor/codex-app-server.ts). */
const CODEX_APP_SERVER_ARGS: readonly string[] = [
  'app-server',
  ...CODEX_MULTI_AGENT_OFF,
  ...CODEX_BUNDLED_SKILLS_OFF,
  ...CODEX_PROJECT_DOC_LIMIT,
];

/** The base URL a codex key row is routed to, or null when it is not routed.
 *
 *  Codex reads neither OPENAI_BASE_URL nor the OPENAI_API_KEY Haive sets. MEASURED on 0.149.1 and
 *  0.180.0 against a local gateway with no network: `codex exec` reads CODEX_API_KEY beside
 *  `openai_base_url`, but `codex app-server` does not, and sends a stored ChatGPT login to the
 *  gateway instead. A model provider of the row's own with `env_key` sends the key alone in both,
 *  never the login, and refuses the run when the key is missing. */
export function codexGatewayUrl(
  provider: CliProviderRecord,
  env: Record<string, string> | null | undefined,
): string | null {
  const url = env?.OPENAI_BASE_URL?.trim();
  if (provider.authMode !== 'api_key' || !url) return null;
  // A row that names its own model provider keeps it.
  const own = configArgValue(normalizeCliArgsArray(provider.cliArgs ?? []), 'model_provider');
  return own === undefined ? url : null;
}

/** The `-c` overrides that route a run to `url`, with the key read from `keyEnv`. */
function codexGatewayArgs(url: string | null, keyEnv: string): string[] {
  if (url === null) return [];
  const table = 'model_providers.haive_gateway';
  return [
    'model_provider="haive_gateway"',
    `${table}.name="Haive gateway"`,
    // A JSON string is a TOML basic string.
    `${table}.base_url=${JSON.stringify(url)}`,
    `${table}.env_key="${keyEnv}"`,
    `${table}.requires_openai_auth=false`,
  ].flatMap((setting) => ['-c', setting]);
}

// Verified by `codex exec --help`. Unpinned images can still contain an older binary.
const CODEX_EFFORT_FLAG_VERSION = '0.180.0';

function supportsEffortFlag(version: string | null): boolean {
  return (
    !!version &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    !isCliVersionBelow(version, CODEX_EFFORT_FLAG_VERSION)
  );
}

function configEffort(raw: string): string | null {
  if (raw.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(raw);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }
  if (raw.startsWith("'")) return raw.endsWith("'") ? raw.slice(1, -1) : null;
  return raw.trim();
}

export class CodexAdapter extends BaseCliAdapter {
  readonly providerName = 'codex' as const;
  readonly defaultExecutable = 'codex';
  readonly supportsSubagents = false;
  readonly supportsCliAuth = true;
  readonly supportsMcp = true;
  readonly supportsPlugins = false;
  readonly defaultAuthMode = 'subscription' as const;
  readonly apiKeyEnvName = 'OPENAI_API_KEY';
  readonly defaultModel = 'gpt-5.6-sol';
  readonly rulesFile = 'AGENTS.md';
  readonly rulesFileMode = 'native' as const;
  override readonly effortScale = CODEX_EFFORT_SCALE;
  // 0.165.0 (source, rust-v0.165.0): app-server accepts -c. With the default
  // model_auto_compact_token_limit_scope `total`, the limit used is
  // min(value, 90% of the model's resolved window) (protocol/src/openai_models.rs
  // `auto_compact_token_limit`); with no known window the value is used as is.
  // Independently, the model's `effective_context_window_percent` (95 by default) of the
  // window always forces compaction
  // (core/src/session/context_window.rs). Never raise model_context_window here.
  override readonly autoCompactWindow = CODEX_AUTO_COMPACT;
  override readonly defaultEgressDomains = ['api.openai.com', 'chatgpt.com'];
  /** Steerable through codex's [experimental] app-server protocol: `codex exec` reads its prompt
   *  to EOF and never listens again. Whether a given run may use it is decided per task, by
   *  steeringTransportReady below. */
  override readonly supportsSteering = true;

  /** Only for a provider whose binary passed the zero-token app-server probe in this task, and
   *  while that verdict still matches its CLI version. Everything else keeps `codex exec`. */
  override steeringTransportReady(
    provider: CliProviderRecord,
    ctx: SteeringTransportContext,
  ): boolean {
    return isCodexAppServerSupported(ctx.codexAppServer, provider);
  }

  buildCliInvocation(
    provider: CliProviderRecord,
    prompt: string,
    opts: InvokeOpts,
  ): CliCommandSpec {
    // Both forms resolve first, so a refusal fires before any spec exists.
    const useFlag = supportsEffortFlag(provider.cliVersion);
    const execPolicy = this.resolvePolicy('codex-exec', opts, undefined, useFlag);
    const appPolicy = opts.steeringMode ? this.resolvePolicy('codex-app-server', opts) : null;
    const effort = execPolicy?.effort ?? this.resolveEffortLevel(provider, opts);
    const env = this.mergedEnv(provider, opts);
    const gateway = codexGatewayArgs(codexGatewayUrl(provider, env), this.apiKeyEnvName);
    const { cliArgs, ...turn } = this.resolveTurnSettings(
      provider,
      effort,
      appPolicy ?? execPolicy,
    );
    provider = { ...provider, cliArgs };
    const execArgs = this.execBaseArgs(provider, turn, gateway, execPolicy, useFlag);
    if (opts.steeringMode) {
      return {
        command: this.resolveExecutable(provider),
        autoCompactLever: this.autoCompactWindow,
        args: this.mergedArgs(provider, [
          ...CODEX_APP_SERVER_ARGS,
          ...(appPolicy?.webDenied ? CODEX_WEB_DENIED : []),
          ...this.autoCompactArgs(provider),
          ...gateway,
        ]),
        env,
        cwd: opts.cwd,
        outputFormat: 'codex-app-server',
        steerable: true,
        codexAppServer: {
          prompt,
          ...turn,
          execArgs: this.mergedArgs(provider, execArgs),
          ...(execPolicy ? { execTransportPolicy: execPolicy.stamp } : {}),
        },
        ...(appPolicy ? { transportPolicy: appPolicy.stamp } : {}),
      };
    }
    // `codex exec` reads instructions from stdin when no PROMPT argument is
    // given (its own --help says so), which is the only way a plan prompt over
    // 128 KiB can reach it at all.
    const delivery = deliverPrompt(prompt, { adapter: 'codex', stdin: true });
    return {
      command: this.resolveExecutable(provider),
      autoCompactLever: this.autoCompactWindow,
      args: this.mergedArgs(provider, [...execArgs, ...delivery.argv]),
      ...(delivery.stdinPrompt ? { stdinPrompt: delivery.stdinPrompt } : {}),
      env,
      cwd: opts.cwd,
      outputFormat: 'codex-jsonl',
      ...(execPolicy ? { transportPolicy: execPolicy.stamp } : {}),
    };
  }

  /** Resolve what exec requests after stored argv and Haive's overrides are merged. The
   *  app-server must send these same values over JSON-RPC, rather than trust global flags. */
  private resolveTurnSettings(
    provider: CliProviderRecord,
    effort: string | null,
    policy: ResolvedTransportPolicy | null,
  ): { model: string | null; effort: string | null; cliArgs: string[] } {
    const stored = normalizeCliArgsArray(provider.cliArgs ?? []);
    const cliArgs: string[] = [];
    let storedModel: string | null = null;
    let storedEffort: string | null = null;
    for (let i = 0; i < stored.length; i++) {
      const arg = stored[i]!;
      if (arg === '--') {
        cliArgs.push(...stored.slice(i));
        break;
      }
      // A missing effort value must not consume the next flag.
      if (arg === '--effort' && (!stored[i + 1] || stored[i + 1]?.startsWith('-'))) continue;
      const pair =
        arg === '-c' ||
        arg === '--config' ||
        arg === '--effort' ||
        arg === '--model' ||
        arg === '-m';
      const group = stored.slice(i, i + (pair ? 2 : 1));
      if (pair) i++;
      if (arg === '--model' || arg === '-m') storedModel = group[1] ?? null;
      else if (arg.startsWith('--model=')) storedModel = arg.slice('--model='.length);
      else if (arg.startsWith('-m') && arg.length > 2) storedModel = arg.slice(2).replace(/^=/, '');

      // Both spellings set the same value. Consume each assignment once, with the last
      // as the fallback, so exec and JSON-RPC never inherit a second source of effort.
      let level: string | null | undefined;
      if (arg === '--effort') level = group[1];
      else if (arg.startsWith('--effort=')) level = arg.slice('--effort='.length);
      else if (arg.startsWith('-c') || arg.startsWith('--config')) {
        const raw = configArgValue(group, 'model_reasoning_effort');
        if (raw !== undefined) level = configEffort(raw);
      }
      if (level === undefined) {
        cliArgs.push(...group);
        continue;
      }
      if (!level) continue;
      if (policy?.effort && level !== policy.effort) {
        throw new TransportPolicyRefusal(
          'raw-override',
          policy.stamp.transport,
          'stored effort conflicts with the policy',
        );
      }
      storedEffort = level;
    }
    return {
      cliArgs,
      model: policy?.model ?? provider.model ?? storedModel,
      effort: effort ?? storedEffort,
    };
  }

  /** The `codex exec` argv up to, and not including, the prompt. One builder for the one-shot run
   *  and for the app-server spec's fallback, so the two cannot drift. */
  private execBaseArgs(
    provider: CliProviderRecord,
    turn: { model: string | null; effort: string | null },
    gateway: readonly string[],
    policy: ResolvedTransportPolicy | null,
    useFlag: boolean,
  ): string[] {
    // Older builds need the quoted TOML assignment. With no effort, keep the CLI default.
    const reasoning = turn.effort ? codexEffortGroup(turn.effort, useFlag) : null;
    const reasoningArgs = reasoning ? [reasoning.flag, ...reasoning.values] : [];
    // Same contract as the effort override: emit nothing when the provider has
    // no model in the row or stored args, so the CLI keeps its own config. Until this
    // existed the stored model could not reach the run at all, which made the
    // field look configurable while doing nothing. The long form is the one
    // requestedFromSpec reads: while this passed `-m`, not one codex exec run
    // recorded the model it asked for (MEASURED, 0 of 624 on the dev install).
    const model = turn.model;
    const modelArgs = model ? ['--model', model] : [];
    const webArgs = policy?.webDenied ? CODEX_WEB_DENIED : [];
    // Haive runs every CLI inside an isolated per-task Docker container, so
    // Codex's own bwrap/Landlock sandbox is both redundant and unable to
    // start: nested unprivileged user namespaces are blocked, so it fails
    // every `bash -lc` with "No permissions to create a new namespace" and
    // degrades to read-only MCP. Bypass it — the container is the boundary.
    // `--json` switches stdout to a JSONL event stream so token usage
    // (turn.completed events) can be captured; the final answer text is the
    // last agent_message item. Placed right after `exec` so it binds to the
    // subcommand.
    return [
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      ...CODEX_MULTI_AGENT_OFF,
      ...CODEX_BUNDLED_SKILLS_OFF,
      ...CODEX_PROJECT_DOC_LIMIT,
      ...reasoningArgs,
      ...webArgs,
      ...this.autoCompactArgs(provider),
      ...gateway,
      ...modelArgs,
      '--skip-git-repo-check',
    ];
  }
}

/** The `codex exec` form of an app-server invocation. The executor runs it when the app-server
 *  could not even accept the turn, so no work was done and nothing is repeated. The prompt goes
 *  over stdin — the route this adapter already uses for a prompt too large for argv — so one form
 *  serves every size. Null for a spec that is not an app-server one. */
export function codexExecFallbackSpec(spec: CliCommandSpec): CliCommandSpec | null {
  const turn = spec.codexAppServer;
  if (!turn) return null;
  return {
    command: spec.command,
    ...(spec.autoCompactLever ? { autoCompactLever: spec.autoCompactLever } : {}),
    args: turn.execArgs,
    env: spec.env,
    cwd: spec.cwd,
    outputFormat: 'codex-jsonl',
    ...(turn.execTransportPolicy ? { transportPolicy: turn.execTransportPolicy } : {}),
    stdinPrompt: turn.prompt,
    ...(spec.planSnapshot ? { planSnapshot: spec.planSnapshot } : {}),
  };
}
