import type { AuthMode, CliProviderName } from '../types/index.js';
import {
  ANTIGRAVITY_AUTO_COMPACT,
  CLAUDE_FAMILY_AUTO_COMPACT,
  CODEX_AUTO_COMPACT,
  GROK_AUTO_COMPACT,
  type AutoCompactLever,
} from './auto-compact.js';
import { isOllamaCloudModel } from './ollama.js';

export interface EffortScaleMetadata {
  /** Allowed level identifiers for this CLI, ordered low-to-high. */
  values: readonly string[];
  /** Identifier for the DEFAULT effort level: what a provider runs at when no
   *  per-provider override is set, and the baseline the onboarding warning
   *  compares against. It can be below the highest level in `values` (Ollama and native Muse Code). Consumers must therefore compare POSITION in `values`,
   *  not equality with this field, when asking "is the chosen level lower?". */
  max: string;
}

/** How step 07 surfaces the merged rules block (which lives in AGENTS.md) to this CLI:
 *   - 'native': CLI auto-reads AGENTS.md.
 *   - 'import': CLI reads its own file, which holds only an `@AGENTS.md` line.
 *   - 'copy': CLI reads its own file and has no import syntax, so the file carries
 *     AGENTS.md's project-info and rules blocks itself. */
export type CliRulesFileMode = 'native' | 'import' | 'copy';

export interface CliProviderMetadata {
  name: CliProviderName;
  displayName: string;
  description: string;
  defaultExecutable: string;
  defaultCliArgs?: string[];
  supportsSubagents: boolean;
  supportsCliAuth: boolean;
  supportsMcp: boolean;
  supportsPlugins: boolean;
  /** Whether Haive can expose language-server code-navigation tools to this
   *  CLI. This is deliberately narrower than plugin support: a CLI may install
   *  plugins without having a supported LSP integration. */
  supportsLsp: boolean;
  defaultAuthMode: AuthMode;
  apiKeyEnvName: string | null;
  defaultModel: string | null;
  /** Whether this provider's ADAPTER actually reads `provider.model` and passes
   *  it to the CLI. False means the stored value can never affect a run, so the
   *  UI must not offer the field — it would silently do nothing. Keep in sync
   *  with the adapter: today ollama (`--model` on the wrapper), codex (`-m`) and gemini (`--model`).
   *  zai selects its model through Z_AI_MODEL, not this column, so it is false. */
  supportsModelSelection: boolean;
  authConfigPaths: string[];
  docsUrl?: string;
  /** When non-null the provider exposes a reasoning/effort knob and the UI
   *  must render a selector for it. Adapters that don't support such a knob
   *  set this to null and ignore any stored effortLevel. */
  effortScale: EffortScaleMetadata | null;
  autoCompactWindow: AutoCompactLever | null;
  /** Repo-relative directory where this CLI auto-loads project-level skills.
   *  Used by onboarding step 09_5 to write skills to the active CLI's native
   *  path (claude-based CLIs share `.claude/skills`; codex uses `.agents/skills`;
   *  gemini uses `.gemini/skills`). */
  projectSkillsDir: string;
  /** Repo-relative directory where this CLI auto-loads project-level custom
   *  agent definitions. Null when the CLI has no file-based custom-agent
   *  system (amp exposes only the built-in Task tool). Paths are taken from
   *  each vendor's docs: claude-code/zai use `.claude/agents/`; gemini uses
   *  `.gemini/agents/`; codex uses `.codex/agents/`. */
  projectAgentsDir: string | null;
  /** File format the CLI expects for agent definitions. Claude-family and gemini
   *  read markdown with YAML frontmatter; codex reads TOML, which
   *  `buildAgentFileToml` emits in Codex's own schema (`name`, `description`,
   *  `developer_instructions`). 07-generate-files writes every enabled CLI's dir in
   *  its own format — VERIFIED on a live repo carrying 15 `.codex/agents/*.toml`
   *  beside 15 `.claude/agents/*.md` and `.gemini/agents/*.md`. Only the
   *  `README.md` index is markdown in every target, which is why a codex dir holds
   *  one fewer `.toml` than the others hold `.md`. Null iff projectAgentsDir is
   *  null. */
  agentFileFormat: 'markdown' | 'toml' | null;
  /** Repo-relative file this CLI reads its project rules from; `AGENTS.md` itself for a CLI
   *  that reads AGENTS.md natively. Mirrors the adapter's `rulesFile`. */
  rulesFile: string;
  /** How step 07 surfaces the rules to this CLI. Mirrors the adapter's `rulesFileMode`. */
  rulesFileMode: CliRulesFileMode;
  /** Whether this provider's reported costUsd is a trustworthy real backend price.
   *  - 'metered': real per-token price from the provider's own backend (claude-code,
   *    codex, gemini) — sum + display as $.
   *  - 'subscription': flat-plan CLI, no meaningful per-token price (amp, antigravity).
   *  - 'local': free local compute; the claude binary reports Anthropic-price FICTION
   *    against a local endpoint. Ollama's CATALOG basis, but NOT every ollama run's:
   *    one catalog entry covers the local daemon and Ollama Cloud alike, and a cloud
   *    model resolves 'subscription' instead -- see resolveCostBasis.
   *  - 'estimate': metered backend, but the claude binary MISPRICES it against
   *    Anthropic's table (zai/GLM overstates ~10x) — reported, but not real $.
   *  Only 'metered' cost is summed as real dollars in the token telemetry; the rest are
   *  shown token-only with the basis label. Raw costUsd is still persisted per
   *  invocation for observability. */
  costBasis: 'metered' | 'subscription' | 'local' | 'estimate';
}

// Claude Code drives the real Anthropic `claude` binary, which accepts an
// `xhigh` reasoning level between `high` and `max`. Kept separate from
// CLAUDE_LIKE_EFFORT_SCALE so the zai wrapper — same binary, but a GLM backend
// that does not honor xhigh — stays on the conservative shared scale.
const CLAUDE_CODE_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['low', 'medium', 'high', 'xhigh', 'max'],
  max: 'max',
};

// The claude-family effort scale for CLI wrappers that drive the claude binary
// against a non-Anthropic backend (zai/GLM). No `xhigh` — that level is
// Anthropic-model-specific.
const CLAUDE_LIKE_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['low', 'medium', 'high', 'max'],
  max: 'max',
};

// Meta Muse Spark via the claude binary. The mirror image of the zai scale: it
// HAS `xhigh` but has no `max`, so neither of the scales above fits.
//
// MEASURED, not copied from Meta's docs. Probing api.meta.ai /v1/messages with
// model muse-spark-1.2 accepts low/medium/high/xhigh and rejects both `max` and
// `minimal` with the same 400 an unknown value gets. Meta's docs page does list
// `none`/`minimal`, but that documents the OpenAI-compatible `reasoning_effort`
// parameter; the claude binary sends the Anthropic-compatible
// `output_config.effort`, where `minimal` is not accepted. Do not "fix" this
// list against that page — re-probe instead.
const MUSE_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['low', 'medium', 'high', 'xhigh'],
  max: 'xhigh',
};

// Shipped 1.5.5-R11585.1 help vocabulary; real-model support remains unmeasured.
export const MUSE_CODE_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  max: 'high',
};

// Codex's native reasoning effort levels exposed via `model_reasoning_effort`
// in config.toml or per-run as `-c model_reasoning_effort="<level>"` on
// `codex exec`, ordered low-to-high per the CLI's own ReasoningEffort enum.
// `minimal` is intentionally omitted: it disables web search, which Haive's
// codex steps rely on. `xhigh`/`max`/`ultra` are model-dependent (newer GPT-5
// family); picking one on a model that does not support it makes the CLI reject
// the run, but that's the user's call — we surface the CLI's actual vocabulary
// rather than remapping onto claude-code's scale.
const CODEX_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  max: 'ultra',
};

// Mirrors the adapter's OLLAMA_EFFORT_SCALE; keep the two in sync when levels
// change. Same four levels as CLAUDE_LIKE_EFFORT_SCALE but the DEFAULT is
// `high`, not `max` — the one scale in this file whose default is not its top
// level. See the adapter const for the measurements behind that.
const OLLAMA_EFFORT_SCALE: EffortScaleMetadata = {
  values: ['low', 'medium', 'high', 'max'],
  max: 'high',
};

export const CLI_PROVIDER_CATALOG: Record<CliProviderName, CliProviderMetadata> = {
  'muse-code': {
    name: 'muse-code',
    displayName: 'Muse Code',
    description: 'Meta Muse Code CLI.',
    defaultExecutable: 'muse',
    defaultCliArgs: ['--contributor-mode', 'off'],
    supportsSubagents: false,
    supportsCliAuth: true,
    supportsMcp: false,
    supportsPlugins: false,
    supportsLsp: false,
    defaultAuthMode: 'subscription',
    apiKeyEnvName: 'META_API_KEY',
    defaultModel: 'muse-spark-1.2',
    supportsModelSelection: true,
    authConfigPaths: ['~/.config/muse'],
    effortScale: MUSE_CODE_EFFORT_SCALE,
    autoCompactWindow: null,
    projectSkillsDir: '.agents/skills',
    projectAgentsDir: null,
    agentFileFormat: null,
    rulesFile: 'AGENTS.md',
    rulesFileMode: 'native',
    costBasis: 'subscription',
  },
  'claude-code': {
    name: 'claude-code',
    costBasis: 'metered',
    displayName: 'Claude Code',
    description:
      "Anthropic's first-class CLI for Claude. Native sub-agent support via the Task tool.",
    defaultExecutable: 'claude',
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    supportsLsp: true,
    defaultAuthMode: 'subscription',
    apiKeyEnvName: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-20250514',
    supportsModelSelection: false,
    authConfigPaths: ['~/.config/claude', '~/.claude'],
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    effortScale: CLAUDE_CODE_EFFORT_SCALE,
    autoCompactWindow: CLAUDE_FAMILY_AUTO_COMPACT,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: '.claude/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'CLAUDE.md',
    rulesFileMode: 'import',
  },
  codex: {
    name: 'codex',
    costBasis: 'metered',
    displayName: 'OpenAI Codex',
    description: "OpenAI's Codex CLI. Sub-agents are emulated as a sequential script.",
    defaultExecutable: 'codex',
    // Codex HAS a native multi-agent mode, but the adapter turns it off
    // (`-c features.multi_agent_v2=false`) because Haive owns fan-out, retries and
    // synthesis — a run spawning its own agents duplicates that work. This must
    // stay false: the dispatcher reads the adapter, the UI reads this catalog,
    // and advertising a capability we turn off is how they drift.
    supportsSubagents: false,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: false,
    supportsLsp: false,
    defaultAuthMode: 'subscription',
    apiKeyEnvName: 'OPENAI_API_KEY',
    defaultModel: 'gpt-6.2-sol',
    supportsModelSelection: true,
    authConfigPaths: ['~/.codex'],
    effortScale: CODEX_EFFORT_SCALE,
    autoCompactWindow: CODEX_AUTO_COMPACT,
    projectSkillsDir: '.agents/skills',
    projectAgentsDir: '.codex/agents',
    agentFileFormat: 'toml',
    rulesFile: 'AGENTS.md',
    rulesFileMode: 'native',
  },
  gemini: {
    name: 'gemini',
    costBasis: 'metered',
    displayName: 'Google Gemini',
    description: 'Google Gemini CLI. Sub-agents are emulated as a sequential script.',
    defaultExecutable: 'gemini',
    // GeminiAdapter declares false, so the dispatcher never routes a subagents
    // step here and the emulator emits a sequential script instead. Advertising
    // true only misled the settings badge.
    supportsSubagents: false,
    // BYOK/API-key only (no subscription CLI login). Kept true like zai so the
    // dispatcher's CLI path stays available; defaultAuthMode='api_key' is what
    // removes the subscription option from the UI/API.
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: false,
    supportsLsp: false,
    defaultAuthMode: 'api_key',
    apiKeyEnvName: 'GEMINI_API_KEY',
    defaultModel: 'gemini-2.5-pro',
    supportsModelSelection: true,
    authConfigPaths: ['~/.config/gemini', '~/.gemini'],
    effortScale: null,
    autoCompactWindow: null,
    projectSkillsDir: '.gemini/skills',
    projectAgentsDir: '.gemini/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'GEMINI.md',
    rulesFileMode: 'import',
  },
  amp: {
    name: 'amp',
    costBasis: 'subscription',
    displayName: 'Sourcegraph Amp',
    description: 'Sourcegraph Amp CLI. Sub-agents are emulated as a sequential script.',
    defaultExecutable: 'amp',
    // AmpAdapter declares false; see the gemini entry for why this must match.
    supportsSubagents: false,
    supportsCliAuth: true,
    supportsMcp: false,
    supportsPlugins: false,
    supportsLsp: false,
    defaultAuthMode: 'subscription',
    apiKeyEnvName: null,
    defaultModel: null,
    supportsModelSelection: false,
    authConfigPaths: ['~/.local/share/amp', '~/.config/amp'],
    effortScale: null,
    autoCompactWindow: null,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: null,
    agentFileFormat: null,
    rulesFile: 'AGENTS.md',
    rulesFileMode: 'native',
  },
  zai: {
    name: 'zai',
    costBasis: 'estimate',
    displayName: 'Z.AI',
    description: 'Z.AI CLI. Wraps the Claude binary with Anthropic-compatible env vars.',
    defaultExecutable: 'claude',
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    supportsLsp: true,
    defaultAuthMode: 'api_key',
    apiKeyEnvName: 'ANTHROPIC_AUTH_TOKEN',
    defaultModel: 'glm-4.6',
    supportsModelSelection: false,
    authConfigPaths: ['~/.config/claude', '~/.claude'],
    effortScale: CLAUDE_LIKE_EFFORT_SCALE,
    autoCompactWindow: CLAUDE_FAMILY_AUTO_COMPACT,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: '.claude/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'CLAUDE.md',
    rulesFileMode: 'import',
  },
  antigravity: {
    name: 'antigravity',
    costBasis: 'subscription',
    displayName: 'Google Antigravity',
    description:
      'Google Antigravity CLI (agy). Subscription coding via Continue-with-Google sign-in.',
    defaultExecutable: 'agy',
    // agy is a full agentic CLI with native subagents (dispatched as a single
    // native invocation, not sequential emulation).
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    // agy has a plugin surface, but Haive does not yet have an LSP bridge for it.
    supportsLsp: false,
    defaultAuthMode: 'subscription',
    // No simple API-key env; BYOK would be GCP ADC, out of scope for v1.
    apiKeyEnvName: null,
    defaultModel: null,
    supportsModelSelection: false,
    // OAuth credentials persist under this dir: antigravity-oauth-token, or
    // antigravity-oauth-token-unified + antigravity-oauth-token-unified-session
    // (agy 1.5.32); captured by the auth volume.
    authConfigPaths: ['~/.gemini/antigravity-cli'],
    docsUrl: 'https://antigravity.google/docs/cli-getting-started',
    effortScale: null,
    autoCompactWindow: ANTIGRAVITY_AUTO_COMPACT,
    // agy's workspace skills/agents dirs. MEASURED on 1.2.2 a headless run loads
    // neither, so the sandbox mirrors them into ~/.gemini/config at dispatch
    // (repoMirrors, cli-adapters/antigravity.ts). See AGENTS.md "Skills per CLI".
    projectSkillsDir: '.agents/skills',
    projectAgentsDir: '.agents/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'AGENTS.md',
    rulesFileMode: 'native',
  },
  ollama: {
    name: 'ollama',
    costBasis: 'local',
    displayName: 'Ollama',
    description:
      "Ollama models (local, remote server, or Ollama Cloud). Reuses the Claude binary against Ollama's Anthropic-compatible endpoint; set the model and base URL per provider.",
    defaultExecutable: 'claude',
    // Native sub-agents via the claude binary's Task() (same mechanism as zai);
    // agent-mining fan-outs work regardless. Scaffolding steps are protected by
    // the unsafeForLocalModels guardrail, not by this flag.
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    // The claude binary's `plugin` subcommands install into .claude/plugins with
    // no model call, so they work against the Ollama endpoint like claude-code/zai.
    supportsPlugins: true,
    supportsLsp: true,
    defaultAuthMode: 'api_key',
    // Local Ollama needs no real key (the binary accepts any non-empty token);
    // cloud/remote users store their key UNDER THIS env name (not
    // OLLAMA_API_KEY) because secrets merge into env verbatim with no remap.
    apiKeyEnvName: 'ANTHROPIC_AUTH_TOKEN',
    // No universal default; the per-provider `model` field must be set.
    defaultModel: null,
    supportsModelSelection: true,
    authConfigPaths: ['~/.config/claude', '~/.claude'],
    docsUrl: 'https://docs.ollama.com',
    effortScale: OLLAMA_EFFORT_SCALE,
    autoCompactWindow: CLAUDE_FAMILY_AUTO_COMPACT,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: '.claude/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'CLAUDE.md',
    rulesFileMode: 'import',
  },
  muse: {
    name: 'muse',
    // The claude binary prices a run against Anthropic's table, which is wrong
    // for a Meta backend — same reasoning as zai.
    costBasis: 'estimate',
    displayName: 'Muse Spark',
    description:
      "Meta Muse Spark. Reuses the Claude binary against Meta's Anthropic-compatible Model API; set the model per provider and supply the key as an ANTHROPIC_AUTH_TOKEN secret.",
    defaultExecutable: 'claude',
    // Native sub-agents via the claude binary's Task(), same as zai/ollama.
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    supportsLsp: true,
    defaultAuthMode: 'api_key',
    // Meta issues a Model API key; it rides the same env name the claude binary
    // reads, so it is stored as a secret under this name (no remap).
    apiKeyEnvName: 'ANTHROPIC_AUTH_TOKEN',
    defaultModel: 'muse-spark-1.2',
    // Meta exposes several ids (muse-spark-1.1, 1.2, 1.2-contributor).
    supportsModelSelection: true,
    authConfigPaths: ['~/.config/claude', '~/.claude'],
    docsUrl: 'https://dev.meta.ai/docs',
    effortScale: MUSE_EFFORT_SCALE,
    autoCompactWindow: CLAUDE_FAMILY_AUTO_COMPACT,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: '.claude/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'CLAUDE.md',
    rulesFileMode: 'import',
  },
  grok: {
    name: 'grok',
    // Grok Build reports a real server-side price on its own result event
    // (`total_cost_usd`), so unlike zai/muse this is not a mispriced Anthropic
    // estimate — it is the backend's own number.
    costBasis: 'metered',
    displayName: 'Grok Build',
    description:
      "xAI's Grok Build CLI. Native sub-agents, MCP and plugins; supply an xAI API key as an XAI_API_KEY secret or sign in with the device-code flow.",
    defaultExecutable: 'grok',
    // Native subagents via the `spawn_subagent` tool (with git-worktree
    // isolation), so the splitter dispatches one native invocation rather than
    // a sequential script. `--disallowed-tools Agent` removes them again for
    // onboarding mining — verified: the tool drops out of the init event.
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    supportsLsp: true,
    // 'subscription' PERMITS BOTH MODES here; it is not merely a default.
    // assertAuthModeSupported() reads this as a capability flag: it rejects
    // subscription outright when this says 'api_key', and rejects api_key only
    // when apiKeyEnvName is null. grok has both a device-code login (SuperGrok)
    // and XAI_API_KEY, so declaring 'subscription' is what makes the pair legal —
    // same shape as claude-code and codex. Flipping this to 'api_key' would make
    // `grok login --device-auth` unreachable from the UI.
    defaultAuthMode: 'subscription',
    apiKeyEnvName: 'XAI_API_KEY',
    // grok-build-0.1 is xAI's coding-tuned model and roughly half the per-token
    // price of grok-4.6; users switch per provider via the model field.
    defaultModel: 'grok-build-0.1',
    supportsModelSelection: true,
    // ~/.grok holds auth.json + config.toml + skills/. The BINARY must not live
    // here — the installer puts both its symlink and its payload under $HOME/.grok
    // by default, and the per-task auth volume mounted at this path would shadow
    // them. install-metadata pins it elsewhere with HOME + GROK_BIN_DIR.
    authConfigPaths: ['~/.grok'],
    docsUrl: 'https://docs.x.ai/build/overview',
    // NO effort knob is exposed, even though `grok --effort <level>` exists and
    // the docs advertise none/minimal/low/medium/high/xhigh/max.
    //
    // MEASURED, not assumed: the flag is INERT on the models Haive can reach.
    // Same prompt on grok-4.6 across all seven levels produced reasoning_tokens
    // 389/327/158/281/260/269/440 — non-monotonic, with `none` reasoning MORE
    // than `low`; grok-build-0.1 gave none=424 vs max=367. Worse, a bogus
    // `--effort bogus-level` is ACCEPTED SILENTLY (the run succeeds) rather than
    // rejected, so there is no probe that can discover a model's real menu.
    // A selector here would be a control that does nothing. The real lever is
    // the model id (xAI splits reasoning by model, e.g.
    // grok-4.20-0309-reasoning vs -non-reasoning). Re-measure before adding a
    // scale; do not restore one from xAI's docs.
    effortScale: null,
    autoCompactWindow: GROK_AUTO_COMPACT,
    projectSkillsDir: '.grok/skills',
    projectAgentsDir: '.grok/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'AGENTS.md',
    rulesFileMode: 'native',
  },
  openrouter: {
    name: 'openrouter',
    // The claude binary prices every run against ANTHROPIC's table, which is wrong
    // for a gateway that bills OpenRouter credits at the ROUTED model's price — and
    // wrong by a different factor per model, since one provider row can point at
    // anything from a free model to Opus. Same reasoning as zai/muse: reported for
    // observability, never summed as real dollars.
    costBasis: 'estimate',
    displayName: 'OpenRouter',
    description:
      "OpenRouter gateway. Reuses the Claude binary against OpenRouter's Anthropic-compatible endpoint; pick the model per provider and supply the key as an ANTHROPIC_AUTH_TOKEN secret.",
    defaultExecutable: 'claude',
    // Native sub-agents via the claude binary's Task(), same as zai/ollama/muse.
    supportsSubagents: true,
    supportsCliAuth: true,
    supportsMcp: true,
    supportsPlugins: true,
    supportsLsp: true,
    // No `claude /login` flow; the key arrives via env. OpenRouter's docs insist
    // ANTHROPIC_API_KEY be explicitly empty, but that is NOT a wire requirement —
    // probed against openrouter.ai/api/v1/messages, `x-api-key` alone, `Authorization:
    // Bearer` alone, and BOTH together each authenticate (a bogus key returns
    // "User not found."; no credential returns "No cookie auth credentials found").
    // So the claude-family habit of setting both env vars is safe here. Do not
    // "fix" the adapter to blank one of them.
    defaultAuthMode: 'api_key',
    apiKeyEnvName: 'ANTHROPIC_AUTH_TOKEN',
    // No sensible default: OpenRouter fronts 400+ models across every vendor, and a
    // default would silently bill a model the user never chose. The per-provider
    // model field is required.
    defaultModel: null,
    supportsModelSelection: true,
    authConfigPaths: ['~/.config/claude', '~/.claude'],
    docsUrl: 'https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration',
    // The FIVE-level claude-code scale, not the four-level CLAUDE_LIKE one the other
    // wrapper adapters use. MEASURED, not assumed: posting an out-of-range
    // `output_config.effort` to openrouter.ai returns a 400 enumerating
    // low|medium|high|xhigh|max, and the identical enum comes back for a model whose
    // `supported_parameters` contains no `reasoning` — so the accepted set is a
    // GATEWAY contract, not a per-model one. Models without reasoning answer 200 and
    // normalize the level away, so no level can 400 on a model basis and the ordinary
    // unset -> scale.max default is safe here. Keep in sync with the copy in
    // cli-adapters/openrouter.ts; re-probe rather than editing against the docs page.
    effortScale: CLAUDE_CODE_EFFORT_SCALE,
    autoCompactWindow: CLAUDE_FAMILY_AUTO_COMPACT,
    projectSkillsDir: '.claude/skills',
    projectAgentsDir: '.claude/agents',
    agentFileFormat: 'markdown',
    rulesFile: 'CLAUDE.md',
    rulesFileMode: 'import',
  },
};

export const CLI_PROVIDER_LIST: CliProviderMetadata[] = Object.values(CLI_PROVIDER_CATALOG);

/** Where onboarding moves agent definitions it does not manage, so a CLI's own
 *  `<agents dir>/*.md` pick list stops offering them.
 *
 *  A SIBLING of the agents directory, never a subdirectory of it: whether the claude
 *  binary recurses is INFERENCE (it carries `agents/*.md` doc strings and no `**` md
 *  glob at all) rather than a measurement, and a sibling is correct either way. */
export function unmanagedAgentsDir(projectAgentsDir: string): string {
  return `${projectAgentsDir}-legacy`;
}

/** Every repo-level agent directory ANY supported CLI reads, derived from the catalog so a new
 *  provider joins without a change here.
 *
 *  The union is required rather than the dispatched provider's own directory alone: grok reads
 *  `.claude/agents` and `.agents/agents` besides its own. The `-legacy` quarantine siblings
 *  (`unmanagedAgentsDir`) are deliberately NOT members — they hold the user's own definitions and
 *  stay visible. Whole-segment matching keeps them out for free, since `agents-legacy` is a
 *  different segment from `agents`. */
export const AGENT_DIRECTORIES: string[] = [
  ...new Set(
    CLI_PROVIDER_LIST.map((p) => p.projectAgentsDir).filter((d): d is string => d !== null),
  ),
].sort();

const AGENT_DIR_SEGMENTS: string[][] = AGENT_DIRECTORIES.map((dir) =>
  dir.split('/').filter((s) => s.length > 0),
);

/** Path-like runs of text. Deliberately generous: the point is to find every token that COULD be
 *  a path, then judge each one, rather than to parse prose correctly. */
const PATH_TOKEN_RE = /[A-Za-z0-9_.~$*/-]+/g;

/** Whole-segment prefix match: `['a','b','c']` starts with `['a','b']` but `.claude-agents` never
 *  starts with `.claude`. Shared with `classifyReadPath` in the worker's `cli-executor/tool-usage.ts`,
 *  which imports it from here — the dependency runs one way only (shared must not depend on worker),
 *  so this is the home for a rule both sides must agree on. It was duplicated byte-for-byte until
 *  2026-09-22 on the grounds that two anchorings which must agree eventually will not; one definition
 *  is the stronger form of the same argument. */
export function startsWithSegments(
  segments: readonly string[],
  prefix: readonly string[],
): boolean {
  if (segments.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (segments[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Does this text name an agent directory, or a file inside one?
 *
 * Asked of a dispatch prompt and of a repository instruction file, because either can send a CLI
 * to a definition an agent-definition mask would hide — and an agent told to read a file it cannot
 * see is worse off than one that was never isolated. A match means "do not isolate this
 * invocation", so the helper REMOVES nothing and decides nothing else.
 *
 * `workdir` is the sandbox MOUNT ROOT (`/haive/workdir`), passed in by worker-side callers since
 * shared cannot import it; `null` means only relative paths can match. Matched on whole segments
 * from the root, the way `isDeniedPath` is: `.claude/agents`, `.claude/agents/` and
 * `.claude/agents/x.md` all count, while `.claude`, `.claude/agents-legacy/x.md` and
 * `docs/.claude/agents/x.md` do not.
 */
export function promptNamesAgentPath(text: string, workdir: string | null): boolean {
  if (!text) return false;
  const prefix = workdir === null ? null : workdir.endsWith('/') ? workdir : `${workdir}/`;

  for (const match of text.matchAll(PATH_TOKEN_RE)) {
    let token = match[0];
    if (token.startsWith('/')) {
      if (prefix === null || !token.startsWith(prefix)) continue;
      token = token.slice(prefix.length);
    }
    while (token.startsWith('./')) token = token.slice(2);
    const segments = token.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.length === 0) continue;
    for (const dirSegments of AGENT_DIR_SEGMENTS) {
      if (startsWithSegments(segments, dirSegments)) return true;
    }
  }
  return false;
}

/** Provider names whose reported costUsd is a real backend price (safe to sum as $).
 *  Used by the token telemetry to keep local/subscription/mispriced $ out of the
 *  headline cost. See CliProviderMetadata.costBasis. */
export const COST_METERED_PROVIDERS: CliProviderName[] = CLI_PROVIDER_LIST.filter(
  (p) => p.costBasis === 'metered',
).map((p) => p.name);

export function isCostMetered(name: CliProviderName): boolean {
  return CLI_PROVIDER_CATALOG[name].costBasis === 'metered';
}

/** The effective cost basis for an invocation given its provider's auth mode.
 *  A per-token backend bills real money ONLY under api_key auth; under a flat plan
 *  the tokens are already paid for, so classify the invocation as 'subscription' —
 *  token-only, no real $.
 *
 *  BOTH per-token bases demote, and for the same reason: 'metered' (the vendor's own
 *  CLI billing its own vendor) and 'estimate' (the claude binary pointed at a
 *  non-Anthropic endpoint — zai / muse / openrouter, whose real rates Haive computes
 *  from its own feeds). A GLM coding plan is as flat a fee as a Claude Max plan;
 *  while 'estimate' passed through, those computed per-token dollars were summed as
 *  real spend nobody was ever charged. 'local' and 'subscription' are auth-mode
 *  independent and pass through unchanged.
 *
 *  NOT the same test as the SQL legacy-cost filters (`name in <metered> and
 *  auth_mode = ...`), and no longer equivalent to them: those read a CLI-REPORTED
 *  total, which is only usable from a metered CLI, while this classifies the
 *  invocation itself however it was priced.
 *
 *  `modelKey` is optional and only ollama reads it, so a caller with no model in
 *  hand (the per-provider usage rollup groups by provider, not by model) keeps the
 *  catalog answer. */
export function resolveCostBasis(
  name: CliProviderName,
  authMode: AuthMode,
  modelKey?: string | null,
): CliProviderMetadata['costBasis'] {
  const base = CLI_PROVIDER_CATALOG[name].costBasis;
  // Ollama is the one CLI whose basis is not a property of the CLI. Its catalog entry
  // says 'local' because that is what `ollama` used to mean, but a `-cloud`/`:cloud`
  // model runs on ollama.com under a plan that is included up to a limit and metered
  // beyond it -- neither free nor per-token-billed, and 'subscription' is the basis
  // that describes it (non-billable, priced only as the counterfactual).
  //
  // Keyed on the model TAG, which is Ollama's own structural marker and the same test
  // the base-URL routing and the boot provisioner already use. NOT on the base URL:
  // a cloud provider row stores no ANTHROPIC_BASE_URL at all, because the local daemon
  // proxies cloud models, so a URL check calls every one of them local.
  if (name === 'ollama' && modelKey && isOllamaCloudModel(modelKey)) return 'subscription';
  if ((base === 'metered' || base === 'estimate') && authMode === 'subscription') {
    return 'subscription';
  }
  return base;
}

export function getCliProviderMetadata(name: CliProviderName): CliProviderMetadata {
  return CLI_PROVIDER_CATALOG[name];
}
