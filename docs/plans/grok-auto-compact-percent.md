# Grok auto-compact percentage (T824)

> **Re-verified 2026-12-20: Implemented, deployed and live-checked.** #1451 `65e5053c0`. Leftovers on board T838.
>
> Status: built 2026-12-15 (T824); live check after deploy
> Evidence: Codex read-only design map `.claude/tmp/codex-run/T824/design/design.md` (main 1fb5cb8ce, file:line throughout;
> key claims spot-checked: `assertAutoCompactSupported` checks only lever truthiness, grok inherits a null lever, 0261 is free).

## Context

`cli_providers.auto_compact_window` (migration 0258, plan `docs/plans/auto-compact-window.md`) lets a provider row set the
window at which its CLI compacts, in tokens. Grok has no token lever, but grok 1.0.94 reads `GROK_AUTO_COMPACT_THRESHOLD_PERCENT`
(0..100 percentage points), env first over per-model and remote settings (`docs/architecture/cli-adapters.md` "Auto-compact window
per provider"). Today a grok row cannot set it except through a hand-written env var, and the context badge does not know the
threshold. Outcome: a grok row gets a percentage field that reaches every run, is recorded per run, and scales the badge.

## Approach (one host PR)

1. **Database.** New `packages/database/migrations/0261_cli_provider_auto_compact_percent.sql`:
   `ALTER TABLE cli_providers ADD COLUMN IF NOT EXISTS auto_compact_percent integer;` appended last in
   `packages/database/src/schema/cli-providers.ts` after `autoCompactWindow`. No backfill, no CHECK (parity with 0258).
   `token_usage` JSON type (`schema/tasks.ts` ~:993) gains optional `autoCompactPercent`. Recheck the number before writing.
2. **Shared.** `AutoCompactLever` (`packages/shared/src/cli-providers/auto-compact.ts`) gains `{ kind: 'env-percent'; name }`
   and a `GROK_AUTO_COMPACT` constant (re-exported from `cli-providers/index.ts`); grok's catalog entry (`catalog.ts` ~:442)
   declares it. Request schema (`schemas/cli-providers.ts` ~:124): optional nullable integer `autoCompactPercent` 1..100
   (0 excluded: NULL already means "CLI default", and 0's trigger meaning is unmeasured). `TokenUsage` type gains the key.
3. **API** (`packages/api/src/routes/cli-providers.ts`). `assertAutoCompactSupported` becomes kind-aware: token value only for
   `env`/`config-arg`, percent only for `env-percent`, neither for null; incompatible non-null values are refused (400
   `auto_compact_unsupported`), never dropped. Create, PATCH (omitted keeps, null clears), audit field list and clone copy the
   percent. `tasks/_helpers.ts` ~:970 treats a recorded percent like a recorded token threshold for the observed-compaction label.
4. **Web** (`packages/web/src/components/cli-provider-form.tsx`, `lib/api-client.ts`). Branch on lever kind: token input for
   `env`/`config-arg` as today; a 1..100 percent input for `env-percent` with grok copy ("verified with grok 1.0.94; empty = CLI
   default"), state, dirty check, both save paths, clearing, and the existing raw-env conflict warning. No token advisory on grok.
5. **Worker.**
   - `base-adapter.ts` `autoCompactEnv`: `env-percent` emits the percent column; generated env stays before `mergedEnv`, so a
     hand-written env entry wins (same precedence as the claude family; `buildShellEnv` gets it for terminals too).
   - `grok.ts`: capability, generated env, `autoCompactLever` on the spec.
   - `auto-compact-usage.ts`: a separate percent parser on the final env (bare integer 1..100 only; raw 0, malformed or
     out-of-range values record nothing), writing `token_usage.autoCompactPercent`, never the token key.
   - `usage-extract.ts` `sumTokenUsage`: keep the minimum recorded percent, never sum.
   - `step-context-usage.ts`: for the selected invocation, denominator = `max(1, floor(W * P / 100))` where W is the
     already-resolved window (unchanged resolution order); token MIN path unchanged. Historical rows are never rewritten.
   - `maintenance/context-backfill.ts`: never double-scales; rows carrying a percent are preserved or refused.
   - `lsp/composed-evidence.ts`: classify the column as an ignored runtime field (plugin identity unchanged).
6. **Docs.** `docs/architecture/cli-adapters.md` section: grok row of the lever table, units, range, recording, estimated
   denominator when the CLI reports no window, manual binary contract fixture. `worker/test/auto-compact-binary.test.ts` gains
   the optional grok fixture and the env-name byte check.

Deliberately not built: percent levers for gemini/amp (settings-file only, no scalar env), any default value, a version gate
for older grok pins (copy says what was verified; follow-up if needed).

## Rollback

Additive. Undo = revert the PR's code; the nullable column stays (roll-forward rule, `docs/architecture/migrations.md`) and is
ignored by older code. Rows keep working: NULL percent means no generated env. No data migration to undo.

## Execution

`/codex-sonnet`: Codex at high effort builds in worktree `.claude/worktrees/T824` (branch `feat/grok-auto-compact-percent`);
fresh Sonnet review at xhigh (migration + cross-package contract + API compatibility). Build plus at most two fix rounds.
`prwait.sh` + `ciwait.sh`; deploy with `pnpm docker libs` (applies 0261) when idle. HC-P0's armb.patch, if applied by then,
does not touch these files. Board T824; page item T824.

## Verification

- Controls red on main, green after (extend existing files; the design map lists them): shared schema 1/100 accepted,
  0/101/fraction/string refused; api create/PATCH/clone/audit, grok refuses token values and claude refuses percent,
  omission retains, null clears; web percent field visibility/range/save/clear on grok, token field unchanged elsewhere;
  worker env emission, raw env override wins, recording only from the final env, `sumTokenUsage` min, badge 256,000 x 80% with
  peak 102,400 gives 50% left, no double scaling in repair, LSP classification; compaction label suppression.
- Package `typecheck` scripts, root `pnpm typecheck`, touched packages' full suites, the full suite once at the end;
  `schema-parity` passes with 0261.
- Live after deploy: `schema_migrations` has 0261; a throwaway grok provider row (created and deleted through the API, never
  the owner's rows) saves 80, clears to NULL, and refuses 0 and a token value; the provider form shows the percent field on
  grok only (browser check). No provider calls.
