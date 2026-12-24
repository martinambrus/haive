# Per-provider auto-compact window

> Status: steps 1-4, 6 and 7 built 2026-12-13 (migration 0258; topic: `docs/architecture/cli-adapters.md`, "Auto-compact window per provider"); step 5 done 2026-12-14 (findings recorded, no new lever implemented). Planned 2026-12-06 against `main` at `31efb9fb5`.
>
> Owner decisions (2026-12-06): build it now, without first measuring how often runs compact;
> Haive passes a window ONLY when the user set one on the provider, never a default of its own.

## Context

Claude Code now compacts a session's context at a fallback window of **400,000 tokens**, also on
models whose own window is 1M. A user who wants a 1M model to use its whole window (or wants a
smaller window on purpose) has no Haive setting for it. Each CLI that compacts has its own knob,
spelled differently, and Haive sets none of them.

### What Haive does today

- Nothing sets a compaction window. No adapter, schema column, form field or env default touches it.
- Compaction is **recorded, never acted on**: `stream.ts:298` parses the claude family's
  `system/compact_boundary` event into `cli_invocations.compaction` (`exec-core.ts:1045`). The
  comment there records that, when it shipped, 0 of 2,884 stream logs on the dev install carried
  the event. Haive runs each step as a fresh one-shot session, so few runs get near 400k.
- A workaround already exists through the generic provider fields, unvalidated and invisible:
  - claude-binary providers (claude-code, zai, ollama, openrouter, muse): `envVars`
    `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<tokens>`. `mergedEnv` spreads `envVars` last, so it reaches the run.
  - codex: `cliArgs` `-c model_auto_compact_token_limit=<tokens>`. `mergedArgs` adds it to
    both `codex exec` and `codex app-server` (`app-server --help` lists `-c`).
- The finished step's "context left %" (`step-context-usage.ts`) divides by the window the CLI
  reports (`modelUsage.contextWindow`, 1,000,000 for opus-5 / sonnet-5), not by the compaction
  window. A run that compacts at 400k still shows about 60% left. That is wrong today, with or
  without this feature.

### Claude Code's knob, as read from the shipped binary (2.1.337, host install)

Order checked (`function Ag`), highest first:

1. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env. Source `env`. When set, `/autocompact` refuses to
   change the window ("takes precedence. Unset it to change this setting.").
2. `autoCompactWindow` in settings (`/autocompact` writes it): a number or
   `{ default, byModel: { <settingsKey>: n | "auto" } }`.
3. A model default: a server-sent `servedDefaultAutoCompactWindow`, a small built-in table
   (`claude-sonnet-5`: 1M, 500k on some remote surfaces), experiments, else the constant
   `SUs = 400000` for the `cli` / `sdk-cli` / desktop / IDE / SDK entrypoints.

Each path ends in `Math.min(modelWindow, configured)`, where `modelWindow` is the window the binary
ASSUMES. For an Anthropic model that is its real window, so a value can raise the window above 400k
up to it and never past it. For a model the binary does not recognise it is not the real window
(measured 2026-12-13: 1,000,000 on 2.1.332, 200,000 on 2.1.220-2.1.234), so a value above the real
window is not capped there and the provider may reject a long run before the CLI compacts.

How the env var is parsed (`gTi` with `bareThousands: false`): `500000`, `500k` and `1m` are read
as written. A bare `500` is 500 tokens, below the 100,000 minimum (`_I = 1e5`), so it is clamped
UP to 100k with a warning. `/autocompact` is the one place where a bare 100-1000 means thousands.
**Haive writes a plain integer token count and nothing else.**

Related knobs, out of scope here: `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (a percentage of the threshold)
and `DISABLE_AUTO_COMPACT`.

### Why an env var and not a settings file

- It is checked first, so a repository's committed `.claude/settings.json` (which agents in the
  sandbox can write) cannot override it.
- The user-level `~/.claude/settings.json` is in the per-user auth volume that all of the user's
  runs share. Writing it per run is the "last writer before container start wins" race that
  `docs/plans/mcp-per-invocation-config.md` documents for codex/gemini MCP config. An env var
  belongs to one run.
- Fallback if the env var is ever removed: `--settings '{"autoCompactWindow":N}'` is also per run.
  Write a test that fails when the env var's name disappears from a newer binary
  (see Step 6).

## Decisions

1. **One nullable integer per provider row**: `cli_providers.auto_compact_window`. NULL means pass
   nothing, so the CLI keeps its own default. No Haive default, no per-step override, no per-model
   map (a claude-code provider row has no model; the CLI picks the model).
2. **Each adapter declares how it applies the value.** A new adapter field,
   `autoCompactWindow: { kind: 'env'; name: string } | { kind: 'config-arg'; key: string } | null`,
   default `null`. The form shows the field only for a provider whose adapter declares it, the same
   way `effortScale` decides whether the effort picker shows.
3. **Validation is the CLI's own floor and no ceiling**: integer, at least 100,000, at most
   10,000,000 (a sanity cap only). The form warns, but still saves, when the value is above a
   model-specific known window (`resolveModelContextWindow` / the OpenRouter catalog, only for an
   adapter that can select a model), saying the CLI may not compact before the provider's limit.
4. **Raw overrides still win.** The adapter applies the field BEFORE `mergedEnv` / `mergedArgs`,
   like `claudeFamilyOutputTokenEnv`, so an `envVars` / `cliArgs` value the user wrote by hand
   still takes effect. The form flags the conflict when both are set (ignored field, not an error).
5. **The terminal shell gets it too.** `buildShellEnv` includes the env var, so a manual `claude`
   in a terminal tab compacts at the same point the orchestrator's runs do. Consequence, stated in
   the field's help text: `/autocompact` in that terminal reports that the env var takes precedence.

## Steps

### 1. Schema and API

- Migration `02xx_cli_provider_auto_compact_window.sql`: `ALTER TABLE cli_providers ADD COLUMN
  auto_compact_window integer` (nullable, added as the LAST column, per
  `docs/architecture/migrations.md`). Drizzle column `autoCompactWindow: integer('auto_compact_window')`.
- `@haive/shared` `schemas/cli-providers.ts`: `autoCompactWindow: z.number().int().min(100_000)
  .max(10_000_000).nullable().optional()` on create/update; included in the provider DTO.
- API provider routes pass it through; a provider whose adapter declares `null` gets a 400 if
  a value is sent, so a stored value always means something.

### 2. Adapters

- `base-adapter.ts`: `readonly autoCompactWindow: AutoCompactLever | null = null` and a protected
  `autoCompactEnv(provider)` / `autoCompactArgs(provider)` that return `{}` / `[]` for NULL.
- claude family (claude-code, zai, ollama, openrouter, muse): `{ kind: 'env', name:
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW' }`, emitted as `String(n)`. Put it in the one shared helper
  next to `CLAUDE_FAMILY_SKILLS_ENV` / `claudeFamilyOutputTokenEnv` so all five spell it the same.
- codex: `{ kind: 'config-arg', key: 'model_auto_compact_token_limit' }`, emitted as `-c
  model_auto_compact_token_limit=<n>` in `execBaseArgs` (which also covers the app-server's exec
  fallback) AND in the app-server argv (`CODEX_APP_SERVER_ARGS` path). Confirmed on 0.165.0: the
  binary knows the key and `app-server` takes `-c`. From the rust-v0.165.0 source, with the
  default `total` scope codex uses `min(value, 90% of the model's resolved window)`, the value as is
  when no window is known; recorded in the `codex.ts` comment and the form's codex warning.
- gemini, amp, grok, antigravity: `null`; Step 5 records the checked versions, units and limitations.

### 3. Web form

`cli-provider-form.tsx`: one number input, "Auto-compact window (tokens)", empty = "CLI default".
Only for adapters that declare a lever (the form reads that from the adapter capability list the
API already serves for `effortScale`). Help text: what the CLI does by default (for Claude Code,
400k unless the model has its own default), that the CLI caps it at the window it assumes for the
model (the real one only for an Anthropic model), that a
bigger window costs more per call once it goes past a price tier and uses up subscription limits
faster, and the terminal precedence note from Decision 5. Inline warnings from Decisions 3 and 4.

### 4. The context gauge

- Record the window Haive passed on the invocation: `cli_invocations.token_usage.autoCompactWindow`
  (jsonb key, no migration), set by exec-core from the spec, absent when NULL.
- `step-context-usage.ts`: when the invocation recorded a passed window, the window the gauge
  divides by is `min(contextWindow, autoCompactWindow)`.
- When nothing was passed, the real threshold is decided server-side and Haive does not know it.
  Do not guess 400k. Instead, when the run recorded a `compaction`, show that next to the gauge
  ("compacted at N tokens", from `pre_tokens`), so a step that lost context says so. Find out
  whether the stream's `system/init` event or the result reports the window in force (the binary
  has internal `auto_compact_windows` metadata); if a supported field exists, use it here and drop
  this caveat.
- Rows written before this change are left as they are: no backfill.

### 5. Check the other CLIs (one PR, docs only unless a lever is found)

Done 2026-12-14: Gemini 0.6.0 / 0.73.0 use fractional file settings (70% / 50% fallback; a private system-file path is possible), Amp 0.0.1788264042-g14606a defaults to 90% with a percentage file setting that workspace settings can override, and Grok 1.0.94 has the per-run percentage env `GROK_AUTO_COMPACT_THRESHOLD_PERCENT`. Antigravity's checked installer image reports 1.4.0, with no verified working per-run lever or exact default; the 1.5.15 changelog adds customizable thresholds (env name and units not verified), so all four remain `null`, with evidence and version limits in the topic's "Auto-compact window per provider" section and adapter comments; no new lever is implemented.

### 6. Tests

- Adapter unit tests: each claude-family adapter emits the env var for a set value and
  omits it for NULL; a raw `envVars` entry overrides it; codex emits the `-c` pair on the exec,
  fallback and app-server paths.
- Schema: 99,999 and non-integers rejected; NULL accepted; a provider whose adapter has no lever
  rejects a value.
- Binary contract test (gated like the other binary-reading tests): the pinned claude binary
  still contains `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, and the pinned codex binary still contains
  `model_auto_compact_token_limit`. Without it, a rename would turn the field into a silent no-op.
- `step-context-usage.test.ts`: recorded window applies `min`; no recorded window leaves the
  current behaviour unchanged.
- Form: the field shows only with a lever; warnings render.

### 7. Docs

Add the lever table and the env-over-settings reasoning to
`docs/architecture/cli-adapters.md`, and the gauge rule to `docs/architecture/statistics.md` if
the context-left figure is described there.

## Out of scope

- A Haive-chosen default (owner decision: only what the user set).
- Per-step or per-task overrides, and the `byModel` map.
- `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and `DISABLE_AUTO_COMPACT`. Adding them later needs only
  another lever kind, if anyone asks.
- Acting on compaction (re-running, warning the next step). Still recorded only.

## Open questions to settle during the work

- Settled 2026-12-13 (`docs/architecture/cli-adapters.md`, "Auto-compact window per provider"): the
  env var first appears in 2.1.75; the binary assumes 1,000,000 for an unrecognised model on 2.1.332
  (200,000 on 2.1.220 to 2.1.234), so, INFERRED from those and not measured on 2.1.332, on
  non-Anthropic rows the setting is not capped at the model's real window. A form warning below 2.1.75
  is not built (no row is pinned below it).
