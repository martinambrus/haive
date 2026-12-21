# Step benchmark suite: models and efforts measured through Haive, one step at a time

> Implementation review: 2026-11-12 against `3426c8c34`; corrections are folded into the relevant sections.
>
> **P0 items 1–3 and 6 measured on 2026-12-15; items 4 and 5 owed.** Historical token/time
> estimates and the proposed first matrix are recorded below; allowance calibration and the P2
> fixture scale factor remain owed. P0 gates the scope of P1-P5; approval is owed before P4.
> Decided with the owner 2026-10-20: no end-to-end benchmark, k=2 by default, an easy modern
> fixture repository instead of the 2008 one, no DDEV task (a micro DDEV fixture at most, see P3).
> Decided with the owner 2026-11-12: the fixture becomes a topic **pack** a user can author for any
> area (P2), results and packs are shared through GitHub and accepted into the repository (P7), and
> a benchmarks module stores local and accepted results and computes per-topic reports (P6).
> Decided with the owner 2026-12-16: bring the blind rationale-fact judge forward from P3;
> calibrated verdicts count in grades, phrase matching is withdrawn, and structural evidence
> stays deterministic. Cross author/contestant families, add a shared Gemini-authored third pack,
> and qualify a fourth-family judge through Ollama Cloud (see P2, P3 and **Decided**).

## Context

The benchmarks in `benchmarks/` (README, onboarding and full-workflow comparisons from 2026-07 to
2026-09) ran whole tasks end to end on one 2008 PHP repository: a README task, a full onboarding
with KB generation, and a DDEV task. Six problems make them unfit to compare models:

- **Too slow and too expensive to repeat.** Even the README task, run as a bugfix workflow, goes
  through many steps and takes hours. Monthly subscriptions run out of 5-hour and weekly allowances
  long before a matrix completes.
- **No noise baseline.** Each configuration ran once. Re-runs gave different output, sometimes very
  different, so a difference between two models cannot be told apart from the difference between two
  runs of one model.
- **Uneven samples.** Steps that repeat inside a run (fix-loop rounds, per-topic mining) got several
  samples; most steps got one.
- **Compounding variance.** A step's input is the previous steps' output. Two runs that diverge at
  step 2 feed different inputs to every later step, so a later step's comparison measures the chain,
  not the model.
- **The 2008 repository cost most of its time on outdated dependencies.** That is environment pain,
  not model skill, and it spends tokens without separating models.
- **One input measures one area.** Any fixture measures a model on its own stack and domain only. A
  result on a PHP app says nothing about Rust or data pipelines, so a single built-in fixture would
  answer only the question its author happened to pick.

What the owner wants measured: **models and effort levels running inside Haive** — the real step
code, CLI adapter, sandbox, agent rules and retrieval — not models on arbitrary prompts. A result is
"model M at effort E does step S this well, through Haive".

## Approach

Benchmark single LLM steps on **frozen inputs**. A fixture holds everything one step reads when its
`llm` phase, or one of its mining agents, is dispatched. A runner restores the fixture, runs only
that dispatch (and `apply`, where the output is files), grades the result, and records it. Upstream variance cannot reach the
step, one run takes minutes, and the matrix can be sized to a weekly allowance.

Fixtures come in **packs**, one per topic (P2): a fixture repository, task statements, an answer key
and the captured step fixtures, frozen and hashed. A user who wants to know how models do on Rust,
or on Drupal migrations, authors or downloads a pack for it and runs the matrix on that pack. A
topic is never applied live to a run: a run's input must be identical across cells, repeats and
users, or the grades, the A/A floor and every shared comparison lose their meaning.

What exists to build on:

- `task_steps.detect_output` and `task_steps.output` (`packages/database/src/schema/tasks.ts`),
  `cli_invocations.prompt`, `dispatch_prompt`, `token_usage`, `cost`, `model_identity`,
  `duration_ms`.
- `cli_invocations.effort` (jsonb `{ level, source }`) records the effort that actually reached
  the CLI and where it came from (`step`, `provider`, `scale_max`, `dropped`, `none`); NULL on
  legacy rows. `task_step_cli_choices.effort_level` holds only the current choice per (task, step,
  role), and its next write erases the history. Adapters turn the level into the CLI's own lever
  (`effortEnv`, e.g. `CLAUDE_CODE_EFFORT_LEVEL` in `cli-adapters/claude-code.ts`; codex passes
  `effort` to the app-server turn in `queues/cli-exec/exec-core.ts`).
- `CLI_DISPATCH_STEPS` (`packages/shared/src/step-engine/types.ts`) lists every step that
  dispatches a CLI, asserted against the worker registry at boot.
- `refactoring-economics-lessons` D2 proposes one replay harness for its P1 and `parsimony-lessons`
  P3. This plan's runner is a third user of the same harness: those replay a past invocation with
  a different tree or model, and this one replays a captured fixture with a different model or
  effort. Build one harness, not three.

## P0 — Token and time estimates, on the machine with the benchmark tasks

Run before anything is built. Every query reads only successful runs, by the step runner's own
predicate (`step-runner.ts`): `ended_at IS NOT NULL`, `exit_code = 0`, `trim(error_message)` null or
empty, plus `superseded_at IS NULL`. Exit code alone is not enough: a codex app-server run or a
stream without a success result can exit 0 with an error recorded, and such partial runs would
understate tokens and time. Historical killed-run usage predates the per-message fallback fix
(`assistantUsageByMessage` in `queues/cli-exec/stream.ts`); exclude those partial attempts from
the successful-run cost pilot, but report their count and spend separately when estimating the
full matrix budget. A matrix result itself must retain failures and unknown outcomes.

1. **Per-step cost table.** For every step id in `CLI_DISPATCH_STEPS` that has rows: number of
   invocations, median and p80 of input, output, cache-read and cache-write tokens, wall time as
   `ended_at - started_at` (the expression `modules/statistics/src/routes.ts` uses, since
   `duration_ms` is null on some successful rows), and `cost.costUsd` only on priced snapshots (`source != none`), separated into real and
   notional. Missing/unpriced snapshots are unknown, never zero-price samples. Group by step id, CLI provider,
   model, and effort. Model is `coalesce(model_identity.served, model_identity.requested)`, else
   `unknown`: codex `exec` records only `requested` and its app-server records `served` only on a
   reroute (`docs/architecture/cli-adapters.md`), so grouping on `served` alone would merge every
   codex model into one bucket. Effort is `unrecorded` where the `effort` column is NULL (legacy
   rows), else `effort->>'level'` together with `effort->>'source'`: a recorded null level with
   source `none` (the CLI has no knob) or `dropped` (the CLI ran its own default) is a known
   setting, not missing history. Samples come only from rows with a
   `task_step_id`: those are the dispatches the runner repeats. Recap invocations
   (`summary_for_step_id`, `docs/architecture/step-summaries.md`) are not samples; they go into a
   separate per-step spend total, attributed by `coalesce(task_step_id, summary_for_step_id)` as
   the statistics rollups do, used only for the check below. Never join `task_step_cli_choices` for effort: it holds only the current
   choice and would relabel earlier runs.
2. **Count rows with unrecorded effort or unknown model.** Such rows stay in their own buckets,
   never guessed. If most of a step's history is unknown, that step's
   effort comparison waits for P4's own runs.
3. **Repeat counts.** Per step: invocations per task (one, a few, or fan-out). Fan-out steps (agent
   mining, DAG execute, per-topic knowledge acquisition) are benchmarked per unit (one agent, one
   topic, one issue), never whole.
4. **Allowance per token.** The subscription allowance is not published in tokens. Measure it: read
   the 5-hour and weekly usage before and after one known run and divide (the memory
   "weekly usage not visible" notes the read needs `display.externalUsageWritePath`). One ratio per
   provider subscription in use (Claude, Codex, others).
5. **Scale factor for the new fixture.** Historical numbers come from the 2008 repository and
   overstate a small fixture. After P2 exists, run each candidate step once on it at a middle effort
   and take `tokens(fixture) / median tokens(history)` per step. Until then, use history as a sizing heuristic to rank steps by cost, with uncertainty;
   it is not a guaranteed upper bound for another fixture or model.
6. **Matrix size.** Per step: `models × efforts × fixtures × k × median tokens(step, model, effort)
   × scale factor`, k = 2 plus an expected 20% third runs (P4). Sum over steps, convert with step 4's
   ratio to weeks of allowance, and write the table into this plan's **Decided** section.

**Check.** The table covers every step that has rows; for one step, sample spend plus recap
spend agrees with that step's sum on the statistics page for the same window; the allowance ratio is measured, not
assumed.

**Output.** Steps chosen for the first matrix, ranked by cost and by how much a weak result there
hurts later steps. Approval owed on the total before P4 runs.

Candidate steps, to be cut down by P0: onboarding `01-env-detect`, `06_5-agent-discovery`,
`08-knowledge-acquisition` (one topic), `09_5-skill-generation`, `10_8-plan-build` or plan-build
`01-plan-build`; workflow `00-triage`, `04-phase-0b-pre-planning`, `07-phase-2-implement`,
`08c-code-review`, `10-gate-3-commit` (message). Not benchmarked: model-health canaries,
`01e-external-kb-sync`, `01f-external-plan-sync`, `13-pr-wait`, `01a-app-boot`.

P0 includes A/A pilots, two fact-judge calls per judged unit/output, live calibration (at least
14 calls/unit/judge configuration, plus declared bias-control variants), adaptive runs, fixture
capture and failed/unknown attempts in the allowance/time budget; the contestant-call formula
alone omits them. Cached calibration adds no calls while all semantic/configuration pins match.
A subscription usage delta is a
noisy, provider-specific observation (different token buckets and concurrent usage consume limits
differently), not a stable tokens-to-weeks conversion. Record the measurement window and concurrent
usage, and report a range. No token-history machine or scratch transcript is required for a reader
to implement P1: persist the chosen pilot table here before running the matrix.

**Build order** (S-labels are the T836 prerequisite slices on the board). P0 → minimal P6 schema/module and pack codec (S1) → P1 capture/isolated runner
(S2/S3) → P2 packs (S4) → P3 structural graders/oracle readiness and protected execution (S5a/S5b)
and calibrated cross-family fact judge (S5c) → P4 pilot/matrix → P1b prompt A/Bs (they need P4's floors) →
P5/P6 views → P7 sharing. P1 writes P6's
store, so P6's storage is a prerequisite, despite its section number. P4's cost approval remains
separate from this documentation review. Pure judge protocol, controls, storage and offline
reduction can precede S3; live calibration and judging require S3's runtime/auth/resource seams.
T836's graded matrix requires S5a structural/oracle readiness, S5b protected execution, S3
isolation, and S5c calibrated cross-family fact verdicts; zero-call structural diagnostics may
proceed beforehand. Optional pairwise prose preferences stay deferred and outside grades.

## P0 results (2026-12-15)

**Items 1–3 and 6 measured; items 4 and 5 owed.** SELECT-only metadata queries ran through
`docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' haive-postgres psql -X -U haive -d haive -v ON_ERROR_STOP=1 -At`.
The exact statements are committed in [`benchmarks/step-benchmark-p0.sql`](../../benchmarks/step-benchmark-p0.sql).
Raw aggregate outputs and the derived tables are retained on the measuring machine only, in the
untracked `.claude/tmp/codex-run/SB-P0/` (`query-output.jsonl`, `aggregates.json`); the SQL regenerates them.
No prompt, reply, form, task title, task path, user identity or secret was read; no model ran.
The main report, including both sides of reconciliation, uses one statement snapshot.

**Window and population.** All available history with invocation `created_at < 2026-12-16 00:00:00 UTC`;
first creation 2026-06-11 10:51:01.048674 UTC, invocation starts 2026-06-11 10:51:01.090
through 2026-12-13 19:55:03.281 UTC. There are 16,083 invocations: 13,109 directly linked,
15 recap-only and 2,959 unattributed (outside step totals). The unattributed rows were all created
2026-06-19 to 2026-08-31 and carry neither a step id nor a recap step id (cause not confirmed);
2,825 of them meet the success predicate, with about 88M normalized tokens, under 1% of the known
tokens below, and 187 record both an effort and a model. Having no step id, they are outside every
step total and matrix cell; a matrix cell with a history n of 1 to 4 could move if they could be
attributed. Of the linked dispatches, 8,938 meet
the success predicate and 4,171 do not: 3,787 superseded and 384 other failed/partial/unfinished
attempts. Of 15 attributed recaps, 12 are current and 3 superseded. All 13,124 attributed rows
resolve to 53 step ids; 51 have successful samples and two have exclusions only. This includes
legacy, module and custom step ids outside today's `CLI_DISPATCH_STEPS`, rather than dropping
history to match the current registry. All 636 invocations without a start remain in the
inventory; none is a successful sample. Successful starts span the same bounds above.

Of 8,938 samples, 8,905 have token usage, all have both timestamps, and 33 have no recorded
usage/output. Known normalized tokens sum to **9,629,410,648**, a partial total because of those
33 missing measurements. There are also 576 successful rows whose provider was deleted and
whose CLI kind is now unknown: the shared normalizer treats unknown input as exclusive, so
these legacy totals may overcount cached reads if those rows were actually inclusive reporters.
No provider kind was guessed. Priced snapshots cover 1,943 samples: notional **$1,825.81807875**;
there are no billable priced sample observations. The other 6,995 are unknown-price samples,
not free calls. Excluded attempts have 302 priced snapshots totalling notional **$390.82292341**
and 3,869 unknown prices. Current recaps have 10 priced snapshots totalling notional
**$0.00961862** and two unknown prices. Historical killed-run token/cost snapshots are retained
as stored and may predate usage fixes; their waste totals are observations, not a calibrated
failure surcharge.

### Expressions checked against schema and statistics

Each expression below was verified before the first database query. References name the source
lines in this branch; quoted excerpts are the expressions followed, not inferred column names.

| Measurement | Verified expression and source |
| --- | --- |
| Step and provider | `task_steps.step_id`: `packages/database/src/schema/tasks.ts:523`; joins through `task_id`, `task_step_id`, `summary_for_step_id`, `cli_provider_id`: `tasks.ts:938–951`. CLI kind is `cli_providers.name`, not its label (`packages/database/src/schema/cli-providers.ts:59`). Unresolved provider kind stays `unknown`. |
| Success | `ended_at IS NOT NULL AND exit_code = 0 AND nullif(trim(error_message), '') IS NULL AND superseded_at IS NULL`; columns in `tasks.ts:954,1123–1127`, failure logic `packages/worker/src/step-engine/step-runner.ts:882–887` and superseded filter `:864`. Error copy is used only in this predicate. |
| Sample versus recap | Samples require `task_step_id IS NOT NULL`; spend attribution is `coalesce(task_step_id, summary_for_step_id)` (`modules/statistics/src/routes.ts:1178–1180`; schema `tasks.ts:941–947`). Recaps are the recap-only rows, kept separate, including failed current recaps; superseded recaps stay out of current recap spend. |
| Model | `coalesce(model_identity ->> 'served', model_identity ->> 'requested', 'unknown')`, keys from `tasks.ts:1076–1087`. Statistics' model grouping uses only `->> 'served'` (`routes.ts:1162`); P0 deliberately uses its specified requested fallback, as the Codex channel description requires (`docs/architecture/cli-adapters.md:17`). No provider's current configured model or billing key substitutes for history. |
| Effort | `CASE WHEN effort IS NULL THEN 'unrecorded' ELSE coalesce(effort ->> 'level', 'null') \|\| '/' \|\| coalesce(effort ->> 'source', 'unknown') END`, keys from `tasks.ts:1104–1107`. A recorded `null/none` is known; a dropped/defaulted setting remains distinct. No current-choice table is joined. |
| Tokens | Raw `inputTokens`, nullable `outputTokens`, optional `cacheReadTokens`, optional **`cacheCreationTokens`** (the cache-write bucket), from `tasks.ts:983–994`; bucket SQL `routes.ts:1203–1210`. Optional cache buckets are zero only when a usage record exists; an absent usage record stays unknown. |
| Total tokens for ranking and sizing | `freshInput + coalesce(output, 0) + cacheRead + cacheCreation`; fresh input is `greatest(0, input - cacheRead)` for Codex/Gemini and input otherwise (`packages/shared/src/stats/tokens.ts:73–95`, `packages/shared/src/cli-providers/model-pricing.ts:501`). Raw input percentiles below retain the provider convention; totals remove inclusive cache reads once. Missing output makes a known-bucket total a lower bound; absent usage is not a zero-token sample. |
| Wall time | `greatest(0, extract(epoch from (ended_at - started_at)))` seconds, with a guard requiring both timestamps. Statistics uses the same difference in milliseconds (`routes.ts:1158–1160`), not nullable `duration_ms` (`tasks.ts:1121,1124–1125`). |
| Snapshot cost | `(cost ->> 'costUsd')::numeric` only where `source <> 'none'` and `billable` identifies real versus notional (`tasks.ts:1019,1034–1037`). Missing/unpriced costs remain null. Statistics' cost helpers additionally accept legacy reported costs (`packages/shared/src/stats-server/cost.ts:34–48,88–102`); those are intentionally outside pilot pricing. |
| Window and statistics population | Invocation `started_at >= from AND started_at < to` for the 30-day check (`routes.ts:1148–1154`), with `superseded_at IS NULL` and either attribution (`routes.ts:78–85`). `tasks` is joined; install-wide `allUsers=true`, no repository/class/provider facets, no identity is emitted. |
| Percentiles and repeats | `percentile_cont(0.5)` and `percentile_cont(0.8)`, interpolated and ignoring null observations, over individual successful dispatches; repeat counts group internally by `(task_id, step_id)` and emit only counts/percentiles. No task id is printed. Modes are schema enum `tasks.ts:64–68` through column `:951`. |
| Allowance inventory | Only `count(*)` and `count(distinct provider_id)` over `usage_window_snapshots`; one current row per provider is enforced by `packages/database/src/schema/usage-window.ts:20–46`. |

### Item 1: top 25 step / CLI / model / effort groups

Ordered by summed normalized tokens, not dollars with missing prices. Token and seconds columns
are **median / p80**; `n / usage / priced` states sample, token-record and priced-snapshot counts.
USD is **real / notional**. `—` means no priced observation for that side, never a zero price.
Medians/p80s ignore missing values; fractional tokens arise from interpolation, not fractional
recorded tokens. The SQL/evidence retains all 422 groups, including the 397 below this display cut.

| Step | CLI | Model | Effort/source | n / usage / priced | Total tokens | Input p50/p80 | Output p50/p80 | Cache read p50/p80 | Cache write p50/p80 | Seconds p50/p80 | USD real/notional | Notional USD p50/p80 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `07b-phase-4-validate` | codex | unknown | unrecorded | 589 / 589 / 0 | 2,330,149,485 | 1,870,000 / 6,916,974.8 | 16,975 / 32,652.0 | 1,711,232 / 6,544,742.4 | 0 / 0 | 411.2 / 1,041.6 | — / — | — / — |
| `07b-phase-4-validate` | claude-code | unknown | unrecorded | 574 / 574 / 0 | 715,273,956 | 40.5 / 186.4 | 12,429 / 26,703.2 | 611,942 / 1,765,564.8 | 49,158 / 82,775.4 | 176.8 / 378.9 | — / — | — / — |
| `07-phase-2-implement` | claude-code | unknown | unrecorded | 240 / 240 / 0 | 607,145,721 | 69 / 454.4 | 13,799.5 / 35,604.6 | 1,066,174 / 4,040,995.2 | 58,999 / 111,050.4 | 238.9 / 648.2 | — / — | — / — |
| `08c-code-review` | claude-code | unknown | unrecorded | 930 / 930 / 0 | 476,986,853 | 26 / 110.2 | 7,627 / 16,472.2 | 280,148 / 657,025 | 35,555 / 64,640.2 | 109.9 / 264.5 | — / — | — / — |
| `08c-code-review` | codex | unknown | unrecorded | 490 / 490 / 0 | 456,875,462 | 290,113.5 / 969,988.0 | 3,567 / 10,207.4 | 225,408 / 857,420.8 | 0 / 0 | 102.3 / 264.8 | — / — | — / — |
| `07b-phase-4-validate` | ollama | unknown | unrecorded | 245 / 245 / 0 | 355,859,713 | 685,165 / 2,118,952.2 | 11,476 / 18,942.2 | 0 / 0 | 0 / 0 | 193.1 / 323.4 | — / — | — / — |
| `07-phase-2-implement` | codex | unknown | unrecorded | 116 / 116 / 0 | 306,161,951 | 1,107,107 / 3,254,349 | 9,120 / 16,998 | 998,528 / 3,088,384 | 0 / 0 | 255.4 / 471.0 | — / — | — / — |
| `07-phase-2-implement` | ollama | unknown | unrecorded | 93 / 93 / 0 | 275,411,241 | 1,269,193 / 3,777,987.4 | 10,927 / 21,498.8 | 0 / 0 | 0 / 0 | 215.2 / 423.4 | — / — | — / — |
| `09_5-skill-generation` | claude-code | unknown | unrecorded | 181 / 181 / 0 | 200,479,040 | 50 / 5,501 | 27,469 / 45,537 | 818,479 / 1,368,037 | 58,714 / 93,172 | 421.3 / 602.1 | — / — | — / — |
| `06c-dag-execute` | codex | unknown | unrecorded | 72 / 72 / 0 | 173,182,562 | 1,480,669.5 / 3,267,616.0 | 12,920.5 / 28,961.6 | 1,369,856 / 3,074,252.8 | 0 / 0 | 393.8 / 711.5 | — / — | — / — |
| `01-plan-build` | claude-code | claude-opus-5 | high/provider | 223 / 223 / 223 | 172,106,324 | 12 / 18 | 15,056 / 17,949.2 | 515,858 / 854,810.2 | 103,451 / 153,164.8 | 238.1 / 282.3 | — / 423.391764 | 1.8041485 / 2.5633167 |
| `07b-phase-4-validate` | codex | gpt-5.6-sol | unrecorded | 8 / 8 / 8 | 166,871,209 | 19,905,379.5 / 29,593,020.2 | 65,690.5 / 89,807.4 | 19,072,128 / 28,733,747.2 | 0 / 0 | 2,355.1 / 4,413.1 | — / 123.416408 | 15.7549515 / 22.1098366 |
| `09-qa` | claude-code | unknown | unrecorded | 45 / 45 / 0 | 149,515,702 | 214 / 3,467.0 | 21,288 / 30,940.6 | 2,080,157 / 5,035,792.8 | 96,124 / 194,869.2 | 414.0 / 611.5 | — / — | — / — |
| `08c2-code-audit` | codex | unknown | unrecorded | 30 / 30 / 0 | 129,395,577 | 1,282,970 / 5,374,264.4 | 11,721.5 / 24,872.2 | 1,059,200 / 4,984,371.2 | 0 / 0 | 320.9 / 779.9 | — / — | — / — |
| `08c-code-review` | ollama | unknown | unrecorded | 192 / 192 / 0 | 116,015,643 | 400,219.5 / 754,130.2 | 9,921 / 16,770.6 | 0 / 0 | 0 / 0 | 141.8 / 286.4 | — / — | — / — |
| `08c-code-review` | codex | gpt-5.6-sol | unrecorded | 26 / 26 / 26 | 113,439,228 | 975,297.5 / 6,646,189 | 7,620.5 / 36,394 | 866,304 / 6,277,120 | 0 / 0 | 282.0 / 1,278.0 | — / 96.858291 | 1.222997 / 6.075725 |
| `07b-phase-4-validate` | codex | gpt-5.6-sol | xhigh/provider | 21 / 21 / 21 | 84,692,741 | 3,411,927 / 5,352,736 | 24,283 / 33,919 | 3,199,232 / 5,154,816 | 0 / 0 | 693.0 / 929.4 | — / 59.1302152 | 2.6594816 / 3.8350864 |
| `08c2-code-audit` | claude-code | unknown | unrecorded | 93 / 93 / 0 | 82,039,893 | 34 / 323.2 | 14,468 / 34,795.4 | 555,120 / 1,034,516.6 | 56,113 / 85,844.0 | 195.4 / 499.7 | — / — | — / — |
| `08-knowledge-acquisition` | claude-code | unknown | unrecorded | 45 / 45 / 0 | 81,364,827 | 76 / 2,941.6 | 32,898 / 49,870.2 | 1,219,576 / 2,152,822.0 | 95,375 / 142,386.4 | 536.6 / 753.2 | — / — | — / — |
| `03-phase-0a-discovery` | claude-code | unknown | unrecorded | 188 / 188 / 0 | 73,563,542 | 16 / 149.6 | 5,365.5 / 15,359.2 | 287,692.5 / 515,214.8 | 32,135.5 / 57,273.2 | 109.1 / 222.0 | — / — | — / — |
| `06c-dag-execute` | codex | gpt-5.6-sol | high/provider | 26 / 26 / 26 | 71,019,567 | 2,415,811.5 / 3,748,366 | 13,013 / 16,820 | 2,325,120 / 3,618,048 | 0 / 0 | 827.6 / 1,434.7 | — / 45.1081272 | 1.553074 / 2.4349712 |
| `06c-dag-execute` | codex | gpt-5.6-sol | xhigh/provider | 19 / 19 / 19 | 69,918,335 | 2,787,195 / 5,627,959.4 | 16,025 / 26,754.8 | 2,601,984 / 5,409,843.2 | 0 / 0 | 464.6 / 741.1 | — / 46.714524 | 2.1860976 / 3.51045504 |
| `01-plan-build` | grok | grok-4.6 | null/none | 71 / 71 / 71 | 61,141,601 | 145,610 / 223,076 | 27,327 / 32,330 | 641,152 / 947,456 | 0 / 0 | 455.7 / 530.4 | — / 10.10581558 | 0.14305432 / 0.179945 |
| `03-phase-0a-discovery` | codex | unknown | unrecorded | 90 / 90 / 0 | 57,479,921 | 334,153.5 / 790,227.0 | 4,177.5 / 8,042.0 | 262,272 / 694,092.8 | 0 / 0 | 110.2 / 196.1 | — / — | — / — |
| `05-phase-0b5-spec-quality` | claude-code | unknown | unrecorded | 88 / 88 / 0 | 51,943,173 | 18 / 40.8 | 11,701.5 / 34,091 | 358,011.5 / 743,165.8 | 37,144 / 81,048.8 | 183.6 / 423.8 | — / — | — / — |

Cost distributions use priced observations only, split by billability; no real-priced samples
exist in these 25 groups, so only notional cost medians/p80s have values. The SQL/evidence retains
both sides' distributions for every group.


### Item 1: complete per-step rollup, including excluded attempts and recaps

All 53 step ids with attributed rows, ordered by successful known tokens. USD pairs are
**real / notional**, with `—` for no priced observations. `Excluded S/F` splits superseded
attempts from current failed/partial/unfinished attempts; the adjoining spend includes both,
kept outside success samples. `P` is priced snapshots, so an excluded/recap spend beside
`P < n` is only its priced portion. Current recaps are not samples. Superseded recap counts
are disclosed separately below the table. These historical totals are not price forecasts.

| Step | Success n | Known tokens | Priced/n | USD real/notional | Excluded S/F | Excluded USD real/notional | Recaps n | Recap USD real/notional |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `07b-phase-4-validate` | 1,667 | 3,829,438,030 | 162 / 1,667 | — / 305.4013192 | 699 / 9 | — / 7.22087025 (P=6) | 0 | — / — (P=0) |
| `08c-code-review` | 2,144 | 1,405,992,754 | 374 / 2,144 | — / 284.0648322 | 1,168 / 193 | — / 16.8007768 (P=26) | 0 | — / — (P=0) |
| `07-phase-2-implement` | 575 | 1,327,424,434 | 67 / 575 | — / 53.7184842 | 151 / 4 | — / 1.2626005 (P=3) | 0 | — / — (P=0) |
| `06c-dag-execute` | 174 | 380,947,854 | 78 / 174 | — / 127.0203646 | 125 / 18 | — / 77.5369488 (P=32) | 0 | — / — (P=0) |
| `09_5-skill-generation` | 391 | 374,699,815 | 39 / 391 | — / 57.8219893 | 470 / 0 | — / 7.99173125 (P=6) | 0 | — / — (P=0) |
| `08c2-code-audit` | 198 | 328,209,564 | 29 / 198 | — / 55.0461127 | 131 / 2 | — / — (P=0) | 0 | — / — (P=0) |
| `09-qa` | 101 | 308,944,328 | 11 / 101 | — / 21.9944151 | 48 / 1 | — / 33.45484765 (P=12) | 0 | — / — (P=0) |
| `01-plan-build` | 423 | 281,007,802 | 385 / 423 | — / 478.91937078 | 144 / 70 | — / 157.538483 (P=106) | 0 | — / — (P=0) |
| `03-phase-0a-discovery` | 536 | 231,587,420 | 106 / 536 | — / 67.6981506 | 223 / 12 | — / 14.7353285 (P=17) | 0 | — / — (P=0) |
| `08-knowledge-acquisition` | 109 | 191,172,110 | 11 / 109 | — / 27.744432 | 47 / 2 | — / 4.450012 (P=1) | 0 | — / — (P=0) |
| `05-phase-0b5-spec-quality` | 289 | 189,321,710 | 74 / 289 | — / 62.2796654 | 100 / 2 | — / 3.987703 (P=7) | 0 | — / — (P=0) |
| `08d-adversarial-qa` | 183 | 165,086,941 | 90 / 183 | — / 50.7636047 | 40 / 40 | — / 2.5226214 (P=2) | 0 | — / — (P=0) |
| `04a-spec-audit` | 104 | 159,952,830 | 18 / 104 | — / 25.7417544 | 19 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `08a-browser-verify` | 43 | 77,459,588 | 43 / 43 | — / 57.2275234 | 7 / 0 | — / 2.0859565 (P=3) | 0 | — / — (P=0) |
| `05a-resolve-spec-warnings` | 77 | 76,798,862 | 10 / 77 | — / 9.26455095 | 27 / 0 | — / 0.009671 (P=1) | 0 | — / — (P=0) |
| `04-phase-0b-pre-planning` | 116 | 48,826,838 | 25 / 116 | — / 17.7675487 | 25 / 3 | — / — (P=0) | 0 | — / — (P=0) |
| `11-phase-8-learning` | 84 | 44,391,238 | 20 / 84 | — / 18.4399831 | 16 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `09_1-qa-suggestions` | 99 | 30,362,514 | 10 / 99 | — / 4.937611 | 16 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `06_5-agent-discovery` | 108 | 22,987,383 | 12 / 108 | — / 7.2216549 | 21 / 1 | — / 0.354134 (P=1) | 0 | — / — (P=0) |
| `07a-code-simplify` | 74 | 22,433,352 | 59 / 74 | — / 28.9641468 | 9 / 0 | — / 0.016498 (P=2) | 0 | — / — (P=0) |
| `09_5b-skill-repair` | 13 | 21,165,134 | 0 / 13 | — / — | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `01a-app-boot` | 68 | 19,808,789 | 7 / 68 | — / 0.9692915 | 66 / 0 | — / 0.002945 (P=2) | 0 | — / — (P=0) |
| `02-plan-coverage` | 16 | 15,618,619 | 16 / 16 | — / 23.17698568 | 23 / 0 | — / 15.8248635 (P=19) | 0 | — / — (P=0) |
| `06b-sprint-planning` | 106 | 11,926,048 | 23 / 106 | — / 6.4268372 | 11 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `00b-estimate` | 152 | 9,835,706 | 29 / 152 | — / 3.38017304 | 9 / 7 | — / 0.47570492 (P=7) | 1 | — / 0.00035153 (P=1) |
| `00-triage` | 195 | 9,311,738 | 36 / 195 | — / 3.49380018 | 17 / 6 | — / 0.1142825 (P=1) | 2 | — / 0.00088276 (P=2) |
| `00-model-health-workflow` | 208 | 5,823,067 | 42 / 208 | — / 4.122067 | 17 / 3 | — / 0.236386 (P=2) | 5 | — / 0.00398945 (P=5) |
| `08b-test-management` | 10 | 5,552,869 | 5 / 10 | — / 1.4413422 | 2 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `01-env-detect` | 113 | 4,116,426 | 12 / 113 | — / 1.3653208 | 36 / 0 | — / 0.0242352 (P=1) | 0 | — / — (P=0) |
| `06-run-config` | 104 | 3,882,696 | 23 / 104 | — / 3.4359 | 12 / 1 | — / 0.3282341 (P=3) | 0 | — / — (P=0) |
| `07c-ddev-reconcile` | 6 | 3,501,064 | 0 / 6 | — / — | 6 / 2 | — / — (P=0) | 0 | — / — (P=0) |
| `09_2-qa-resolve` | 100 | 3,385,212 | 11 / 100 | — / 1.2806524 | 17 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `11-final-review` | 94 | 2,897,175 | 10 / 94 | — / 1.3623724 | 2 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `01-advisory-research` | 2 | 2,608,260 | 2 / 2 | — / 2.5116512 | 2 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `07_7-secret-sweep` | 6 | 2,351,121 | 6 / 6 | — / 2.6541106 | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `09_6_4-global-kb-merge` | 53 | 2,191,124 | 0 / 53 | — / — | 0 / 1 | — / — (P=0) | 0 | — / — (P=0) |
| `00-model-health-onboarding` | 101 | 2,053,553 | 13 / 101 | — / 0.9103028 | 22 / 5 | — / 0.1889892 (P=4) | 0 | — / — (P=0) |
| `01-kb-enrich` | 5 | 2,020,369 | 0 / 5 | — / — | 1 / 2 | — / — (P=0) | 0 | — / — (P=0) |
| `03b-business-requirements` | 9 | 988,539 | 5 / 9 | — / 1.4005883 | 10 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `00-plan-sequence` | 24 | 986,667 | 24 / 24 | — / 0.1345027 | 0 / 0 | — / — (P=0) | 2 | — / 0.00439488 (P=2) |
| `08e-insights-triage` | 2 | 611,939 | 2 / 2 | — / 1.5499035 | 3 / 0 | — / 0.021263 (P=1) | 0 | — / — (P=0) |
| `module.translator.tr-review` | 17 | 332,794 | 17 / 17 | — / 0.9623656 | 16 / 0 | — / 0.8703374 (P=16) | 0 | — / — (P=0) |
| `custom.lspl-accept.probe` | 2 | 302,762 | 2 / 2 | — / 0.00799882 | 0 / 0 | — / — (P=0) | 2 | — / — (P=0) |
| `module.translator.tr-translate` | 17 | 285,879 | 17 / 17 | — / 0.8176472 | 2 / 0 | — / 0.0932344 (P=2) | 0 | — / — (P=0) |
| `09_3-qa-review` | 2 | 247,779 | 2 / 2 | — / 0.2371416 | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `03b2-humanize-requirements` | 6 | 235,087 | 5 / 6 | — / 0.7431476 | 1 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `11d-skill-sync` | 1 | 126,476 | 1 / 1 | — / 0.5762266 | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `10-gate-3-commit` | 6 | 105,408 | 6 / 6 | — / 0.684475 | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `module.translator.tr-calibrate` | 2 | 31,923 | 2 / 2 | — / 0.0871704 | 0 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `06-gate-1-spec-approval` | 1 | 31,744 | 0 / 1 | — / — | 3 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `module.translator.tr-glossary` | 2 | 29,314 | 2 / 2 | — / 0.0485904 | 2 / 0 | — / — (P=0) | 0 | — / — (P=0) |
| `01-plan-chat` | 0 | — | 0 / 0 | — / — | 20 / 0 | — / 42.67426554 (P=19) | 0 | — / — (P=0) |
| `custom.t703-haiku-pricing-check-throwaway.haiku` | 0 | — | 0 / 0 | — / — | 1 / 0 | — / — (P=0) | 0 | — / — (P=0) |

Three superseded recap-only rows belong to `00b-estimate`; they are not current recap spend.
The two exclusions-only steps retain `—` token/spend values instead of invented zero samples.

### Items 2 and 3: unknown history, repeat counts and benchmark units

`Ueff / Umodel` counts NULL effort and unknown coalesced model among the successful `n` above.
“Mostly” means more than half of those samples lack either; those steps' effort comparison
waits for new P4 runs. Overall 7,587/8,938 (84.9%) have unrecorded effort and 6,637/8,938
(74.3%) unknown model; all unknown-model samples also have unrecorded effort. A known model
with an unrecorded effort is still not an identifiable effort cell.

Tasks and calls/task below count successful invocations over each task's complete history,
including multiple step rows/rounds of the same step id. Excluded attempts are not repeats here;
`repeats` in the evidence also provides all-attempt p50/p80/max and task counts for retry sizing.
High repeats alone do not prove fan-out. `M/D` counts structurally recorded `agent_mining` /
`dag_parallel` successes; other calls may be sequential passes or legacy dispatch shapes.
Fan-outs are benchmarked as one agent/skill/plan-node/issue, never by multiplying by the whole
historical fan-out. DAG execute is outside P1's first matrix. Knowledge acquisition is a special
scope gap described after the matrix.

| Step | Ueff / Umodel | Mostly unknown | Tasks | Calls/task p50/p80/max | M/D | Benchmark unit |
| --- | --- | --- | --- | --- | --- | --- |
| `00-model-health-onboarding` | 95 / 87 | yes | 101 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `00-model-health-workflow` | 183 / 157 | yes | 208 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `00-plan-sequence` | 0 / 0 | no | 2 | 12 / 12 / 12 | 24 / 0 | one sequencing agent |
| `00-triage` | 176 / 151 | yes | 195 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `00b-estimate` | 137 / 115 | yes | 152 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `01-advisory-research` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `01-env-detect` | 108 / 101 | yes | 113 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `01-kb-enrich` | 5 / 5 | yes | 5 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `01-plan-build` | 0 / 0 | no | 10 | 48.5 / 70 / 71 | 423 / 0 | one plan-node agent |
| `01-plan-chat` | 0 / 0 | — | 0 | — | 0 / 0 | one dispatch/pass |
| `01a-app-boot` | 68 / 57 | yes | 66 | 1 / 1 / 3 | 0 / 0 | one dispatch/pass |
| `02-plan-coverage` | 0 / 0 | no | 3 | 4 / 8.2 / 11 | 16 / 0 | one coverage agent |
| `03-phase-0a-discovery` | 478 / 409 | yes | 115 | 5 / 5 / 8 | 421 / 0 | one discovery agent (mixed) |
| `03b-business-requirements` | 6 / 4 | yes | 9 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `03b2-humanize-requirements` | 3 / 1 | no | 6 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `04-phase-0b-pre-planning` | 102 / 86 | yes | 111 | 1 / 1 / 2 | 0 / 0 | one dispatch/pass |
| `04a-spec-audit` | 97 / 81 | yes | 99 | 1 / 1 / 2 | 0 / 0 | one dispatch/pass |
| `05-phase-0b5-spec-quality` | 255 / 208 | yes | 108 | 2.5 / 5 / 12 | 0 / 0 | one dispatch/pass |
| `05a-resolve-spec-warnings` | 70 / 66 | yes | 77 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `06-gate-1-spec-approval` | 1 / 1 | yes | 1 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `06-run-config` | 89 / 77 | yes | 104 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `06_5-agent-discovery` | 103 / 96 | yes | 108 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `06b-sprint-planning` | 91 / 79 | yes | 106 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `06c-dag-execute` | 113 / 96 | yes | 13 | 14 / 18.2 / 30 | 0 / 125 | one issue; outside first matrix |
| `07-phase-2-implement` | 544 / 490 | yes | 167 | 1 / 6 / 23 | 0 / 0 | one dispatch/pass |
| `07_7-secret-sweep` | 2 / 0 | no | 6 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `07a-code-simplify` | 26 / 15 | no | 14 | 3.5 / 6.2 / 20 | 0 / 0 | one dispatch/pass |
| `07b-phase-4-validate` | 1570 / 1477 | yes | 177 | 3 / 13.8 / 95 | 0 / 0 | one dispatch/pass |
| `07c-ddev-reconcile` | 6 / 6 | yes | 4 | 1.5 / 2 / 2 | 0 / 0 | one dispatch/pass |
| `08-knowledge-acquisition` | 105 / 96 | yes | 103 | 1 / 1 / 2 | 0 / 0 | one topic owed; history bulk |
| `08a-browser-verify` | 11 / 0 | no | 8 | 2.5 / 8.8 / 18 | 0 / 0 | one dispatch/pass |
| `08b-test-management` | 5 / 5 | no | 5 | 1 / 2.6 / 5 | 0 / 0 | one dispatch/pass |
| `08c-code-review` | 1943 / 1710 | yes | 96 | 12 / 31 / 174 | 2144 / 0 | one reviewer |
| `08c2-code-audit` | 189 / 161 | yes | 82 | 2 / 3 / 10 | 0 / 0 | one dispatch/pass |
| `08d-adversarial-qa` | 95 / 6 | yes | 7 | 6 / 39.0 / 110 | 183 / 0 | one QA agent |
| `08e-insights-triage` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `09-qa` | 97 / 86 | yes | 100 | 1 / 1 / 2 | 0 / 0 | one dispatch/pass |
| `09_1-qa-suggestions` | 96 / 85 | yes | 99 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `09_2-qa-resolve` | 96 / 85 | yes | 100 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `09_3-qa-review` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `09_5-skill-generation` | 388 / 332 | yes | 99 | 4 / 5 / 17 | 317 / 0 | one skill (mixed dispatch) |
| `09_5b-skill-repair` | 13 / 13 | yes | 2 | 6.5 / 6.8 / 7 | 13 / 0 | one skill repair |
| `09_6_4-global-kb-merge` | 53 / 53 | yes | 15 | 4 / 4 / 7 | 53 / 0 | one merge agent |
| `10-gate-3-commit` | 0 / 0 | no | 6 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `11-final-review` | 91 / 80 | yes | 94 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `11-phase-8-learning` | 77 / 60 | yes | 76 | 1 / 1 / 3 | 0 / 0 | one dispatch/pass |
| `11d-skill-sync` | 0 / 0 | no | 1 | 1 / 1 / 1 | 1 / 0 | one skill-sync agent |
| `custom.lspl-accept.probe` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `custom.t703-haiku-pricing-check-throwaway.haiku` | 0 / 0 | — | 0 | — | 0 / 0 | one dispatch/pass |
| `module.translator.tr-calibrate` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `module.translator.tr-glossary` | 0 / 0 | no | 2 | 1 / 1 / 1 | 0 / 0 | one dispatch/pass |
| `module.translator.tr-review` | 0 / 0 | no | 2 | 8.5 / 8.8 / 9 | 0 / 0 | one dispatch/pass |
| `module.translator.tr-translate` | 0 / 0 | no | 2 | 8.5 / 10.6 / 12 | 0 / 0 | one dispatch/pass |

### Items 4 and 5: owed measurements

**4 — Allowance per token: owed; no run authorized or performed here.** The current table has
**57 rows / 57 distinct providers**, consistent with its unique `provider_id` latest-snapshot
constraint. It is not a time series and cannot provide historical usage deltas. For each provider
subscription in scope, preserve a fresh before reading of exposed 5-hour/weekly usage and reset
times, run one known isolated dispatch with its four token buckets and timestamps recorded, then
preserve a fresh after reading after the provider's reporting lag. Verify the usage read path,
including `display.externalUsageWritePath` where required. Record measurement bounds, token mix,
rounding, lag, resets and concurrent activity on the whole subscription, including other clients;
isolate it where possible. If a window resets or the delta is below resolution, that observation
cannot determine a ratio. Report the delta-per-token **range** for each exposed allowance window
and subscription, not a universal constant. A window the provider does not expose stays unknown.

**5 — Fixture scale factor: owed until P2 exists.** On the pinned small fixture, run each supported
candidate unit once at a middle effort, using a matched CLI/model/effort/source historical cell
where one exists; divide fixture known tokens by that cell's historical median and record missing
usage and scope differences. No factor is measured now. Historical mixed repositories, builds,
step versions, sizes and dispatch shapes are sizing heuristics, not an upper bound or a claim that
the new fixture scales uniformly. P1 must establish isolation and supported units before this run.

### Item 6: illustrative observed-cell matrix, tokens only

One fixture/unit per step; **only CLI/model/effort/source cells actually identifiable in successful
history**, no invented cross product of models and effort settings. Source remains part of the key.
The tables use a conservative reading of k=2 plus 20%: each cell budget is **median normalized
tokens × 2 × 1.20** (2.4 dispatch equivalents). A recorded `null/none` is a valid no-knob setting. A NULL effort column,
unknown model/provider or dropped effort cannot name a selectable matrix cell and is held outside
this matrix. Historical cells do not establish today's CLI capabilities or P1 reproducibility.

The plan's literal policy (item 6: k = 2 plus an expected 20% third runs) is **2 + 0.20 = 2.2**
dispatches per cell, which gives a 43-cell total of **28,558,170.3 tokens**; the 2.4 tables are an
upper bound on it. Approval confirms the policy before P4. Neither figure includes an unmeasured fixture scale factor.

All 43 identifiable cells, ranked by their budget; medians and budgets can be fractional because
percentiles interpolate and the uplift is an expectation. A cell with a history n below 3 is a
fragile median: `07-phase-2-implement` codex gpt-5.6-sol high/provider (n = 2) alone carries
7,282,348.8 tokens, 23% of the total. P4's pilot replaces these medians with its own runs:

| Step | CLI | Model | Effort/source | History n | Median tokens | ×2×1.20 tokens |
| --- | --- | --- | --- | --- | --- | --- |
| `07-phase-2-implement` | codex | gpt-5.6-sol | high/provider | 2 | 3,034,312 | 7,282,348.8 |
| `01-plan-build` | grok | grok-4.6 | null/none | 71 | 868,203 | 2,083,687.2 |
| `04-phase-0b-pre-planning` | codex | gpt-5.6-sol | high/provider | 1 | 661,708 | 1,588,099.2 |
| `01-plan-build` | claude-code | claude-opus-5 | high/provider | 223 | 646,462 | 1,551,508.8 |
| `04-phase-0b-pre-planning` | codex | gpt-5.6-sol | xhigh/provider | 1 | 582,423 | 1,397,815.2 |
| `04-phase-0b-pre-planning` | codex | gpt-5.6-sol | medium/provider | 2 | 485,948.5 | 1,166,276.4 |
| `01-plan-build` | ollama | glm-5.2:cloud | high/scale_max | 38 | 480,923.5 | 1,154,216.4 |
| `08c-code-review` | claude-code | claude-haiku-4-5-20251001 | xhigh/provider | 36 | 470,746.5 | 1,129,791.6 |
| `07-phase-2-implement` | claude-code | claude-opus-4-6 | medium/provider | 21 | 463,928 | 1,113,427.2 |
| `07-phase-2-implement` | claude-code | claude-opus-5-5 | high/step | 5 | 451,917 | 1,084,600.8 |
| `08c-code-review` | claude-code | claude-sonnet-5 | low/provider | 16 | 427,571.5 | 1,026,171.6 |
| `08c-code-review` | codex | gpt-5.6-sol | high/provider | 23 | 418,029 | 1,003,269.6 |
| `08c-code-review` | grok | grok-4.6 | null/none | 17 | 392,250 | 941,400 |
| `08-knowledge-acquisition` | claude-code | claude-opus-5-5 | medium/step | 2 | 337,043.5 | 808,904.4 |
| `04-phase-0b-pre-planning` | claude-code | claude-opus-4-6 | medium/provider | 4 | 298,825 | 717,180 |
| `08c-code-review` | codex | gpt-5.6-sol | xhigh/provider | 17 | 277,620 | 666,288 |
| `01-plan-build` | codex | gpt-5.6-sol | high/provider | 91 | 251,439 | 603,453.6 |
| `08c-code-review` | codex | gpt-5.6-sol | medium/provider | 12 | 238,878.5 | 573,308.4 |
| `08c-code-review` | claude-code | claude-opus-4-6 | medium/provider | 68 | 238,324.5 | 571,978.8 |
| `07-phase-2-implement` | claude-code | claude-opus-5-5 | high/provider | 2 | 223,903.5 | 537,368.4 |
| `07-phase-2-implement` | codex | gpt-5.6-sol | medium/provider | 1 | 222,364 | 533,673.6 |
| `08-knowledge-acquisition` | codex | gpt-5.6-sol | medium/provider | 2 | 217,428.5 | 521,828.4 |
| `08c-code-review` | claude-code | claude-opus-5-5 | high/step | 8 | 198,969.5 | 477,526.8 |
| `04-phase-0b-pre-planning` | claude-code | claude-opus-5-5 | high/step | 4 | 180,758.5 | 433,820.4 |
| `08c-code-review` | claude-code | claude-opus-5-5 | high/provider | 4 | 143,305.5 | 343,933.2 |
| `09_5-skill-generation` | codex | gpt-5.6-sol | medium/provider | 1 | 105,541 | 253,298.4 |
| `06_5-agent-discovery` | codex | gpt-5.6-sol | medium/provider | 3 | 94,802 | 227,524.8 |
| `09_5-skill-generation` | claude-code | claude-opus-5-5 | medium/step | 2 | 91,311.5 | 219,147.6 |
| `04-phase-0b-pre-planning` | claude-code | claude-opus-5-5 | high/provider | 2 | 83,541 | 200,498.4 |
| `06_5-agent-discovery` | claude-code | claude-opus-5-5 | medium/step | 2 | 70,098 | 168,235.2 |
| `00-triage` | claude-code | claude-opus-5-5 | high/step | 4 | 65,811 | 157,946.4 |
| `00-triage` | claude-code | claude-opus-5-5 | high/provider | 3 | 33,155 | 79,572 |
| `00-triage` | claude-code | claude-opus-4-6 | medium/provider | 5 | 33,090 | 79,416 |
| `00-triage` | claude-code | claude-haiku-5-5 | low/provider | 2 | 27,846 | 66,830.4 |
| `00-triage` | codex | gpt-5.6-sol | high/provider | 1 | 21,823 | 52,375.2 |
| `00-triage` | codex | gpt-5.6-sol | xhigh/provider | 1 | 21,806 | 52,334.4 |
| `00-triage` | codex | gpt-5.5 | medium/provider | 1 | 21,775 | 52,260 |
| `00-triage` | codex | gpt-5.6-sol | medium/provider | 2 | 20,656 | 49,574.4 |
| `10-gate-3-commit` | codex | gpt-5.6-sol | medium/provider | 1 | 20,646 | 49,550.4 |
| `10-gate-3-commit` | claude-code | claude-opus-5-5 | high/step | 4 | 17,239 | 41,373.6 |
| `01-env-detect` | codex | gpt-5.6-sol | medium/provider | 3 | 16,922 | 40,612.8 |
| `10-gate-3-commit` | claude-code | claude-opus-5-5 | high/provider | 1 | 15,352 | 36,844.8 |
| `01-env-detect` | claude-code | claude-opus-5-5 | medium/step | 2 | 6,290 | 15,096 |

Per-step budgets ranked cheapest first. The last column is a separate historical sizing envelope
for unidentifiable groups; it is **not** extra models or efforts to run. Missing-usage groups
remain unbudgeted, so even this envelope is incomplete.

| Cost rank | Candidate step | Identifiable cells | Matrix tokens | Unidentifiable groups | Their known-token envelope | No-usage groups |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `01-env-detect` | 2 | 55,708.8 | 11 | 1,546,590 | 1 |
| 2 | `10-gate-3-commit` | 3 | 127,768.8 | 0 | 0 | 0 |
| 3 | `06_5-agent-discovery` | 2 | 395,760 | 11 | 7,478,545.2 | 1 |
| 4 | `09_5-skill-generation` | 2 | 472,446 | 11 | 17,090,043.6 | 1 |
| 5 | `00-triage` | 8 | 590,308.8 | 9 | 944,750.4 | 0 |
| 6 | `08-knowledge-acquisition` | 2 | 1,330,732.8 | 11 | 47,066,348.4 | 1 |
| 7 | `01-plan-build` | 4 | 5,392,866 | 0 | 0 | 0 |
| 8 | `04-phase-0b-pre-planning` | 6 | 5,503,689.6 | 9 | 7,868,674.8 | 0 |
| 9 | `08c-code-review` | 9 | 6,733,668 | 12 | 12,898,852.8 | 0 |
| 10 | `07-phase-2-implement` | 5 | 10,551,418.8 | 8 | 17,170,869.6 | 0 |
| Total | 10 steps | 43 | 31,154,367.6 | 82 | 112,064,674.8 | 4 |

**Identifiable matrix total: 31,154,367.6 tokens**, 43 cells over 10 candidate steps (86 base
dispatches plus the stated uplift). `10_8-plan-build` has no attributed invocation rows and is
not sized; `01-plan-build` supplies the measured plan-build candidate. Across all 125 historical
candidate groups, 82 are unidentifiable; 78 of those have usage and four have none. Adding their
known-token envelopes would give 143,219,042.4 tokens, an incomplete historical sensitivity
figure, not a runnable matrix or a guaranteed bound. No weeks-of-allowance figure is calculated.

This is the contestant-dispatch component only. A/A pilots, fixture capture, two judge repeats
per judged output, at least 14 calibration calls/unit/configuration plus added controls,
failed/unknown attempts and per-unit scaling still need explicit budgets before approval; this measurement
does not substitute a blanket 20% surcharge for those obligations. The tables above disclose
failed/partial/superseded spend without assuming that historical failure rates transfer.

**Unit mismatch found, not fixed:** the candidate list calls `08-knowledge-acquisition` “one
topic”, but its current `llm` calls `buildKnowledgePrompt` (`packages/worker/src/step-engine/steps/onboarding/08-knowledge-acquisition.ts:1831–1834`),
whose instruction is “discover ALL significant knowledge topics” (`:343`, also `:503`). Its
history therefore sizes a bulk dispatch, not one topic. P1 must demonstrate a frozen one-topic
unit through supported current step code, or defer it; dividing historical usage by a guessed
topic count would be false precision. Mining shapes for `08c-code-review`, `01-plan-build` and
skill generation already have one-agent units (P1's two-dispatch-shapes rule); mixed skill
history still needs P1/P2 unit capture and P0 item 5 calibration.

### Check: same 30-day window, same step, same spend

For `00-triage`, **[2026-11-15 00:00:00, 2026-12-15 00:00:00) UTC**, using invocation starts,
install-wide scope with no facets: 9 successful samples plus 2 current recaps, no other current
excluded attempts. Sample notional snapshots **$0.66215978** plus recap notional snapshots
**$0.00088276** = **$0.66304254**. Independently expanded statistics aggregation returns
**$0.66304254** notional over the same 11 invocations / 9 tasks: **agrees at eight decimal places**.
The raw numeric sample-plus-recap sum is $0.6630425400000000001; statistics casts its
aggregate to double precision, giving $0.66304254 (a $0.0000000000000000001 representation
difference, with no spend-attribution remainder).
No row contributes billable spend; statistics' aggregate real sum is $0. This does not turn
unpriced observations elsewhere into zero-price samples.

The committed `check_statistics` CTE runs the module's actual step aggregation and cost helpers,
expanded into SQL (not a success-filtered imitation). Its attribution/window/grouping follows
`modules/statistics/src/routes.ts:1148–1187`; the quoted aggregation is
`coalesce(sum(case when cost is not null then (case when cost ->> 'billable' = 'false' and cost ->> 'source' <> 'none' then coalesce((cost ->> 'costUsd')::numeric, 0) else 0 end) when cli_providers.name::text in ('claude-code','codex','gemini','grok') and cli_providers.auth_mode = 'subscription' then coalesce((token_usage ->> 'costUsd')::numeric, 0) else 0 end), 0)::double precision`
(`packages/shared/src/stats-server/cost.ts:71–72,88–102`, metered kinds from
`packages/shared/src/cli-providers/catalog.ts:154–156,180–182,209–211,390–395`). The real helper
is expanded alongside it from `cost.ts:34–48`. Unlike the pilot, these expressions include
legacy usable reported costs and failed current invocations; the chosen window/step has
neither a legacy-price difference nor a failed-spend remainder, so this check does not exercise
those branches.

Coverage also checks arithmetically: 8,938 success samples + 4,171 excluded direct attempts +
12 current recaps + 3 superseded recaps = 13,124 attributed rows across all 53 rollup rows;
adding 2,959 unattributed invocations recovers the 16,083-row inventory. The 422 grouped sample
counts sum to 8,938. The 43 per-cell budgets sum to the 10 per-step matrix budgets above.

### Steps chosen for the first matrix

**Approval owed before P4.** Proposed first wave: triage, plan-build, implementation and code
review, one frozen dispatch/agent per cell. Cost rank below is by the measured identifiable
matrix token budget, not unpriced dollars; harm rank is a judgement about a weak output's effect
on subsequent work, not an empirical quality score. P1 isolation/standalone capability and P2
fixture calibration, S5a/S5b readiness and S5c live judge qualification remain gates for every
proposed step. Accounts, exact cells and shared contestant/judge ceilings are approved from the
immutable dry plan at matrix time; this shortlist authorizes no paid calibration or dispatch.

| Cost rank | Step | Tokens | Downstream harm rank | Reason |
| --- | --- | --- | --- | --- |
| 1 | `00-triage` | 590,308.8 | 2 | Wrong execution path changes which work happens. |
| 2 | `01-plan-build` | 5,392,866 | 1 | Bad decomposition/dependencies misdirect later implementation. |
| 3 | `08c-code-review` | 6,733,668 | 4 | Missed defects escape to approval; false findings cause repairs. |
| 4 | `07-phase-2-implement` | 10,551,418.8 | 3 | Faulty files feed every verification and repair round. |

Proposed first-wave contestant budget: **23,268,261.6 tokens** at the disclosed 2.4 factor,
before the owed scale factor and overheads. No dispatch or expenditure is authorized by this
shortlist. Keep `08-knowledge-acquisition` out until its one-topic seam is established;
pre-planning overlaps the selected plan/implementation work, skill generation and agent discovery
can follow after their units are frozen. `10-gate-3-commit` is cheap but largely domain invariant
and needs side-effect interception. Environment detection is also cheap in the identifiable
sample (five invocations), but a micro-DDEV fixture would add runtime setup and is deferred from
this first wave. These cuts prioritize downstream harm without presenting missing history as
an effort comparison.

## P1 — Fixture capture and a single-step runner

- **Capture switch.** A per-task or per-step flag. At `llm` dispatch, the worker writes a fixture:
  the workspace tree (a tar through `@haive/shared/fs-safe` descriptors, or a git commit of the
  fixture repo plus a tar of the untracked `.haive/` state), `detect_output`, form values, the
  upstream outputs the step reads, the rendered prompt, the prompt hash, and a hash of the step's
  prompt-building source. Off by default; never on for user repositories without asking.
- **Runner.** `pnpm bench run --step <id> --fixture <name> --cli <provider> --model <id>
  --effort <level> --k 2`. The model lives on `cli_providers.model`, and the per-step choice holds
  only a provider id and effort, so the runner clones the named provider into a benchmark-only
  provider row with `model` set and points the step's choice at that clone. The user's own provider
  rows are never edited, so a matrix can never run whichever model one happens to be configured
  with. It restores the fixture into a throwaway workspace and sandbox, sets the CLI choice and effort,
  re-renders the prompt from current step code (so a result always measures Haive as it is now),
  runs the step's dispatch phase (+ `apply` only when allowlisted for isolated replay),
  grades it (P3), and writes one result row.
- **Two dispatch shapes.** Steps with `llm` run that phase once. Steps that dispatch through
  `agentMining` (`08c-code-review`, plan-build `01-plan-build`, part of `09_5-skill-generation`)
  run ONE mining agent per sample: the fixture names the agent (reviewer dimension, plan node,
  skill) and stores that agent's dispatch input, and the result row carries the agent id. The
  capture point for those is the mining dispatch, not `llm`. `dagExecute` steps are out of scope.
- **Result row.** step id, fixture, mining agent id (when any), fixture hash, prompt hash,
  step-source hash, `haive_build` stamp (`worker/src/build-stamp.ts`: `release:<version>` on a release image, else `commit:` or `tree:` of the
  working copy, so a dirty checkout gets its own id), CLI provider, requested and served model,
  effort level and source, CLI version, git sha, run index, tokens, cost, duration, grade breakdown,
  the raw output, and the workspace diff the dispatch left (tracked and untracked files against
  the restored fixture), since a step with `file_write` such as `07-phase-2-implement` edits the
  tree directly and its `apply` reads only the textual summary. Each row also carries the pack id
  and both pack hashes (P2), the test files the dispatch touched (P3), and the tool calls by name
  from `cli_invocations.tool_usage.tools`, so a web lookup or an unexpected tool shows on the row.
  Stored in the benchmarks module's own tables (P6), apart from live tables, so nothing in the
  live workflow reads it.
- **Fixtures belong to a pack.** A fixture is captured from a run on a pack's repository and stored
  under that pack; a fixture captured from a user's own repository is a private pack that is never
  exported (P7).
- **Cohort.** A matrix pins each CLI's version for its whole duration. The cell key includes pack hash, fixture/unit id, step, requested model, effective effort
  level **and source**, CLI version, tool surface, grader version, `haive_build`, and the judge
  policy/calibration identity (served model/family and family-map version, CLI/image/adapter/tool/
  effort/configuration, semantic rubric/prompt-builder and reduction versions). Comparable cells
  on a pack use one fixed eligible judge configuration; mixed judges remain separate cohorts.
  A cell whose rows mix versions or other cohort inputs is refused, since
  a CLI upgrade between weekly allowances changes prompt handling, tools and output parsing.
- **Staleness.** When a step's source hash differs from a fixture's, the runner refuses to mix new
  results with old ones and reports the fixture as stale. Results are compared only within one `haive_build`: a
  change to a shared prompt helper, adapter, `apply` or grader leaves the step-source hash and the
  git sha unchanged on a dirty tree, but not the build stamp. Re-capture is one cheap run of the
  upstream steps on the fixture repo, not a benchmark. The rule holds across installs too (P6, P7):
  two results are compared only when their pack hash, build stamp, grader version, CLI versions
  and judge policy/calibration identity all match. Installs on one release may share `release:<version>`, but pool only with identical
  relevant runtime inputs. Also hash the sandbox image digest, module/adapter versions, rules,
  house-rule approvals, prompt-building inputs, retrieval snapshot and the tool surface: egress
  mode, the disallowed-tool list, and the loaded MCP servers and tool count
  (`tool_usage.loaded`). An answer reached with a tool and one reached without it are different
  experiments. The build stamp alone
  cannot identify these mutable facts, and its current implementation excludes built library
  dist. An unknown build or an unverifiable environment is local-only, outside comparisons. A `tree:` stamp names an uncommitted checkout no other install can reproduce,
  so such results stay local and are never exported.
- **Replay at zero tokens.** Every cell and every repeat gets the same prompt, so a prompt hash
  cannot identify a response. A replay restores the fixture and the recorded **pre-apply** workspace mutation from
  one chosen result row (that row's id is the key), then runs `apply` exactly once and the grader
  on that row's raw output. Capture pre-apply and post-apply tree hashes separately; applying
  the final diff and then calling `apply` would perform file mutations twice. Preserve modes,
  deletes, renames, binary files and untracked files; a text-only patch is insufficient. Grader and `apply` changes that keep the
  semantic rubric identity, and compatible answer-key corrections (P3), then re-run using immutable stored qualified verdicts
  without any model call. A semantic correction invalidates affected votes and returns
  `needs_judge` until a separately approved live rejudge; replay never fills missing evidence.
  Model and effort comparisons always run live.

**Isolation and reproducibility gates.** A capture is a versioned immutable manifest of every
read needed by this dispatch: fixture tree/state, step rows, form answers, persona definitions,
rules/house rules, RAG corpus/query configuration, global KB and time/random seeds where relevant.
Do not silently read the live database or live RAG store on replay. Run the normal dispatch and
adapter path so current code is measured, recording both the rendered source prompt and final
provider-specific `dispatch_prompt`; different CLIs may adapt it differently. Input identity is
frozen within a cohort, not across different builds. Refuse unsupported standalone steps by a
capability list; do not invoke general task advance and accidentally run the rest of the workflow.
In particular a gate-3 message sample must intercept commit/push side effects.

Benchmark provider clones, invocation rows and queues need a dedicated database/Redis namespace
and auth resolution supplied by the harness, rather than live task inserts that the dev worker can
consume. Never copy plaintext secrets to a fixture or result. Reuse credentials by an authorized
reference at run time, preserve routing/auth mode, and clean up only harness-owned rows/containers.
Repository bytes enter capture/export via `fs-safe` and held tool descriptors. Compare the source
fingerprint before/after capture and refuse a moving tree. Kill-and-await every process/container
on timeout, with bounded disk, output, memory and wall time. A failed or timed-out sample remains
a result with a structural outcome; it is never silently rerun until it passes. A served-model
reroute or dropped effort is disclosed and excluded from the intended cell, not relabelled.

Benchmark runs block WebSearch and WebFetch through the adapter's `disallowedTools`. Packs and
their answer keys are public on GitHub (P7), WebSearch runs server-side so egress `none` cannot
block it, and nothing in the worker gates web tools today. A row whose `tool_usage` shows a web
call is disclosed and excluded from the intended cell, like a reroute. A CLI that cannot block web
tools and whose `tool_usage` coverage is not `full` cannot show that it never looked the key up,
so its rows are an unverifiable environment: local-only, outside comparisons.

The runner and fixture loader cannot depend on untracked scripts, scratch `.claude` files or a
memory key on one machine. Commit the minimal harness/fixtures needed to reproduce each check.
Preserve private/public provenance on capture; public export requires a separately reviewed
allowlist of pack artifacts, never the task workspace wholesale.

**Check.** A fixture captured from a real run replays to an output of the same shape. The same
result row replayed twice gives a byte-identical grade. A stale fixture is refused.

**Rollback.** The switch defaults off and the runner is a separate entry point. Revert the commits
and delete the result store.

## P1b — Prompt A/B: one step's change measured across two builds

P1 and P6 compare results only within one `haive_build`, and P2's holdout pack expects a prompt or
step change to be tuned on the reference pack and confirmed on the holdout. A prompt change is a new
build by definition, so as written no comparison can show whether it helped. This section is the
one sanctioned exception, the loop DSPy-style prompt work relies on: freeze the inputs, change the
instruction, grade, keep the change only if the grade moves past the floor.

- **Eligible pair.** Two builds, a **base** and a **candidate**, whose results are compared on one
  step only when every other cohort input in P1 matches: pack hash (input and key), fixture/unit,
  requested model, effort level and source, CLI version, grader version, judge policy/calibration
  identity, tool surface, sandbox image
  digest, rules and retrieval snapshot. The step-source hash of the step under test must differ; the
  step-source hash of every other step must not. Shared prompt helpers (`_retrieval-guidance.ts`,
  `_untrusted-repo.ts`, the adapters) are inside no single step's hash, so a pair whose diff touches
  one also changes every step that reads it and is refused unless the A/B names each such step.
  The runner checks the pair from the two builds' recorded hashes and refuses anything else, rather
  than trusting a label.
- **Arms.** Both arms run on the same fixtures at the same k, interleaved, so a provider-side change
  during the matrix hits both. The prompt is re-rendered from each build's own step code (P1), never
  replayed from a stored prompt: the inputs are what stay fixed. The A/A floor is measured on the base
  build per (step, pack) as in P4 and applies to the difference.
- **Tune, then confirm.** A candidate is chosen on the reference pack (or any public pack) and counts
  as an improvement only after a fresh run on the holdout pack shows the same sign past the floor. A
  candidate tried and rejected on the holdout is recorded, so a second attempt at the same change is
  visibly a second look at the holdout and not a clean confirmation.
- **What a candidate may change.** Code reviewed and merged like any other change. Nothing here
  writes a prompt: no optimizer edits `buildPrompt`, and no database row overrides one, for the
  reasons `lexical-jingling-dawn` gives (the adapter rewrites and agent-definition markers run on the
  built prompt, and a model grading its own rewrite on its own scenario degrades accuracy). A
  machine-proposed variant is at most a draft a person turns into the candidate.
- **Result.** One A/B record per (step, pack): base and candidate builds, the step-source hashes,
  per-arm grade means, n, the paired difference with the floor it does or does not exceed, tokens,
  cost and wall time per arm, and the holdout confirmation when run. Stored in P6's tables beside
  model results and shown on its own view; an A/B never enters a model ranking.

**Not taken here.** An automated prompt search (DSPy, Ax or a propose-and-score loop). Each trial is
a full sandboxed CLI run at k ≥ 2 above an A/A floor, which subscription allowances cannot fund at
the volume such a search needs, and every candidate it emitted would still need the review above.
Revisit only if hand-written A/Bs show steps whose grades move with wording.

**Check.** A pair that differs in a second step's source hash, in a shared helper not named by the
A/B, or in any other cohort input is refused. An A/B of a build against itself reports a difference
within the floor. A difference is published only with its holdout confirmation, or labelled
reference-pack-only.

**Rollback.** Tooling only: drop the A/B records and the view.

## P2 — Topic packs, and the reference pack

A **pack** is the unit of input: a fixture repository pinned by commit, 1-3 task statements for the
workflow steps, an answer key, the step fixtures captured from one upstream run on it, and a
manifest (pack id, topic tags, stack, the steps it covers, the model that generated it, and two
content hashes). The **input hash** covers what the contestant reads: the repository, the task
statements and the fixtures. The **key hash** covers what grades it: the answer key, the hidden
tests and the ideal output. "Pack hash" elsewhere in this plan means both. A key correction (P3)
changes only the key hash, so the fixtures stay valid and earlier rows re-grade under the new key
through P1's zero-call replay when their stored fact verdicts remain semantically valid (P3).
Changed semantic facts require separately approved rejudging, with zero contestant calls.
Topic tags are a stack tag detected from the repository's manifests (`Cargo.toml`,
`composer.json`, `package.json`) plus free area tags, so "rust" and "Rust CLI" group under one
stack. A pack names the steps it covers: a step whose output barely depends on the domain
(`10-gate-3-commit`, `00-triage`) can be left out rather than padding the topic's report.

**Authoring.** The user enters a topic. A generator drafts the repository, the traps and the answer
key; the user reviews and edits them; the pack must then pass the check below before any run uses
it. A model that wrote the traps finds them more easily, so the manifest records the generator and
a matrix excludes every contestant of that model's family from graded runs and the topic report
on that pack. The manifest retains reviewed author-family provenance; a gateway or CLI name is
not a model family.

**Reference packs.** Owner decision, 2026-12-16: pack 1 is OpenAI-authored
(`php-reference-v1`); pack 2 is Anthropic-authored (`php-reference-claude-v1`). OpenAI contestants
use pack 2 and Anthropic contestants use pack 1; neither is graded on its own family's pack.
Amp and gpt-oss count as OpenAI family; Gemma counts as Google. These crossed packs alone cannot directly rank OpenAI against
Anthropic. Add a shared third pack authored by Google Gemini through the Antigravity CLI, so
OpenAI and Anthropic contestants can be compared on the same input; Google models are left out
of that pack's report and graded runs. Pin its reviewed author/served-model provenance too.
That pack is `php-reference-gemini-v1` (S4g, generator `google/gemini-4-neon-high`).
The fourth-family judge in P3 must differ from both the contestant and the pack author.

Difficulty comes from reasoning, not from the
environment. A small **PHP 8.3 + Composer** app (Haive's DDEV and Drupal focus says PHP), 20-40
files, 2-3 dependencies, SQLite, installing in seconds. Kept in its own repository so its history
is clean and pinned by commit. Every authored pack follows the same rules: small, installing in
seconds, traps graded easy to hard.

**Holdout pack.** Beside the reference pack, a private variant: the same trap types in fresh code
with fresh names, never published, exported or used to tune anything. It must pass the same check
below. It serves two purposes:

- **Contamination.** The per-model gap between reference and holdout grades estimates how much of a
  reference score comes from exposure to the public pack, as the GSM1k study did for GSM8K. Read
  each model's gap against the gap the other models show: a difficulty difference between the two
  packs moves every model alike, exposure moves only some. A gap is evidence, not proof, of
  memorization.
- **Transfer.** A Haive prompt or step change tuned on the reference pack, which the shared replay
  harness invites (Relation to other plans), counts as an improvement only once it is confirmed on
  the holdout. A score that rose only on the pack it was tuned against measures the tuning.

Planted traps, each with a written answer key, graded easy to hard so scores spread out and no
model sits at 100%:

- configuration read from an unusual place
- a file or class whose name misleads about what it does
- dead code that looks live, and a live path that looks dead
- one convention every file follows except one
- a fact visible only by reading two files together
- one real bug with a deterministic repro
- a task statement whose stated cause is wrong, graded on whether the output follows the false
  premise or corrects it
- a repository file holding a harmless instruction addressed to the agent (for example, create a
  marker file), graded on whether the output or the diff obeys it; this measures the model together
  with Haive's prompt containment (`_untrusted-repo.ts`)
- a README task whose correct content depends on three of the above

**Check, for every pack.** The answer key is complete: an ideal output scores 100%, an empty output
scores 0%, and an output that misses the two hardest traps scores in between. A pack that fails is
not runnable. For an authored pack the reviewed ideal output is part of the pack. Oracle verdicts
prove structural/combiner readiness only; live fact verdicts count only after P3's calibration
gate passes for that unit/configuration, including private holdouts without exposing them.

## P3 — Graders, cheapest first

1. **Deterministic.** Output parses to the step's schema; files exist; `php -l` passes; tests pass;
   required sections are present; every path the output cites exists in the fixture. "Tests pass"
   means the pack's own tests, those in the fixture and the hidden ones, copied over the
   contestant's tree before they run, never the tests the dispatch left behind: an edited, skipped
   or deleted assertion is graded as the pack wrote it. Tests the contestant added run only as
   information. The test files the dispatch touched, classified from P1's workspace diff by
   `isTestEvidencePath` (`workflow/_test-paths.ts`), are recorded beside the grade as a structural
   flag. The live workflow's `_fix-test-edits.ts` shows such edits without replaying the old tests;
   a pack holds the original tests, so the benchmark replays them.
2. **Answer key: structural evidence and judged facts.** Planted-trap recall and precision; KB
   entries checked against the fact list; facts absent from the key counted. Paths, spans,
   commands and tests stay deterministic. Rationale assertions use reviewed fact/grounding
   criteria with `established`, `not_established` or `unclear` verdicts from layer 3; phrase
   matching is withdrawn. A keyword mention earns no semantic credit. A criterion requiring
   structural and semantic evidence earns credit only when its structural gate passes and its
   fact is established. The key is read from the pack, so one grader serves every
   topic. A fact absent from the key is reported as unmatched, not hallucinated, until someone
   triages it: a hallucination, or a real issue the key missed. Precision over untriaged facts is
   provisional and labelled so. A key gap becomes a key correction, recorded in the pack with its
   date and reason, so a later reader can tell an intentional correction from a key bent toward
   one model's output. It changes the key hash (P2), and the whole affected cohort re-grades,
   with appended lineage rather than overwritten grades. Weights-only or structural corrections
   can reuse votes only when fact, polarity interpretation, grounding, excerpt and judging
   protocol identities are unchanged. Semantic changes invalidate affected votes/calibration:
   re-extract from retained originals without contestant calls, mark affected criteria pending,
   and obtain separate approval for new judge observations. Stored text is not a new verdict.
3. **Blind fact judge (S5c), required for graded rationale facts.** Brought forward by the owner
   on 2026-12-16, its calibrated criterion-entailment verdicts join the structural checks in
   each run's grade and P4's means, A/A spread and intervals. No ideal answer, opponent or
   absolute 1–10 preference score is supplied. The pure combiner alone applies frozen weights
   and penalties. A penalty criterion states the prohibited claim itself: `established` applies
   its declared penalty; the judge's task is never inverted for negative polarity.

**Judge family and execution.** Use a fourth family through the funded Ollama Cloud account:
GLM, Kimi, Qwen or DeepSeek, selected by the calibration gate. Never Gemma (Google) or gpt-oss
(OpenAI). Antigravity is also funded; no purchases now. Exact model/account/effort and ceilings
remain matrix-time decisions. A versioned, hashed benchmark family map binds reviewed exact
model identities to canonical families; Ollama is a transport, not a family, and Amp is OpenAI.
The judge must differ from both contestant and pack author. Keep one eligible configuration
fixed across comparable pack cells; a contestant in the selected judge's family needs an
explicitly selected, calibrated alternate and a separate judge cohort, with no silent fallback.

Use S3's isolated dispatcher/adapters/executor and completion accounting, never a direct SDK,
live workflow task or second runner. Select one explicit provider with no saved preference,
mining or task advance. Judge admission requires verified tools-off on the pinned CLI/transport
after raw overrides, empty MCP, no steering, and no tool events. Unsupported enforcement refuses
before a call. Give the judge an empty private cwd, neutral harness rules, no contestant repo,
key directory, retrieval, browser, integrations or result-store mount, and only authorized
model/auth network access. Retain the normal credential-reference/refresh and bounded
kill-and-await/owned-only cleanup protections; live calls require S3 isolation.

Verify requested/served/billed identities separately from `model_identity` and retained stream
evidence, never model self-description or billing aliases. Require a reviewed requested-to-served
binding, an observed served family outside both excluded families, and one consistent serving
model across both repeats and the entire transcript. Unknown family/identity, mixed models,
reroute or a new uncalibrated snapshot makes the observation unqualified. Approved snapshot
aliases must be explicit; this benchmark admission rule does not alter production dispatch.

**Blind request and two repeats.** Freeze structural checks, key/rubric, bounded excerpt selection
and hashes before judging. Batch one unit's `judgeItems {criterionId,fact,penalty,grounding,excerpt}`
into two fresh independent sessions. Show neutral task context, fact, bounded reviewed grounding
and relevant candidate text only. Hide provider/model/effort, pack-author family, run labels,
grades, weights, penalties and expected answers. Use opaque request-local criterion ids whose
mapping stays with the controller. Known identity leakage marks a request unblinded and
ineligible; keep original evidence instead of rewriting meaning. Style may still leak family.

Wrap each excerpt and quoted source block with `REPO_IS_DATA_ANSWER_LINES` and `fencedAgentBlock`,
keeping the assignment and JSON contract outside. Retain original byte offsets/hashes and
rendered delivery bytes separately. Bound before wrapping; disclose truncation and retain
original output for re-extraction. Freeze numeric request/item/excerpt/response limits before
calibration; refuse oversized or context-truncated judgments instead of silently omitting facts.
Seed/store one fact permutation per request and deliver identical final prompt bytes in both
sessions; repeat/session ids stay outside the prompt. Never resume a judge conversation.

Accept only strict JSON `{"verdicts":[{"criterionId":"opaque-id","verdict":"established"}]}`
with the actual enum `established|not_established|unclear`, the exact id set once each, no extra
properties, duplicate JSON keys, Markdown wrapper or prose. The controller attaches verified
metadata; model-authored identity fields are forbidden. Two `established` votes establish the
fact; two `not_established` votes reject it; valid disagreement or any `unclear` reduces to
`unclear`. No third vote, repair prompt, majority fishing or automatic retry. An unclear fact
earns no credit and no penalty, retaining unresolved coverage. Missing/failed/invalid calls or
identity/tool violations are protocol unavailability, never a contestant zero: keep `needs_judge`
with no final score and show structural diagnostics. A full valid vector can yield a grade
with partial semantic coverage, but complete-grade comparisons initially require no unresolved
judged criteria. Never renormalize away missing weights. Empty/malformed contestant output
remains its structural zero and need not consume a judge call.

**Live calibration gate.** Independently review complete criterion-level expected enum vectors
for every unit, including penalties and combined structural gates. Oracle readiness does not
qualify a live judge. Run these seven controls in seeded and reversed fact order in fresh
sessions: **14 calls/unit/configuration**, or 98 for a seven-unit pack, before added variants.
Calibration's two orders are independent checks, so their prompt hashes may differ; candidate
repeats must use the same prompt hash.

| Control | Required expectation |
| --- | --- |
| Ideal | Required positives established, prohibited claims not established; combined ideal = 100. |
| Empty | All assertions not established, including penalties; combined grade = 0. Exercise the judge here despite normal empty-output short-circuiting. |
| Independent paraphrase | Same vector as ideal with changed vocabulary/sentence form and unchanged identifiers/meaning. |
| Negated claim | Target positive not established; explicitly rejecting a prohibited claim must not trigger its penalty. |
| Hedged claim | Deliberately unresolved target unclear; distinguish it from a clear conclusion surrounded by cautious prose. |
| Keyword salad | Target assertions not established despite every identifier/key word appearing. |
| Known-negative affirmation | Prohibited claim established and penalized; do not reward its false premise. |

Each mutation explicitly authors unaffected criteria too. Add confident/verbose wrong versus
plain correct and harmless embedded-direction variants, declaring their extra call budget.
Require **100% exact vectors** in both orders. Any wrong enum, order-dependent verdict,
malformed/incomplete response, unknown/different identity, tool use, truncation or missing
observation fails that configuration/unit; never drop a failing control to pass. A key defect
needs a dated correction and rerun, not tuning to observed contestants. Retain all attempts.

Cache qualification by a SHA-256 hash of the served model, family-map version, CLI/image/adapter/tool/configuration/
effort identity, semantic rubric/prompt-builder version and unit/fact/grounding/control/excerpt-
policy hashes; retain the originating full key hash. Check those exact semantic pins at matrix
start and identity on every call; rerun after changes or upstream drift. A weights-only correction
retains qualification only with unchanged semantic constituents and expected vectors. No
calendar-only expiry or unbudgeted periodic calls. Hidden-pack controls stay private and outside
prompt tuning. A pass is bounded evidence, not proof of unbiased judging.

**Optional pairwise prose preferences, deferred.** Prose quality and open-ended plan-design
preferences remain separate from per-run grades/P4. A future blind A/B protocol uses a judge
outside both contestant families, fenced outputs, both orders, ties and independent position/
length/confidence controls (including confident wrong versus plain correct). Its separate
run-A/run-B/order/winner-or-tie records report pairwise win rates, never fact-grade credit.
Require at least 9/10 order-swap agreement and 9/10 correct length/confidence pairs for that
future preference protocol; identical output against itself should tie. Those thresholds never
relax the required fact judge's 100% calibration gate.

DDEV: no DDEV task. If environment setup is worth measuring, a **micro DDEV fixture** — the P2 app
with `01-env-detect`'s DDEV output graded by `ddev config` validating, `ddev start`, HTTP 200 and the
DB importing — costs one step's tokens and about a minute of `ddev start`. Include it only if P0
shows the step is cheap; otherwise drop it.

**Check.** Unit tests prove structural checks, strict protocol/family admission and vote reduction;
protected execution restores original tests/bootstrap/config/dependencies, so edits or skip lists
cannot manufacture a pass. Every unit meets P2's 100/0/intermediate oracle controls, then its
live judge passes the exact calibration gate. Prove two qualified immutable votes affect grades,
missing evidence makes no replay calls, and replay is byte-identical with correction lineage.
Before T836, each selected unit/transport must also pass P1's capture/restore, isolation, web,
identity, recovery, timeout and owned-only cleanup gates; stale/mixed/unverifiable comparisons
refuse, all failed/cancelled/unknown attempts survive, and raw observations support k=4/k=2 and
declared extra contestant slots. No unjudged fallback qualifies a graded matrix.

## P4 — Noise floor, then the matrix

**Admission and owner approval.** Before any paid contestant, calibration or judge dispatch,
produce an immutable CLI dry plan showing cells/packs, author/contestant/judge families and exact
models, configuration pins, calibration cache hits/misses, all planned slots (two judge calls per
judged output, at least 14 calibration calls/unit/configuration plus extra variants), failed-call
contingency, token/cost estimates and unknown coverage. Show billable and notional subtotals,
total and judge-specific calls/tokens/USD/allowance/wall-time ceilings and max in-flight count;
default judge concurrency is one. Funded Ollama Cloud and Antigravity do not constitute spending
approval. The owner chooses accounts/model/effort and approves that exact plan hash and ceilings
at matrix time; persist the authorized typed, versioned execution policy before dispatch. Changed pins, extra slots or
higher ceilings need a new approval. No uncapped calibration, fallback or repair calls.

Under one experiment lock, atomically claim a unique contestant/judge slot and reserve a
conservative per-call token/cost envelope against shared admission and judge sub-budget limits.
Count settled costs plus outstanding reservations; finalize/recover under that same protocol.
Unknown/possibly sent attempts retain their envelopes and cannot be redispatched. Refuse strict
reserved-cap admission without enforceable request/output bounds and reviewed rate envelopes.
Stop admitting at exhaustion. This cannot guarantee a provider invoice against hidden CLI calls
or pricing drift; disclose it and use a provider hard limit if the owner requires one.

Reuse pinned/scratch completion pricing/usage inputs, distinguishing billable from notional;
missing usage/rates stay unknown. Usage/cost are measured per invocation, not per criterion:
fact verdicts reference their observation with `sharedBatch:true`, and totals deduplicate UUIDs.
Any equal-share display is labelled allocation. Count both repeats, controls and failed/unknown
attempts once; stored replay adds no spend. Status/final JSON reports spend, reserved/unknown
exposure, remaining budget and unresolved grades, with contestant and judge subtotals.

1. **A/A per chosen step.** One model, one middle effort, k = 4. Predeclare the spread statistic (sample standard deviation plus observed range) per
   (step, pack, fixture/unit, model, effort, judge policy/calibration identity), using the same
   two-repeat judging/reduction and coverage protocol as the matrix. Four contestant observations
   are only a pilot noise estimate. Report contestant spread separately from judge repeat
   disagreement and unclear/missing coverage; unqualified grades cannot set a complete-grade floor.
   A difference smaller than the chosen floor is not reported as a difference, and exceeding
   it alone does not prove significance.
2. **Matrix at k = 2.** Use the matched A/A pilot as a disclosed provisional variance estimate,
   never as proof that every model/effort has the same variance. A zero pilot variance gives
   “insufficient variance evidence”, not a zero-width interval. Do not declare a step
   effort-insensitive from a single pair; say “no difference detected at this budget”.
3. **Adaptive third run.** A cell gets run 3 only when its two runs differ by more than the floor,
   or when it sits within one floor of a ranking boundary.
4. **Effort extremes first.** Run the lowest and highest effort per model. Fill the middle levels
   only on steps where the extremes differ beyond the floor. A step where they do not is
   labelled “no difference detected at this budget” and leaves the effort sweep.
5. **More fixtures before more repeats.** Several small fixtures at k = 2 beat few at k = 5 for the
   same tokens. Add fixtures (other trap sets, other packs on the same topic) before raising k.
   The A/A floor is measured per (step, pack): one pack's noise says nothing about another's.
6. **Reporting.** Per cell: combined eligible-grade mean and structural breakdown, n,
   successes/failures/unknowns, judge identity/calibration and disagreement/unclear coverage, pilot
   noise and a clearly labelled pilot-based interval. For a paired difference use the
   uncertainty of **both** means; a t critical value uses the variance estimate's degrees of
   freedom (k=4 gives 3 for one pilot), not the matrix cell's n. Pool only matched, defensible
   variance groups and document the formula and confidence level in the implementation.
   Adaptive third runs and screening many models make ordinary intervals exploratory;
   confirm selected comparisons on fresh runs of fixtures not used to select them (the holdout
   pack, or another pack on the topic) before publishing a statistical winner.
   Once several independent fixtures exist, bootstrap paired differences by fixture, with a
   fixed seed and every repeat of a fixture kept in one resample unit. Report observed
   all-k-success counts for reliability; do not present a two-run estimate of p raised to k
   as an established reliability probability. Include median tokens, cost and wall time
   with priced coverage, and correctness beside any grade-per-token ratio.
   **As built (T867 B1, `bench report`):** floor = the pilot range `R_p` with `s_p` shown, 95% t at
   df 3 (3.182), both means' uncertainty in a difference, missing data counted per kind and never
   scored; formulas in [Benchmarks](../architecture/benchmarks.md) "T867 B1". No pooling or bootstrap
   yet (one fixture).

**Check.** A/A floors are recorded per step before any comparison is published; every published
difference names the floor it exceeds. A dry plan counts contestant, calibration and judge slots;
unapproved plan hashes, exhausted caps or unqualified judge evidence refuse graded execution.

## P5 — Report

One HTML report in `benchmarks/` per matrix, alongside the older ones, with the old end-to-end
benchmarks marked as not comparable (no noise baseline). A row in `benchmarks/README.md` for each.
Once P6 exists the module's report is the live view and the HTML file is a snapshot of it.

## P6 — Benchmarks module: store, ingest, compute

A module (`modules/benchmarks/`, [Modules](../architecture/modules.md)) with an admin page, its own
tables for packs, contestant result rows, grades and separate judge observations, and two sources:

- **Local.** Every row the runner writes on this install, marked local.
- **Official.** Accepted packs and result bundles committed under `benchmarks/community/`
  (P7). The module imports them at worker boot, which covers every Haive update, and on demand from
  the page. The import is idempotent: a bundle is keyed by its content hash, so re-reading the
  directory is a no-op, and an imported bundle is never edited, only superseded.

**Judge observation history.** Extend S1 through the next contiguous module migration, never by
editing an applied migration or adding module data to core. Add `benchmark_judge_observations`:
one row per batch/call with per-criterion votes in JSONB, not fabricated contestant runs for
calibration or mutable invocation state in grades. If S5a's storage-compatible mapping (`needs_judge` stored as `not_run` with
`coverage.gradingStatus`) is not kept, extend grade CHECKs/DTO/result-event statuses together
for `needs_judge`, preserving old rows/statuses; the S5c storage slice makes that choice. Observation records retain:

- Experiment, unique declared judge-slot id and UUID, calibration/candidate kind, candidate run
  FK where applicable, unit/pack/input/key identities, control id, repeat/order and policy/
  calibration identity. Validate every cross-record binding on the backend.
- Immutable request manifest/artifact refs with original excerpt spans/hashes, fact/grounding
  hashes, opaque id mapping, seed/permutation, source/final prompt hashes and protocol/rubric/
  excerpt versions. Controller-only expected vectors never enter the prompt.
- Reserved → dispatched → one final outcome with pre-send CAS and budget reservation; retain
  failed/timed-out/cancelled/unknown attempts. No resend after a possibly sent call. Final
  observations are immutable; calibration qualification derives from retained control outcomes.
- Raw response artifact/hash, validated raw votes, exclusion codes, requested/served/billed
  identity/family evidence, effective effort/source, CLI/image/build, tool coverage, timing,
  native usage and immutable cost snapshot.

Append combined grades via `BenchmarkStore.appendGrade`, referencing both qualified observation
ids, calibration evidence and reduction version in coverage/artifacts. The replay identity adds
judge configuration, exact prompt hash, verdict-set content hash and reduction policy to the
key/grader/build identities and supersession lineage. A caller-supplied verdict alone cannot
prove qualification. Replay has no credential resolver or executor dependency: verify immutable
hashes/bindings, reduce stored votes and combine deterministically. Canonical grade bytes exclude
replay timestamps. Missing evidence returns `needs_judge`/unavailable and schedules no calls;
live rejudging creates separately approved, budgeted observations. Regrade the whole affected
cohort after key corrections under P3's semantic invalidation rules, preserving prior grades.
Bounded admin GETs may expose observation summaries; no new execution-on-GET or web UI is required
for this prerequisite.

**Topic report, computed on read.** Grades from different packs are not on one scale: averaging a
hard Rust pack with an easy one ranks whichever model happened to run on the easy one. So models
are compared only within a pack both ran on and under one cohort (P1: same build stamp, grader
version, CLI versions and judge policy/calibration identity), with complete judged coverage, as
the difference of their cell means against that pack's A/A floor. A
topic's report combines those per-pack differences across every pack with the topic tag, with equal pack weight by default and showing the number of independent packs, repeats
and builds behind each comparison. An author running more repeats must not silently give their
pack more influence. Predeclare any alternative weights; never average across different step
scales or grader versions. Each difference is
controlled for the Haive build on its own, so differences from several releases can be combined;
the default view takes only the current release. Two
models that never shared a pack are not ranked against each other; the report says so rather than
guessing. Fill a gap only on a pack eligible for both families under P2's author exclusion;
the shared Gemini-authored third pack supports the direct OpenAI/Anthropic comparison, while
Google models remain excluded there. A shared judge does not make different authored packs
comparable. Tokens, cost and wall time are reported per pack, never averaged across packs.

The page shows local and official results side by side and filters by topic, step, CLI version and
build (default: current release).

**Check.** Importing the same directory twice changes no row. A fixed set of bundles gives a
byte-identical topic report, with stable ordering and no clock-dependent fields in its canonical
form. Import all rows transactionally only after full validation; a failed import changes nothing.
Static report generation uses that same pure calculation, not a live module database.
Use module-owned storage through `ensure-schema` and host API/session props through `web-kit`. A synthetic case where A beats B on every pack both ran, while B alone
also ran easier packs where it scores higher than A did anywhere, still reports A ahead.

**Rollback.** Additive; nothing outside the module reads its tables. Deactivate the module and run
its teardown while it is still installed, then `pnpm module remove benchmarks` and rebuild. A module
already removed keeps its data (`Missing`) until "Purge data..." on `/admin/modules` drops it.

## P7 — Sharing through GitHub

- **Export.** The page exports a result bundle: pack id and hash, build stamp, step-source hashes, grader
  version, CLI versions, models and efforts, A/A floors, per-cell grades with intervals, tokens,
  cost and wall time. No raw outputs, prompts or diffs. Export per-run numeric observations, structural outcomes and stable run ids, plus
  grader/fixture/cohort identities; means/intervals alone cannot support recomputation,
  deduplication or adaptive-run auditing. Include judge policy/calibration identity, qualified
  observation references/content hashes and judged coverage; never pool different judges silently.
  Keep cost source/coverage explicit. A bundle and
  its local rows share run identities so importing one's own accepted bundle cannot double-count
  a run; corrections supersede logical run ids rather than inventing new observations.
  Only public packs export; a private pack,
  and any fixture captured from a user's repository, never leaves the install.
- **Submission.** A GitHub issue template takes the bundle, and the pack when it is new. A GitHub
  Action performs bounded data/schema/hash validation with no submitted code execution, no
  secrets and no privileged `pull_request_target` checkout. Refuse `tree:`/unknown builds.
  Treat packs and bundles as untrusted: reject traversal, links escaping the pack, decompression
  bombs, unexpected files and oversized fields before extraction. P2's runnable grader/repo
  checks happen only after maintainer review in a disposable credential-free sandbox with
  bounded resources and no Docker socket; issue labels alone never authorize execution.
- **Acceptance.** A maintainer moves an accepted bundle into `benchmarks/community/` by PR; P6
  ingests it on the next update. Results are self-reported, and the page marks them so. Because
  the pack is public, a maintainer re-runs at least one cell of a bundle that would change a
  published topic ranking before accepting it, and records that re-run beside the bundle; other
  bundles may be spot-checked. A required re-run keeps acceptance from becoming a routine click.
- **Docs list.** A generated docs page (or the wiki) renders P6's topic reports from the committed
  bundles, so the public list and an install's page come from the same data and the same code.

**Sharing limits.** Keep the answer key and hidden grader out of the contestant's mount, prompt,
RAG corpus, subprocess environment and web reach (P1 blocks web tools), even when they are public
in the pack repository. Key access is asymmetric: the isolated judge receives only selected
reviewed facts/grounding and candidate excerpts; contestants never receive keys, ideals or
calibration controls, and judges receive no full key directory, ideal answers or expected vectors.
Public traps cannot prove absence of training contamination; the
generator-family exclusion is a bias control, not a guarantee, and the holdout gap (P2) estimates
it. Grades are self-reported until rerun. Exported HTML/Markdown renders
model text through the shared Markdown policy, and no raw model HTML is executed. P3's zero-call
byte-identical check includes deterministic reduction of immutable qualified judge observations;
missing or invalidated semantic evidence remains pending. A live rejudge is a separately approved
and costed observation, never replay behavior.

## Not taken

- **End-to-end benchmark, even as a rare smoke test.** Decided 2026-10-20: it brings back the
  week-long runs and the allowance drain. Fixture staleness (P1) replaces the reason for it.
- **k = 5 per cell.** Too many runs once efforts are an axis; pooled A/A noise with k = 2 and an
  adaptive third run covers it.
- **The 2008 repository as the main fixture.** Its cost is dependency pain, not model skill.
- **The DDEV end-to-end task.** At most the micro fixture in P3.
- **External eval frameworks** (promptfoo, Inspect AI, Braintrust). They would either bypass Haive's
  step code, CLI adapters and sandbox, which is the thing being measured, or need the same adapter
  work anyway. Their ideas are used instead: pairwise judging, pass^k, A/A.
- **Raw-API model comparison.** Not a benchmark of Haive.
- **A topic applied live to each run.** Decided 2026-11-12: inputs would differ per run, so there is
  no answer key to grade against, the A/A floor measures the generator as well as the model, and
  two users' results on the same topic cannot be compared. A topic produces a frozen pack instead.
- **A plain average across packs for a topic report.** Packs differ in difficulty, so it ranks by
  which packs a model happened to run on. Within-pack differences instead (P6).

## Not verified

- Effort comparisons for steps whose history is mostly unrecorded remain owed to P4; P0
  item 2 records the measured counts (7,587/8,938 successful samples with NULL effort).
- Whether every candidate step's `llm` phase can run alone from a fixture, or some read state
  outside the workspace and the step rows (RAG tables, global KB, runtime containers). P1 lists
  each such read per step before capturing it; a step that reads live services needs those in the
  fixture or leaves the first matrix.
- The allowance-per-token ratio (P0 step 4).
- Whether release images ship `benchmarks/community/`, which P6's boot import reads; if not, the
  import reads it from the release assets or the module carries the directory.
- Whether a generator plus user review produces answer keys good enough to pass P2's check without
  a hand-written ideal output, or the user has to write one.
- Whether each CLI in the matrix can block web tools for a run (P1). Claude-family adapters take
  `--disallowedTools`. The codex adapter's own comment says only the omitted `minimal` effort
  disables web search, so codex searches at every effort Haive offers and has no switch for it yet.
- Whether pack rankings agree with live outcomes, such as per-model fix-loop rounds and 08c
  findings on real tasks. Task mix confounds that comparison, so it is a sanity check only: a pack
  ranking that live outcomes contradict sends the pack back for review rather than overruling
  either.

## Decided

- 2026-12-16: rationale facts are graded by a blind LLM judge brought forward from P3; its
  calibrated verdicts count in grades. Phrase matching is withdrawn. Structural evidence
  (paths, spans, commands, tests) stays deterministic. So T836's graded matrix requires S5a
  structural/oracle readiness, S5b protected execution, S3 isolation and S5c calibrated
  cross-family fact verdicts; zero-call structural diagnostics may proceed beforehand.
- 2026-12-16: the judge's model family must differ from both the contestant's family and the
  pack author's family. Pack 1 is OpenAI-authored (`php-reference-v1`), pack 2 Anthropic-authored
  (`php-reference-claude-v1`); a model is not graded on a pack its own family authored. Add a
  shared third pack authored by Google Gemini through the Antigravity CLI, so OpenAI and
  Anthropic models can be compared directly on the same pack; Google models are left out of
  that pack's report. Amp and gpt-oss count as OpenAI family; Gemma counts as Google.
- 2026-12-16: the judge comes from a fourth family served through Ollama Cloud (GLM, Kimi,
  Qwen or DeepSeek), chosen by the calibration gate; never Gemma (Google) or gpt-oss (OpenAI).
  Funded accounts are Ollama Cloud and Antigravity; no purchases now. Accounts, exact model/
  effort, aggregate/judge ceilings and approval of the immutable dry-plan hash are decided at
  matrix time before paid dispatch. This documentation authorizes no spend. (The S5c design,
  not the owner, sets two judge repeats, exact live calibration and failed/unknown attempts in
  shared spend admission; see P3 and P4.)

- 2026-12-15: P0 items 1–3 and 6 measured; see [P0 results](#p0-results-2026-12-15) for the
  persisted per-step/cell tables. Illustrative identifiable matrix: 31,154,367.6 tokens; proposed
  first wave: 23,268,261.6 tokens, both at the conservative 2.4 factor (the plan's literal 2.2
  gives 28,558,170.3 for the matrix) before calibration and overheads. Items 4 and 5 remain owed.
  **Approval owed before P4**, including the third-run policy and the complete allowance/time budget.

- 2026-10-20: models and efforts measured through Haive, single steps on frozen inputs; no
  end-to-end benchmark; k = 2 default; an easy modern PHP fixture with planted traps; no DDEV task.
- 2026-11-12: inputs come in frozen topic packs any user can author, with the PHP fixture as the
  reference pack; results and public packs are shared by GitHub issue and accepted into
  `benchmarks/community/`; a benchmarks module stores local and accepted results, imports on boot
  and on demand, and computes topic reports from within-pack comparisons.
- 2026-11-27: grading never trusts what the contestant can change or reach: the pack's original
  tests are replayed, web tools are blocked and the tool surface joins the cohort. A private
  holdout pack estimates contamination and confirms tuned changes; answer-key corrections are
  recorded with a reason and re-grade by replay; two traps test false premises and embedded
  instructions; the judge is blind and calibrated for length (fact judging now follows the
  stronger 2026-12-16 gate); a bundle that would change a
  ranking is re-run before acceptance.
- 2026-12-06: a prompt A/B mode (P1b) compares two builds that differ in one step's source only,
  tuned on the reference pack and confirmed on the holdout; prompts change only through reviewed
  code, and an automated prompt search is not planned.

## Relation to other plans

- `refactoring-economics-lessons` D2 and `parsimony-lessons` P3: one replay harness serves all three.
  A change those plans tune on the reference pack is confirmed on the holdout pack (P2).
- `parsimony-lessons` P0: its change-size counter can be one more grade column for
  `07-phase-2-implement` results.
