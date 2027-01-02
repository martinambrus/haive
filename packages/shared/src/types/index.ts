export type WorkflowType =
  'onboarding' | 'workflow' | 'onboarding_upgrade' | 'run_app' | (string & {});

export type TaskStatus =
  | 'created'
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'waiting_pr'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type StepStatus =
  'pending' | 'running' | 'waiting_form' | 'waiting_cli' | 'done' | 'failed' | 'skipped';

export type CliProviderName =
  | 'claude-code'
  | 'codex'
  | 'gemini'
  | 'amp'
  | 'zai'
  | 'antigravity'
  | 'ollama'
  | 'muse'
  | 'grok'
  | 'openrouter'
  | 'muse-code';

export type AuthMode = 'subscription' | 'api_key';

/**
 * Structured hint attached to a failed task_step so the UI can render
 * actionable recovery affordances (e.g. a "Log in to CLI" button) instead of
 * a plain text error. Discriminated on `type` — new kinds can be added without
 * breaking existing consumers.
 */
export type StepErrorHint =
  | { type: 'knowledge_overlap' }
  | {
      type: 'cli_login_required';
      providerId: string;
      providerName: CliProviderName;
    }
  | {
      /** Step is flagged `unsafeForLocalModels` and the resolved provider is a
       *  local Ollama model. The UI renders an "Override and run" button that
       *  retries the step with `overrideLocalModel` set, bypassing the guard. */
      type: 'local_model_destructive';
      stepId: string;
      providerName: CliProviderName;
    }
  | {
      /** A CLI provider returned a fatal, non-retryable failure within this run
       *  (rate-limit/quota exhausted, persistent auth, a 5xx/server outage, or the
       *  provider's own content filter refusing the prompt), so the step was failed fast.
       *  The UI shows an "outage — retry when the provider recovers" banner instead of
       *  implying a code defect. `reason` mirrors the worker's ProviderFatalClass.
       *
       *  `content_filter` is the odd one and the UI should NOT word it as an outage:
       *  waiting changes nothing, because the provider refused this prompt rather than
       *  being unavailable. MEASURED on codex refusing an adversarial-QA seat. */
      type: 'provider_unavailable';
      reason: 'rate_limit' | 'auth' | 'server_error' | 'content_filter';
      providerName?: CliProviderName;
    }
  | {
      /** Every rung of the escalating timeout ladder was spent: the step's CLI was
       *  SIGKILLed at its budget on each consecutive attempt without ever finishing.
       *  The UI renders a "Retry with longer timeout" button that re-runs the step with
       *  a user-chosen budget (task_steps.cli_timeout_override_ms).
       *
       *  Written from the failing INVOCATION's CLI_TIMEOUT_HEADLINE, never from the
       *  step's message copy — the hint is the structural proof of the state, the
       *  message is only the words in the banner. */
      type: 'cli_timeout';
      stepId: string;
      /** Budget of the last attempt, in whole minutes — the number the retry prompt
       *  should beat. */
      lastBudgetMinutes: number;
      /** How many consecutive timeouts were burned before giving up. */
      attempts: number;
    };

/** Per-invocation token usage captured from a CLI's structured output.
 *  Semantics are PROVIDER-NATIVE (later stats should normalize by provider):
 *  - claude-code/zai: inputTokens EXCLUDES cache reads/creation (raw API
 *    fields); totalTokens = input + output + cacheRead + cacheCreation.
 *    zai's costUsd is unreliable — the claude binary prices GLM traffic
 *    against Anthropic's price table; stored anyway for raw observability.
 *  - codex: inputTokens INCLUDES cached (OpenAI semantics); cacheReadTokens
 *    mirrors cached_input_tokens; totalTokens = input + output.
 *  - gemini: inputTokens = prompt (cached included); outputTokens =
 *    candidates + thoughts (thinking tokens are billed model output);
 *    totalTokens = the stats total (includes tool tokens). */
export interface CliTokenUsage {
  inputTokens: number;
  /** null means no result event has reported it: a run killed before its result or during
   *  a later turn after its last one, or one still running (assistant events carry
   *  placeholders), or, for Muse Code, a count withheld because it is missing or its reasoning
   *  inclusion is unmeasured. totalTokens then counts the other buckets only. Never write 0 for
   *  unknown. */
  outputTokens: number | null;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  /** Largest prompt side of ONE model request in the run (the totals above count a re-read
   *  cached prefix once per turn). Absent when the CLI reports no per-request usage. */
  peakPromptTokens?: number;
  /** The window in tokens the CLI itself reported for the model that ran the invocation;
   *  absent when the stream states none. */
  contextWindow?: number;
  /** Explicit window sent in this invocation, after raw overrides. Absent for CLI defaults. */
  autoCompactWindow?: number;
  /** Explicit per-run compaction percentage (1..100), after raw env overrides. */
  autoCompactPercent?: number;
}

/** Which model actually answered a CLI invocation, as reported by the CLI itself.
 *
 *  `requested` and `served` are DIFFERENT channels, not two names for one value:
 *  the claude-family stream-json `system`/`init` event carries what the binary
 *  asked for, while each `assistant` event's `message.model` carries what the
 *  endpoint returned. They can disagree — MEASURED 2026-08-18, a provider
 *  configured for `glm-5.2[1m]` was served `glm-5.3` by api.z.ai with no config
 *  change on our side. Recording only one of them cannot detect that.
 *
 *  Except for measured Antigravity label bindings (`rawLabels` keeps the original),
 *  `requested` and `served` are stored VERBATIM. Only `match` applies leniency:
 *  an endpoint that drops a trailing variant tag while naming the same model (`glm-5.3[1m]` answered as `glm-5.3`) counts as 'exact'.
 *  Nothing else is folded — not case, not other suffixes, and not two different
 *  tags (`[1m]` vs `[200k]` stays 'differs', since a different context variant is a
 *  real difference). A version change such as `glm-5.2` -> `glm-5.3` is always
 *  'differs', which is the case the whole record exists to catch.
 *
 *  Per-provider coverage is measured, not assumed (see
 *  packages/worker/test/model-report-discover.ts, which re-measures it):
 *    - claude-code / zai / ollama / muse / grok / openrouter: both channels.
 *    - gemini: `stats.models` keys (served only).
 *    - antigravity: --log-file labels resolved only through measured bindings.
 *    - codex: `exec --json` carries no model on any typed event (verified against a
 *      full 3.4 MB run). Its app-server names the requested model in `thread/start`
 *      and a served one only when it reroutes (`model/rerouted`), so `served` is
 *      usually null and `match` 'unknown'.
 *    - amp: reports `agent_mode` instead of a model, so `served` stays null. */
export interface ModelIdentity {
  /** What we asked for: the CLI's own init event, else the provider config. */
  requested: string | null;
  /** What answered. Null when the CLI does not report it (codex, amp) or when the
   *  run failed before any assistant turn. */
  served: string | null;
  /** Every model billed for this run, including side calls the CLI makes on its
   *  own (claude-code bills a haiku call for session titling). Supplementary
   *  only — grok reports `grok-4.6-build` here while serving `grok-4.6`, so this
   *  is NOT an identity source. */
  billed: string[];
  /** Antigravity diagnostic labels before resolution: each distinct label once, in the
   *  order first seen in the whole diagnostic log (bounded). Absent on older rows and other
   *  providers; empty when the log named no model or no log was captured. */
  rawLabels?: string[];
  /** Provenance of this record, so a reader can weigh it. Every value but
   *  'provider-config' means a CLI named the answering model; 'provider-config' means it
   *  did not, and only `requested` is known (amp, and codex unless it rerouted). Null when
   *  no channel said anything. */
  source:
    | 'stream-json'
    | 'gemini-stats'
    | 'antigravity-log'
    | 'codex-app-server'
    | 'provider-config'
    | null;
  /** 'unknown' whenever `served` is null — those providers can never trip the
   *  strict-mode failure, because we have no evidence either way. */
  match: 'exact' | 'differs' | 'unknown';
}

/** One `system`/`compact_boundary` event: the CLI dropped the middle of its own
 *  transcript and carried on. Field names mirror the binary's own `compact_metadata`
 *  schema, in which `post_tokens` and `cumulative_dropped_tokens` are optional — so a
 *  compaction that reported only its trigger is still recorded. The event's PRESENCE is
 *  the signal; the token figures are detail.
 *
 *  `trigger` is the raw string, deliberately NOT a checked union. The binary names
 *  "manual" and "auto" today; a value it adds later must be RECORDED rather than
 *  dropped, because an unrecognised trigger is exactly the case worth looking at. */
export interface CompactionEvent {
  trigger: string | null;
  preTokens: number | null;
  postTokens: number | null;
  cumulativeDroppedTokens: number | null;
  /** Wall-clock the compaction itself burned, which is charged to the step's own timeout
   *  budget — MEASURED against the live binary, one manual compaction of a 7-turn session
   *  took 46,664 ms. That is the half of the cost a token count does not show.
   *
   *  The real payload also carries `preserved_segment` and `preserved_messages`, both of
   *  which are uuid pointers into a transcript Haive does not keep and could not resolve.
   *  Deliberately not captured: they would be dead weight in every row. */
  durationMs: number | null;
}

/** What context compaction did to one invocation. An object rather than a bare array, so
 *  the `->>` access every other jsonb artifact column on `cli_invocations` already uses
 *  keeps working here.
 *
 *  A NULL column means "nothing recorded": a legacy row, a CLI that emits no such event
 *  (codex, gemini, amp, antigravity), or a run that did not compact. Deliberately not
 *  defaulted to `{ events: [] }` — "did not compact" and "was never measured" must stay
 *  distinguishable, the same stance `ModelIdentity` takes for the providers that name no
 *  model. Nothing branches on this; it exists to be counted and read. */
export interface InvocationCompaction {
  events: CompactionEvent[];
}

/** One turn of the Clean tab's transcript. `model` is the prose the CLI produced; `user` is
 *  a mid-run steer, recorded at the position it was INJECTED so the model turn beneath it
 *  reads as the reply.
 *
 *  `at` is when the turn entered the transcript — for a steer, when it was written to the
 *  CLI's stdin, not when the model drained it. `consumed` is that second fact and is what
 *  makes the outcome survive a reload: absent means nothing is known (a turn from a run that
 *  ended before the boundary, or one recorded before this field existed), which the viewer
 *  renders as "outcome not recorded" rather than inventing a verdict. */
export interface CleanTranscriptSegment {
  kind: 'model' | 'user';
  text: string;
  at: number;
  /** Timestamped model fragments within the merged display text. Missing on
   * legacy segments; [] means fragment timing was elided. Offsets exclude separators. */
  proseChunks?: Array<{ at: number; start: number; end: number }>;
  /** Client steer id, so a user turn can be correlated with its later `steer_consumed`
   *  frame. Absent on a legacy id-less steer. */
  steerId?: string;
  consumed?: boolean;
}

/** The Clean tab's ordered transcript for one invocation, persisted to
 *  `cli_invocations.clean_transcript`. An object rather than a bare array for the reason
 *  `InvocationCompaction` gives, plus one of its own: the elision statement has to live
 *  somewhere that is not a segment, or a truncated transcript would need a third `kind` that
 *  an older viewer would not know how to render.
 *
 *  A NULL column means "nothing recorded": a row written before this existed, or a run that
 *  produced neither prose nor a steer — where `rawOutput` is already the whole answer and a
 *  transcript would shadow it. */
export interface CleanTranscript {
  segments: CleanTranscriptSegment[];
  /** Present only when the run exceeded the transcript budget. The gap always sits directly
   *  after `afterIndex`, so the viewer can place the marker instead of guessing. */
  elided?: { segments: number; chars: number; afterIndex: number };
}

/** Observed text returned by tools; weightedChars estimates repeated context exposure,
 * never billable tokens. Unknown lifetimes (including elided logs) are null. */
export interface ReadExposureCount {
  reads: number;
  chars: number;
  weightedChars: number | null;
}

export interface InvocationReadExposure {
  version: number;
  coverage: 'full' | 'partial' | 'none';
  turns: number | null;
  compactions: number;
  resultSeen: boolean;
  results: ReadExposureCount;
  /** Known repository reads, including combined repository output. Unknown scope is excluded. */
  fileReads: ReadExposureCount;
  files: Array<ReadExposureCount & { path: string }>;
  outside: ReadExposureCount;
  multiFile: ReadExposureCount;
  unattributed: ReadExposureCount;
  overflow: ReadExposureCount & { omitted: number };
  byTool: Record<string, ReadExposureCount>;
}

/** What one CLI invocation USED, persisted to `cli_invocations.tool_usage`: native tool calls,
 *  MCP tool calls, native sub-agent spawns, `Skill` calls, and the agent-definition / skill
 *  FILES the agent opened on its own. Tallied by the same pass that extracts tokenUsage and
 *  modelIdentity, so it costs no extra call or tokens, and backfilled from stored `stream_log`
 *  transcripts.
 *
 *  An object with every top-level key always present (empty when nothing was seen) and every
 *  array sorted, so two backfill runs over one row write byte-identical JSON and the `->>`
 *  access every other jsonb artifact column on that table uses keeps working.
 *
 *  A NULL column means "not yet examined": a running invocation, a failure-path row until the
 *  next boot's backfill reaches it, a legacy row the backfill has not reached. A written
 *  `coverage: 'none'` means "examined, and tool calls are not observable on this path": gemini
 *  (no stream parser), plain output, the sequential sub-agent script
 *  (N processes under one row, no stream), amp (MEASURED: its stream-json assistant events carry
 *  text blocks only), or a row that stored no transcript. That is the one deliberate departure
 *  from `InvocationCompaction`'s "never write an empty object": a written `none` is a fact about
 *  the path, and it is what lets the backfill's `tool_usage IS NULL` predicate converge instead
 *  of re-examining the same unobservable rows on every boot. */
export interface InvocationToolUsage {
  /** Absent on historical records until the versioned backfill examines them. */
  reads?: InvocationReadExposure;
  /** 'stream' = tallied live while the CLI ran; 'backfill' = parsed from the stored transcript. */
  source: 'stream' | 'backfill';
  /** 'full' = every event the CLI emitted was parsed (says nothing about whether the run
   *  FINISHED); 'partial' = a backfill of a head+tail-elided `stream_log`, so raw counters are
   *  floors (read exposure weights are unknown) while `loaded` from the init event is complete;
   *  'none' = not observable on this path, every list below empty. */
  coverage: 'full' | 'partial' | 'none';
  /** Native tool calls by the CLI's own tool name (`Bash`, `Read`, grok's `read_file`, …).
   *  MCP-wrapped calls are NEVER here — see `mcp` — so sum(tools) + sum(mcp[].calls) is the
   *  run's total. Codex counts item types (`command_execution`, `file_change`, …), with the
   *  app-server's camelCase spellings folded to the exec ones. Keys sorted. */
  tools: Record<string, number>;
  /** MCP tool calls, sorted by server then tool: `mcp__<server>__<tool>` on the claude family,
   *  grok's `use_tool{tool_name:'<server>__<tool>'}`, codex's `mcp_tool_call{server,tool}`. */
  mcp: Array<{ server: string; tool: string; calls: number }>;
  /** Native sub-agent activity. `type` is the claude `subagent_type`, codex's collab tool name
   *  (MEASURED: only ever `wait` — activity, never a recorded spawn), null when the CLI names
   *  none. Sorted by type, null last. */
  subagents: Array<{ type: string | null; calls: number }>;
  skills: {
    /** `Skill` tool calls. `id` is null when the input carried no recognisable key — the
     *  shape is UNMEASURED (0 calls across 3,509 stored runs). */
    invoked: Array<{ id: string | null; calls: number }>;
    /** Skill files the agent opened itself (`<skillsDir>/<id>/SKILL.md` or a sub-skill under
     *  it), by skill id. "Opened", never "applied" — a transcript cannot say the latter. */
    read: Array<{ id: string; reads: number }>;
  };
  agents: {
    /** Persona ids Haive ASSIGNED at dispatch. Always `[]` until the dispatch-side stamping
     *  ships (it waits for the per-call agent isolation refactor); present from day one so
     *  that follow-up needs no migration. */
    assigned: string[];
    /** Agent definition files the agent opened itself (`<agentsDir>/<id>.md|.toml`), by id. */
    read: Array<{ id: string; reads: number }>;
  };
  /** What the CLI reported it had LOADED, from the claude-family / grok `init` event: agent
   *  and skill names (the CLI's own built-ins included — `claude`, `Explore`, … and 16
   *  built-in skills are not repository files), configured MCP server names, and how many
   *  tools were offered. Tool NAMES are deliberately not stored: that list carries every MCP
   *  tool name, ~55 entries identical for every run on a repository. Null for a CLI whose
   *  output reports no inventory (codex, gemini, antigravity). */
  loaded: { agents: string[]; skills: string[]; mcpServers: string[]; toolCount: number } | null;
}

export type RepoSource =
  | 'local_path'
  | 'git_https'
  | 'github_https'
  | 'github_oauth'
  | 'gitlab_https'
  | 'upload'
  | 'blank';

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz';

export interface RepoJobPayload {
  repositoryId: string;
  userId: string;
  source: RepoSource;
  localPath?: string;
  remoteUrl?: string;
  branch?: string;
  credentialsId?: string;
  archivePath?: string;
  archiveFormat?: ArchiveFormat;
  /** Explicit recovery: keep the old tree aside and preserve existing project records. */
  recoverCheckout?: boolean;
  /** Repair probe: an unusable checkout must stay in place until explicit recovery. */
  checkCheckoutOnly?: boolean;
}

/* ------------------------------------------------------------------ */
/* Onboarding repo-level mirror (repositories.onboarding_*  +  .haive-data/)  */
/* ------------------------------------------------------------------ */

export const ONBOARDING_ENVIRONMENT_SCHEMA_VERSION = 1;
export const ONBOARDING_TOOLING_SCHEMA_VERSION = 1;

/** Machine-specific tooling keys stripped from the committed tooling (the record's
 *  `settings/onboarding-tooling.json` and the legacy `.haive-data/tooling.json` mirror; they do
 *  not travel between machines). Kept in the DB column for LOCAL use. */
export const ONBOARDING_TOOLING_INFRA_KEYS = ['ragConnectionString', 'ollamaUrl'] as const;

/** This install's decision about MCP servers that arrived in another install's committed
 *  mirror. Never committed, and never taken from a committed mirror. */
export const ONBOARDING_TOOLING_CONSENT_KEYS = [
  'importedMcpSettingsJson',
  'importedMcpServerNames',
  'acceptedMcpSettingsMark',
] as const;

/** Repo-level snapshot of an onboarded repo's detected+confirmed ENVIRONMENT.
 *  Persisted on `repositories.onboarding_environment` and carried in the project
 *  state record (`project/environment.json`); the retired `.haive-data/environment.json` is read on
 *  clone only when the record holds none. Stores the RAW structures the stack resolvers
 *  already parse (`loadRepoStackAnchors` -> `resolveStackVersions`), so reading the
 *  column is a drop-in for the old "find onboarding task + read its 01/02 outputs"
 *  lookup that returns nothing after a fresh clone. */
export interface OnboardingEnvironmentMirror {
  schemaVersion: number;
  /** The `01-env-detect` detect `.data` object (project/container/stack/paths/...), without the
   *  prompt-only fields `mirroredEnvDetectData` leaves out. */
  envDetectData: Record<string, unknown>;
  /** The `02-detection-confirmation` confirmed form values. */
  confirmedValues: Record<string, unknown>;
}

/** 01's detect data as the environment mirror keeps it. Its `__`-named fields exist for one prompt
 *  (config file contents, untracked ones included, and a repository digest), and the mirror is
 *  committed. */
export function mirroredEnvDetectData(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !key.startsWith('__')));
}

/** Repo-level snapshot of an onboarded repo's TOOLING prefs. Persisted on
 *  `repositories.onboarding_tooling` and carried (MINUS `ONBOARDING_TOOLING_INFRA_KEYS`) in the
 *  project state record as `settings/onboarding-tooling.json`; the retired
 *  `.haive-data/tooling.json` mirror is read on clone only when the record holds none. `tooling` is
 *  the `04-tooling-infrastructure` `output.tooling` object (ragMode, embeddingModel, embeddingDimensions, ...). */
export interface OnboardingToolingMirror {
  schemaVersion: number;
  tooling: Record<string, unknown>;
}

export const ONBOARDING_EXCLUSIONS_SCHEMA_VERSION = 1;

/** The retired legacy mirror of `repositories.scope_exclude_globs` (`.haive-data/exclusions.json`);
 *  the record carries it as `settings/scope-exclude-globs.json`. DENYLIST semantics: unlisted
 *  paths stay in scope. Restored into the column on clone by persistDetection when the record holds none. */
export interface OnboardingExclusionsMirror {
  schemaVersion: number;
  scopeExcludeGlobs: string[];
}

/** The committed, clone-restored Haive data dir. Holds the onboarding mirror
 *  files below AND the project knowledge base + learnings (see
 *  `knowledge-paths.ts` for those). Distinct from `.haive/`, which workflow tasks
 *  add to `.git/info/exclude` and which therefore never travels with a clone.
 *
 *  HAIVE_DATA_FILES are the mirror files specifically: the plan files are written at
 *  12-post-onboarding and read back on clone by persistDetection; `environment`, `exclusions` and
 *  `tooling` are retired by a successful record write (the record carries them), and written, read
 *  and deleted only as the fallback until then. */
export const HAIVE_DATA_DIR = '.haive-data';
export const HAIVE_DATA_FILES = {
  environment: `${HAIVE_DATA_DIR}/environment.json`,
  tooling: `${HAIVE_DATA_DIR}/tooling.json`,
  exclusions: `${HAIVE_DATA_DIR}/exclusions.json`,
  /** Plan canvas mirror. `plan.json` is the machine-readable projection that
   *  restores the plan on a fresh clone; `plan.md` is the SAME render the plan
   *  agents are prompted with, committed so a human reading the repo sees exactly
   *  what the agents see. Two files rather than one because a JSON blob is
   *  unreadable in a diff and a markdown doc cannot be re-imported losslessly. */
  plan: `${HAIVE_DATA_DIR}/plan.json`,
  planMarkdown: `${HAIVE_DATA_DIR}/plan.md`,
} as const;

export const PLAN_MIRROR_SCHEMA_VERSION = 2;

/** Legacy committed mirror. Kept readable so repositories saved before the v2
 *  portable-state boundary still restore after an upgrade. */
export interface PlanMirrorV1 {
  schemaVersion: 1;
  nodes: {
    id: string;
    parentId: string | null;
    ordinal: number;
    title: string;
    kind: string;
    body: string | null;
    status: string;
    taskable: boolean;
    createdBy: string;
  }[];
  edges: {
    fromNodeId: string;
    toNodeId: string;
    kind: string;
    note: string | null;
  }[];
}

/**
 * Portable product state for the plan canvas.
 *
 * The ids are opaque snapshot-local refs: the current importer preserves the
 * UUIDs, but consumers may only use them to reconnect records inside this
 * payload. Construction history (chat, task/provider links, read markers,
 * versions and timestamps) is intentionally absent.
 */
export interface PlanMirror {
  schemaVersion: 2;
  nodes: {
    id: string;
    parentId: string | null;
    ordinal: number;
    title: string;
    kind: string;
    body: string | null;
    status: string;
    taskable: boolean;
  }[];
  edges: {
    fromNodeId: string;
    toNodeId: string;
    kind: string;
    note: string | null;
  }[];
  codeLinks: {
    nodeId: string;
    repoPath: string;
    symbol: string | null;
    evidence: string | null;
    derivedAtCommit: string | null;
    stale: boolean;
    role: string;
  }[];
}

export type PlanMirrorPayload = PlanMirrorV1 | PlanMirror;

export type CustomBundleSourceType = 'zip' | 'git';
export type CustomBundleStatus = 'active' | 'syncing' | 'failed';
export type CustomBundleItemKind = 'agent' | 'skill';
export type CustomBundleItemSourceFormat = 'claude-md' | 'codex-toml' | 'gemini-md';

/** Job payload shared by all bundle-queue jobs. The job name discriminates
 *  between zip ingest, git ingest, and resync — handlers branch on
 *  `bundle.source_type` after loading the row. */
export interface BundleJobPayload {
  bundleId: string;
  userId: string;
  /** Set on first ingest (zip path) so the worker can rename the .partial-stripped
   *  archive into the bundle's storage root before extraction. Null for git jobs. */
  archivePath?: string;
  archiveFormat?: ArchiveFormat;
  replacement?: import('../schemas/bundles.js').BundleReplacement;
}
