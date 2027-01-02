# Model pricing and spend

`cli_invocations.cost` records what a run COST, decided at completion beside `token_usage` and `model_identity` and then immutable. Distinct from `token_usage.costUsd`, which keeps its old meaning (what the CLI itself reported). The split exists because the reported number is real only where the CLI prices its own backend: the claude binary applies ANTHROPIC's table to every backend, so for zai/muse/openrouter/ollama it is fiction, and codex/gemini report no cost at all. MEASURED before the feature: of ~12,800 USD reported across 12,438 invocations, 31.68 USD was the only amount the product could count as real.

Precedence per invocation (`resolveCostDecision`): manual rate > CLI-reported where `costBasis` is `metered` > computed from a synced rate. Subscription auth short-circuits to non-billable regardless — a flat plan's per-token dollars are notional. `resolveCostBasis` demotes BOTH per-token bases under subscription auth, `metered` AND `estimate`, so a claude-binary wrapper on a flat plan (a GLM coding plan) is non-billable too; its counterfactual is then computed from Haive's own feed rate, never from the binary's Anthropic-table total, and an unpriced model there is `none` rather than fiction. `billable` is decided at WRITE time, where provider, auth mode, model and price source are all in hand, so reads honor a flag instead of re-deriving the rule (it had been duplicated across three SQL filters). A partial computation is recorded `source: 'none'`, never as a cost: a total missing one bucket looks like money and is not.

`ollama` is the one provider whose basis is per-MODEL rather than per-CLI, so `resolveCostBasis` takes an optional model key. One catalog entry covers the local daemon and Ollama Cloud alike, and the catalog says `local` because that is what `ollama` used to mean; a `-cloud`/`:cloud` model runs on ollama.com under a plan that is plan-included up to a limit and metered beyond it, which is neither free nor per-token-billed, so it resolves `subscription` (non-billable, priced only as the counterfactual). Keyed on the model TAG via `isOllamaCloudModel`, the same test the base-URL routing and the boot provisioner already use — NOT on the base URL, which a cloud provider row does not set at all because the local daemon proxies cloud models. Both tag forms matter: the common one is `<size>-cloud`, and every zero-rate cloud row the LiteLLM feed carried wore it, so a `:cloud`-only check would have missed all of them. A caller with no model in hand (the per-provider usage rollup groups by provider, not by model) keeps the catalog answer.

The non-billable half is not discarded, it is the SUBSCRIPTION COUNTERFACTUAL: `notionalCostUsdSql` (`shared/src/stats-server/cost.ts`) sums what those same tokens would have cost at list API rates, rendered grey and labelled on the task's provider card, never added to real spend. Two halves, each the exact complement of the real-spend rule: snapshot rows flagged non-billable minus `source: 'none'` (whose 0 means unpriced, not free), plus legacy `cost IS NULL` rows from a METERED provider on subscription auth. The claude-binary wrappers are excluded from the legacy half because their reported total is Anthropic-table fiction in either direction (5,968 USD of it against local ollama tokens), and codex/gemini report no cost at all, so both contribute 0 rather than a guess. MEASURED on the dev install: 29.63 USD real against 3,236 USD notional.

Rates live in `cli_model_prices`, effective-dated and append-only. A sync CLOSES the live row and inserts a replacement ONLY when a rate actually moved, so an unchanged 12-hourly tick writes nothing (verified: `inserted 0, closed 0, unchanged 651`). Three feeds, refreshed by the existing `REFRESH_VERSIONS` job (`cli-versions/model-prices.ts`), sequentially after `refreshOpenRouterModels` because it reads that cache rather than re-fetching 4 MB:

- **LiteLLM** `model_prices_and_context_window.json` for direct-vendor rates. The feed publishes one entry per (host, model), so `PROVIDER_LITELLM_VENDORS` maps each Haive provider to the vendors that ARE its backend and everything else is rejected — `azure_ai/claude-opus-5` and `vertex_ai/claude-opus-5` are different rows at different prices, and `azure/us/gpt-5.6-sol` really is 10% over list. MEASURED 2026-08-18: anthropic 26 chat models, openai 90, gemini 50 + vertex_ai-language-models 29, xai 44, zai 13, meta 3. `ollama` is deliberately NOT mapped here: all 21 of its rows are priced 0, which is the truth for a local model and a LIE for the four CLOUD models the feed also carries under that vendor (`deepseek-v3.1:671b-cloud`, `gpt-oss:20b-cloud`, `gpt-oss:120b-cloud`, `qwen3-coder:480b-cloud`). A stored 0 is not "unpriced", it is a PRICE — it makes an invocation record a real $0.00 — so those rows were retired by migration 0126 and the vendor mapping dropped.
- **OpenRouter** `/api/v1/models` for the gateway's OWN resale rates, provider-scoped to `openrouter` and never priced from a vendor rate — it bills its margin at the routed model's price, wrong by a different factor per model.
- **Ollama** the model pages themselves (`cli-versions/ollama-model-prices.ts` fetching, `cli-providers/ollama-pricing.ts` parsing), because Ollama publishes no price document and no pricing API — `ollama.com/pricing` lists plans and difficulty grades, not rates. Bounded to CONFIGURED CLOUD models, one page each per tick, never the whole library; cloud-only is a GUARD, since a stored rate on a `local`-basis run would be summed as real spend. MEASURED 2026-08-23 across the 10 configured cloud models: 1 (`kimi-k3`, $3.00 input / $0.30 cached / $15.00 output per 1M) publishes a cost block and 9 do not. Absence is a RESULT, not a failure — it is the common path and must never log an error or every tick cries wolf. A block that EXISTS and cannot be read fails loud and writes nothing. Amounts are paired with the label that follows them, never by position (an automated read of that page during diagnosis returned input $0.30 / cached $3.00, the two swapped), and `cached <= input` is asserted because a violation means the pairing is wrong. Selectors live in ONE constant marked volatile — this is HTML, it will reword.

Prompt-size price tiers are stored inside each rate jsonb as complete rate sets: `tiers: [{ aboveTokens, inclusive, inputRate, outputRate, cacheReadRate, cacheWriteRate, cacheWrite1hRate }]`. The shared ingress schema (`modelPriceRatesSchema` / `normalizePriceRates`) accepts finite nonnegative rates or explicit nulls, rejects unsafe, nonpositive or duplicate thresholds, caps tiers at four and sorts them ascending. Missing, null and empty tier arrays compare equal in `ratesEqual`, so untiered rows do not churn. This is a jsonb type extension only: no SQL migration or snapshot backfill. `computeInvocationCost` prices tiered models from request evidence or a structural whole-run proof. `tierRatesFor` and tier snapshot metadata share one boundary selector; untiered rates keep their original arithmetic and snapshot shape.

Claude Code's own reported total already includes the prompt-size tier, so reported precedence stays for claude-code on tiered models. MEASURED 2026-11-17 on subscription Claude Code 2.1.325 serving `claude-haiku-5-5` (strict 100,000-token tier): two invocations with one recorded request each, prompts 234,099 and 234,064 tokens, reported $0.234183 and $0.0133262. Both equal the tier arithmetic exactly (input, cache read, 1h cache write and output at the tier rates) and are five times the base-only totals ($0.0468366 and $0.00266524). Grok's reported total also includes the tier, so reported precedence stays for grok too. MEASURED 2027-01-01 on subscription Grok CLI 1.0.124 serving `grok-4.6` (billing alias `grok-4.6-build`, inclusive 200,000-token tier): one invocation with one recorded request, prompt 236,383 tokens (234,719 input, 1,664 cache read, no cache write) and 129 output tokens, reported $0.942088. That equals the tier arithmetic exactly (input $0.938876, cache read $0.001664, output $0.001548) and is twice the base-only total ($0.471044); the stored decision is `source: 'reported'`, `billable: false`.

The worker captures request evidence on its in-process `ExecutionOutcome.requestUsage`
(`cli-executor/request-usage.ts`), beside the unchanged `tokenUsage`. A request keeps its
stable identity, turn when observable, model, input/cache buckets, nullable output and
observable 5-minute/1-hour cache-write split. The capture declares its input convention:
Claude input excludes cache; Codex/Gemini input includes it. Collection never subtracts
cache from inclusive input; the tier pricer subtracts both cached buckets once.

Coverage is conservative. Claude deduplicates by assistant message id, checks each prompt
bucket against whole-run result usage, and requires one result, valid identity/model and
intact evidence. Per-request output is known only when every output is observable and
their sum equals the result's observed output. Missing output is null, including a zero
sum next to an absent result output. Unknown cache-write TTL, contradictory events and
mixed request models prevent complete coverage. Duplicate message events are compared
across all request fields, including output; differing output is conservatively contradictory.
The result's `num_turns` is not a request count.

Billing keys alone never establish an unseen priced model. The collector reconciles each
observed model's input, cache-read and cache-creation sums with its same-name
`result.modelUsage` entry; output is checked only when the request output sum is independently
observable and reconciles with `result.usage`. A readable same-name entry must CONTAIN the
observed sum in every checked bucket (input, cache read, cache creation and known output).
A deficit in any checked bucket still withholds coverage, even if another entry matches.
Only otherwise complete captures expose same-name excess in `unobservedSameModel`, with per-bucket totals
and model but no invented request count, size or identity. Unobservable output and cache-write
TTL stay null; zero cache-write excess has zero TTL buckets. Exact entries need no excess
block. The flattened sequential aggregate exposes these excess blocks only when the
aggregate is complete. Independent part captures retain their own excess for pricing,
including complete siblings of an incomplete part; incomplete leaf captures expose none. Request sizes and legacy
`tokenUsage` remain unchanged. With no same-name entry, a differently named entry must carry exactly
the observed vector, corroborating it without renaming the served model (Grok's build suffix,
GLM's context variant). Ledger-only tokens outside the priced totals, such as Claude's Haiku
titling call, do not block coverage beside a matching main-model or alias entry, but a
ledger holding only other calls cannot corroborate the observed model, so coverage stays
incomplete. Two billing aliases splitting the priced totals cannot pass as one model. Each
prompt bucket must still equal `result.usage`, regardless of aliases or ledger-only calls.
The collector already sums each steered turn's `result.usage` (#1160); cost and model time
remain the last cumulative values. Several result events still mean incomplete request
coverage: a reconciled run total alone does not independently prove each turn's inventory.

Same-model excess has no assumed request tier. The tier pricer refuses finite bounds
when its output or cache-write TTL is unknown. Known excess buckets extend a conservative
envelope over all potentially applicable rates, including both TTLs independently; a missing
required rate keeps the whole invocation unpriced. The diagnostic
`unobservedSameModelPricingBlockers` helper names unknown TTL, unknown output and positive
output with an unknown request size. Its last condition permits bounds, never a borrowed
main-request rate. Untiered rates keep the original path. A trustworthy whole-run total is
independent evidence; it is not inferred from these diagnostics or incomplete request sums.

Codex app-server uses the measured 0.154.0 notification shapes already covered by the
session tests. They carry no stable request id and several requests share a turn, so the
request identity uses the cumulative input/cache-read/cache-write/output watermark.
Each accepted `last` must equal the increase in every cumulative bucket, and all accepted
requests must reconcile to final usage. Gaps, resets, repeated watermarks, invalid counts,
missing start/completion evidence or malformed lines prevent complete coverage. Repeats
are deduplicated without claiming completeness. Cache writes with no observable TTL
remain unknown; the legacy Codex token mapping is unchanged.

Codex `exec --json`, Gemini and antigravity return no request list. Gemini additionally
carries the sum of `stats.models.*.api.totalRequests`, only when every count is a safe
nonnegative integer; a missing or invalid count stays null. Sequential sub-agent runs
namespace request ids across processes and carry coverage and counts through both the
success and early-failure returns. Request evidence is kept outside the serialized trace.
Mixed-model runs remain incomplete, preserving every observed request model without
assigning all tokens to the invocation's model.

Nothing new is persisted in PR 2: no schema, `token_usage`, raw trace, cost, snapshot or
statistics change. `handleCliExecJob` now returns an in-memory outcome to direct callers:
`exitCode`, `rawOutput`, `parsedOutput`, `errorMessage`, `tokenUsage` and `requestUsage`.
It copies those fields explicitly, retaining neither `streamLog` nor `cleanTranscript` in
the returned outcome. The BullMQ processor discards its return value. A finalized invocation
recovered after worker death returns that outcome with unknown request coverage
(`recovered-completion`), preserving its stored tokens. Redelivery still performs no writes
or model calls, and does not resume the linked step again.
It does not reconstruct requests from totals, write a snapshot, or rerun a model.
The existing Ollama recording has a byte comparison of full exec `tokenUsage` and the
resolved cost snapshot against a baseline captured on unchanged code. Generated fixtures
cover every other channel; no account or development stack is used.

LiteLLM's standard `*_above_<N>k_tokens` fields inherit absent buckets from the base at each threshold, with explicit nulls kept unknown. Service-tier variants and 12-hour cache-write rates are ignored. The VOLATILE `LITELLM_NON_TEXT_RATE_FAMILIES` list also ignores non-text base families `*_audio_*`, `*_image_*`, `*_video_*`, `*_character_*`, `*_per_second_*` and `*_per_query_*` (including a family at the end of the base name). Classification examines the base before `_above_`; an unknown text-token threshold or an unclassified base still fails loud, as does `tiered_pricing`. No additional non-text `_above_` family was found in the saved live feed. `litellmRowsForProviders` marks xAI thresholds inclusive; other LiteLLM vendors are strict.

OpenRouter overrides are materialized in the model cache as complete tiers: at each unique `min_prompt_tokens`, all matching overrides apply in feed order, later entries winning per bucket. Its boundaries remain strict, including x-ai. The VOLATILE `IGNORED_OVERRIDE_PRICE_FIELDS` list ignores the price keys outside Haive's five text buckets: `audio`, `audio_output`, `input_audio_cache`, `image`, `image_output`, `web_search` and `internal_reasoning`. An override whose only condition is `min_prompt_tokens` remains a tier when it carries those fields. `utc_start`, `utc_end` and unknown non-price keys remain conditions; numeric-looking values never turn an unknown key into a recognized price. `overrides: null` means no overrides; other malformed non-array values fail loud. Inheritance never occurs during cost computation. Fixtures include the live vertex Gemini flash audio shape, Gemma modality thresholds and Google's Gemini 2.5 Pro override. Tests use local fixtures, never network requests.

A positively unsupported model is different from a failed feed fetch. Unsupported models replace their live feed row transactionally with `pricingState: 'unsupported'` and a bounded `pricingReason`. The known unsupported reasons `time-window` (a rate depends on UTC time) and `variable-price` (OpenRouter's finite negative-rate sentinel, commonly `-1`) are returned in the price refresh result's `unsupported: [{ model, reason }]`, carried through the job result and stored refresh run, and do not add to `errors` or make an otherwise successful refresh `ok: false`. A negative base or tier rate never becomes a usable price; `parseRate` keeps negatives null, the picker shows null as `?`, and the sync also recognizes negative values in an older catalog cache so an existing negative live price is closed and replaced with a marker. The catalog retains unsupported metadata and override counts but emits no `price:openrouter` errors; the price sync alone emits those diagnostics, and only when OpenRouter's per-CLI auto-update switch is enabled.

Unreadable or unclassifiable data (`unsupported-tier`, `invalid-tier`, `unsupported-condition`) still produces a model-specific `price:<provider>` error and `ok: false`. Every new refresh error uses `safeErrorMessage` at its own sink and is bounded to 2,000 characters, including the joined `fetch_error`. A provider's `fetch_error` contains only failures from the feed producing that provider's rows: a LiteLLM outage applies only to `PROVIDER_LITELLM_VENDORS`, never to OpenRouter or Ollama. The price sync reads the cached OpenRouter catalog, so a run whose catalog fetch failed has a failed OpenRouter feed: no rows are written, `fetched_at` and `price_count` keep describing the last good sync, and the catalog's error is recorded. A successful sync clears its own prior error even when it returns zero models. `priceCount` and the price refresh's per-provider counts exclude unsupported markers.

`pickLivePrice` refuses the selected marker rather than falling through to another stale feed. Computed pricing then resolves to `source: 'none'`, while manual rates and valid CLI-reported totals retain precedence. A supported refresh removes the marker. Whole-feed network failures retain last-good rows/cache, and stored invocation snapshots are untouched. New snapshots copy nested rates by value. MEASURED on the saved public feeds fetched 2026-11-14 with the real parsers: LiteLLM 232 mapped rows, 64 tiered, zero unsupported; OpenRouter 471 models, 77 tiered, 11 unsupported (three time-window, eight variable-price), zero unreadable.

Manual prices round-trip complete tiers through the admin API. `/admin/pricing` displays tiers below base rates, including the boundary and both cache-write TTL rates; unsupported rows are labelled unpriced. The manual form adds, edits and removes up to four complete tiers. Thresholds must be ascending positive safe integers and rates finite nonnegative numbers or null. An empty field means unknown, including the 1h-write rate, and never inherits a base or 5m rate. Editing a manual row loads its tiers; replacing only its base rates preserves them. Existing manual rows without tiers remain untiered. While the last read of the rate table failed, the page offers no Save rate or row Edit, since a row read before the last write could put its replaced tiers back. For the same reason an answer from a read that a later read or write overtook is dropped.

Lookup is EXACT on a normalized model key (trim + lowercase, nothing else), deliberately NOT the longest-substring matcher `resolveContextWindow` uses: a wrong context window skews a cosmetic percentage, a wrong price is wrong money, and `claude` alone matches both opus and haiku (~15x apart). Variant markers are kept verbatim (`glm-5.3[1m]`, `deepseek-v4-pro:cloud`) because a context or hosting variant is usually its own SKU. An unmatched id is UNPRICED, never guessed — which is why the manual-override path is load-bearing rather than a nicety (`glm-5.3` is in no feed).

Antigravity served display labels resolve through the provider-scoped
`SERVED_MODEL_LABEL_IDS` table and `resolveServedModel` in shared model pricing before
normalization. The table is VOLATILE vendor display copy; its only measured pair is
`Gemini Neon (High)` → `gemini-4-neon-high` (agy 1.5.32, 2027-01-01, benchmark run
`9af3f461-f042-44e5-9079-1c9c054c9485`). Add a pair only after retaining a capture of
both the requested `--model` id and served label with CLI version and run identity;
add exact-match and unknown-label controls. Never infer an id from wording or from
the request. Unknown labels remain raw evidence and cannot fall back to the requested
model's price. Production completion, benchmark settlement and benchmark price approvals
share the resolver and served-first precedence. Rows must match the resolved model and
provider; an Antigravity label never borrows a Gemini rate. Subscription amounts stay
non-billable notional; an unavailable rate stays unpriced (`source: 'none'`). The
distinct labels from the bounded whole-log extraction survive as optional `model_identity.rawLabels` in the
existing jsonb; old rows need no backfill. Every label in that evidence is inspected before
selecting `served`:
an unresolved label takes precedence, otherwise a differing resolved id does.
Production refuses rates when any label is unresolved or the resolved ids differ,
even if an unresolved label happens to equal a price key.
Benchmark settlement records mixed or rerouted Antigravity totals as unpriced,
with null billable/notional amounts: aggregate usage has no per-model split that
would justify applying one label's rate. A mapped label without `--model` does not
itself prove a reroute.

One arithmetic trap: Anthropic-shaped usage reports `input_tokens` EXCLUSIVE of the cache buckets, while codex and gemini report it INCLUSIVE of the cached prefix (`INPUT_INCLUDES_CACHE_PROVIDERS`). Pricing those two without subtracting charges cached tokens at the full input rate. Separately, cache-WRITE rates are frequently absent from the feeds, which costs nothing in practice: MEASURED, only claude-code (which uses its reported cost anyway) and amp (subscription) ever report cache-creation tokens — 0 across 6,204 invocations for every other provider.

A run that never reaches its `result` event (killed, exit 137) has no CLI-reported cost, and its `token_usage` is the stream collector's fallback (`createStreamJsonCollector.getTokenUsage`): one usage per assistant `message.id`, all four buckets summed, which is what a finished run's `result` reports. MEASURED in the installed claude 2.1.309: the `result` usage is its cost ledger's total over every billed call, so sub-agent calls count and the fallback does not filter them. An event with no `message.id` counts once; amp reports no result usage at all, so for amp this fallback is the stored figure. An assistant event carries one message's usage once per content block, which is why summing events over-counted. Rows stored before that fix summed per event and kept `cacheReadTokens` as a running max; they were not recomputed, and their `cost` snapshots are immutable. The fallback reads `message.usage` off the events, and an assistant event's `output_tokens` is a streaming placeholder: the ollama-backed binary puts message_start values there (`test/fixtures/streams/ollama.jsonl`: input 1490 and output 0 on the events, 1357 and 141 on the result), and MEASURED on 300 of 300 recent completed claude-code runs the summed assistant output is below the result's (median ratio 0.006). A run with no `result` event at all therefore stores `outputTokens: null`, UNKNOWN and never 0 or the placeholder sum, with `totalTokens` over the other buckets only (a lower bound). The gate is "no result event" (`resultCount === 0`), not "no result usage": amp's `result` event carries no usage while its assistant usage is real, so a finished amp run keeps its per-message sum. A second gate covers a steered run: an assistant message first seen after the LAST result (a CLI-authored placeholder model such as `<synthetic>` excepted) adds its prompt buckets to the summed results and makes the output unknown too, so a run killed during a later turn, or a live snapshot between two results, is unknown and therefore unpriced below, even where its completed turns alone would have been priced. That is deliberate: a partial total is worse than no total. A CLI-reported `costUsd` is not affected and stays the last result's cumulative figure. A live snapshot of a running claude-family invocation is unknown the same way until its result arrives. A fallback whose only non-zero field is output is no usage at all (`token_usage` NULL). Unknown output is unpriced: `computeInvocationCost` returns `unpricedBuckets: ['output']` and no `tier` before its tiered branch (`Math.max(0, null)` would price it $0, and the tiered path would file it under unknown prompt tier), so the row's cost is `source: 'none'`, counted in `unpricedInvocations`, unless the CLI reported its own cost, which takes precedence (`resolveCostDecision`; a claude-code row with no manual rate stays `source: 'reported'`). Rows stored before this keep their fabricated output and immutable `cost` snapshots and were not rewritten: a dev-DB census (2026-11-28) found 63 ollama rows with output 0 and a non-zero prompt side (34 null exit, 29 exit 137/143, no `costUsd`) and 101 killed claude-code fallbacks with placeholder output, and only the retained `stream_log` can tell a kill from a finished zero (2 of the 63 retain it). The same per-message map yields `token_usage.peakPromptTokens`, the largest single prompt, which feeds the step context badge (see [CLI adapter system](cli-adapters.md)).

Admin control is two-level. The global `CONFIG_KEYS.PRICING_AUTO_UPDATE_ENABLED` switch stops the sync and freezes stored rates, which remain in use. Only the per-CLI `cli_pricing_sync.auto_update_enabled` switch is enforced at lookup (`loadFeedGate`): off means "this provider's rates are admin-owned", so feed rows are ignored and only manual rates apply immediately on the next invocation. The global switch does not enforce manual-only pricing. Manual rates are effective-dated the same way (a write closes the previous one), and retiring one closes it rather than deleting, since the rows that priced past invocations must stay readable. A manual write takes an advisory lock per (provider, model) before it closes, so concurrent writes leave one live row: the live index alone cannot stop a second vendor-wide one, since NULL providers never collide. Admin UI: a card on `/admin` for the global switch plus display currency, and `/admin/pricing` for per-CLI toggles, the rate table and overrides.

A refresh reports per source. The refresh job (`handleRefreshCliVersionsJob`) does not fail for one bad source: it completes with `ok: false` and an `errors` list of `{ name, error }`, one per failed source (a CLI's name, `price:<provider>`, `fx`, ...), each error sanitized at the worker. "Refresh now" on `/admin/pricing` and the version Refresh on the provider form wait for the job and, when `result.ok` is false, list the failed sources with their reasons (`RefreshFailures`; identical reasons merge, since a feed outage fails one `price:<provider>` per enabled CLI), while the sources that refreshed still reload. The notice gates on `result.ok`, never on message presence. `GET /cli-providers/catalog/:name/refresh-versions/:jobId` hands the result to an admin only, because its errors carry the price and FX failures that `/cli-pricing` keeps admin-only; a non-admin's form shows the refreshed versions and no notice. The job also keeps its latest run in `refresh_runs` (one row per kind: trigger, start and finish time, the result with its sanitized per-source errors and any source the kill switch skipped), so a scheduled refresh, or a manual one that outlasted the browser's poll, shows on `/admin/pricing` and the provider form (`LatestRefresh`, `GET /cli-pricing/refresh/latest`, admin only). A run a crash interrupted stays unfinished; an older overlapping run never replaces a newer one, neither by its start write (it updates only a row that started no later) nor by its completion (matched on its run id). Both writes are best-effort: a database error is logged and never fails the refresh. After its own job's result arrives, the page prefers that result over an older stored run.

Costs are stored canonically in USD. `fx_rates` holds daily ECB USD-per-unit rates and a task converts at the rate effective on ITS OWN date (`resolveCostDisplay`), so re-rendering a finished task yields the same figure; dated on the task rather than per invocation because FX drift within one task is far below the displayed precision. ECB publishes only the current day, so past rows cannot be re-fetched — do not truncate that table. A task older than FX collection converts at the earliest rate on record and is flagged `approximate`.

## Refresh serialization and request-coverage inventory

Feed price batches take the transaction-scoped advisory lock `model-price-refresh`
before reading live rows, and keep that lock through the diff, close and replacement.
A row lock alone cannot protect a model that has no price row yet. Fetches finish before
this section; its lock wait is bounded to 30 seconds. Closing a price also requires
`effective_to IS NULL`. An overlapping refresh of the same rates reads the winner's
replacement and writes nothing. An `applyDesiredRows` failure returns a failed
`price:database` source with a bounded, sanitized error; SQLSTATE `55P03` identifies a lock
timeout through driver causes. The rolled-back batch preserves last-good prices and sync
metadata. The job still refreshes FX and finishes `refresh_runs` with `ok: false` (subject to
the result store's existing best-effort writes). This changes neither manual prices nor historical snapshots.

A sync-settings read failure also returns `price:database` and skips price fetching:
unreadable per-provider switches cannot establish permission to overwrite prices.
Ollama discovery failures are returned under `price:ollama` like its page failures.
Error-recording and post-apply sync-metadata write failures are logged and included as
bounded, sanitized `price:database` errors without throwing. Error recording preserves
the original feed failure and continues to the other providers. A metadata failure
cannot undo an already committed price batch, and never claims that it did. The shared
job still refreshes FX and records a completed failed result when its result store is
available; failure of that best-effort store is logged as before. The sibling CLI,
tool-version and OpenRouter catalog refreshers also catch and log failed error-recording
writes, returning both the original source error and the sanitized recording error so
the shared job can finish. Existing last-good catalog rows remain intact.

`refresh_runs.result` includes the optional `unsupported` list. The shared `LatestRefresh`
component displays each model and its reason for a completed stored or manual result,
including on `/admin/pricing`. Known unsupported pricing is informational rather than a
refresh failure; models remain unpriced unless a manual rate or valid reported total applies.

`packages/worker/scripts/replay-request-usage.ts` is an explicit, SELECT-only operator tool:

```bash
cd packages/worker
pnpm exec tsx scripts/replay-request-usage.ts --since 2026-11-01T00:00:00Z --limit 1000
pnpm exec tsx scripts/replay-request-usage.ts --cli claude-code --limit 100
```

Supply `DATABASE_URL` in the environment; the script never loads `.env`. Its server-enforced
`REPEATABLE READ READ ONLY` transaction selects non-null retained logs through a cursor,
newest first with an id tie-breaker. The default is all matching rows; `--limit` optionally
narrows the inventory. Cursor batches stay bounded at 50 rows. Output is one aggregate JSON
with invocation coverage counts and reason histograms per CLI and per main model, without
invocation ids, prompts or stream bodies. Main model comes from served/requested stream
identity, falling back to stored invocation identity; billing keys never supply it.

Replay uses the real stream-json collector and Codex app-server session parser, with all
outgoing handshake data discarded in memory. Codex exec, Gemini and antigravity have no
request list and count as `none`.

The stored transcript contains the header and raw stdout/stderr interleaved without stream
markers. Replay feeds only complete single-line JSON objects with a string `type` or an
app-server `method`/`id`. Object-prefixed lines that fail this filter increment
`skippedNonEventLines` per CLI (and in totals and model buckets). General `malformed-stream`
evidence is unobservable from this mixed source and excluded. Replay complete-coverage
rates are therefore an upper bound: stdout malformed lines cannot be distinguished from
stderr noise in stored logs, whereas the live collector sees the stdout channel. An explicitly event-prefixed
broken line such as a cut-off `{"type":` is separately counted in `malformedEventLines` and
withholds coverage as `malformed-event-line`; it is never fed to either live parser. A
complete stderr object shaped like an event remains indistinguishable from stdout.

The writer retains 2 Mi characters of head and 2 Mi characters of tail. A log bearing its
elision marker, or reaching the conservative combined 4 MiB byte threshold, increments
`truncatedLogs` with coverage `unknown-truncated`. It never counts as complete, incomplete
or none, and contributes no request diagnostic counters. The byte threshold also refuses
large Unicode logs conservatively even if their character count is below the writer cap.
The counts describe retained evidence in the selected sample, not logs already expired or
recovered completions whose in-memory request evidence was lost.

`sameNameSideModelCandidates` identifies same-name ledger excess on the measured Haiku
titling family; `sameNameLedgerExcessRuns` catches other families too. These remain candidates,
since streams do not label a CLI-owned side call. The collector now accepts per-bucket
containment for same-name entries and records the excess; replay's `unobservedSameModelRuns`
counts only complete captures bearing those blocks. All three excess counters exclude
incomplete and truncated captures. A differently named alias still needs exact equality.
Other-model ledger-only titling was already ignored beside a corroborating main-model or
alias entry; this applies the same treatment when the side call shares the main model's name.
`absentModelUsageAcceptedComplete` counts a missing `modelUsage` key accepted as complete;
`emptyModelUsageAcceptedComplete` counts an explicitly empty object accepted as complete.
They are separate, mutually exclusive counters, both restricted to complete replay captures.
Their sum inventories accepted captures lacking ledger corroboration; the empty-object
counter alone does not measure that population. Null or other malformed ledger values are
neither absent keys nor empty objects.
Per main model, `sameModelExcess.histogram` counts complete captures bearing excess by
its aggregate prompt total `inputTokens + cacheReadTokens + cacheCreationTokens`. Buckets
are half-open at 0, 1,000, 10,000, 100,000, 200,000 and 272,000; the final bucket is unbounded
(`maxExclusive: null`). Output-only excess has a zero prompt and enters the first bucket;
exact ledgers with no excess enter none. `atOrAboveTierThreshold` counts complete runs whose
excess prompt total reaches 100,000 / 200,000 / 272,000, conservatively including equality
for inclusive tiers. These are aggregate potential-ambiguity bounds, not inferred request
sizes or a pricing decision; strict tiers still require `>` at pricing time.

`outputOnlyContradictoryRuns` counts conflicting duplicate requests with identical prompt,
model and TTL fields and differing output; it informs whether output comparison is too strict.
`killedFallbackRuns` counts nonzero-usage, no-result fallbacks with exit 137/143 or a finalized
null exit; active null-exit rows do not count as killed. `noResultFallbackRuns` includes other
exit codes, and `fallbackOutputUnknownRuns` counts the fallbacks stored with unknown output (every no-result fallback; it was `fallbackOutputZeroRuns`, the zero-output population, before output became unknown).

The retained Ollama recording proves assistant output values of 0 and completed result output
of 141. Its thinking counter is an estimate ending at 198. Without the result, 141 cannot be
reconstructed from this evidence; replay counts those runs as unknown output rather than manufacturing
an exact output count. That earlier coverage fix did not replay a real database.

MEASURED 2026-11-14 by the session, read-only across all 6,444 retained logs
(`TPR-S/measure-2.json`, before this containment change): claude-code had 2,748/3,153
complete captures. Main model `claude-haiku-4-5-20251001` had 0/191 complete, with 185
`model-usage-mismatch` runs. `sameNameSideModelCandidates` was 185 and
`sameNameLedgerExcessRuns` was 689 before the complete-only diagnostic gate.
`emptyModelUsageAcceptedComplete` and `outputOnlyContradictoryRuns` were both 0; the former
measured explicit empty objects only, not absent ledgers. Haiku main-model entries also
contain unobserved titling calls, so exact equality rejected them.

MEASURED 2026-11-14 by the session after containment (`TPR-S/measure-3.json`): claude-code
had 2,941/3,153 complete captures; Haiku main model `claude-haiku-4-5-20251001` had 178/191.
Claude-code `model-usage-mismatch` fell from 208 to 0. These replay coverage rates are upper
bounds for the retained sample because malformed stdout lines are unobservable in stored
mixed logs. The session's `unobservedSameModelRuns` / `sameNameLedgerExcessRuns` value 689
predates the complete-only gate and must not be read as a complete-run excess count.
The absent-ledger counter and excess magnitude inventory were added later; neither has
been measured against a real database in this fix. The measurements above are supplied
session evidence, not a new database run.

## Per-request tier computation and snapshots

`computeInvocationCost` keeps the untiered path byte-identical, with no `tier` key.
Tiered rates use complete process-local `RequestUsageCapture` evidence, whose types
live in shared pricing and are re-exported by the worker collector module. The worker
passes the capture into `resolveInvocationCost`; only the resulting cost snapshot is
persisted. Neither the request inventory nor recovery triggers new model calls.

A request's prompt is input + cache read + cache creation for exclusive-input CLIs,
and input alone for Codex/Gemini's inclusive convention. Pricing subtracts inclusive
cache reads and writes once. The highest crossed complete tier prices every bucket,
output included. A strict boundary uses `>`; LiteLLM xAI uses `>=`. OpenRouter x-ai
remains strict. No invocation total is used as an individual request size.

Complete captures reconcile each input bucket and all known output with whole-run
usage, request count, stable request ids, input convention and the priced model.
Mixed models, missing both request and whole-run proof, a steered run with multiple
result events, recovered completion without its request evidence, malformed streams and
unknown cache-write TTL stay unpriced, except for the base-only whole-run case below.
Observable 5m and 1h writes are priced separately; a missing required rate leaves
that bucket unpriced rather than applying another TTL's rate.

`InvocationCost.tier` records `state: 'exact' | 'unknown'` and a per-tier `split`.
The split groups native input/cache counts, known output, request counts and observed
cost by `aboveTokens` (null for base). On an unknown split, these are partial known
values, never a billable total. The cost is exact when every output is known, no output remains to allocate, or
all unknown-output requests share a tier (even with known-output requests in other tiers).
Equal output rates also determine the cost without inventing an allocation across tiers;
the split retains only observed output in that case. With exact prompts spanning tiers and unknown output
allocation, input cost stays exact and only remaining output is bounded by the
minimum/maximum applicable output rate. Known per-request output remains assigned.

Whole-run evidence is separate from request reconciliation. A valid run total below
the first reachable tier proves every request stayed at base; equality is base only for
strict boundaries. When only base rates are reachable and the TTL split is unknown,
cache writes use the invocation's configured TTL and base rate, matching untiered pricing.
An absent split or a wrapper's default-filled zero split beside positive writes is unknown;
a valid split still prices each TTL separately. A proven single request can use its entire run prompt above a threshold.
A multi-request total over a threshold never selects one tier; every potentially billable
bucket is bounded across reachable tiers, and a required null rate omits both bounds.

The channels provide these proofs:

- Claude stream-json (Claude Code, Grok and the Muse/OpenRouter/z.ai/Ollama wrappers)
  carries an independent `wholeRun` only for one valid result, an initialized intact stream,
  no malformed or contradictory request lines, and one observed model. Assistant usage can
  be zero or fail prompt reconciliation. A present billing ledger must reconcile the result's
  whole-run buckets for the main model or a corroborating alias; hidden same-name excess
  prevents this proof. Every observed request prompt must be at most the whole-run prompt.
  Request count uses the intact assistant-id inventory only when all observed usage reconciles
  with the result or every observed usage bucket is zero (the wrapper placeholder convention);
  otherwise it stays unknown. This enables the below-threshold rule independently of count,
  and the single-request rule only with that additional count evidence. Complete per-request captures still
  take the more precise path first.
- Codex app-server prices its fully reconciled request inventory. Mixed tiers are exact when
  each request reports output; gaps, bad watermarks or a malformed stream withhold proof.
- Codex exec JSONL carries `wholeRun` from one thread start and exactly one valid
  `turn.completed`, no malformed lines or failure, and its explicitly requested model. Its input includes cached tokens.
  It does not prove how many model requests occurred: even one turn or agent message is
  insufficient. It supports the below-threshold rule and conservative bounds above it,
  without a fabricated request count (an exact snapshot may have an empty split).
- Gemini's single-model stats envelope validates whole-run token buckets, cached input,
  any reported total, and a positive safe `api.totalRequests`. It supplies both proofs.
- Amp names no model in its stream, so it cannot establish the required single-model
  proof. Antigravity and plain-text channels also have no verified whole-run proof. These
  channels stay unknown for tiered computed pricing, as does recovery without retained
  process-local evidence.

Sequential sub-steps retain independent process boundaries in the in-memory capture's
`parts`: each part carries its own token totals, request inventory and whole-run proof.
The pricer first reconciles the sum of the parts' four token buckets with the invocation,
then prices each part independently under the rules above. It never selects a tier from
combined process totals or manufactures an aggregate whole-run proof. Two Codex exec
processes of 150,000 prompt tokens each both stay exact at base under a 272,000 threshold.
A missing request count stays unknown; it is never replaced with sub-step count.

The invocation is exact only when every part is exact and fully priced. Otherwise it stays
unknown: when every part has an exact cost or finite bounds, its low/high bounds are the
sums of those part costs/bounds. Equal aggregate bounds never promote an unknown part to
exact. Missing proof, token measurement or a required rate in any part omits the aggregate
bounds. A steered, malformed or recovered part cannot acquire proof from a sibling. Per-request
output allocation and observable cache-write TTLs remain local to their process. Nested
aggregates follow the same rules; mixed models never use another model's rates.

The sequential runner uses these boundaries for Codex, Gemini and Amp, including synthesis
and early-failure returns. Codex app-server fallback returns the exec process's evidence
because the abandoned transport accepted no turn. Mining fan-out creates separate invocation
rows, each priced in its own completion handler, so it does not combine request proofs.
Only the existing cost snapshot shape (summed tier splits and optional bounds) is persisted;
`parts` stays outside token_usage, raw trace and cost JSON. Old snapshots and leaf captures
remain readable without migration, backfill or repricing.

Threshold semantics follow the rate source: Anthropic's prompt includes input, cache reads
and cache writes and crosses strictly above 100,000; OpenRouter is strict for every vendor,
including x-ai, and feed-order overrides inherit absent keys per bucket before storage.
LiteLLM chooses the highest crossed full-prompt threshold with absent keys inherited from
base at parse time; its xAI vendor alone uses the inclusive “reaches” boundary. OpenAI's
“>272K input tokens” is treated as per-request, following LiteLLM and OpenRouter. This is
an assumption pending confirmation against a metered OpenAI usage export; the measured
local Codex usage is subscription and the risk is notional. Gemini's “<=200k / >200k”
boundary is strict, and cached tokens are assumed to count toward its prompt threshold,
as in LiteLLM's calculator. That cached-token interpretation is also an assumption.

Same-model ledger excess has no observed request size and never borrows a main
request's tier. Unknown excess output or TTL forbids bounds; fully known excess
buckets can only extend a conservative envelope over all possible rates. Every
required rate must be known for a finite envelope. Unknown coverage or a missing
required rate omits both bounds and renders unpriced.

An unknown split snapshots `source: 'none'`, `billable: false`, `costUsd: 0`, plus
`lowUsd`/`highUsd` only when proven. The task provider card and admin pricing page say
"prompt tier unknown" beside each invocation's individual range, or "unpriced" without
bounds. Ranges are never added to spend or subscription counterfactuals. The task
rollup caps the SQL aggregate at 50 invocations per provider group before building the JSON
array, carrying each id, model and individual bounds plus the uncapped unknown-tier count.
The task card labels that inventory and discloses any omitted count. Statistics rollups skip that
inventory and keep their existing payload and totals. Admin pricing lists at most 50 recent
unknown runs. Each row shows the owner's name or email and the invocation id's first eight
characters. Task details are owner-only, so only the viewer's own invocations link to a task.
The link's accessible label includes the full invocation id. Other ids appear as text with
the full id in the tooltip. The manual editor trims decimal rate prefills and parsed per-token rates
to 12 significant digits so ordinary decimal rates round-trip, and warns when tier-only manual
rates shadow the feed while leaving every base rate unknown.
`resolveCostDecision`, real-spend and notional SQL precedence remain unchanged.

No SQL migration or backfill is needed: both snapshots and rates already use jsonb.
Existing snapshots are immutable. To roll back, revert the code; old readers ignore
the retained tier key, and previously unknown snapshots stay unpriced. Any historical
re-snapshot would require a separate reviewed change. Administrators with older
manual rates for a tiered model should re-enter its tiers in the manual editor.

MEASURED 2026-11-17 with SELECT-only access: 1,213 stored invocations matched live tiered
models. Of the retained, replayable evidence, 222 Codex exec invocations were unknown under
the earlier tier implementation and are now exact at base; 41 Codex app-server invocations
remain exact. This is a hypothetical channel comparison, not a re-snapshot: zero stored
snapshots changed. The population also contains 143 missing token records, 237 missing logs,
six truncated logs and 214 runs whose reported-cost precedence avoids computed pricing.
Retained logs mix stdout and stderr, so replay cannot prove absence of arbitrary malformed
stdout lines; its proof count is an upper bound for retained evidence. No logs or invocation
ids were written to the measurement artifact.

## Task budget

P2.1b enforces a **stop-admitting budget** at 100% (owner decision, 2026-12-16).
A recorded token or real-plus-notional USD total at or above either enabled limit
holds fresh steps and unstarted invocations. Already-admitted calls finish and record
their usage normally: several calls admitted below the limit can overshoot it together.
This is not a hard invoice cap. P2.1c supplies web controls and alerts.

Migration `0262_task_budgets.sql` adds owner-keyed `user_task_budget_settings`
and appends nullable `tasks.budget_token_limit`, `budget_cost_limit_usd` and
`budget_parked_at`. The last column latches the budget hold independently of `paused_at`.
A missing settings row or both limits NULL means off; each NULL disables its
dimension. Existing tasks remain off. Each production task INSERT snapshots the
owner's defaults using scalar subqueries in that same statement, including plan
spawns, task-type drafts, KB authors and upgrade rollbacks. Changing defaults
does not change existing tasks. A create override replaces both dimensions;
explicit NULLs turn them off.

### Population and arithmetic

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
Finite fractional token totals are rounded up before comparison. A non-finite
total is unknown: the detail returns NULL for total tokens and the token band,
and coverage is partial.

Real and notional USD reuse `realCostRowSql` and `notionalCostRowSql`; their sum
is budget cost. The query keeps PostgreSQL numeric sums as decimal text, and the
pure `addBudgetUsd` / `evaluateTaskBudget` helpers use decimal integer arithmetic.
No display rounding, rate refresh or historical repricing occurs. Money is always
USD; a stored zero price remains a usable price. Each enabled dimension returns
the highest threshold reached: 0, 50, 75, 90 or 100. Disabled bands are NULL.
`exceeded` means either enabled dimension has reached 100%, including equality.

### Coverage

Missing usage contributes no invented tokens or dollars. The detail carries:

- `usageMissing`: started-and-ended invocations with no usage; unstarted cancelled
  reservations and queued calls do not enter this count.
- `unpriced`: ended invocations with recorded usage and no usable price, using `pricedCostRowSql`, not
  just `source = 'none'`. Missing snapshots with usable legacy reported prices
  remain priced, as do recorded zero prices. Unpriced runs add known tokens only.
- `inFlightCount`: started invocations with no end timestamp, whether or not a
  live usage snapshot is available.
- `outputUnknownCount`: ended invocations with recorded usage whose output is unknown; known buckets
  remain a lower bound.
- `unknownProviderCount`: recorded usage whose provider has been deleted. Retained
  cost snapshots still count, but lost legacy price/convention evidence is not guessed.

`partial` is true if any coverage count other than `inFlightCount` is nonzero,
or the token total is non-finite. A started invocation with no end timestamp
counts only as in-flight, not as unpriced or output-unknown; a normal running
call alone does not make coverage partial. Empty tasks have zero observed
totals and zero coverage counts; missing records never mean a run was free.
Live usage replaces the prior observation rather than incrementing a counter.
Normal CLI finalization writes final usage and `ended_at` together. Stop can stamp
`ended_at` before that final usage arrives; an end timestamp alone never proves
final usage is recorded. Enforcement reads recorded usage, and uses `inFlightCount`
to describe running calls rather than treating `partial` as an in-flight flag. Live writes require
`ended_at IS NULL`, so a delayed snapshot cannot overwrite the final usage.

### API

All routes use existing authentication and mutation-origin protection. Settings
use the authenticated user id; task routes require task ownership.

- `GET /user-settings/task-budget`: `{ tokenLimit, costLimitUsd }`, both NULL
  when the row is absent.
- `PUT /user-settings/task-budget`: replaces both defaults with an owner-scoped
  upsert. `tokenLimit` is a positive safe integer or NULL. `costLimitUsd` is a
  positive decimal **string**, at most four fractional places and at most
  `99999999.9999`, or NULL. Zero, negative and invalid limits return 400.
  The response returns the stored limits, with the same numeric text as GET.
- `POST /tasks`: optional `budget: { tokenLimit, costLimitUsd }` overrides defaults.
- `PATCH /tasks/:id/budget`: sets or clears either supplied dimension, preserving
  an omitted one; at least one is required. Returns the saved limits. It changes
  no task lifecycle state or park marker. A foreign or missing task returns 404.
- `GET /tasks/:id`: read-only top-level `budget` object containing `tokenLimit`,
  `costLimitUsd`, `totalTokens`, `realCostUsd`, `notionalCostUsd`, `costUsd`,
  `tokenBand`, `costBand`, `exceeded`, `partial`, all five coverage counts above,
  and `parkedAt` (the latch for live tasks, NULL for completed/cancelled/failed tasks). USD totals are exact decimal
  strings, not formatted display values. If budget loading or evaluation fails,
  the route logs a sanitized warning and returns `budget: null` with HTTP 200;
  the rest of the task detail remains available.

### Web UI

Settings → Task budget edits both per-user defaults; empty fields disable their
dimension. The new-task form loads defaults independently of repositories; a
failure leaves empty editable fields and a non-blocking note. It sends both limits
together as a `budget` override only when a field differs from its prefill; otherwise
the server snapshots current defaults at creation. Late defaults never overwrite an
explicit edit; they fill untouched fields and record the full prefill. The create
schema requires both dimensions, so an override while defaults are unavailable
requires both fields to be explicitly set or cleared; an untouched form omits
the override. Task detail shows exact observed tokens/USD and display-only usage
percentages (bars clamped to 0–100%, text floored to two decimals and uncapped);
warning tones still use the
server-evaluated bands. A null budget renders no meter. Live-cost coverage copy uses
`inFlightCount > 0`; `partial` separately describes unknown usage or prices. The
shared Escape-dismissible Dialog PATCHes both dimensions in one request and resets
when figures become unavailable or the task becomes terminal. Dialog and settings
forms show shared-schema errors inline, including native-invalid token inputs. A live
task row's `budgetParkedAt` shows the hold and enables Resume even with a null budget,
respecting locked administrator pauses; Pause is absent while held. A 409
`task_budget_exceeded` displays its current figures inline. List
badges and sidebar tones treat the raw `budgetParkedAt` marker as paused on live
tasks. List filtering still uses the API's existing pause predicates.

### Enforcement and recovery

`reconcileTaskBudget` reuses the query and pure evaluator above. An exceeded live
task sets `budget_parked_at` only while NULL and records one `task.budget_parked`
event in the same transaction. Its version-1 payload carries used tokens/USD,
limits, partial coverage, in-flight count and an optional triggering invocation id;
no prompt or credential data. Limit edits racing the latch require a new evaluation.
A manual/admin pause and budget hold coexist. Neither clears the other.

A queued invocation whose evaluation throws records `task.budget_unreadable` with
version 1, its invocation id and `safeErrorMessage` text. Its BullMQ job data keeps
`budgetUnreadableEventId` for that hold episode, persisted before insertion as the
event primary key; repeated polls and redelivery use `ON CONFLICT DO NOTHING`.
A successful budget evaluation on an unpaused, unlatched task clears the marker. Parallel queued
invocations each report their own episode. Observation failures warn and still
defer, retrying the same event id when possible. Activity labels the event and
shows its safe error payload. The unreadable hold does not set `budget_parked_at`
or borrow its exceeded-limit banner, and requires no migration.

Fresh steps, including START's first step, compose with `resolvePause`; the normal
`writeFencedPark` and delayed advance chain own the wait. Existing form/CLI
continuations retain their status, replies and reservations. Every execution kind
and summary reaches the common invocation admission before `started_at`, including
direct calls without a queue token. The INVOKE processor retains its lane until
its `finally` releases it. A held queued invocation uses `moveToDelayed` and
`DelayedError`; an absent token or refused defer throws a retryable admission error
outside outcome handling, leaving the invocation and reservations unstarted.

The existing start CAS also tests the task latch in its UPDATE (terminal tasks
are exempt). No new task-row lock, usage-publication serialization or lock-order
change is added. Successful and failed finalization reconcile after usage commits;
a sanitized warning on reconciliation failure cannot rewrite the outcome or rerun
the call. The next admission recomputes independently, covering a crash in that gap.
Completed, cancelled and failed tasks are exempt from the budget gate. Late summaries
on completed/cancelled tasks still record usage; queued invocations on failed tasks
remain refused, including summaries.
Their historical latch remains stored, hidden in `budget.parkedAt`.

Owner task Resume recomputes a held budget using the current limits. Equality or
excess returns 409 `task_budget_exceeded` with current budget figures, rolling
back the clear. Raising or clearing limits and pressing Resume clears the latch
and records `task.budget_resumed`; PATCH alone never clears it. Existing admin-pause
authorization still applies, and neither Resume nor enforcement resets a step,
bumps an epoch, kills a call or refunds spend. Existing deferred jobs/advances resume
on their ordinary polls. Budget-held runtime runners follow paused runners' settled
checks and grace, including the final fence before reclamation. List/detail slot-wait
badges are suppressed during the hold.

Rollback must first disable new opt-ins and release or settle held tasks using a
capable worker/API. Older workers ignore the latch and cannot preserve expected holds.
Retain the additive migration, columns and events.
Applied migrations are never removed or edited. Pure threshold/schema controls,
route controls and the gated `api/test/task-budget-db.test.ts` pin these contracts.
The gated file runs under `TASK_BUDGET_TEST_URL` against `task_budget_test` only
and is registered in CI. It uses no development database or model provider.

The gated `worker/test/task-budget-admission-db.test.ts`, under
`TASK_BUDGET_ADMISSION_TEST_URL` against `task_budget_admission_test`, checks the
real start CAS, concurrent overshoot, fresh-step/START parking and reconciliation.
It uses promise barriers and its own throwaway PostgreSQL, never a dev service.

`queues/cli-exec/invocation-completion.ts` provides the pure `calculateInvocationCost` over
supplied auth mode, model key, usage/request evidence, cache TTL and selected rate row. The
production `resolveInvocationCost` still resolves the same live provider, TTL, feed gate and
rate precedence before calling it. `calculateInvocationCompletion` preserves the handler's
write projection from its supplied outcome, final error, assignments, cost and duration;
the handler owns timestamps, transactions and all task effects. Neither calculation opens
a store or refreshes rates, and existing snapshots are unchanged.
