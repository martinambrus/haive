# Task budget

P2.1a is **storage only until P2.1b**. Limits and bands do not block, park or warn.
P2.1b will park at 100% (owner decision, 2026-12-16), allowing admitted calls to
finish; P2.1c adds the web controls and alerts. There is no enforcement reader in
this PR, no Resume change and no budget events.

Migration `0262_task_budgets.sql` adds owner-keyed `user_task_budget_settings`
and appends nullable `tasks.budget_token_limit`, `budget_cost_limit_usd` and
`budget_parked_at`. The last column is reserved for P2.1b and has no writer yet.
A missing settings row or both limits NULL means off; each NULL disables its
dimension. Existing tasks remain off. Each production task INSERT snapshots the
owner's defaults using scalar subqueries in that same statement, including plan
spawns, task-type drafts, KB authors and upgrade rollbacks. Changing defaults
does not change existing tasks. A create override replaces both dimensions;
explicit NULLs turn them off.

## Population and arithmetic

`loadTaskBudgetUsage` (`shared/src/stats-server/task-budget.ts`) performs one
task-scoped query, counting every owned invocation once: regular calls,
sub-agents, fan-out mining waves, 08c refuters, step summaries, retries and
superseded attempts, including rows with neither step link. Native child usage
already included in its parent's usage is not added separately. Plan chat and
other helper tasks spend against their own task id, not a parent task.

This deliberately differs from the statistics reporting predicate, which
excludes superseded and unattributed rows. That predicate and existing task
provider cards remain unchanged. Consequently those totals need not match the
budget total. This meters managed invocation records, not arbitrary terminal,
tool, embedding or external-service calls.

Known token buckets use `sumNormalizedTokens`: Codex/Gemini input includes cached
reads and must be normalized before summing providers. A deleted provider's stored
`totalTokens` remains as partial evidence because its input convention is lost.
Token sums use double precision rather than 32-bit integer SQL casts. Budget token
limits are positive safe integers, and threshold comparisons use integer math.

Real and notional USD reuse `realCostRowSql` and `notionalCostRowSql`; their sum
is budget cost. The query keeps PostgreSQL numeric sums as decimal text, and the
pure `addBudgetUsd` / `evaluateTaskBudget` helpers use decimal integer arithmetic.
No display rounding, rate refresh or historical repricing occurs. Money is always
USD; a stored zero price remains a usable price. Each enabled dimension returns
the highest threshold reached: 0, 50, 75, 90 or 100. Disabled bands are NULL.
`exceeded` means either enabled dimension has reached 100%, including equality.

## Coverage

Missing usage contributes no invented tokens or dollars. The detail carries:

- `usageMissing`: started-and-ended invocations with no usage; unstarted cancelled
  reservations and queued calls do not enter this count.
- `unpriced`: recorded usage with no usable price, using `pricedCostRowSql`, not
  just `source = 'none'`. Missing snapshots with usable legacy reported prices
  remain priced, as do recorded zero prices. Unpriced runs add known tokens only.
- `inFlightCount`: started invocations with no end timestamp, whether or not a
  live usage snapshot is available.
- `outputUnknownCount`: recorded usage whose output is unknown; known buckets
  remain a lower bound.
- `unknownProviderCount`: recorded usage whose provider has been deleted. Retained
  cost snapshots still count, but lost legacy price/convention evidence is not guessed.

`partial` is true if any of these counts is nonzero. Empty tasks have zero observed
totals and zero coverage counts; missing records never mean a run was free.
Live usage replaces the prior observation rather than incrementing a counter.
Finalization writes final usage and `ended_at` together. Live writes require
`ended_at IS NULL`, so a delayed snapshot cannot overwrite the final usage.

## API

All routes use existing authentication and mutation-origin protection. Settings
use the authenticated user id; task routes require task ownership.

- `GET /user-settings/task-budget`: `{ tokenLimit, costLimitUsd }`, both NULL
  when the row is absent.
- `PUT /user-settings/task-budget`: replaces both defaults with an owner-scoped
  upsert. `tokenLimit` is a positive safe integer or NULL. `costLimitUsd` is a
  positive decimal **string**, at most four fractional places and at most
  `99999999.9999`, or NULL. Zero, negative and invalid limits return 400.
- `POST /tasks`: optional `budget: { tokenLimit, costLimitUsd }` overrides defaults.
- `PATCH /tasks/:id/budget`: sets or clears either supplied dimension, preserving
  an omitted one; at least one is required. Returns the saved limits. It changes
  no task lifecycle state or park marker. A foreign or missing task returns 404.
- `GET /tasks/:id`: read-only top-level `budget` object containing `tokenLimit`,
  `costLimitUsd`, `totalTokens`, `realCostUsd`, `notionalCostUsd`, `costUsd`,
  `tokenBand`, `costBand`, `exceeded`, `partial`, all five coverage counts above,
  and `parkedAt` (NULL until enforcement writes it). USD totals are exact decimal
  strings, not formatted display values. Accounting failures propagate as API
  errors rather than returning an apparently unused budget.

Roll back application code while retaining the additive migration and columns.
Applied migrations are never removed or edited. Pure threshold/schema controls,
route controls and the gated `api/test/task-budget-db.test.ts` pin these contracts.
The gated file runs under `TASK_BUDGET_TEST_URL` against `task_budget_test` only
and is registered in CI. It uses no development database or model provider.
