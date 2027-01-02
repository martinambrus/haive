# Step summaries

The task header's history clock and the fixed header's history clock open the same **Implementation history** panel
(`web/src/components/task-history.tsx`). It is a compact view of existing finished step rows,
not another summary invocation. `web/src/lib/task-history.ts` generates brief outcome
headlines from finding counts/severity, fix counts, and explicit review/check verdicts.
It never clips or reprints the agent's detailed recap or diagnosis; the linked step holds
those details. Reviewer counts describe findings, not unique defects, including typed
findings whose explanatory prose is absent. Bodies render through
`InlineMarkdown`. Only workflow steps from `07-phase-2-implement` through
`09-gate-2-verify-approval` are eligible, in every round; the explicit ID set excludes
planning, setup, commits, learning and unrelated workflow families. An agent step with no
actionable result is omitted rather than represented by a generic completion line.
A successful deterministic step is omitted: an agent entry needs both
`usesCli` and a positive `cliInvocationCount`. Deterministic failures, failing checks and
fix requests remain visible. Skipped and unfinished rows are omitted; entries sort first
to last by `endedAt`, with dates and the task page's existing round labels. Selecting a title opens
the full step, including from another tab, and takes precedence over automatic follow-scroll.

Incomplete/truncated reviews, advisory findings, refutations and checks that did not run
must never turn into a blanket clean-review claim. Validation discloses
`excludedDimensions` even with a `VALID` verdict or applied fixes. An empty audit records no findings, without claiming the audit
was clean: its producer also writes `audited: true` for an unparseable report. Manual
browser checklists are neutral, and `verificationIncomplete` prevents a browser pass
claim even when fixes were applied. Confirmed browser passes require a known test method, and their headline includes browser fixes without calling them validation fixes.
An unavailable/skipped browser check's `passed: false` is pass-through copy, not a failure;
it is a verdict only when `ran: true` and the check was not skipped. An `ISSUES_FOUND`
validation verdict outranks partial applied fixes even when the issue list is empty.
Fix-round headlines require a recorded request or an explicit gate decision: QA's
`blocking` severity flag only proposes findings for the developer to accept or send back.
A `done` row's `errorMessage` alone is not a failure: only the failed status or a current `fix_loop.requested` event proves that
outcome. While open, the panel polls only those sparse events via the existing authenticated
events endpoint; an event older than the row's latest `startedAt` belongs to a replaced
attempt and is ignored. Escalation-gate completion rewrites `endedAt` without starting a
new attempt, so it does not discard that attempt's request. Legacy rows without a start
time fall back to their completion time. The panel follows the same lifetime as step cards: separate fix
rounds remain separate, but a manual retry replaces that step row's previous result. The
previous-visit boundary is local to the browser and task: closing stores the last completion
present in the panel. Reopening captures the current steps and hydrates their historical fix events before showing the list and freezing a single horizontal divider after that entry
when newer entries exist. While this initial request is pending, the panel shows a loading status; closing it does not mark unseen outcomes as visited. Events recorded after opening cannot create a divider. There is no divider on the first visit or when there are no new
entries, and live updates never introduce or move it during the current visit. There are
no read/unread indicators or controls. The panel remembers its scroll position per task when closed
and reopened, restoring it before paint. A reader at the end stays there as later entries
arrive; a reader browsing earlier entries keeps their position. Closing also captures the
position synchronously, since Escape can arrive before the browser's queued scroll event.
No worker changes,
migrations, extra LLM calls or historical backfills are needed.

The "What the agent did" panel (`task_steps.summary`) has two producers, and the cheap one wins. `resolveCuratedSummary` (`_step-summary.ts`) lifts `findingsSummary`/`summary`/`notes` straight off the apply output for the steps that emit one — no LLM, and it mirrors its own task-ledger entry. Only when the output carries none of those keys does `maybeEnqueueStepSummary` (`step-runner.ts`) spend a CLI call, and that pass is best-effort throughout: a missing provider, a `skip` dispatch, an empty agent text or a failure all leave `summary` null and never touch the step machine.

**Which CLI writes it is a per-task choice, not the step's.** `tasks.summary_cli_provider_id` (NULL = inherit the step's chain: per-step pref, then `tasks.cli_provider_id`) and `tasks.summary_llm_enabled` (false = skip the pass entirely) are set on the New Task form. The chosen recap provider is honored only while it is still `enabled`; a disabled recap setting inherits the step's own chain. If the resolved step chain names a listed but disabled provider, `resolveDispatch` returns a skip instead of choosing another provider. The recap stays empty and `maybeEnqueueStepSummary` warns with the task, step and provider ids; it never fails the completed step. A null or unlisted provider id still follows the dispatcher's default-provider ordering. MEASURED before the setting existed: claude-code spent 33,945 tokens (24,064 of them cache reads) and 22s writing three sentences.

**Both New Task CLI dropdowns remember their last choice per repository (a type that needs no repository asks `GET /tasks/last-cli` without one and gets the user's latest choice across their repositories), and the memory is the CHOICE, not the column.** `GET /tasks/last-cli` used to read the FK columns alone, and a NULL there cannot say whether the user picked "none"/"inherit" or never picked — so only a picked provider was ever remembered and the summary dropdown reset to inherit every time. `tasks.cli_choice_recorded` / `summary_cli_choice_recorded` carry that missing bit, set from the PRESENCE of the field in the create request (the form always names all three; the plan, kb_author and upgrade-rollback spawners name none, which is why "most recent task on this repo" could not be read as a choice). The route's WHERE still admits the legacy predicate and orders flag-first, so rows written before the columns existed answer exactly as they did and no backfill was needed — `packages/database/migrations/pre-baseline/` is a parity record and the applier (`drizzle-kit push --force`) syncs DDL only, so an `UPDATE` there would never have run. `cliProviderId` in that response keeps its old meaning, the provider this repo last RAN on. The plan pickers (plan chat, merge conflicts, the plan starter) no longer read it: they preselect from `GET /repositories/:id/plan/build/clis`, which returns what `resolveProvider` in `routes/plan.ts` will actually run, an ENABLED provider from this repo's latest task, else the user's latest task anywhere, else their oldest enabled one, so a fresh repository no longer lands on whichever test fixture was registered first. A plan task started with a picked CLI is spawned with `ignore_saved_step_clis` set, or a saved per-step preference runs instead of the pick — MEASURED, a plan chat whose picker named codex ran on Claude through an explicit `01-plan-chat` preference saved days earlier. The chat panel reads the step's effective CLI (`stepCliProviderIds`) rather than the task column for the same reason: changing the CLI mid-conversation records a step choice for that task and leaves the task column alone.

**A step's CLI picked during a task belongs to that task.** The step card, the CLIs tab and the skill-verification gate's "CLI for the fix" (`09_6`, for the repair or regeneration it routes to, the default it shows included, so the fix runs on what the form showed) write `task_step_cli_choices` (task, step, role), which every resolver reads before the saved `user_step_cli_preferences` (`resolvePreferredCli`, `enrichStepsWithCliPreferences`, `resolveCurrentStepCliProviderIds`), and the saved preference is rewritten only when the person ticks "Also for my later tasks" (`remember`). A pick used to rewrite it every time, so a CLI switched to rescue one stuck run became the default of every later task of that user — observed twice: a plan chat switched twice in 8 s moved `01-plan-chat` for good, and a live check left `01-plan-build` on a test model. A NULL choice is the task clearing the slot, so the saved preference stays out of it there; a role it clears falls to the step's default slot, as an unset role always did. A task that sets `ignore_saved_step_clis` honours no saved preference, only its own choices. The marker table that once let such a task honour one (`task_step_cli_touched`) is gone: nothing wrote or read it, and migration `0248` dropped it with its rows.

**The escalation gates can override one implementation round only.** Both the
round-limit and oscillation forms write an exact-round default-role slot
(`fix:<round>:default`) in `task_step_cli_choices`, in their fenced Continue
transaction. It takes priority over an older ordinary task choice for that round's
`07-phase-2-implement` dispatch; a later step-card pick or clear supersedes it, even if
its provider was disabled or deleted. Ordering stays in PostgreSQL, preserving full
timestamp precision, with the ordinary default winning an exact tie. Other rounds
and roles ignore the slot. The task card, CLIs tab before a row exists, current-step
usage strip and disable-impact reader apply the same precedence for the relevant round.
An active round choice whose provider is deleted, no longer owned or disabled is
reported as unavailable (`roundCliUnavailable`, present only when true), rather than as
an ordinary cleared slot. The card and row-less CLIs picker explain how to choose another
CLI, and the usage meters and disable-impact count name no fallback for that slot. A later
ordinary card clear still supersedes the round choice and restores normal fallthrough.
The preview describes the implementation step in the next fix round of this task;
no user preference is written. The provider is refreshed at dispatch and remains
the only candidate. A stale gate submission is reoffered with a fixed explanation
instead of failing the task. See [Fix loop](fix-loop.md).

**"None" on New Task is no default CLI, not no agent.** A NULL `tasks.cli_provider_id` removes only the fallback of last resort. A step with an explicit saved per-step CLI (`user_step_cli_preferences` or `user_step_cli_role_preferences`, `explicit = true`, provider row still exists) keeps it; a switched-off one holds the step and is never replaced, because `resolvePreferredCli` reads the saved row before the task column and only the lock (`ignore_saved_step_clis`) puts it out. A CLI step with none saved is dispatched on the DEFAULT provider, and the dispatch fails only when no enabled provider can take it. The default is `resolveDefaultCliProvider` (`@haive/shared`, `cli-providers/default-provider.ts`): the caller's enabled providers by `created_at`, oldest first, `id` breaking a tie. `orderProviders` (`dispatcher.ts`) ranks every candidate by that order behind the preferred one, so a step the first candidate cannot take (MCP, vision, sub-agents) moves to the next-oldest and never to whatever order Postgres returned the rows in. `loadProviders` has no `ORDER BY` and needs none: the sort is in JS, on the `Date`s, because Postgres orders `created_at` to the microsecond and a `Date` holds the millisecond, so a SQL ordering in one place and a JS one in another would disagree on a close pair. `dispatcher-default-provider.test.ts` pins the order, and the api answers the form from the same function. Oldest first because it is stable under additions (registering another CLI never changes what existing no-CLI steps use), because it is where `resolveProvider` in `routes/plan.ts` already ends once the user's recent tasks name no provider, and because it reads only rows dispatch has already loaded. Native Muse Code participates in the implicit default only when the caller passes the fresh owner gate verdict; the shared resolver denies it by default and preserves explicit IDs. No user-level default-CLI setting exists (`GET /tasks/last-cli` is a remembered choice that preselects the form, not a default), so the order has no tier above it. The default is computed at each dispatch, not frozen on the task, so disabling or deleting the oldest provider moves the remaining no-CLI steps of a live task. A parked provider-sensitive step is not left on detect output computed for the old default: `task_steps.detect_cli_provider_id` (migration 0223) records the provider the stored detect was computed for, and `advanceStep` re-detects a step entered `pending` or `waiting_form` when it differs from the task's current CLI, dropping the stored form and any answers sent with that advance. NULL means unknown (rows from before 0223) and is never re-detected. Seen live (task c69d681f): `custom.haiku-writer.write-haiku` ran on Claude Code from a saved preference after the dropdown said "deterministic steps only". The option therefore reads "(none — no default CLI)", and with none picked the form lists the steps of the chosen type that keep a saved CLI and which one, then names the default, `Steps with no saved CLI will use <label> (<name>).` `GET /task-types/:slug/saved-step-clis` answers `buildUpcomingCliSteps` (the CLIs tab's own candidate rule, so the two cannot disagree) with no task and only the steps holding a saved CLI in some slot; the web reduces each with `stepCliProviderIds`, so a saved CLI whose provider is disabled is listed, as the worker holds on it; only a deleted provider's saved CLI is dropped. The same response carries `defaultProviderId`, the shared function over the caller's own providers (null when none is enabled, which shows no line), so the line names the provider the worker's fallback tries first; a step that needs a capability that provider lacks lands on the next one, as above. The lock is disabled while none is picked: with no task CLI it could only mean "ignore every saved CLI and run everything on the default", which the form no longer offers. The page derives `lockOn = ignoreSavedStepClis && cliProviderId !== ''` for the display and the body, so a lock ticked before none was chosen, or a repository switch that brings back a remembered none, is never posted. The worker still handles the pair when a provider delete leaves it behind (`ON DELETE SET NULL`): it honours no saved preference, only the task's own choices. The Workflow choice asks only once the repository's onboarding verdict names `workflow` or `onboarding`, and a workflow list can include a step its triage path later skips (the CLIs tab says the same). The per-step picker's none option reads "(none — use the default: <label>)" once the task page knows the effective provider (the plain "(none — use the default)" before that): it records a NULL task choice, which falls to the task's CLI, else the default provider. A seat dropdown has one empty option, "(none — use the step's CLI)", since an unset seat falls to the step's own CLI. Every picker that preselects with nothing chosen (the terminals, and the plan pickers when `plan/build/clis` names no enabled provider) takes `defaultProviderId` from `GET /cli-providers`, the same function over the caller's providers, never the first row of that list, which is newest first with `id` breaking a tie. A write that stores a provider for a task, its summary, a step choice, a plan task, a type draft or a KB enrichment refuses a disabled one with 400 `cli_provider_disabled` and names the field (`loadUsableProvider`, `api/src/lib/step-cli-choice.ts`); clearing with null is always allowed. A provider bound to a task or step before it was disabled holds each later CLI-consuming or provider-sensitive step until it is enabled again or the step's CLI is switched. The New Task dropdowns and the KB enrichment dropdown offer only enabled providers, and a terminal with every provider disabled says so.

**Every other reader of "the task's CLI" asks the same function.** `resolveTaskCliProviderId` (`@haive/shared`, beside `resolveDefaultCliProvider`) answers the task's own column when it names a provider, a disabled one included, so a task with a CLI changes nothing, and the default otherwise. The step runner builds `ctx.cliProviderId` from it on every pass, over the providers the advance job loaded (`buildStepContext`, which the pre-admission `shouldRun` shares, so `willSkipBeforeAdmission` must be handed them). So for a none task the model-health canary (which writes `tasks.model_identity`), the plugin install, the agents directory `07_5` and `11` check, the CLI metadata `07-generate-files`, `04-tooling-infrastructure` and `01-declare-deps` read, the "CLI for the fix" preselect of `09_6`, and the sandbox image and network policy of the project commands of `08` and `08b` (`runStepCommandInSandbox`) all follow the default. `08` then runs the project's tests, lint and typecheck instead of reporting them not run, and its verdict is no longer qualified for that reason. Dispatch is untouched: `AdvanceStepParams.cliProviderId` stays the raw column, which `resolvePreferredCli` passes on as its fallback, and `orderProviders` ranks the same provider first for null and for its id. The api asks the function for the usage strip (`currentStepCliProviderIds`), the depletion alert gate (`activeProviderIds`) and `effectiveCliProviderId` on `GET /tasks/:id`, which the task page reads for the header chip and for the none option of the step pickers. On a composed-LSP task that value obeys the lock's allowed set, and an explicit null (the lock refuses every candidate) is authoritative in the web, distinct from an omitted field from an older api. The step cards of a composed task also carry `effectiveCliProviderIds` and `effectivePreferredCliProviderId`, the CLI dispatch will run after the lock skips a saved pick (`[]` means the lock refuses, or the round's choice is unavailable, which the card says by `roundCliUnavailable`); the raw saved and task picker values stay beside them, and the fields are absent on any other task. The value is fresh on every pass and recorded nowhere, like the dispatch default: a record could not survive the deletion of its provider (the row goes, its image with it), and after a disable it would keep pointing at a provider the user just turned off. So a project command runs in the image of the provider that the task's CLI steps without a saved or chosen CLI run on. A step with its own saved or chosen CLI keeps it for itself, and `08` follows the task level, not the implementing step, as it always did for a task with a CLI. A task that names a disabled CLI of its own holds each fresh CLI-consuming or provider-sensitive step, a mid-step dispatch refuses with a named skip, and the sandbox command, the plugin install and the usage chip still read its row. With no enabled provider at all nothing changes: the canary and the plugin install skip, and a project command reports not run.

**The invocation is unlinked but attributed.** `task_step_id` stays NULL — that column is what places a row in the step terminal, the retry blocker, park folding, the step's invocation count and the `cli_invocations_one_live_per_step_idx` partial unique index, and a recap written after the step finished is none of those. `summary_for_step_id` carries the SPEND home instead, so `enrichStepsWithCliStats` folds it into the step's token/cost badge by `coalesce(task_step_id, summary_for_step_id)` while both COUNTERS stay on `task_step_id`. `sumTaskTokens` and `sumTaskProviderBreakdown` accept `task_step_id IS NOT NULL OR summary_for_step_id IS NOT NULL` — deliberately not "no filter", because a summary row written before that column existed carries neither and must stay out of both sides, which keeps a task's list total equal to the sum of its per-step badges on old tasks with no backfill. Cost resolution needed no change: `resolveInvocationCost` already runs before the `step_summary` branch returns.

**The fan-out prompt is capped, and the cap is the point.** `buildAgentMiningSummaryPrompt` used to divide 7,000 chars by the agent count but floor the result at 800, which grows without bound past ~8 agents; its comment assumed "2-6 depending on QA level", from before plan mining fanned out to 61-623 agents on one step. MEASURED across every step-summary invocation on the dev install: 71 agents produced a 62,212-character prompt, 70 produced 52,875 and 623 produced 53,720, and all three were killed by the pass's own 60s budget having written nothing, while the three near 8,000 characters all succeeded. `SUMMARY_AGENT_TEXT_BUDGET` and `SUMMARY_AGENT_LIMIT` are both hard caps now, the elision is stated in the prompt, and past the limit the closing instruction asks for an overall summary instead of one line per agent — 70 lines was never the recap the panel is sized for.

**The recap prompt fences the agent's words, and a step may withhold some.** `buildStepSummaryPrompt`
and `buildAgentMiningSummaryPrompt` put each reply inside `fencedAgentBlock`, so a reply cannot close
its block and speak as the host, and the recap is later mirrored into the task ledger that other
prompts read. A step whose reply carries text no recap should repeat supplies
`StepDefinition.summaryInputs`, which reshapes the applied output and the reply before the prompt is
built; a null reply leaves it out. 08a uses it (`browserSummaryInputs`) to drop the tester's step
trace and the stored tail of an unreadable report. It reads the reply with the tester's own report
parser: a verdict it finds goes to the recap re-serialized without `trace`, with the notes kept. A
reply that yields no verdict is summarised from the applied result alone, and a fixer's reply passes
through unchanged.

**Extra CLI calls do not prove a reply was rejected.** `attemptCount` on the task detail and
steps DTO counts all non-superseded singleton calls, including planned unit/pass calls and
pre-form continuations. It keeps that meaning. `rejectedReplyCount` counts only consumed,
non-superseded singleton invocations with a host `step.reply_rejected` event. The runner
records that event atomically with consumption at its three unusable-reply retry sites:
apply parse/shape rejection, `shouldRetryPreForm`, and output truncation. The event id is
the rejected invocation id, so replay cannot double-count it. Accepted loops, follow-ups,
approved pre-form continuations and AI fixes consume without a rejection event; orphan and
capability recovery supersede instead. Mining and DAG fan-outs remain excluded. Manual
Retry supersedes the old invocations, so their retained events do not affect the new attempt.
`rejectedReplyBanner` in `web/src/lib/step-banners.ts` gates on this count, suppressing loop
history and missing evidence from older APIs. Titles, exit codes and warning/status copy
never identify a rejected reply. Legacy rejected replies have no event and are intentionally
not guessed or backfilled; new retries of single-call steps retain the warning and count.
No schema migration is needed. Rollback reverts the code and can retain the inert events.

**Unstarted summaries whose queue jobs disappeared are recovered.** The minute stalled
sweep and boot's `reconcileUnenqueuedStepSummaries` both call `redriveStepSummaries`
(`queues/step-summary-redrive.ts`). Only unlinked, unstarted, unended, unsuperseded
summary rows are re-dispatched, after five minutes in the ordinary sweep. A live cli-exec job
in any unfinished state retains its turn; an unreadable queue leaves all rows alone.
So does a run this worker's handler is still on (`invocationHeld`): Redis can lose its job
while it prepares, an image build included, and it has no sandbox yet. Like the step
sweep's hold, this relies on the single worker per install.
The task budget admission check recomputes usage before recovery, and a latched hold
retains the row without consuming an attempt until Resume (terminal exemptions match
pickup). Step-linked runs have their own recovery ([Worker restarts](worker-restarts.md)).

Each claim locks the invocation and records a `cli.step_summary_redriven` event with
its invocation id and attempt number before enqueueing, with no Redis await under
the lock. Three claims are allowed, separated by five minutes even across boot.
The custom job id `step-summary-<invocation>-<attempt>` makes duplicate adds of one
claim harmless. Preparation failures and uncertain queue acknowledgements count too,
so neither a permanently invalid provider nor an unreachable queue loops forever.
After the last cooldown, a missing job ends the row with exit -1 and retries ordinary
scratch cleanup; failed tasks keep scratch under that cleanup's existing policy.
A worker death between the claim and enqueue spends that claim and waits for the next.

**A started summary whose job is gone is ended, never re-run.** A spent stall limit or a
flushed Redis loses a job after its run has started. A failed read of the provider secrets or
the git identity is not such a loss: the job retries it and the handler records it on the last
attempt ([Error diagnostics](error-diagnostics.md)), so it leaves a row only when the job is
lost between attempts. The row of a lost job would stay in flight for good: it keeps the
task's scratch workspace and auth-volume copies and counts in the fair-priority backlog. The
same pass ends it with exit -1 once no unfinished cli-exec job names it, no handler of this
worker holds it, no CLI sandbox carries its `haive.invocation.id` label and it started more
than five minutes ago (at boot, any time ago), then retries scratch cleanup. A queue or
docker read that fails leaves it alone. The boot auth-volume reaper removes the auth copies
once the row has ended.

Recovery rebuilds only the CLI command from the stored effective prompt, provider and
effort, using that provider's current configuration. It does not choose another provider
or append guidance to the prompt again. A task whose recaps were turned off
(`tasks.summary_llm_enabled`) is not re-dispatched: its row is ended and superseded, so
the step card reports no failed recap. Normal dispatch and recovery share
`queues/cli-invocation-jobs.ts` for enqueue options, including the current backlog/vote
priority and fair-scheduling switch. That module also owns the live-job reader and its
MEASURED BullMQ state rationale. Claude-family recaps pass `--mcp-config /haive/mcp.json`
with an empty server map and `--strict-mcp-config` to exclude user and project servers.
The recap keeps its no-MCP/tool-disable preference,
shared 60-second timeout and existing completion handler. A target that is no longer done, or
whose completion is newer than the invocation, ends the old recap instead of applying
its prompt to the replacement. New summary reservations atomically record a version-1
`cli.step_summary_dispatch` event with only `maskAgentDefinitions`, agent/house-rules
stamps and `sandboxToolchain`. Recovery copies those fields without re-evaluating the
isolation decision or treating today's sandbox image as the original one; exec still
rechecks the recorded image before trusting its advisory. A failure to record that event
rolls the reservation back and follows the existing best-effort summary-failure path.
No argv, credentials or extra prompt copy is stored. Older rows without this event can
retain only their recorded agent/house-rules columns; their unrecorded isolation and image
identity cannot be reconstructed. Provider command configuration remains current rather
than a historical snapshot.

Deploy the worker code together; no schema migration or API/web rollout is needed.
Keep the existing one-worker-per-install deployment. Rollback reverts the worker code
and retains the inert events; already restored jobs use the existing handler payload.
It restores the previous loss behavior for future missing jobs. A removed scratch
directory cannot be recovered by reverting code.
