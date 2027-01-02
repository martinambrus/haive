# CLI adapter system

`packages/worker/src/cli-adapters/base-adapter.ts` defines `BaseCliAdapter`. Implemented adapters: `claude-code`, `codex`, `gemini`, `amp`, `zai`, `antigravity`, `ollama`, `muse`, `grok`, `openrouter`, `muse-code`. Each declares `supportsSubagents`, `supportsCliAuth`, `supportsMcp`, `supportsPlugins`, `defaultAuthMode` (`subscription` or `api_key`), and `apiKeyEnvName`. `supportsSteering` defaults to false; the Claude-family adapters (`claude-code`, `zai`, `ollama`, `muse`, `openrouter`) override it to true, and so do `amp` and `codex` — codex only through its app-server, and only once that is verified for the task (`steeringTransportReady`) — see [Steering](steering.md).

The prompt lists project MCP servers that the selected CLI can register. Codex and Grok accept
only stdio entries with a string `command`. Registration and the prompt both use `isStdioMcpServer`
in `sandbox/mcp-config.ts`. The Claude family, Gemini and Antigravity keep URL and SSE entries in
their JSON configurations. Amp receives no MCP configuration.

Four adapters are the same trick: the stock `claude` binary pointed at a non-Anthropic Anthropic-wire endpoint via `ANTHROPIC_BASE_URL` — `zai` (api.z.ai), `ollama` (in-stack daemon or ollama.com), `muse` (api.meta.ai), `openrouter` (openrouter.ai/api). All four piggyback the `claude-code` install, so they build no new sandbox image. Their per-endpoint quirks are MEASURED against the live API and recorded in the adapter, not taken from vendor docs — `muse` exists as its own adapter purely because its effort scale rejects `max`, and `openrouter` records the opposite finding (its effort enum is validated globally at the gateway, so every level is safe on every model). Re-probe before "correcting" any of those comments.

`ollama` records the third effort finding, and it is the only scale in the codebase whose default is not its top level: `low|medium|high|max` with default `high`. The level arrives as Anthropic `output_config.effort`, which Ollama's compat layer reads only because the claude binary sends `thinking:{"type":"adaptive"}` — the layer honors `thinking.type` for the literals `enabled`/`disabled` and falls through to effort for anything else. An out-of-range level never 400s; it leaves the think value unset, which Ollama then forces on for a thinking-capable model. `max` is exposed but not the default because gpt-oss does not recognise it as a harmony level and reasons LESS at `max` than at `high`, and deepseek-v4-pro at `max` spent an entire output budget in the thinking channel and returned empty text — the same failure the disable-thinking proxy exists for. `high` is additionally what the binary already sent before the scale existed, so the default changed nothing. Orthogonally, the level is on/off only for most LOCAL models: every built-in renderer in ollama 0.24.0 reads `think.Bool()` and none reads `ThinkLevel`, while Ollama Cloud models are rendered upstream and honor all four. Do not "correct" this scale to match zai's — re-probe.

In-stack `ollama` sandbox traffic goes through the `ollama-gate` sidecar under the
existing daemon hostnames. It permits only inference and model reads; the api and worker
still reach the daemon directly for provisioning. See [Sandbox](sandbox.md#in-stack-model-access).

`openrouter` traffic goes through the `openrouter-compat-proxy` sidecar (`docker/openrouter-compat-proxy/`), not straight to openrouter.ai. The claude binary appends a trailing `role:"system"` message (the Agent tool's agent-type listing) on top of the top-level `system` field; OpenRouter passes Anthropic models through natively, but every other vendor needs an Anthropic→OpenAI translation in which that message keeps its position, and vLLM-style backends answer `400 "System message must be at the beginning."` (measured on `qwen/qwen3.8-27b` across all three of its upstreams; `--disallowedTools Agent` does not stop the binary emitting it). The proxy hoists it into `system`. Unconditional rather than toggled — the rewrite is a no-op when no such message is present and was verified not to change already-working models — so unlike ollama's thinking proxy there is no per-provider switch. `resolveOpenRouterBaseUrl` is the single place that endpoint is chosen, shared by the adapter and the Test-connection probe; a provider that sets `ANTHROPIC_BASE_URL` by hand bypasses the proxy and the probe then says so.

`openrouter` fronts 400+ models, so the provider form picks from a cached catalog rather than a free-text slug: the worker's `REFRESH_VERSIONS` job also refreshes `openrouter_model_cache` (`cli-versions/openrouter-models.ts`), the API serves it at `GET /cli-providers/openrouter/models`, and the picker refuses models whose `supported_parameters` lacks `tools` because Claude Code cannot run a step without native tool use. The cache is never a gate: an empty or errored catalog degrades to a free-text model field.

`model_identity` (`queues/cli-exec/model-identity.ts`) records which model ANSWERED, not which one was configured. Two DISTINCT channels, not two names for one value: the claude-family stream-json `system`/`init` event carries what the binary ASKED for, each `assistant` event's `message.model` carries what the endpoint SERVED, and they disagree — api.z.ai answers a `glm-5.3[1m]` request as `glm-5.3`, and recorded streams show the same provider served `glm-5.2` on 2026-07-24 and `glm-5.3` on 2026-08-18, i.e. an endpoint can swap models with no config change here. Coverage is MEASURED per provider: `claude-code`/`zai`/`ollama`/`muse`/`grok`/`openrouter` report both channels; `gemini` names its models only as the keys of `stats.models`; `antigravity` names one only in its `--log-file` and only as a human LABEL (`Gemini 3.7 Flash (High)`), parsed from ONE constant marked volatile that returns null on a reword; `amp` and codex's `exec` report NOTHING. codex's `exec --json` carries no model on any typed event (verified against a complete 3.4 MB SUCCESSFUL run — `model_provider` strings found in such a stream come from old `~/.codex/sessions` rollout files an agent happened to read, not from live events), and amp emits `agent_mode` instead because it abstracts the model away. codex exec still records `requested`, read off its own `--model` argument — the adapter passed the short `-m` until 2026-09-13, which the argv reader never matched, and MEASURED, 0 of 624 codex invocations carried any identity. codex's app-server does better on one channel: `thread/start` names the model it resolved, recorded as `requested`, while a served model appears only when it reroutes (`model/rerouted`, source `codex-app-server`). So amp is permanently `match: 'unknown'` and codex nearly always is, which is why `unknown` never fails a run.

Two traps in that data. `result.modelUsage` keys are recorded as `billed` and are NOT an identity source: `grok` serves `grok-4.6` while billing `grok-4.6-build`, and `claude-code` bills a `claude-haiku-*` call for its own session titling. The one thing read from that map is the context window, and it is read by identity (the entry keyed by the init or served model), never by position: see `contextWindow` below. And an `assistant` event with `model:"<synthetic>"` is a message the BINARY authored (an API error), not a model reply — filtered on the angle-bracket convention rather than the literal word, so a future sentinel is excluded too. Except for measured Antigravity label resolution below, `requested`/`served` are stored verbatim; only `match` is lenient, and only for one case: an endpoint that DROPS a trailing variant tag while naming the same model (`glm-5.3[1m]` to `glm-5.3`) is `exact`. That keys on the tag's PRESENCE differing, not on tag-stripped equality, so a version swap (`glm-5.2[1m]` to `glm-5.3`) and a different variant (`[1m]` to `[200k]`) both stay `differs`, and ollama's colon marker (`glm-5.2:cloud`) is untouched. A mismatch warns and never blocks — claude-code legitimately resolves an alias to a dated snapshot — unless `CONFIG_KEYS.MODEL_IDENTITY_STRICT` (default false, admin toggle) is on. Capture rides the same parse as token usage, so it costs no extra call, prompt or tokens; the canary (`00-model-health`) then copies its own invocation's identity onto `tasks.model_identity`, clearing the previous value if that invocation has none. The runner also clears the task's value before it reads or dispatches the canary and when it skips the canary (under the task's ownership fence, and only for the canary steps), because a failed CLI never reaches apply and a reply that fails validation never records a new identity, so a failed or skipped canary after a CLI switch would otherwise leave the previous CLI's model shown as current. Per-invocation truth stays on `cli_invocations.model_identity` because per-step CLI preferences let one task run several models. Re-measure with `packages/worker/test/model-report-discover.ts` before "correcting" any of this — it runs each adapter's real invocation and feeds the live output through the shipped parser.

`tool_usage` (`cli-executor/tool-usage.ts`) records what a run USED — native tool calls, MCP tool calls (`mcp__<server>__<tool>`, grok's `use_tool`, codex's `mcp_tool_call`, antigravity's `call_mcp_tool`), native sub-agent activity, `Skill` calls, and the agent-definition / skill FILES the agent opened — tallied by the same pass as `token_usage` and `model_identity`, so it costs nothing extra, and persisted to `cli_invocations.tool_usage` (migration 0159). Three facts to keep. NULL means "not yet examined"; a written `coverage: 'none'` means "examined, not observable on this path" — amp (MEASURED: its stream-json assistant events carry text blocks only, across all 39 stored runs), gemini (no stream parser), plain output and the sequential sub-agent script — the one deliberate departure from `compaction`'s "never write an empty object", because terminal coverage lets the backfill selection converge. That selection covers SQL NULL and missing, malformed or older `reads` records; older versioned reads without a retained transcript are preserved. Codex items arrive TWICE, `item.started` then `item.completed` (app-server: `item/started`, `item/completed`), so only the completed one counts (antigravity's `ACTIVE` step and its `DONE` or `ERROR` one share a `step_index` and count once; its `read_file` and `run_command` calls feed the definition-read counters like the claude family's, but `tool_usage.reads` stays `none` for it), and the app-server's camelCase item types are folded onto the exec spellings so one record covers both transports. And a read is classified against the provider catalog's `projectAgentsDir`/`projectSkillsDir` union, matched on whole segments from the sandbox MOUNT ROOT (`/haive/workdir`, never the resolved cwd — a worktree run's cwd sits under `.haive/worktrees/`), with `README.md`, the `-legacy` quarantine and a CLI's own skills outside the tree (`/home/node/.codex/skills`, grok's `bundled/skills`) never counting — nor a glob or shell variable standing where a filename stem should (`cat .claude/agents/*.md` reads every persona or none, and the tally cannot say which; MEASURED, `*` and `$f` once ranked beside real personas). Every CLI naming quirk sits in ONE volatile constant in that module; re-measure against stored rows before "correcting" it. `agents.assigned` is the one field no CLI reports: the dispatcher reads the `[[HAIVE_AGENT_DEFINITION:<id>]]` marker ids off the prompt BEFORE `adaptPromptForCliCapabilities` rewrites them (`agentGuidanceIds`; only markers carrying the advance's nonce count, so quoted text cannot name a persona into the record: [Prompt containment](prompt-containment.md)), a mining step whose agent IS a persona names it (`AgentMiningDispatch.personaIds` — 03's roster, whose prompt carries no marker), a prompt step's resolved template personas join it (`promptStepPersonaIds`), and the union rides the spec as `assignedAgentIds` to the completion write, which stamps it on the success and the failure path alike. It cannot be backfilled: the stored prompt is the rewritten one — MEASURED, 0 of 3,476 stored prompts hold a marker, and the 228 that name a `.claude/agents/<id>.md` path are matching the repository file-tree listing in the prompt, not a pointer — so the stats tab says "recorded from" the first stamped row instead of reading an empty list as "unused".

A failure class is read from the claude-family stream, not from wording. When the binary cannot complete an API request it streams an `assistant` event it authored itself (`model:"<synthetic>"`) with a top-level `error` code, then a `result` with `is_error` true and subtype `success`; with no usable login (no login, rejected key) it exits with the generic code 1 and the code is `authentication_failed`. `createStreamJsonCollector` keeps the `error` string of the LAST top-level assistant event (sub-agent turns, those with a `parent_tool_use_id`, are ignored; every top-level event overwrites it, so a run that recovered does not carry it): `getAssistantErrorCode()` returns it; there is no separate authentication predicate. `fatalClassFromStreamErrorCode` (`failure-class.ts`, a `Map` compared exactly, no trim or case fold) names a fatal class for these codes: `auth` for `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold` and `verification_required` (the account or organization cannot be used until a person acts, so the run fails fast, is not retried and is never waited out by the allowance watch); `rate_limit` for `rate_limit` and `billing_error` (the text rules already file credit exhaustion there); `server_error` for `server_error` and `overloaded` (the binary stamps `server_error` for a 5xx, a repeated 529, a timeout, a lost connection and an OAuth refresh lock timeout, so a failure on this class can have a local cause; a 4xx it has no class for is stamped `unknown`). `invalid_request` (per request), `model_not_found` (no class exists), `max_output_tokens` (it reaches its capability class through the `CLAUDE_CODE_MAX_OUTPUT_TOKENS` name, and that class writes provider limits), `unknown`, `cloud_credential_error` (Bedrock and Vertex only) and any other string name no class and fall to the text rules unchanged. `executeCliSpec` carries the exact `streamErrorCode` and the mapped `streamFailureClass` on both stream-json branches (there is no separate `authFailure` flag): a steered run whose later turn fails keeps its first turn's result, so it takes the result branch. `interpretCliFailure` then returns the class headline (the provider's login hint for `auth`) before any text rule runs, so the stream's code wins where the two disagree. Exit 0 and killed runs (null, 130, 137, 143) never reach it, except a refusal on exit 0. The API answers a refusal with HTTP 200, so `stop_reason: "refusal"` on the last top-level reply or on the result is its only signal: the collector's `hadRefusal()` makes it `content_filter`, with or without content, unless a later model reply answered. A CLI that does not set the field falls back to the text rules unchanged. On both branches the error excerpt and text fallback use the current turn's accumulated top-level assistant text or its result, plus plain non-JSON stdout, stderr and the collector's structural result/rate-limit reason. The collector retains at most `FAILURE_TEXT_LIMIT` (4,000) characters of diagnostic text, including result text; consecutive assistant content-block events append rather than erase it. Raw JSON fields, tool payloads and sub-agent assistant text never enter that fallback. The first parsed top-level diagnostic event after a result (assistant, rate-limit, result or init) starts a fresh diagnostic turn and clears the previous turn's text, code and result/rate-limit diagnosis. Plain stdout starts fresh after a successful result; after a failed result it appends without clearing the structural failure, since the CLI can print shutdown output after reporting its error. A new rejection then survives subsequent assistant events in that turn; this does not assume a second init per steer. The first successful answer remains the stored result on a steered failure, while later diagnostic output supplies its error excerpt. If no later diagnostic output arrives, the completed turn's text remains available. The exact codes `account_on_hold`, `oauth_org_not_allowed` and `verification_required` keep the auth class and select account-action guidance (resolve the hold, ask the organization administrator or use an allowed key, complete verification); `authentication_failed` and text-only auth retain their provider login guidance. The single code-to-class map requires every auth entry to choose login or account action; account-action entries carry their hint there, and `accountActionHintFromStreamErrorCode` supplies it to the message builder. This is display text, rendered by the existing web error-message path, not a new step error-hint type. The sequential Amp/Grok path is unchanged: the available recorded event shapes show result-level failure/truncation fields but no top-level assistant error code proving a mapped auth/rate-limit/server-error flag to propagate; do not synthesize such codes from prose.

`tool_usage.reads` records textual tool-result exposure through the same pure tally for live
collection and stored-transcript replay. Claude events supply stable assistant-message ids,
`tool_use` ids, user `tool_result` blocks and compaction boundaries; repeated ids count once.
Deduplication by Claude `tool_use` id and Codex completed-item id also applies to the existing
tool, MCP, subagent, skill and agent-definition-read counters. Existing stored counters are
preserved rather than recomputed by the reads backfill.
Exposure ends at compaction and is confined to the parent or subagent context that observed it.
Codex completed command items supply their combined output, and MCP read results supply text,
but no per-request turn count, so their weights remain null. No file is opened to tally a result.

The version-1 record contains raw and weighted character totals, per-tool totals, file counts,
turns, compactions and whether a Claude result event was seen. Weighted characters mean raw
characters times later observed model turns, not billed tokens or dollars. Unknown turn counts
and elided transcripts have null weights; raw counts from an elided transcript remain floors.
Repository paths are lexically normalized from the sandbox mount root, with the task worktree
prefix removed using `WORKTREE_SUBDIR`. Outside paths, including home-relative Read/MCP
paths, have their own bucket. Shell paths resolve against a reported absolute per-call `cwd`
before the same mount-root and worktree normalization. An outside cwd keeps its relative reads
outside; invalid cwd leaves relative reads unattributed. Codex exec is the one missing-cwd
fallback: each command starts as a fresh process in the sandbox launch workdir
(`SANDBOX_WORKDIR`, passed to Docker with `-w`), so an exec item without cwd resolves relative
paths there. App-server keeps using its reported cwd and has no launch-root fallback. Persistent
Claude-family/Grok shell tools also have no fallback: without per-call cwd, relative reads stay
unattributed, even when init metadata names a directory. Absolute paths can still classify.
A `cd` or `pushd` command stays unattributed.

A SELECT-only inventory of 1,827 retained Codex runs found no cwd/workdir on any of 52,498
completed exec command items and no structured function-call arguments or other per-call cwd
that could be paired with them. All 164 app-server command items reported cwd. Residual risk:
an exec per-call workdir override that the JSONL does not echo can make the launch-root fallback
attribute a relative path to the wrong repository file, or miss that it is outside. The tally
cannot recover an unreported override from display text. Codex weighted exposure stays unknown;
raw file exposure is measured separately from Claude-family prompt shares. A separate
current-grammar comparison on the historical retained population isolates the persistent-shell
cwd rule: it leaves 41.08M weighted characters unattributed, 2.99% of otherwise attributable
file exposure across Claude-family plus Grok (3.69% for Claude-family alone).

Reader commands with any home-relative token stay unattributed.
Paths containing U+0000, lone surrogates or more than 1,024 UTF-16 code units stay unattributed.
Only output-file redirects (`>`, `>>`) and output descriptor duplication/close (`2>&1`, `>&-`)
are supported and excluded from paths. Here-strings, here-documents and every other redirect
leave the call unattributed. In a `bash -lc "..."` or `sh -c "..."` wrapper, any dollar sign,
backtick or backslash inside the outer double quotes makes the call unattributed, including
characters inside nested single quotes. Sed attribution requires every expression to be a known `p` command,
optionally addressed by line, range, regex or end-of-file, with or without `-n`. Every other
command, including file reads/writes and command execution, stays unattributed. The reader table
contains no awk or other script reader. Only recognized reader commands are
attributed; unsupported shell syntax and mixed repository/outside output are unattributed
and excluded from repository-file totals. A call reading several repository files has one
combined bucket; a call reading only outside files stays in the outside bucket. The top 50 files are kept by weighted characters, then raw characters and path; the
remainder is aggregated with an omitted-path count. The task panel does not list these files.

The boot backfill retains its 10-second budget and 25-row batches. It reselects missing,
JSON-null, unversioned and older reads versions and writes an explicit terminal coverage state,
including `none` for missing reads. Older numeric-version records without a retained transcript
are kept and excluded from upgrade selection. A failed replay or update is logged with its
invocation id and does not block later rows; an empty first page skips the final count.
Existing usage facts survive; writes compare against the selected record so a
concurrent change wins. Token usage and immutable cost snapshots are never rewritten. The
statistics presentation is a separate change.

`peakPromptTokens` (an optional field of `CliTokenUsage`, stored in `cli_invocations.token_usage`) is the prompt side of the largest single model request in a run, and it is what a finished step's context badge divides by the window (`step-engine/step-context-usage.ts` writes `task_steps.context_tokens`, `context_window_size` and `context_left_percent`). Every other token field is a run TOTAL: the claude binary's `result` usage counts the re-read cached prefix once per turn, so a 139-message run stored 37,260,946 prompt tokens while its largest prompt was 383,759, and a badge built from the total read 0% on every multi-turn run (MEASURED on the dev install: 96 of 144 claude-code step peaks read 0% left, and in the 12 runs replayed in full the stored figure was exactly the sum of the per-message prompts). Three sources exist, all MEASURED. The claude-family collector (`createStreamJsonCollector`; measured on claude-code, grok and ollama rows, and amp reports per-message usage only) takes the largest `input + cache_read + cache_creation` over the same per-`message.id` usages its killed-run fallback sums; sub-agent messages count, as they do in the CLI's own ledger. codex's app-server takes the largest `tokenUsage.last.inputTokens` of its `thread/tokenUsage/updated` notifications: `last` is the latest request, `total` the running sum of them (31716 + 32261 = 63977 in a recorded run), and codex input already INCLUDES the cached prefix, so nothing is added. Antigravity's collector takes the largest `input_tokens + cache_read_tokens` from per-request `step_update.usage` as `peakPromptTokens`, preserving it when the result replaces the running total. Nothing else reports a per-request figure: `codex exec --json` emits one cumulative `turn.completed` over the whole run (up to 184 completed items in the recorded ones), gemini's JSON envelope carries per-model aggregates only, and zai and muse put `{input_tokens: 0, output_tokens: 0}` on their assistant events with `result.usage.iterations` empty. Where the collector has no figure the field is ABSENT, never 0, and the three `task_steps.context_*` columns are written NULL, so the badge is empty: a cumulative total is a guess (it read 0% on 143 of the 237 stored steps), and for codex it also double counted the cache, because codex input already INCLUDES the cached prefix (`context_tokens == input + cacheRead` on 62 of 62 stored codex peaks, a median 1.88x too high). The one exception is a run of exactly ONE model request, where the total IS that request's prompt. zai and muse put zero usage on their assistant events, so when the stream holds a single distinct assistant `message.id` and the `result` carries usage, the collector takes that usage as the peak (zai 8c3e3659: 31,333 input + 768 cache read = 32,101). The proof is the message-id count and not `result.num_turns`, which is tool calls + 1 on the claude binary (so it exceeds the message count whenever tools run in parallel) and per turn on a steered run. Nothing proves one request for `codex exec` (one `turn.completed`, one `agent_message` and no tool item held for 45 of 45 tool-free runs, which is an inference on the legacy transport), and gemini's `api.totalRequests` appears only in a hand-written fixture, so those stay empty. `writeStepContextUsage` still names the invocation whose allowance the step used by the old weight (the peak where there is one, else the stored totals, which are never shown), and stamps that provider's allowance and returns it for the usage poll whether or not the badge is empty; a re-finalized step also loses a stale figure, because every write that finishes a step (done, failed, skipped, a gate close) nulls the six stamp columns and only a done row is stamped afresh, fenced on its id, `done` and the `ended_at` that write returned; the task page shows the stamp only on a done row (`showsStepUsageStamp`), so a re-opened step never shows the previous attempt's figures, though the api still returns them on an open row. Rows stored before this keep what they were stamped with and were not recomputed: 59 of the 237 stored steps would now be empty (codex exec 54, zai 5; all stamped on 2026-09-12/13). `sumTokenUsage` carries the field as a MAX, since the sequential sub-steps it sums are separate contexts. The window it is divided by is recorded separately, as `contextWindow`.

`contextWindow` (an optional field of `CliTokenUsage`, stored in `cli_invocations.token_usage` beside `peakPromptTokens`; a jsonb key, so no migration) is the context window the CLI ITSELF reported for the model that ran the invocation, and the denominator of the step context badge. It is read where the stream states one and never guessed. The claude-family collector takes `result.modelUsage[<model>].contextWindow` for the model the `system/init` event named, else for the model that served the last assistant message, and for no other entry: `modelUsage` lists every model billed, and the binary's own titling call puts a `claude-haiku-4-5` entry (200,000) beside the main model in 2,411 of the 2,470 stored claude-code logs that report any window, listed FIRST in 2,409 of them, so the first, the smallest, the largest and the only entry are each wrong somewhere. MEASURED on those logs, the init model's entry is the right one in 2,466 of 2,470; the other 4 hold only the haiku entry, on runs whose single assistant message was authored by the CLI, and correctly yield no window. zai names `glm-5.3[1m]` at init and bills that key while the endpoint serves `glm-5.3`, which is why the init name is tried first; grok bills `grok-4.6-build` while naming `grok-4.6`, and its entry carries no window in any of the 14 stored runs. The window rides the `result` event, so a killed run has a peak and no window, and a later result without one never erases an earlier window (a steered run has several, with cumulative `modelUsage`). codex's app-server states `modelContextWindow` beside `total` and `last` in every `thread/tokenUsage/updated` (258,400 in 284 of 284 stored events: 95% of the nominal 272,000), so it is read from the first notification. `codex exec`, gemini and antigravity state none, and amp's `usage.max_tokens` (272,000 in 14 of 14 stored runs) is not taken: nothing documents it and the repository uses the same word for the OUTPUT cap. The key is ABSENT when unknown, never 0 or null (about 15 exact-key-set tests pin that), and `sumTokenUsage` carries the smaller of two windows, since a window belongs to a model and is not additive.

`writeStepContextUsage` divides by the first of: the OpenRouter catalog's `context_length` for the routed model, the peak invocation's `contextWindow`, and only then the table in `shared/src/cli-providers/context-windows.ts`, which is a FALLBACK for the runs that recorded none (killed runs, CLIs that state none, rows from before the key). For Antigravity, the model looked up in that table is the peak invocation's served model, then its requested model, then the row's stored `--model`, and only then the row's model column, which agy never receives. The catalog outranks the CLI's figure because the claude binary reports its own default for model ids it does not know: ollama's `gemma4:31b-cloud` and `qwen3:1.7b`, muse's `muse-spark-1.3-contributor` and zai's `glm-4.5-air` all report 200,000 with `maxOutputTokens` 32,000, so for those wrappers "what the CLI reports" is the binary's default and not the endpoint's window (the table said 1,048,576 for muse and 128,000 for ollama). Only claude-code (1,000,000 for opus-5, opus-5-5 and sonnet-5; 200,000 for haiku-4-5) and zai's `[1m]` suffix are real per-model figures. Stored rows keep the window they were stamped with unless an operator explicitly repairs them with the bounded tool below. Historical measurements showed replay from retained `stream_log` could recover windows for the window is recoverable for claude-code 2,466 of 2,539 stored logs, ollama 206 of 213, zai 24 of 25, muse 6 of 6 and codex app-server 14 of 14 (12 of 3,429 logs are elided in the middle and all keep their `result` and token events, so only a peak there is a lower bound). These are historical sample counts, not a current inventory. `cliStreamLogRetentionDays` controls expiry: 0 means keep forever; a positive value expires logs after both invocation finalization and terminal task completion pass that age. On 2026-11-01 the owner changed this development install from 90 to 0 through the audited admin API; prompt retention was already 0. Future expiry is disabled under those settings, but already missing logs cannot be reconstructed.

An all-zero assistant-event fallback is unknown (token_usage = NULL), including a zai or
muse run killed before its result arrives. A result event remains authoritative even when it
reports a real zero. Nonzero input or cache tokens still preserve the fallback, but its output is unknown: with no `result` event the
assistant events' `output_tokens` are placeholders, so the stored `outputTokens` is null (never 0) and `totalTokens`
counts the other buckets only; a fallback whose only non-zero field is output is NULL.
Amp is the verified exception: its adapter stamps the collector protocol, and when every retained
assistant is error-free and top-level, with `stop_reason` `end_turn` or `tool_use` and finite nonnegative output
usage, the completed output is kept even before result (MEASURED: amp's completed tool-use replies carry real
output, 339 + 81 + 114 = 534 stored on a completed run, and the sum of all assistant outputs equals the stored figure
on every stored completed amp run). Any other stop reason, missing or incomplete usage does not qualify; the stdin
close still fires on `end_turn` only. A `result` event
without usage (amp) keeps its per-message sum, since amp's assistant usage is real.
After a result, the usage of assistant messages first seen after the LAST result (a CLI-authored placeholder model
such as `<synthetic>` excepted) is added to the summed results, so
a steered run killed during a later turn, or a live snapshot between two results, keeps the later turn's prompt
tokens; their output is placeholder, so `outputTokens` is null and `totalTokens` counts the other buckets, as in
the no-result fallback. `costUsd` stays the last result's cumulative figure: an unfinished later turn reports no cost. Persistence keeps NULL, cost resolution returns
NULL for no usage and an unpriced row (`unpricedBuckets: ['output']`) for unknown output, except where the CLI
reported its own cost (a claude-code row with no manual rate keeps `source: 'reported'`), and throughput excludes
unmeasured runs.

## Where a provider sends its key

A provider's stored secrets go only where they were stored for. `providerKeyDestinations`
(`shared/src/schemas/secret-destination.ts`) lists a row's destinations: the origin of every
endpoint variable it sets (`isEndpointEnvName`), plus the vendor while the variables that pick the
endpoint are unset. A blank value is the binary's own default, which for the claude family is
api.anthropic.com, except on zai, whose adapter reads a blank endpoint variable as unset and sends
to z.ai's own host (`zaiBaseUrl`), so there it names nothing. The address the CLI reads is also compared on its own, so a variable it ignored
until now (a zai row's `ANTHROPIC_BASE_URL` beside `Z_AI_API_URL`) counts as new once the CLI reads
it. A CLI with no known vendor address (grok, antigravity) has one `default` destination while no
variable names one. A `PATCH` that adds a destination while a stored secret, other than the usage
grant, is neither typed again (`envVars` or `secrets`) nor listed in `clearSecrets` is refused 400
`cli_provider_secret_origin`. On such a save the form sends typed values in `secrets` and removed
lines in `clearSecrets`, which deletes this row's copies only, in the same transaction, so a refused
save changes no key. Every write of a row's secrets holds the row lock (`FOR UPDATE`) that check
holds, and a `POST` of a key is refused 409 if the row moved after the request read it. An endpoint
variable is never stored as a secret (400 `cli_provider_endpoint_secret`): secrets are merged over
env vars, so it would move the key unseen, and `splitSecretLikeEnv` leaves one in `envVars` even when
its name looks secret. One that an older version stored that way can only be deleted. The delete is
refused `cli_provider_secret_origin` while it moves where the stored keys are sent, or cannot be read;
the form deletes it after the keys.

The shared Claude login token is written only to the set members that send nowhere it was not entered
for (`tokenRecipients`). A typed token was entered for the row it was typed on. A login token is
minted by Anthropic, so a login is written to the rows that send there too. The row itself always
takes it, and every member still takes a new `authGeneration`. A row that joins a set by create,
clone or settings save takes the newest token among the members that send everywhere it does
(`seedJoinerFromSet`), and never when that save clears the row's token. A row that keeps an endpoint
variable as a secret neither gives nor takes a token, because its destinations cannot be read. A token
that an earlier version already copied to a row that sends elsewhere stays stored but is not sent:
`resolveProviderSecrets` follows the audit of a row connecting past the vendor back to the row its
token was entered on, drops the token unless each row on that path still exists and connects where
this one does, and marks the row `auth_expired` until a login or a typed token on it. A token an older
release left in plain env reaches a CLI through `resolveProviderSecrets` only (`providerPlainEnv`
leaves it out), so the same rule covers it. A row on that
path is judged by its settings now, so one that saved an endpoint change since its token was written
there (since the copy, where no write is on record) drops the copy too: the audit keeps no old
address. A copy with no audit event (a clone from before clones were audited) is kept. The zai usage
poll asks the first of `Z_AI_API_URL` and `ANTHROPIC_BASE_URL` that names an http(s) host, else the
vendor's, and is skipped when that is not one of the row's destinations: a blank or malformed value
never falls back to api.z.ai.

A subscription login that codex, amp, antigravity, grok or native muse-code keeps in an auth volume follows the same
rule through a label on the volume ([Sandbox](sandbox.md), "A file login goes only where it was made
for"). The form says to log in again when a save moves the address past where the login can go.

codex reads neither `OPENAI_BASE_URL` nor the `OPENAI_API_KEY` Haive sets, so an `api_key` row with
a base URL is routed by `-c` overrides to a model provider of its own (`codexGatewayUrl`,
`@haive/shared/usage-window`): `model_provider="haive_gateway"`, the row's `base_url` and
`env_key="OPENAI_API_KEY"`. MEASURED on 0.149.1 and 0.180.0 against a local gateway with no network:
the key alone reaches it through `codex exec`, the app-server and its exec fallback, never a stored
ChatGPT login, and a run with no key refuses. `CODEX_API_KEY` with `openai_base_url` is not used:
the app-server ignores `CODEX_API_KEY` and sends a stored ChatGPT login to the gateway. A row whose
`cliArgs` set `model_provider` keeps its own. Only a routed row's Test sends a request through
the gateway. With an explicit provider or no base URL, Test uses `codex login status`, the UI
offers Log in when needed and the row remains eligible for a ChatGPT usage window. Such a row's
runs use a stored ChatGPT login if there is one, as any other unrouted Codex run does.
Haive also skips gateway routing for Codex run by hand in the web terminal and for a base URL
that an older version stored as a secret.

Not covered: a key posted after a save moved the row is taken as entered for the new address, and a
login that finishes while such a save is in flight can be replaced or cleared by it.

Launch settings are the owner's, by decision (T943): proxy, CA and TLS variables, `cliArgs`, a
wrapper and an executable path can redirect a run, and none of them counts as a destination. Only
the endpoint variables do (`isEndpointEnvName`). Whoever can edit a row can already read its keys in
the web terminal, whose shell gets the provider's decrypted secrets (`buildShellEnv`), so
requiring the keys again on every argument edit would add friction without closing anything, and
reading proxy or exec variables as destinations would break a corporate proxy on save. Native
Muse Code is an exception: U6 refuses unverified endpoint/config argument carriers before a
credential is acquired, and on saves under the existing row lock.

## Auto-compact window per provider

`cli_providers.auto_compact_window` (migration 0258, nullable integer, 100,000 to 10,000,000 or NULL) is the window at which a provider's CLI compacts a session. NULL passes nothing, so the CLI keeps its own default; Haive sets no default. Each adapter declares its lever as `autoCompactWindow` (`{ kind: 'env', name }`, `{ kind: 'config-arg', key }`, `{ kind: 'env-percent', name }` or `null`; constants in `@haive/shared` `cli-providers/auto-compact.ts`), and the provider form shows the matching unit only for an adapter that declares one, as `effortScale` decides the effort picker. A stored window outside that range (a hand edit) is not emitted, so the CLI keeps its default and the run records none; raw `envVars` and `cliArgs` entries still pass verbatim.

`cli_providers.auto_compact_percent` (migration 0261, nullable integer) is the separate percentage setting for `env-percent` adapters. Haive accepts integer 1..100; NULL/empty keeps the CLI default. Structured 0 is refused because its trigger meaning is unmeasured. The API refuses incompatible non-null units with `auto_compact_unsupported`; omitted PATCH fields retain their saved values and null clears. Grok never consumes the token column, and token adapters never consume the percentage column.

| CLI                                        | Lever                                                 | Applied                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claude-code, zai, ollama, openrouter, muse | env `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<n>`             | `autoCompactEnv` (`base-adapter.ts`), spread BEFORE `mergedEnv` in each adapter and in `buildShellEnv`, so a hand-written `envVars` entry wins                                                                                                                                                                                                                               |
| codex                                      | `-c model_auto_compact_token_limit=<n>`               | `autoCompactArgs`, in `execBaseArgs` (also the app-server's exec fallback) and in the app-server argv; omitted when the provider's own `cliArgs` already set the key (`configArgValue`), since `mergedArgs` puts raw args first                                                                                                                                              |
| gemini                                     | none implemented                                      | 0.6.0: 70%; 0.73.0: 50% fallback. Fractional settings; only a settings-file path override, no scalar threshold env/flag.                                                                                                                                                                                                                                                     |
| amp                                        | none implemented                                      | 0.0.1788264042-g14606a: automatic at 90%; percentage setting in JSON, no scalar threshold env/flag found. Haive already passes its own `--settings-file`; workspace settings can override a custom user file.                                                                                                                                                                |
| grok                                       | env-percent `GROK_AUTO_COMPACT_THRESHOLD_PERCENT=<p>` | Verified with grok 1.0.94. `autoCompactEnv` emits the structured percentage BEFORE `mergedEnv` and raw shell env, so hand-written env wins; a stored value outside 1..100 is not emitted. Default depends on model/remote settings; older pins are not version-gated, but the form warns when a percentage applies to a pin below 1.0.94 (`isBelowGrokAutoCompactVerified`). |
| antigravity                                | env `AGY_CLI_AUTO_COMPACT_OVERRIDE=<n>`               | `AntigravityAdapter.autoCompactEnv` caps the token count at the model window for runs and terminals. A hand-written env value wins verbatim.                                                                                                                                                                                                                                 |

**Step 5 evidence (recorded 2026-12-14).** These are static package/binary inspections and vendor documentation, not long-session model calls. Gemini and Amp still inherit `autoCompactWindow = null`; their form field stays hidden and the API refuses either unit. Grok now declares the percentage lever; it still refuses token values.

- **Gemini:** npm `@google/gemini-cli@0.73.0` (latest checked) and `0.6.0` (Haive's minimum). In `@google/gemini-cli-core@0.6.0`, `dist/src/core/client.js` says `COMPRESSION_TOKEN_THRESHOLD = 0.7` and compares tokens against `threshold * tokenLimit(model)`; CLI `dist/src/config/config.js` reads `settings.model?.chatCompression`, whose knob is `contextPercentageThreshold`. In 0.73.0, `bundle/docs/reference/configuration.md` names `model.compressionThreshold`, a fraction with default `0.5`; `bundle/chunk-ZNXJHYID.js` has the same fallback and lets a remote experiment supply the threshold. No direct scalar env/flag was found. `GEMINI_CLI_SYSTEM_SETTINGS_PATH` can instead select a private system-settings file, above workspace/user settings (0.73.0 also requires trusted ownership); that is a file-based per-run route with fractional units, not an implemented token lever. Haive writes no compaction key (`task-auth-volume.ts` merges other keys into the per-task `settings.json`, where a user-level key is overridden by project settings), and a system-file route would have to preserve the existing system settings.
- **Amp:** image `haive-cli-sandbox:amp-0.0.1788264042-g14606a-a6f7e0ed1b70672f`, `/usr/local/lib/node_modules/@sourcegraph/amp/node_modules/@ampcode/cli/bin/amp.exe`. Embedded plugin documentation says the configured percentage "defaults to 90%"; the settings schema contains `"internal.compactionThresholdPercent":i.number().min(0).max(100).optional()` (JSON settings use the `amp.` prefix). Help lists `--settings-file` / `AMP_SETTINGS_FILE`, not a scalar threshold override. Haive already passes `--settings-file /etc/haive-amp-settings.json` (its reject rules) on both argv paths, so a per-run threshold file would have to replace or merge it, and workspace settings can override a custom user file, so it is not an authoritative per-run setting. `compactionThresholdTokens` belongs to plugin agent definitions, not an env/flag. [Vendor compaction announcement](https://ampcode.com/news/neo) and [settings precedence](https://ampcode.com/docs/cli/settings) corroborate these distinctions.
- **Grok:** image `haive-cli-sandbox:grok-1.0.94-fe60992e7a2b2fb9`, `/opt/grok/.grok/downloads/grok-linux-x86_64`, reports `1.0.94 (49fbe53cca3a)`. Strings include `GROK_AUTO_COMPACT_THRESHOLD_PERCENT` and `auto_compact_threshold_percent out of range 0..=100; ignoring`, plus a pre-sampling auto-compact trigger. The embedded `grok-4.6` catalog sets `auto_compact_threshold_percent` to `80`. [Current first-party resolver source](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/util/config/resolve/compaction.rs) confirms env-first precedence over per-model/session TOML and remote settings, with fallback `85`; that fallback/precedence is source confirmation from current main, not a source match to the checked binary's unavailable commit. The env lever is per run and now implemented as a separate percentage setting; no single live default can be inferred without the resolved model/remote settings.
- **Antigravity:** agy 1.6.3's embedded changelog (checked 2026-12-24) says `AGY_CLI_AUTO_COMPACT_OVERRIDE` accepts tokens (`700000`), shorthand (`800K`, `0.5M`) or a percentage (`80%`), resolved per session up to the active model's context window. Haive sends only a plain integer, the smaller of the configured token count and `resolveContextWindow` for the policy model or the last stored `--model` argument. The row's model column is inert. With no model match, the Antigravity fallback of 1,048,576 tokens is an estimate. The installer image's 1.4.0 ignores the variable (`store.AutoCompactOverride` reads an empty input spec). Haive still records the override, so the “context left” badge may read low on 1.4.0 when the recorded threshold is smaller than the model window. agy is not version-pinnable. Behaviour above the window is not measured live; live check after 12-31.

Auth, usage and plugin probes read `provider.envVars` directly and never get a generated structured lever; an existing raw env entry still passes through.

**Why an env var for the claude family, not a settings file.** The binary checks `CLAUDE_CODE_AUTO_COMPACT_WINDOW` before any `autoCompactWindow` setting, so a repository's committed `.claude/settings.json`, which sandboxed agents can write, cannot override it; the user-level `~/.claude/settings.json` lives in the per-user auth volume every run shares, so writing it per run would race (the last writer before container start wins). The binary ends every path in `min(model window, configured)`, where the model window is the one the binary ASSUMES, and that is the real window only for an Anthropic model. For a model it does not recognise it reports `modelUsage[<model>].contextWindow` as 1,000,000 on 2.1.332 (MEASURED 2026-12-13 on one model, `qwen3.5:0.8b` on the local Ollama, with and without the env var, also with a `[1m]` suffix), where 2.1.220 to 2.1.234 assumed 200,000 (MEASURED on all 657 stored muse, ollama and openrouter runs that carry a window). INFERRED from those, not measured on 2.1.332: a zai, ollama, openrouter or muse model the binary does not recognise is not capped at its real window, so a value above it lets the run reach the provider's limit before the CLI compacts, and the default 400,000 fallback does the same on any such model with a smaller real window, which this setting is the way to fix. Not measured: whether the binary recognises an OpenRouter `anthropic/claude-*` slug. The form therefore warns above a known model window that the provider may reject a long run, rather than that the CLI falls back. The env var string first appears in 2.1.75 (`@anthropic-ai/claude-code-linux-x64` on npm: present in 2.1.75, absent in 2.1.74; string presence, the read behaviour of those versions was not run), so a provider pinned below 2.1.75 ignores the setting. Haive writes a plain integer token count only (the binary also reads `500k`, and clamps a bare value under 100,000 up).

**codex clamps lower.** On codex 0.165.0 (source, rust-v0.165.0) with the default `model_auto_compact_token_limit_scope = total`, the limit used is `min(value, 90% of the model's resolved window)` (`protocol/src/openai_models.rs` `auto_compact_token_limit`); with no known window the value is used as is, and the model's `effective_context_window_percent` (95 by default) of the window always forces compaction. The form warns above 90% of a model-specific window for codex and above 100% for the env lever, and never against a provider-level fallback window (a claude-code row has no model). The app-server reports the window after that percent (`modelContextWindow`, stored as `token_usage.contextWindow`), so the badge takes `floor(reported * 90 / 95)` of it (`codexAutoCompactCeiling`), which assumes the 95 default: no model in 0.165.0's bundled catalog sets another.

**The badge.** Each finished invocation records the lever value it actually ran with, read from the queued spec's final env or last `-c` pair (`cli-adapters/auto-compact-usage.ts`). Token levers write `token_usage.autoCompactWindow`; the Grok lever writes only `token_usage.autoCompactPercent`. The percentage parser accepts bare integer 1..100 only. Raw env remains verbatim and wins even when empty, malformed, 0 or out of range; an unverified value records no percentage, without falling back to the structured field. No usage object is invented when the CLI reported none. Later provider edits never rewrite history; `sumTokenUsage` carries the minimum recorded threshold in each unit, never a sum.

For the selected invocation, `step-context-usage.ts` keeps the existing window resolution order (OpenRouter catalog, recorded CLI window, static fallback). A recorded percentage P scales that resolved window W once as `max(1, floor(W * P / 100))`; token levers still use `min(W, autoCompactWindow)`, and a codex run whose window codex reported is held to `codexAutoCompactCeiling(W)` too, here and in `context-backfill`. For W=256,000, P=80 and peak=102,400 the badge shows 50% left. Grok's static 256,000 fallback is an estimate from the older measurement, not a measured Grok 1.0.94 model denominator. When a percentage scaled it, the task page's context tooltip says the window is estimated (`contextWindowEstimated`, derived at read time: of the percentage runs that yield the stamp's peak and window, none reported a window; there is no column). Missing request peaks still yield no context badge, and rows without a setting stay unchanged. A step whose own runs compacted with no recorded threshold in either unit shows the observed compaction label. The operator repair below refuses percentage-bearing rows so it cannot double-scale an effective modern stamp or guess a historical base window; this change rewrites no historical rows.

**The binary contract test is manual.** `worker/test/auto-compact-binary.test.ts` checks that the Claude env name, Codex key, Grok percentage env name and Antigravity env name still appear in the supplied binaries, but runs only when binaries are dropped into the git-ignored `worker/test/fixtures/auto-compact-binaries/` as `claude`, `codex`, `grok` and `agy`; no CI job supplies them, so after a CLI upgrade run it by hand. It reads bytes only: string presence does not verify precedence, parser behavior or exact trigger rounding. A renamed lever otherwise turns the field into a silent no-op.

## Repairing historical context badges (T402)

`packages/worker/scripts/backfill-context-usage.ts` is an explicit operator tool. It never runs at boot, calls a model, or initializes provider/catalog configuration. It changes only the three derived `task_steps.context_*` columns on completed steps. Billing, token totals, allowances, timestamps, raw transcripts and invocation records stay intact. Run from `packages/worker`, with `DATABASE_URL` supplied by the operator environment; the tool does not load `.env`.

```bash
pnpm exec tsx scripts/backfill-context-usage.ts --limit 25
pnpm exec tsx scripts/backfill-context-usage.ts --step-id <task_steps-row-UUID>
pnpm exec tsx scripts/backfill-context-usage.ts --limit 25 --after <nextAfter-UUID>
```

Default mode is read-only and inspects 25 done steps. `--limit` accepts 1–100, `--after` is an exclusive step UUID cursor, and `--task-id` / `--step-id` narrow the scope. There is no automatic pagination: inspect `hasMore` and use `nextAfter` explicitly. Counts describe only that batch, including changed, unchanged, missing and ambiguous cases. Reports and backups contain identifiers, derived values and evidence digests, never transcript/prompt bodies. Preserve them as operator metadata.

Replay shares the live Claude collector and Codex app-server request reader. A cumulative total cannot substitute for a request peak; Codex input already includes cache. A recognized legacy Codex exec stream can therefore clear an unsupported badge. Missing, malformed, mixed or elided evidence without an independently recorded modern peak is skipped; an elided peak is reported only as a lower bound. Unknown denominators, tied invocation selection and unavailable historical OpenRouter catalog denominators are refused rather than guessed. Existing modern request peaks can survive missing logs. Each invocation is capped at 8 MiB and each step at 64 eligible invocations; oversized, unended and unsupported data are disclosed. T403's wrapper/window-truth work remains separate.

Before applying, review a fresh inventory for the intended scope. Prepare an existing, durable operator-controlled artifact root **outside repository/sandbox-writable trees** and an existing child directory, and use a new relative backup filename per batch:

```bash
pnpm exec tsx scripts/backfill-context-usage.ts --limit 25 --apply \
  --artifact-root /protected/operator-root --backup context/run-001.json
pnpm exec tsx scripts/backfill-context-usage.ts --undo \
  --artifact-root /protected/operator-root --backup context/run-001.json
pnpm exec tsx scripts/backfill-context-usage.ts --undo --apply \
  --artifact-root /protected/operator-root --backup context/run-001.json
```

The first command inventories again and applies that fresh plan; it does not import the earlier dry-run output. The create-exclusive mode-0400 before-image and its parent directory are fsynced before any database mutation. Existing backup filenames are refused. Keep before-images separately; an administrator can still remove them. They contain database identity, completion/version fences, before/after values and an invocation-evidence digest. Successful rows commit together; NOWAIT conflicts are reported and skipped. Locks follow invocation → step order without a task-row lock. Reopened/completed-again steps, new/changed invocations and changed row versions win over repair.

Undo is read-only unless `--apply` is present. It uses only the backup's scope, checks database identity and the exact applied version/values/evidence, and refuses later changes. A backup includes planned rows that conflicted or never committed: undo reports those as conflicts, not as restored rows. Do not edit/reuse a backup. Exit 0 means successful inspection/mutation, 2 means explicit partial/conflicting apply or undo, and 1 means refusal/error. After an interrupted mutation inspect its backup and a dry-run undo before doing anything else: the database may have committed before the receipt appeared.

## Build stamps and dispatch

`haive_build` (`packages/worker/src/build-stamp.ts`, migration 0172) records which Haive build inserted a run, so runs before and after a prompt change can be compared by build rather than by timestamp. Four forms: `release:<HAIVE_VERSION>` on a published image (no `.git` above the worker and a non-dev version), `commit:<sha>` when the checkout's working tree equals HEAD's tree, `tree:<sha>` when it does not — the id of the tree the working copy would commit, so two identical states share it and any edit changes it — and `unknown` when none can be read, never a guess. NULL means not recorded: rows from before 0172, and a process that never ran `initBuildStamp`. The worker computes it ONCE at boot, before its first queue worker starts (about 0.6 s on this repository), and the three statements that insert a run stamp it (`insertOwnedRun`, step-runner's recap run and that run's failure record), so it names the build that INSERTED the row: a run requeued at boot executes on the next build. The dev watcher restarts the worker after a source change, which is what retakes it. The tree is built in a temporary index and object directory and writes nothing under `.git`. The index is seeded with `read-tree` of HEAD, the one call that sees the real objects (a C-quoted `GIT_ALTERNATE_OBJECT_DIRECTORIES`, since the variable splits on colons; a write through alternates would touch the real object files), so `add -A` keeps the committed mode wherever `core.fileMode` or `core.symlinks` says the disk cannot be trusted, as `git status` does, and a sparse checkout's skip-worktree entries keep HEAD's content (`write-tree --missing-ok`, since their blobs are only in the real store); tracked files an ignore rule matches are force-added. Replace refs are off for every call (`GIT_NO_REPLACE_OBJECTS`), so a commit id names its own tree, and `lfs.storage` points into the scratch directory, since the git-lfs clean filter would otherwise store a changed file's content under `.git/lfs`. Not covered: the gitignored `dist` of `@haive/shared` and `@haive/database`, and a linked worktree inside a container, whose gitfile names a host path, so it stamps `unknown`.

The dispatcher (`resolveDispatch`) filters to enabled providers, orders the resolved preferred provider first and the rest by the default priority (oldest `created_at`, `id` breaking a tie: `orderByDefaultPriority`, see [Step summaries](step-summaries.md)), and picks the first whose adapter is registered and has `supportsCliAuth` — plus `supportsSubagents` when the step declares the `subagents` capability. A candidate whose adapter cannot build its command (it throws `ProviderBuildError`, such as an ollama provider with no model set) is logged and skipped in favour of the next candidate when it was an implicit default. A native Muse Code build refusal is terminal even for an implicit candidate: task context and plugin setup can already name Muse, so falling through would run another CLI under the wrong setup (entry condition (g)). The explicitly selected provider (`preferredProviderId`: a task, step or saved per-step choice) rethrows its build failure instead, so an explicit choice never runs on another CLI silently. An explicit pick whose provider is listed but switched off does not run at all: `dispatchCandidates` yields no candidate and `resolveDispatch` returns a skip plan naming the provider (`disabledProvider`, `@haive/shared/cli-preferred-provider`, which `orchestrator/provider-hold.ts` re-exports), never the next-oldest CLI. A fresh step is held before it gets there (see [Worker restarts](worker-restarts.md)). Only a pick whose provider row is gone (a delete sets the column NULL) is implicit again. When no candidate builds, the first candidate's error is thrown rather than a skip plan. Any other error stays fatal. If none matches, the step is skipped. Every plan it emits is a CLI invocation; there is no API-mode branch. Auth mode selects which credentials the CLI is given, not whether the dispatcher bypasses the CLI. A composed-LSP task refuses a preferred provider outside its allowed set; the one exception is a saved per-step pick the resolver reports as `savedPreference`, which is skipped and said so (see Provider lock in [Sandbox](sandbox.md)). That decision (disabled refusal, lock refusal, saved-pick skip) is one pure function, `resolvePreferredProvider` (`@haive/shared/cli-preferred-provider`), which the step hold calls too, so a switched-off saved pick the lock skips neither refuses nor holds. The api's CLI mirrors (the step cards, the task detail's effective CLI and the disable preview) call the same function, so what the page shows is what dispatch runs. Separately, the task detail's `cliProviderRestrictions` carries `{code, message}` explicit-write refusals from the same pure provider-lock decision as the writer, using dispatch's `composedLspAllowedSet`, for the task page's pickers; web never reconstructs that rule from provider names or image metadata.

`disableTools` is a best-effort optimization, never a provider eligibility requirement.
The Claude-family adapters and grok honor the flag; codex, gemini, amp, antigravity and native Muse Code keep
their built-in tools available. The selected provider remains selected in either case.
`supportsDisableTools` still tells the dispatcher whether its prompt may truthfully state
that no built-in tools are available. Gate 3 and environment detection pair the preference
with `toolProfile:'none'`, which wires no MCP servers for every CLI. This preserves Muse's
deferred-tool compatibility fix without excluding CLIs that cannot disable built-in tools.
The former `requireDisabledTools` gate was removed after it routed a Codex task to a
quota-exhausted Claude provider and left the commit-message form empty.

Persona assignment is also recorded at DISPATCH in `cli_invocations.assigned_agent_ids`
(migration 0173), before a queued run starts or completion writes `tool_usage`. The terminal
header and split browser/terminal pane show one badge per assigned id. The run's `agentTitle`
stays separate: it can name a work item or pass (Validator / Fixer), which is not evidence of
a personality assignment. When that title repeats an assigned id (case, whitespace and
hyphen/underscore differences ignored), the header keeps the personality badge and hides the
redundant title. Legacy assignments are recovered only from recorded
`tool_usage.agents.assigned`, never from prompt prose, file paths or today's repository files.
Exec stamps the assignment again at start for jobs queued before this recording shipped.
The badge means ASSIGNED, not that the CLI spawned a native sub-agent or opened its definition.
Ordinary step prompts use inline protocols; eligible isolated calls paste the provider's
repository definition as described in [Per-call agent isolation](agent-isolation.md). Workflow
discovery miners carry their selected persona's title, description and field in the prompt.

The sub-agent emulator splits a single sub-agent specification into either a native `Task()` call (Claude Code) or a sequential prompt script (everything else). A sequential script runs inside a single `cli-exec-queue` job — the runner is an in-memory for-loop over the sub-steps, with no per-sub-step DB writes. A crash mid-script therefore fails the whole invocation; restart re-runs from sub-step 0. (Mid-script resume would require persisting each sub-step's parsed output to `cli_invocations` before moving on — not implemented.)

The Clean transcript's model segments keep their merged display text and first
`at`, plus optional `proseChunks` offsets and timestamps for each captured model
fragment. RAG usage review needs those timestamps to distinguish pre-query prose
from later actions within the same displayed segment. Timing metadata is capped
at 8,192 fragments per invocation; dropping old offsets leaves the display text
intact. Older transcripts lack this metadata and remain valid.

## Claude project settings protection

Managed repository-mounted Claude-family spawns (claude-code, zai, ollama, muse, openrouter) go
through `protectClaudeProjectSettings` (`queues/cli-exec/claude-project-settings.ts`), gated by
`CLAUDE_PROJECT_SETTINGS_PROTECTION`. Its flags are root options, so the 01b plugin commands get
them before the `plugin` subcommand. The Claude CLI rejects `plugin install --trust`
(`error: unknown option '--trust'`, checked on 2.1.358): only grok passes `trust` to
`_lsp-marketplace.ts`, so a Claude-family adapter must not set it. Masks, owned settings and measured
limits are in [Claude-family project settings](sandbox-masking.md#claude-family-project-settings-ecc-p0b-pr1).

## Gemini project settings protection

Managed repository-mounted Gemini spawns apply `GEMINI_PROJECT_SETTINGS_PROTECTION` at the
last sandbox spawn, including custom executables and every sequential sub-agent process.
The cwd's existing project settings become inert JSON; existing `.gemini/.env` files from cwd
through the mount root become empty. A root-owned, read-only system-settings merge sets
`advanced.ignoreLocalEnv=true` while preserving Haive's existing agent, update and skill policy.
RTK's generated hook is carried into user settings only when the repository and execution image
permit it. Auth keys stay intact. The global default-on switch has an audited admin
GET/PUT and shares Claude's Execution card. Off disables task project masks and dotenv
protection. The per-run MCP inventory still applies. A benchmark spawn whose frame carries
`projectSettingsPolicy: 'benchmark-managed'`
stays protected whatever the switch says.
Repository-free auth/version probes are unchanged. See
[Gemini masks and measured limits](sandbox-masking.md#gemini-project-settings-and-dotenv-ecc-p0b-pr2),
including why Gemini 0.73.0 requires `{}` rather than zero bytes for the project JSON mask.

## Incremental request transports

Claude Code message threads and Codex Responses WebSockets reduce request latency and upload
bandwidth. The CLI binary owns transport selection and fallback. A non-first-party
`ANTHROPIC_BASE_URL` override or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` disables Claude Code
threads; Codex config overrides can disable `responses_websockets` or select another
`wire_api`/transport. Claude's `CLAUDE_CODE_TETHER_LIVE` is a volatile internal override: if an
operator ever uses it, it belongs only in that provider's `envVars`, never in adapter defaults.
These transports change no token figure, so `token_usage`, spend and context badges need no change.

`packages/worker/test/adapter-transport.test.ts` pins Claude's default environment, explicit
provider env passthrough and the unchanged egress lists. It also checks Codex's public builders
for transport overrides in exec (argv and stdin), app-server and its exec fallback.

## Credential refresh and usage polling

The singleton usage-poll worker refreshes expiring Grok credentials before polling usage.
The five-minute sweep can yield past access-token expiry while live task copies hold the
credential. Only after a Grok subscription Test reports `auth_expired`, a due access
token with a refresh token may be renewed once by `refreshGrokCredentialsBeforeUse`.
It uses the poller's single writer, 30-minute skew, try-lock, live-copy hold and durable
fence; the lock is released before re-probing. Busy, held or failed renewal returns a
plain retry sentence without `authStatus`; only a recorded `invalid_grant` for this token keeps `auth_expired`.
The fence marks uncertainty; a fresh token, API-key rows and other providers keep their
normal probe verdict. If the stored credential fingerprint changed during a failed probe,
Test re-probes once without renewal. The worker takes no lock across CLI execution, including
post-login verification while the API owns the scope. Stored-login refusal still precedes image
preparation. Task-copy admission is unchanged. No new classification depends on Grok's
output wording.
Grok's token grant and the Claude, Codex, z.ai and Gemini usage requests each carry a
15-second `AbortSignal.timeout`, matching the existing Claude OAuth grant deadline. The
signal also covers response body consumption, so a stalled body cannot hold the worker
indefinitely. This is a per-request deadline, not a deadline for the entire sweep.

A timeout follows the existing transient-failure path: it does not suppress the credential,
write a replacement auth file, or prevent later polls. Grok refresh still yields while a
task holds an auth copy and rotates each shared user volume once. Only a parsed
`invalid_grant` from an HTTP 400/401 OAuth rejection marks that volume's exact refresh token
dead and asks its providers for a re-login; a changed token lifts the suppression. Plain
text mentioning that code, other OAuth codes, server failures and aborts remain retryable.
`GrokOauthError` retains the HTTP status and an allowlisted OAuth code, never the vendor's
raw body or description, which may echo credentials.

`ClaudeOauthError` (`@haive/shared/claude-oauth`) follows the same rule: its message is
`claude oauth <grant>: http <status>`, plus ` (<code>)` only for HTTP 400/401 when the JSON
`error` is a registered RFC 6749 code. A gateway 5xx carrying `invalid_grant` is transient. Any other `error` value, the description and a plain-text body are dropped. The
message reaches the Connect HTTP 400 and the usage poller's warn log, so callers key on `code`
(`isClaudeRefreshRejected` reads `invalid_grant`), never on wording. A 200 body that is not JSON
throws a fixed `claude oauth: invalid token response`, because the parser's SyntaxError quotes
the body.

The Claude usage connection asks for `org:create_api_key user:profile user:inference`
(`buildClaudeAuthorizeUrl`), while the usage endpoint enforces only `user:profile`.
`CONFIG_KEYS.CLAUDE_USAGE_PROFILE_SCOPE_ONLY` (default off, Admin > Cost) makes `usage-auth/start`
request `user:profile` alone. It changes a new authorization only: a refresh sends no scope, so an
earlier grant keeps its scopes until the usage connection is made again, and `usage-auth/complete`
still refuses a grant without `user:profile`. Whether the vendor's authorize page accepts that scope
alone has not been tried live (2026-12-24).

Grok task admission shares that scope lock. A possibly consumed refresh grant or missing login
throws the existing `CliLoginRequiredError` with `grok_login_required`, flips auth health to
`unknown` and reaches the inline login affordance. Completed interactive volume-login audits,
not general auth generations, let admission preserve and replace old copies. Busy locks and
unknown helper/probe results use paced admission retries, free of agent crash-loop budgets.
Unknown formats stay retryable, without a login hint. The shared step runner caps unknowns
at 20 per step attempt, then halts for Retry; busy waits remain uncapped. Received non-grant
4xx responses clear only a fence newly set by that attempt; prior uncertainty and network/5xx
outcomes retain it. A failed fence clear
is checked and retried on the next tick even before access-token expiry. See
[Sandbox](sandbox.md) for archive retention, lock ordering and the controlled hold measurements.

Claude usage authorization starts and completes only for a `claude-code` row on subscription
auth; the poller also excludes API-key rows even if they retain a legacy usage grant. Disconnect
and generic secret deletion can still remove that legacy grant. Manual usage-grant writes on
API-key rows are refused, as are OAuth start/complete, with `usage_auth_subscription_required`.
Completion rechecks auth mode as well as login scope after taking the advisory lock. List and
edit-page authorization controls require subscription auth; legacy grants can still be disconnected.
The edit form reports the persisted provider to its parent after every settings save, including
the save before Rebuild image, so usage authorization and Disconnect scope follow the saved auth
mode and isolation without reloading. A later secret-write or image-build failure does not undo
that settings save.
The usage API excludes frozen API-key Claude snapshots, and the task header also filters on
the provider's auth mode when its row is known, so neither header surface keeps prompting an
impossible reconnect for a known API-key row. If the provider list fails to load or omits a row,
the header keeps the API-filtered snapshot and renders its own provider name, like the task-list
strip; an unknown row is not evidence that usage is ineligible.
The task header's empty-meter fallback is also suppressed on API-key Claude rows.
An API-key Claude clone holds
its source auth scope lock through the secret copy, but never copies the usage grant, whether
shared or isolated. A subscription clone still seeds from its shared set; an isolated clone
starts without a grant. Disconnect's confirmation and action title name only the isolated row
when its authentication is isolated; the edit-page card uses the same scope-specific copy.

Any Claude usage refresh failure stops that set's poll for the tick. The attempt is recorded
before the vendor call, preserving the normal minimum 190-second cadence even on 429, 5xx,
network failures and repeated non-`invalid_grant` refusals. These failures retain the stored
grant without fetching usage with its stale access token. They warn once per failure streak
for the exact refresh token; successful refresh or token replacement clears the streak.
The warning retains sanitized OAuth status/code and omits arbitrary network error text.
They remain retryable rather than declaring a transient vendor refusal a dead credential.

The encryption key is loaded before the refresh request. After a successful response, the
poller encrypts synchronously, locks the login-set rows, and commits a compare-and-swap update
of every identical pre-refresh copy before starting the usage fetch. No advisory-lock checks
intervene or roll back this CAS: a lost lock connection cannot discard an otherwise committable
rotation, and the CAS cannot overwrite a newer grant. A failed usage fetch or snapshot write
cannot roll that commit back. This preserves the existing single-use refresh assumption;
no new vendor semantics were verified (item 6 remains outside scope).

The remote rotation and local commit cannot be atomic. Process loss before that commit,
a local transaction/commit failure after the vendor rotates, or a timeout/connection loss
that hides a vendor-committed response can still lose the new token. Under the single-use
assumption, the old refresh token is then spent and reconnect is required. Forced reconnect
is the worst outcome of this gap; the CAS prevents overwriting a newer connection. Closing
the gap would need vendor idempotency or a verified token grace period.

Allowance-watch arming and reset backfill take a reset from a snapshot only when it is `ok` and
no older than the existing 13-minute UI freshness bound (`USAGE_SNAPSHOT_STALE_AFTER_MS`). The
recovery percentage probe uses that same age bound, so a refresh outage cannot feed it hours-old
`ok` numbers. A reset captured earlier remains authoritative even if a later snapshot errors or
ages out. No existing snapshots or captured resets are rewritten.

A rate-limit watch judges the limit that refused, not the account (T955). The claude-family refusal
(`LLM blocked by rate limit (<type>, resets <ISO>)`, built and parsed in `failure-class.ts`, read
back from the failed step's invocation of the awaited provider) names that limit and when it lifts.
A snapshot carries only `five_hour`, `seven_day` and gemini's daily window, so a per-model weekly
limit, overage, a spend cap or a CLI that names nothing may be in no snapshot: a Claude Extra plan
reports the weekly window alone. `refusalResetAt` takes the refusal's own reset, else the named
window's, never another window's in its place; a snapshot reset from before the refusal is ignored.
The refusal moment is the failed invocation's end, not the arm, which the task's cleanup delays. An
overage refusal keeps its own name, `overage`, and lifts only at a reset it states itself.
A refusal that names no limit takes an exhausted window's reset only from a snapshot fetched no
later than 13 minutes after the refusal, since a window that fills later did so on other work. The
percentage path needs a snapshot fetched after the refusal that shows the named limit, with every
window under `RECOVERED_PCT`, so it never runs for a refusal that names none. When no reset is known
and such a snapshot cannot show the limit, or none has arrived 13 minutes after the refusal (no usage
connection, or a stale or failed read), the task stays armed and one `task.allowance_waiting` event
per arm says so.

Usage-window eligibility is one browser-safe shared predicate, `hasUsageWindow`
(`@haive/shared/usage-window`), used by poll target selection, outage probe expectations,
rate-limit watch arming and snapshot display. API-key Claude rows and Codex rows routed through
Haive's gateway have no window and use the existing five-minute server-error cool-off without waiting for a
snapshot the poller cannot produce. Subscription Claude still requires a post-failure `ok` probe.
Rate-limit recovery keeps its captured-reset/percentage verdict (above), including a reset captured
before an auth-mode change;
there is no rate-limit cool-off fallback. Provider enablement and credential presence remain
separate from this capability check.

## Prepared invocation execution

`queues/cli-exec/invocation-kernel.ts` owns `executePreparedInvocation({spec, runtime,
limits, signal, sinks, invocationId, fallbackPolicy})`. Its contracts live in
`invocation-contracts.ts`, separately from `_shared.ts` and its Queue export. The runtime
supplies the spawner, image/workdir, final-policy validator, environment materializer,
configuration read and existing input/steering lifecycle. The spawner owns mount, mask,
MCP and final image materialization; raw output, parsed prose/retry/steering frames,
status and usage go to supplied sinks. The kernel imports no worker boot or store singleton.
`invocation-format.ts` holds shared header and diagnostic formatting;
`invocation-completion.ts` calculates cost from supplied rates/auth mode and projects completion
fields, with production lookups retained in `invocation-cost.ts` and persistence in `handlers.ts`.

`executeCliSpec` retains its existing positional production interface and supplies these
production dependencies. Its legacy `deps` argument remains compatibility-only; callers
inject execution through the prepared API's runtime. Configuration is read lazily at the
same point as before, allowing an independent caller to supply frozen values without
changing production read order or outage behavior. Standalone `createSandboxSpawner`
callers keep their existing raw publisher; the kernel wrapper supplies that sink itself.
`createSandboxSpawner` declares `publishesRawOutput` from its `publishOutput` option.
The kernel refuses that publisher together with `sinks.raw` before validation or input setup;
callers supplying the kernel's raw sink must create their sandbox spawner with `publishOutput: false`.
Task/provider lookup, auth preparation, task advancement and completion bookkeeping stay
in the production wrapper and handler. The production factory itself accepts the kernel's final image/header context, so its publisher
and byte-capture capabilities reach the guard without a wrapper hiding them. A rejected steering
subscription tears down its duplicated subscriber before propagating the original error.

### Opt-in bounded supervision

`supervision: {installId, maxRawBytes?, cleanupTimeoutMs?, killGraceMs?}` opts the prepared kernel
into `ExecutionOutcome.evidence`; the production wrapper supplies none of these options. The
spawner must advertise `capturesRawBytes` and deliver `onOutputBytes` before UTF-8 decoding.
The tee copies stdout/stderr frames in receive order, separately from the display `streamLog`,
with a combined default **16 MiB** cap. An overflowing frame is not retained: `complete:false`,
observed/retained byte counts and the latched `overflow` cause make that explicit, and abort the
run. Unverified attached-client death also marks the tee incomplete; returned evidence is sealed
against late callbacks. This in-memory tee is not an artifact store. `limits.streamLog` independently injects the
existing display head/tail limits; omitted values retain production defaults.

Evidence records the first observed termination cause (`exit`, `deadline`, `cancel`, `overflow`),
its before/during/after-create phase, successful stdin-write/finish hooks and app-server turn-send and
acceptance hooks. These are local send/transport observations, not proof the provider consumed
nothing or finished billing. Timeout, cancel and output-limit hooks latch before client close; unverified client death does
not erase a known timeout. Error sentences never select these fields. Model observations retain
all distinct identities in first-observed order, including child turns, unacknowledged/other-turn reroutes and earlier served models;
requested, served and billed stream channels stay distinct. Gemini keys are `used`, Antigravity's
retained diagnostic labels are `label`, and absent identity remains absent. Neither a billed key
nor an unmeasured selected human label proves a served-model binding. Antigravity labels
resolve only through the provider-scoped VOLATILE `SERVED_MODEL_LABEL_IDS` table
([Model pricing](model-pricing.md)); every raw label stays in evidence. Production
also stores the distinct labels, in the order first seen, on optional `model_identity.rawLabels` in the
existing jsonb, alongside the resolved `served` value. The sandbox reads only a held regular-file descriptor opened without following links and without blocking, scanning at most 256 MiB in 16 KiB chunks (an oversized log warns, leaves identity unknown and retains diagnostics from the file end), keeping one line for each of up to 128 distinct labels in `capturedModelLog` for the resolver while `capturedLog` keeps its unchanged 32,768-character diagnostic tail. Each line is examined on its first 4,096 characters only (a label cut there does not match), and a repeated label counts once although agy's timestamped lines differ; more than 128 distinct labels warns and leaves identity unknown rather than trusting partial evidence. A log with no labels,
or a run that captured no log, has `rawLabels: []`; older rows and other providers omit the key. Readers keep using
`served` and `match`, so no migration or historical rewrite is needed. Production
inspects every label in that whole-log evidence: an unresolved label takes precedence over mapped ones, and
otherwise a differing resolved id takes precedence over the requested id. Unmapped
labels keep the classifier's `differs` verdict when the request differs; only an
unproven `exact` verdict becomes `unknown`. A run with no matching label emits one
pino warning with its invocation id: the VOLATILE pattern may have stopped matching.
It keeps today's requested-model pricing fallback and `unknown` verdict.

`runtime.input` owns stdin/result/stop/awaited teardown independently of optional
`runtime.steering`. Its old `open`/soft-timeout members remain B1 compatibility only; production now
uses the separate steering seam. An app-server without external steering closes stdin on turn
completion. `limits.deadline = {atMs, now}` supplies one absolute monotonic deadline covering
preparation, handshake and execution. Otherwise supervision derives one from the supplied timeout
(or the Docker runner's existing two-minute default). Every phase/transport reuses that deadline;
the earlier of a supplied timeout and enclosing deadline wins, and a fallback can never
increase its remainder. `fallbackPolicy:'forbid'` launches no fallback and
never reaches the production 60-second floor. Production without these options retains its floor.
Preparation dependencies must honor cancellation and register any acquired resources before use;
late completion of a cancelled validation cannot resume the kernel or send a prompt. Under
supervision the built-in sandbox spawner binds its slow pre-create steps (toolchain recheck,
plan-snapshot owner reads, Claude and Gemini project-settings protection) to the run's signal and
deadline (`prepare-bound.ts`): a stop or deadline before one settles returns a stopped result
(`exitCode: null`, nothing created) and the abandoned step's later outcome is discarded. Repository
mirror resolution is a local fs-safe read and stays unbounded; the prepared-spec callback is
already waited on by the supervisor. Unsupervised callers run the steps exactly as before.

The shared Docker runner's opt-in branch creates once, records the full ID, and awaits owned
cleanup. See [Sandbox](sandbox.md#owned-invocation-cleanup). Optional `runtime.cleanup` and stdin
teardown each get their own bounded, awaited cleanup allowance and cancellation signal. Cleanup
checks/failures are separate from the model outcome; a later successful check cannot erase an
earlier failure. These allowances can outlast execution's deadline but cannot admit more model
input. This adds no observation runtime, quota, auth broker, controller or benchmark CLI (the
S3 D1 observation resources are in [Benchmarks](benchmarks.md#s3-d1-observation-runtime-resources)).
The production sandbox's asynchronous wrapper/capture/gateway cleanup remains unchanged.

## Opt-in transport policy

`InvokeOpts.transportPolicy` (`{model, effort, nativeWebDenied, toolsOff, mcp}`) asks ONE invocation
for an exact model, an effort, the CLI's own native web tools denied, built-in tools off and an
`inherit` or `none` MCP inventory. Nothing passes it in production: an invocation without it is
built and delivered exactly as before, the parity snapshots of the prepared kernel pin that, and
`provider.model` stays inert for claude-code and agy (gemini passes a row's model as `--model`; a policy model wins). `cli-adapters/transport-policy.ts` holds
the types, the mechanism registry and the resolver; `queues/cli-exec/transport-policy-verify.ts`
holds the final-delivery verifier.

**Refuse, never approximate.** `TRANSPORT_MECHANISMS[transport][capability]` names, per delivery shape
(`claude-code`, `ollama-claude`, `codex-exec`, `codex-app-server`, `antigravity`, `gemini`), the
mechanism, the build its evidence was read from and an evidence class. Only `recorder`,
`production-measured`, `shipped-schema`, `shipped-source` and `shipped-help` count as verified.
`parse-only` and `none` are refused with a typed `TransportPolicyRefusal` (`unverifiable-mechanism`,
`invalid-policy`, `unsupported-transport`, `raw-override`, `not-delivered`, `executable-override`,
`mcp-not-empty`) BEFORE any spawn. A flag that parses and does nothing is the case this exists for:
codex accepts any `-c key=value` and silently ignores an unknown key, so `-c web_search="disabled"`
is used only because `codex app-server --strict-config --print-startup-config -c ...` recognizes the
key and rejects an unknown value. The refusal is deliberately not a `ProviderBuildError`: the
dispatcher skips a failing implicit candidate for the next provider, and a pinned transport must
never be swapped for another. An adapter that never learned policies (zai, muse, openrouter, amp,
grok) returns an unstamped spec, which `assertPolicyStamped` refuses; sub-agent dispatch refuses a
policy outright.

Per transport, what each element is delivered as (everything else is refused):

- claude-code, ollama-claude: `--model`; env `CLAUDE_CODE_EFFORT_LEVEL`; `--disallowedTools` with
  `WebSearch` and `WebFetch`; `--tools ''`; `--strict-mcp-config` with every `--mcp-config` empty.
  ollama-claude refuses a pinned effort when its endpoint is the thinking-disable sidecar
  (`provider.disableThinking` on a cloud model, or an explicit `ANTHROPIC_BASE_URL` naming it): the
  sidecar injects `thinking:{type:"disabled"}` behind the pinned level.
- codex-exec uses `--model`, `--effort <level>` and `-c web_search="disabled"`. Haive has no minimum
  codex pin. Versions below 0.180.0 and unknown versions keep `-c model_reasoning_effort` for
  compatibility. The gateway Test uses the version the binary reports. Tools-off and an empty MCP
  inventory are refused.
- codex-app-server: model and effort in JSON-RPC `thread/start` and `turn/start`, and
  `-c web_search="disabled"` on its argv. Tools-off and an empty MCP inventory are refused.
- antigravity: `--model`. Effort is refused (`--effort` exists, its per-model behaviour is not
  shipped), as are web, tools-off and MCP.
- gemini: `--model`. Everything else is refused.

Both codex transports request one model and one effort, resolved once by `resolveTurnSettings`
(`cli-adapters/codex.ts`): the policy's, else the row's `model` column, else the last `--model`, `-m`
or `--model=` in the row's stored CLI arguments. Effort falls back to the last stored
`-c model_reasoning_effort` or `--effort` with a value. The adapter drops missing values and
unterminated quoted config values without consuming the next flag. It removes the resolved
assignments and refuses any that conflict with a policy pin. `codex app-server` takes both only from JSON-RPC: a global
`--model` before the subcommand is not applied. MEASURED 2026-12-26 on codex 0.180.0 (T982): a row
pinned only by `--model gpt-5.6-sol` ran `gpt-6.3-astra` in every steerable run, and
`model_identity.requested` recorded that model.

Policy denials are UNIONED with the step, mining and vision denials, never substituted, and no
policy removes file, shell or RAG capability. Tools off forces an empty MCP inventory.

The policy is checked for shape before anything else, because a controller will build it from JSON:
exactly the five keys, `model` and `effort` string or null, real booleans, `mcp` exactly `none` or
`inherit`. `mcp: 'None'` would otherwise read as `inherit` and enforce nothing; the refusal is
`invalid-policy` and names the field, never the value. The effort recorded for an invocation under a
policy that pins one is that effort (`effortDecision`, source `step`), so `cli_invocations.effort`
matches what was delivered rather than the adapter's default. `resolveDispatch` tries a policy
against ONE provider, the one the caller named or, with none named, the first candidate: a skip or a
build error there ends the dispatch, it never passes the policy on to another provider.

**Verified against the FINAL delivery.** A builder stamps `CliCommandSpec.transportPolicy` with what
the delivery must carry. `verifyDeliveredPolicy` reads what is actually delivered, in two places:
the kernel after args, MCP args, secrets and environment are merged (and, for the app-server, the
turn's model and effort before its session exists), and `createSandboxSpawner` after the claude and
gemini settings protection, with the delivered files, the command and any wrapper. It compares
whole argv groups, so a prompt swallowed by a variadic flag is a mismatch. Flags are an ALLOWLIST: a
stamped argv carries the groups the stamp expects and otherwise only the flags Haive's own builders
emit (`allowedFlags` per CLI), so any other flag, and any other SPELLING of one (`-cweb_search=...`,
`-m=x`, agy `-model`, gemini `--approvalMode`, claude `--plugin-url`, `--chrome`, `--bare`), is
refused whatever it does, provider `cliArgs` included; the refusal names the flag stem, never an
attached value. Naming the unsafe spellings cannot be complete, which is why they are not the test.
It also refuses every other source of the same value: a second `--model`, `--fallback-model` or
`--allowedTools`, any codex `-c` key outside Haive's own short list (`features.multi_agent_v2`,
`skills.bundled.enabled`, `project_doc_max_bytes`, the auto-compact key), `--enable`, `--disable`, `--profile`, `--oss`,
`--local-provider`, `--sandbox` and `--search`; model, effort, endpoint, config-home, MCP or tool-set
env names (`ANTHROPIC_MODEL` and every other `ANTHROPIC_` or `CLAUDE_CODE_` name containing `MODEL`,
`ANTHROPIC_BASE_URL`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_EXTRA_BODY`, `OPENAI_BASE_URL`, `CODEX_HOME`,
`GEMINI_MODEL`, the gemini Vertex and Code Assist endpoint names), and every other `CLAUDE_CODE_`
name except the few Haive sets itself; `PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `NODE_OPTIONS`,
`NODE_PATH` and `BUN_OPTIONS` unless the stamp declares them; a settings file Haive delivers that
selects a model, an effort or MCP servers, or sets any of those env names; a wrapper; and any command
other than the adapter's bare default name (a path is refused, even one ending in `claude`). A stamp
that asks for an element the registry has no verified mechanism for is refused too, so a hand-built
stamp cannot read `verified`. Secrets and `provider.envVars`
reach the final env after the builder, which is why the check is on the merged spec and not on
builder output. `ExecutionOutcome.transportPolicy` carries the record `{version, transport, model,
effort, nativeWebDenials, toolsOff, mcpInventory, enforcement}`; the kernel's record is
`unverifiable` while a required-empty MCP config file is not yet visible, and the spawner's wins. A
refusal throws before any spawn. Opt-in supervision turns every throw into an outcome, so there it
arrives as `exitCode: null` with `transportPolicyRefusal: {code, capability}` and the observed record
in `transportPolicy`: a caller keys on that field, never on `errorMessage`.

**What `verified` does not say.** It means: the element was delivered through a mechanism whose
spelling and value domain come from the inspected CLI build, and no other delivered source
contradicts it. Not examined: files inside the auth-volume home, the user and project settings layers
the CLI also reads, env names the CLI reads outside the policed ones (the lists are name-level evidence
of the inspected builds; only the `CLAUDE_CODE_` namespace is closed), and what the endpoint did with
the request. Known unproven precedence: claude
`--model` against settings `model` and `CLAUDE_CODE_EFFORT_LEVEL` against settings `effortLevel`
(bytecode, readable only by a request recorder); a level a claude model does not offer is silently
lowered, so a delivered effort is not an applied effort; `--model` fixes the main model, not helper
or sub-agent models; a codex project `.codex/config.toml` layer against `-c`; claude settings
`fallbackModel`, `deniedModels` and the legacy model-id remap; environment baked into the sandbox
image and a `claude` shim earlier on the image PATH (the delivered env and command are checked, not
the image); and the verifier trusts the stamp's `expected`, which only `resolveTransportPolicy`
produces. A prompt may still advertise `rag_search` under `mcp: 'none'`: the delivery is refused.
Only a pinned-image request recorder attests what was applied. The registry names the inspected builds (claude 2.1.347,
codex-cli 0.167.2 for legacy config and 0.180.0 for `--effort`, gemini 0.29.5, agy 1.5.32).
CLI versions are pinnable per install, so every claim is
VOLATILE and the mechanisms must be re-read after a bump. `S3C_POLICY_IMAGE=<present image> pnpm
--filter @haive/worker test test/transport-policy-image.test.ts` re-reads each CLI's `--help` in an
already-present image that carries the CLIs (the base `haive-cli-sandbox` does not) and runs the
codex strict-config oracle (`web_search` accepted, a bad value and an unknown key rejected). Skipped
by default; it pulls, builds and mounts nothing. A spelling check, not a request recorder.

**codex app-server.** Model and effort travel in `thread/start` and `turn/start`; this build never
sends `thread/start.config` (a free object that could re-enable web) or any `config/*` request.
A stamped invocation never falls back from the app-server to `codex exec` automatically (the kernel
treats a stamp as `fallbackPolicy: 'forbid'`). The exec form that `codexExecFallbackSpec` builds
carries its own `codex-exec` stamp, so the denial of that builder is tested separately.

## Native Muse Code contract

The no-credential Linux x64 contract for **Muse Code 1.5.5 (1.5.5-R11585.1)** lives in
`packages/worker/test/fixtures/muse-code/1.5.5-R11585.1/`. `source.json` records capture date,
URLs, download manifest, provenance and individual fixture checksums; subprocess records retain
argv, exit status, stdout and stderr. The native `muse-code` identity is distinct from the existing Claude-based `muse` adapter.

Measured SHA256 values (three different artifacts):

- Installer: `5196d820127a241211c96cf38f0b2e30cff8506a82e9da9508cd5f826632a0ca`.
- Launcher: `ffb95b823e2a71f49ce98f9ddcb7cd7c731b77615aae9f5f253819c69453079f`.
- Native payload: `cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af`.

`bash packages/worker/scripts/probe-muse-code.sh /absolute/output/directory` is an explicit,
manual probe, never a CI/test dependency. It uses a locally available public
`node:24-bookworm-slim`, an empty HOME, no host mounts or forwarded credentials, and removes
its exact named container on success, failure and handled signals. Installer and help bytes
must match the frozen hashes. Help runs online; the HOME inventories include its writes.
The probe disconnects Docker networking and checks the route table before offline operations.
Every prompt is explicitly addressed to the local echo provider. The native payload hash is
verified again after the offline checks. To format a capture deterministically, run
`node packages/worker/scripts/format-muse-code-fixtures.mjs /absolute/output/directory /absolute/path/to/prettier`;
it uses the installed Prettier, then regenerates manifest hashes and formats `source.json`.

Offline, `exec --provider echo` succeeds without login, including with `--contributor-mode off`.
That proves acceptance, not training-policy enforcement. `schema generate-json-schema` exports
the embedded **MSP** schema; `skills list` succeeds and disabling a nonexistent user skill fails.
Disabling a built-in skill shown as `on` (`browser-app-delivery` in 1.5.5) turns it `off` in a
fresh listing. The probe requires a built-in skill shown as `on` before disabling it and `off`
in a fresh listing before accepting a capture. The fixture retains export filenames and hashes, rather than treating
that schema as the exec JSONL format. Invalid Contributor and effort values are rejected by
the parser. Help advertises `none|minimal|low|medium|high|xhigh|max|ultra`, but echo rejects
every explicit effort as unsupported. `--echo-delay-ms` is advertised only in root help;
exec rejects it, and putting it before `exec` enters the root/TUI parser instead.

Authentication, credential locations and refresh, real-model effort support, training-policy
enforcement, model identity, usage responses, exec JSONL schemas and steering remain unmeasured.
No sign-in or model call is part of this contract. The refusal controls use synthetic in-memory
inputs; the versioned subprocess fixtures contain measured output.

## Native Muse Code availability and defaults

`muse-code` is a compatibility floor: its enum, schema, public DTO and catalog metadata are
registered with a native execution adapter; MCP, plugins, LSP and agent definitions
remain unsupported. The legacy `muse` catalog and adapter retain their behavior and effort scale.
Native Muse Code has its own shipped-help effort vocabulary, ordered
`none|minimal|low|medium|high|xhigh|max|ultra`, with `high` as Haive's explicit default.
The `.agents/skills` catalog path is documentation-derived and awaits loader acceptance.

`CONFIG_KEYS.MUSE_CODE_ENABLED` defaults to false and
`CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS` defaults to the JSON string `[]`.
`canUseMuseCode(ownerId, read)` validates both fresh configuration reads and allows a valid
owner when general availability is true or the canonical UUID occurs in the acceptance list.
Missing or malformed configuration denies access; a settings read error propagates for retry. Admin Execution settings expose
both authenticated, audited GET/PUT pairs (`/admin/config/muse-code` and
`/admin/config/muse-code-acceptance-user-ids`); writes validate, lowercase, deduplicate and sort UUIDs.
Keep both gates closed until offline acceptance and login questions pass; only an explicit admin
write adds owner-approved acceptance users. General availability waits for owner-approved live acceptance.

The catalog always returns metadata, including actor-specific `createAvailable`; only the create
cards are filtered. A gated direct create URL refuses, while existing-row detail/edit retains
metadata. The API gates create, clone-to-new, explicit image rebuilds, image-changing edits and provider selection against the authenticated
owner before writes or enqueueing. Dispatch rechecks persisted task/provider ownership before
snapshot preparation, and queue pickup rechecks the persisted invocation's provider before runtime
preparation. An unavailable implicit candidate is excluded; an explicit choice refuses.
Existing providers take their normal dispatch path. An allowed explicit pick with no registered
adapter returns a skip plan before snapshot preparation (after honoring the composed-LSP
lock's saved-pick skip); an implicit candidate without an
adapter is excluded. Onboarding step 07 reads rules-file metadata from the catalog, so a
native-only account still gets AGENTS.md without an execution adapter. Repair options, implicit
plan defaults and saved questioner/default preselection use the same fresh owner gate. A stale
repair submission rechecks the gate before saving its choice. Queue admission records a gate
refusal (`MuseCodeUnavailableError`) as a terminal CLI failure and resumes the step without
retrying. Entry conditions (d) and (e) are closed: both gate settings are read outside the
validation catch, so provider, task and settings read errors propagate for queue retry (at dispatch only
when the Muse Code row could run: no pick, or it is the pick; beside another CLI's pick it is skipped). In the api an
admission (creating or cloning a row, a step pick) answers such a read error with 503; a read that only lists or shows
CLIs (catalog, defaults, task detail, plan and type pickers, usage) denies instead (`museCodeGateOpen`,
`api/src/lib/muse-code-gate.ts`), so a page never fails because the gate could not be read; a refused
started redelivery records the refusal only when no other pickup in this worker holds it, guarded
by the start timestamp and unended/unsuperseded state. A concurrent pickup's run stays untouched. Test and login-create jobs also check the persisted provider owner against the fresh gate
before secrets, image preparation or containers. Their gate refusal is typed; login and auth
probe commands remain unsupported pending U4. Dead-task
cancellation wins before that check. Remembered task and recap
choices return a null provider ID when gated. Fix-round options and submissions use the same gate,
even when an adapter is registered. Persona attribution names no fallback for an explicit gated pick and excludes gated implicit candidates. Malformed stored acceptance lists read as an empty, repairable list in
the admin editor; writes still validate the UUID array.

`defaultCliArgs: ['--contributor-mode', 'off']` is new-row metadata, persisted in
`cli_providers.cli_args` only when API create omits `cliArgs`. The create form seeds the same
editable array. An explicit `[]` stays empty; clone and edit preserve the stored value. The
adapter must consume persisted arguments without adding Contributor flags, environment or settings overrides.

Migration `0272_cli_provider_muse_code.sql` adds the enum value idempotently without rewriting rows.
Rollback disables general availability, clears the acceptance list, stops new creation and drains runs.
Retain rows, the enum value and the applied migration. Once native rows exist, the oldest deployable
code is this name/catalog floor; deeper rollback needs separately approved existing-row handling.

## Native Muse Code sandbox payload

`CLI_INSTALL_METADATA['muse-code']` uses the `MUSE_CODE_ARTIFACT` constant in
`packages/shared/src/cli-providers/install-metadata.ts`. Its URL, SHA256, byte size and full
build version come from U1's frozen `download-manifest.json` under
`packages/worker/test/fixtures/muse-code/1.5.5-R11585.1/` (`x86_linux`, channel `muse-stable`).
Only Linux x86_64 is accepted; other platforms fail before downloading. The image build
verifies SHA256, size and the full build from plain `--version`, then exposes the native
`/opt/muse-code/muse` through `/usr/local/bin/muse`. It installs no launcher or updater.
The payload remains outside the runtime home and auth mounts. Codegen also sets
`MUSE_NO_AUTO_UPDATE=1` and creates `/home/node/.config/muse` owned by `node`.

Measured directly on the pinned payload in the sandbox core image: `--version --json`,
`--version`, `--help` and `exec --help` all exit zero as uid 1000 with a fresh HOME and
Docker networking disabled. No launcher, credentials or model calls are needed.
JSON version output contains only the release version (`1.5.5`); plain version output
contains the full build (`1.5.5-R11585.1`), which is the build-time assertion.
This measurement covers these commands only, not authenticated execution.

To bump, capture a new U1 contract and repeat standalone offline acceptance, then update all
fields of `MUSE_CODE_ARTIFACT` together against that fixture. Do not fetch a channel or
manifest at runtime. `versionSource: none` keeps registry refresh disabled and
`versionPinnable: false` keeps user-selectable version pinning disabled. The existing
rendered-Dockerfile hash includes every artifact field, so a changed pin selects a new
image without changing cache rules. Legacy `muse` still shares Claude's rendered image.
While the gates are off, nothing builds this image for a retained row: create, clone, an edit
that changes image inputs and a rebuild are refused before any write or queued build, and a task
or repository shell on such a row is refused before its image is resolved. A Muse Code shell
mounts no stored login, like Codex, Grok and Amp shells, until logout and rotation behaviour is
measured (plan U4).

Rollback closes the native provider gates and restores the prior install selection;
retain images referenced by active runs.

### Native Muse exec JSONL (U3b; adapter pending U5)

`muse-code-stream.ts` reads `payload_type` and `payload` from the measured
1.5.5-R11585.1 exec envelopes. The versioned `fixtures/muse-code/.../jsonl/`
README records exact commands. **MEASURED (echo):** `run.lifecycle.started`,
`run.output.delta`, `run.usage`, `run.terminal.completed`, `task.stream.linked`,
`task.lifecycle.*`, `runtime.command.accepted`, `session.run.linked` and `turn.input.user`. Only terminal text becomes the final answer; deltas feed
live prose. Task events and unknown payload types are ignored with bounded counts.
Event ids deduplicate deliveries. Child task records share the parent's command id
in all three captures, so the command-id filter is not shown to exclude child runs.
Absent terminals fail as incomplete in both the kernel and sequential runner. Byte chunks
use a UTF-8 decoder; live usage polling leaves partial JSON lines intact.

Usage snapshots replace earlier counters. Native model entries retain missing
counters as null and measured echo zeroes as zero. Cache/reasoning inclusion is
**unknown**: with zero cache and known input, normalized input is retained; output
is null (unpriced) unless output is known and reasoning is explicitly zero. With
nonzero or missing cache, or missing input, normalized usage is null. Native fields
remain available from the collector and retained raw stream. Per-request
usage, context size and served model remain unknown. Model labels in `run.usage`
are retained as billed evidence, never served identity; requested comes from argv.
The existing provider-independent invocation insertion stamps `haive_build`.

**UNOBSERVED:** tool/MCP records, served-model reply records and failure/cancel
terminal events. Open measurements: child terminal/usage records under the parent's
command id, and whether `children_included: false` omits child calls from totals. The local-stub probe used `--provider local` and a loopback
`--base-url` inside a network-none container; the CLI refused before HTTP because
its local-model experiment was disabled. With that experiment switched on
(`MUSE_EXPERIMENTAL_LOCAL_MODELS=1`, measured 2027-01-01 in the same container setup) it
exits 1 with "not available on this platform or CPU": the local provider is an on-device
model runtime, not a client for a loopback stub, so this route does not exist on Linux
x86_64. The Meta provider with a loopback `--base-url` first asks for a model catalog
(`GET /muse-code/models`); answering it would mean imitating Meta's private API, which is
not attempted. Tool records wait for the approved signed-in measurement. Cancellation was not staged: exec rejects
the delay flag, and root placement selected the TUI parser. Thus no local-stub or
schema-derived fixtures are claimed. Failure/cancel tests are explicitly synthetic
mutations of measured envelopes. The MSP export describes a different protocol;
schema-only fields stay unknown. Native Muse tool/read coverage is `none`, including
backfill; U3b registers no adapter and leaves provider activation to later units.

## Native Muse Code execution adapter (U5)

`MuseCodeAdapter` runs the native `muse` binary and selects `muse-code-jsonl` for both
executor and sequential collection. It agrees with the catalog: subscription by default,
`META_API_KEY` for key rows (required at execution after stored secrets merge, before spawn), `muse-spark-1.2`, and the eight-level
effort scale with `high` as default. An explicit effort wins over the row; invalid levels
refuse. Keys stay in the environment, never command arguments or build-error messages.

Argv starts with `exec`, then normalized persisted row arguments, then base flags and prompt
delivery. MEASURED on 1.5.5 with the local echo provider (2027-01-01): a repeated valued flag
(`--reasoning-effort`, `--approval-mode`, `--contributor-mode`) exits 2, whereas repeated
`--disable-reminders` is accepted. The Muse merge emits each nonrepeatable valued option once:
base values win over conflicting stored values (including `--effort` and equals forms), and
stored-only options keep their last occurrence. Repeatable config/image options stay repeatable;
base boolean duplicates are removed. Inline prompts follow `--` so a leading dash stays prose; native requested-model capture also
stops before that prompt. File delivery uses `--prompt-file` without the separator. Contributor mode comes only from the editable row arguments; omitted
and explicitly empty arrays add nothing. Large prompts use `deliverPrompt` and `--prompt-file`
with a UTF-8 byte threshold. Model and effort use `--model` and `--reasoning-effort`.

Captured exec help supports the noninteractive controls `--approval-mode never`,
`--approval-judge off`, `--disable-request-user-input` and `--disable-reminders`; U5 selects
those. It does not enable `--disable-sandbox` (nested sandbox behavior is unmeasured), `--yolo`
or `--trust-workspace`. Workspace trust awaits U7 startup-source protection. Native children,
plugins, MCP, LSP, all-tools-off and steering capabilities remain false. Muse Code refuses
summaries (fresh and recovered recaps), classified mining, transport policies and nonempty tool
denials. Only recap and classified-mining callers set `InvokeOpts.requireToolsOff`; every other
adapter ignores that field. A plain `disableTools: true` remains best effort: onboarding
01-env-detect, gate 3, pr-wait and type draft run with Muse Code's tools on (owner decision 225,
until U7). `supportsDisableTools: false` keeps dispatch from claiming those tools are off.
No login command or auth mount change is added: U4 owns those. U6 adds destination controls and the recorded auth host below.
Both administrative gates retain their off defaults; registration does not grant access.

Sequential emulation is test-only today and reuses the native collector and budget accounting.
No production subagent dispatch input is introduced. Composed-LSP adoption still admits only
`claude-code`, so Muse cannot adopt it regardless of registration.

Failure interpretation bypasses text heuristics for native Muse. Exit 2 identifies invalid
invocation; incomplete/missing terminal and synthetic failed terminal diagnoses come from the
U3b collector. Exit zero does not establish that repository tests passed. Kill exits keep partial
usage and use existing cancellation/timeout handling. Captured records do not establish auth,
allowance/rate-limit, transient server or content-refusal classes; these stay unclassified,
including diagnostics that happen to contain those words. Failed/cancelled terminal envelopes
remain synthetic controls, not measured provider error-code evidence.

## Native Muse Code destinations (U6)

`META_API_KEY` uses the existing envelope-encrypted provider-secret store. The worker resolver,
plain environment builder and adapter merge keep it only for the selected `muse-code` API-key
row. Subscription rows discard it, including stale stored/plain values and invocation extra env;
a queued spec is filtered again against the current row's auth mode. Native rows discard other
providers' key variables. Legacy `muse` retains its Anthropic environment and endpoint routing.
Private values travel by name in Docker argv and by value in its client environment, through
`resolvePrivateEnvNames` in `sandbox/docker-runner.ts` and `invocation-kernel.ts`; the client
refuses names it reads for itself. No login, private-home or transport-policy capability is enabled.

U1's `help.json:5` and `exec.json:5` confirm `--base-url`; `-c`/`--config` is a generic settings
carrier. They do not establish native endpoint environment variables, endpoint settings keys,
precedence or a default model API URL. `META`/`MUSE` endpoint-shaped names are recognized
by `isEndpointEnvName` on native Muse Code rows as destination selectors and cannot be encrypted as secrets. This is a
protective classification, not a claim that the CLI reads those names. No native vendor entry is registered without confirmed endpoint variables/default URL;
with no endpoint selected, its destination is the symbolic `default`.

Native `--base-url`, `-c`/`--config`, `--provider` and `--preset` overrides and endpoint-shaped env
are refused rather than resolving unmeasured precedence. Duplicate/equals forms refuse too.
The PATCH guard runs on the final settings under the existing provider row lock whenever a save
changes env, arguments, network policy or egress domains or types a key, so disable and rename always
pass; create and clone refuse the same overrides before any write, and a new muse-code row defaults to
network mode `none` (its adapter hosts stay reachable). The secret POST
also checks the locked arguments/env before any audit or key write. Execution checks stored
settings again before decrypting secrets and the adapter checks invocation extra env. Errors name
no values. File logins join `keepsVolumeLogin`, using the existing volume destination labels and
auth-generation fencing; no new login writer is introduced.

The web mirror and adapter allow exactly `auth.meta.com`: the launcher's recorded `auth_url`
(`docs/plans/muse-code-cli.md:146`, launcher line 7), for vendor login. `dev.meta.ai` (installer/docs)
and `api.meta.ai` (installer/channel metadata, plan line 34) are build evidence, not automatic
runtime permissions. `download-manifest.json:2` now records the artifact host
`lookaside.facebook.com`; the older plan's "unrecorded" statement is superseded by this fixture.
It remains build-only. Native full-network policies, IP exceptions and unrecorded domain extras are refused; task egress overrides are checked too. No wildcard or open-network fallback is added. Domain tests pin the exact
runtime list and check the web mirror against every adapter.

Activation blockers: the model API default and full runtime model/auth/CDN host inventory,
native endpoint settings/environment precedence, credential layout/refresh and `MUSE_AUTH_PATH`
support are unconfirmed. U4/U7/U10 must resolve them with approved evidence before activation;
unknown login egress must fail closed. There is no native direct HTTP probe or usage poll added
here; any future one must use the existing provider egress guard and reject redirects. Both admin
gates retain `false` / `[]`, and row creation stays refused. This unit performs zero live calls.
