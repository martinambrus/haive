# Plan canvas

`plan_nodes` and friends (`packages/database/src/schema/plan.ts`, migrations 0130/0131) are the durable, per-repo tree of what a project is MEANT to be — the intentional counterpart to the KB, which only describes how the code currently is. One plan per repo, enforced by a partial unique index on the root node rather than a `plans` table. A repo with no remote and no local tree is a first-class `source: 'blank'` repository: the repo-queue INIT job creates the storage dir, `git init`s it and lands one commit, so worktrees, task attachments and the `.haive-data/` mirror all work on a project that does not exist yet.

**One writer.** Every write — LLM turn, UI edit, markdown import — goes through `applyPlanPatch` in `@haive/shared/plan` (NOT the worker: the api writes plans too and cannot import the worker; `global-kb/task-context.ts` is the precedent for a shared package taking an injected `db`). It owns the materialised ancestry (`path`, self-inclusive and slash-terminated so one `LIKE 'prefix%'` selects a subtree), the `version` optimistic-concurrency check (a stale `expectedVersion` is a 409 the UI must SHOW, never a silent refetch), and subtree moves, which rewrite every descendant in one prefix-substitution UPDATE. Within one patch every op is checked against the version its node had when the patch first loaded it, so two ops a person approved together against version 3 both land; a version the node only reaches inside the patch, or a write by anyone else between two of its ops, is still a conflict. An agent's patch must carry that version for every existing node it changes or deletes (`requireExpectedVersion`, set by `applyAgentPatch`): an op without one is dropped and reported, where it used to skip the check and replace whatever a person had changed on the canvas since the agent read the plan. For the same reason it deletes only a node with no children, so a subtree goes leaf by leaf, each delete with its own version: the cascade from a parent would take descendants whose versions it never sent. In the shared applier an ordinal-only reorder is exempt from caller-supplied versions for every caller but plan chat, because the sequencing step writes a whole build order at once and a node-level version would reject it over an unrelated edit to one child (MEASURED: 1,350 of its upserts, none versioned); plan chat and the workflow proposal steps are shown every node's version (`withVersions`), which the committed mirror is not. Every node update and delete also compare-and-swaps the version the applier itself read, including calls without `expectedVersion`; a write that loses that race rolls back the patch. Unversioned derived intents retry at most three times through `retryPlanConflict`: deterministic sequencing re-reads nodes and edges and rebuilds the whole pass, since a changed dependency can move a node no earlier chunk named, and chunks already written drop out; ordering-only agent replies retry their whole claim-and-patch transaction without re-asking the agent; the clarification, build and coverage folds likewise retry unversioned replies up to three times, re-reading their derived context inside each attempt, and propagate exhausted conflicts as PlanPatchError; any caller-supplied expectedVersion disables those retries, and build/coverage stamp a stale agent version so a later wave re-asks it rather than failing the step; task completion re-reads status and version so a concurrent human verdict survives, then supplies that fresh version; explicit whole-plan and subtree deletes retry the same target, never a replacement root. A caller-supplied stale version is still reported, never silently retried. Atomic-race messages name the read version rather than claiming an expectation the caller never supplied. The SQL offset must be cast — `substring(path from $n::int)` — because an untyped bind resolves to Postgres' POSIX-REGEX `substring(text, text)` overload and returns NULL. `importPlanMirror` is the ONE deliberate bypass: a mirror restore recreates nodes with their original ids verbatim (the spec writer and plan.md quote those ids), which the patch contract deliberately cannot express; it runs only when the repo has zero plan rows and refuses whole rather than half-import when the ids collide. Every patch, including an update-only patch with an existing mirror row, takes the repositories row FOR KEY SHARE before any plan row. This excludes a repository delete (FOR UPDATE, then the cascade) for the whole of both transactions. A patch that loses is `PlanPatchError` `repository_gone`, a kind of its own: the api answers 404, and the clarify, build (including onboarding's 10_8), coverage, sequence and chat folds propagate repository loss at once rather than stamping a failed agent apply or re-rolling it. KEY SHARE is compatible with other plan writers and with the project-state writer's FOR NO KEY UPDATE. The project-state writer holds its row through file/git work (MEASURED with 150 claim files: 360–430 ms and 670–830 ms in its two foreground transactions; the sweep about 2 s across four chunks), without delaying a plan patch's KEY SHARE. Repository FOR UPDATE holders, including onboarding/upgrade admission, can delay it. A patch that reads or changes ancestry (a create or move that names a parent, a delete, a `depends_on` link) first takes the per-repository plan-patch lock (`lockPlanPatch`, `shared/src/plan/patch-lock.ts`), a transaction-scoped advisory lock taken before any ancestry read or row lock and waited for at most 1 s (`PLAN_PATCH_LOCK_TIMEOUT_MS`), then `PlanPatchError` `busy`: a subtree move would otherwise race a child insert that keeps its parent's old path. A field- or ordinal-only update, another link or an unlink never takes it. The worker's agent folds (00b, 01, 02, 03 and node completion) retry a busy patch in-process with a bounded backoff before failing the step with a true sentence ("The plan stayed busy. Retry this step to ask the planner again."). A mirror flush never takes it; a reconcile or import takes it only around its database apply, after the file and git work, with the non-blocking `tryLockPlanPatch`, and a busy one holds like a raced flush (`PlanMirrorHeldError`).

## Plan writes and repository deletion (T483)

`lockRepositoryForPlanWrite` is shared by patches, plan answers, code-link staleness,
mirror import/reconcile/flush and both plan set-aside phases. Domain advisory locks come
first, then repository KEY SHARE (NO KEY UPDATE for checkout mirror sections below), then
plan/conflict/outbox rows. A missing repository
throws coded `repository_gone`; an answer preserves its existing `not_found` result, and its
production caller translates bounded contention to the existing `busy` result after rollback.
Single-statement dirty/error marks and mirror-base/hash-only updates retain their ordinary
order: they acquire no earlier node/conflict row and cannot form this cross-row cycle.

| Writer                                                                | Lock order                                                                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canvas edits, workflow proposals, advisory decisions, task completion | optional ancestry P → repository KEY SHARE → plan rows in op order → mirror outbox                                                                   |
| Clarify, build/10_8, coverage, agent sequence folds                   | mining claim → optional P → repository KEY SHARE → plan rows → mirror outbox → claim note, all in one transaction                                    |
| Deterministic sequence, plan chat                                     | ordinary patch transaction; chat transcript follows commit                                                                                           |
| Task creation's taskable flag                                         | pool-backed patch after task creation commits; no admission row remains held                                                                         |
| Plan question answer                                                  | plan merge → project state → plan mirror → repository KEY SHARE → conflict → node → base/conflict/outbox                                             |
| Code-link staleness                                                   | repository KEY SHARE → code links → mirror outbox; flush follows commit                                                                              |
| Mirror import                                                         | task key → mirror → repository NO KEY UPDATE → nonblocking P around apply → nodes/edges/code links → mirror outbox                                   |
| Mirror reconcile                                                      | task key → mirror → repository NO KEY UPDATE → nonblocking P around ancestry apply → version-fenced nodes/edges/code links/conflicts → mirror outbox |
| Mirror flush                                                          | task key → mirror → repository NO KEY UPDATE → optional outbox creation → question convergence → outbox stamp                                        |
| Plan set-aside                                                        | mirror → repository KEY SHARE → mirror mark → kept-metadata outbox; restore optionally takes task key before mirror/repository                       |
| Repository delete (unchanged)                                         | task key → repository FOR UPDATE → id-ordered step batch → id-ordered tasks → repository DELETE and FK cascades → cleanup records                    |

The mining-claim → repository edge crosses onboarding/upgrade Retry and revival, which take
the repository FOR UPDATE before deleting agent rows. Those folds explicitly pass
`repositoryLockTimeoutMs: LATE_LOCK_WAIT_MS` (250 ms) through `applyAgentPatch` to
`applyPlanPatch`. Answers after the mirror lock, and mirror/set-aside operations, retain the
250 ms helper default. Pool-backed patches (canvas edits, chat and non-mining worker writes)
and code-link staleness hold no earlier row and use `TASK_START_LOCK_TIMEOUT_MS` (5 s).
Both bounds use `boundedLockWait`'s LOCAL `lock_timeout` around repository acquisition only.
The API/worker plan pools set no `statement_timeout` in code and inherit the database/role
setting (PostgreSQL's default is 0, disabled); the PostgreSQL control sets a 10 s statement
backstop, above the 5 s repository lock bound. A deployment override shorter than 5 s can
cancel the statement first. SQLSTATE 55P03 becomes
`PlanPatchError` `busy`; the whole transaction rolls back, including consumed_at and partial
notes. Worker patch retry backs off only after releasing that transaction. The bound covers
repository acquisition, restores the ordinary timeout on success, and leaves subsequent writes'
wait policy intact. As with other late-tier bounds, a peer already near its deadlock detector's
deadline can still detect first; retain the timeout ordering described in
[Worker restarts](worker-restarts.md). This is bounded serialization, not a general deadlock retry.

Before T483, an update-only patch took node rows then the existing mirror row without a
repository lock. The fresh-baseline RI cascade visits `plan_mirror_state` before `plan_nodes`;
delete held the mirror row while waiting for the node, and the writer held the node while
waiting for the mirror. `answerPlanQuestion` had the same conflict/node → mirror cycle.
`plan-delete-cycle-db.test.ts` reproduces both as 40P01 on origin/main using query gates and
`pg_blocking_pids`, then proves both transactions commit after the fix. It also holds a delete
first to prove bounded busy with no partial writes and named deleted outcomes, and exercises
the mining-claim/Retry inversion (an injected 25 ms bound and test-only 10 s detector interval
avoid a race against the production 1 s detector). A node edit survives a one-second admission
hold; flush excludes delete before its cascade. Import and reconcile map repository `busy` to
`PlanMirrorHeldError(HELD_RACED)`, like ancestry contention, and repository loss to their existing
no-op results (`no_mirror` and an empty pull outcome). The production checkout sync caller
therefore propagates the held class to watchers and clone recovery, or completes without work
when the repository is gone. The existing shared repository-delete suite retains inserting,
ancestry, missing-repository and project-state NO KEY UPDATE compatibility controls.

The repository KEY SHARE spans flush and set-aside file/git I/O deliberately: releasing it early
would let delete reach plan rows mid-write. It can delay admission/Retry/delete FOR UPDATE
holders until that I/O finishes; those callers keep their existing bounded waits. Taskable and
staleness marks remain best-effort hints: a bounded refusal can still lose a hint, and neither
path gains an unbounded retry. Raw 40P01 is not reclassified or automatically retried by
`retryPlanPatch`; the worker step can fail and require Retry when a peer detects first.
Set-aside/staleness still have no dedicated held-delete DB controls; their lock primitive is
shared with the tested writers, and adding those scenario fixtures is outside this small fix.

Rollback reverts shared and worker code together after active plan writes settle. There is no
migration or data rollback. Reverting restores the update-only/delete deadlock and fold
misclassification; keep existing CAS checks, ancestry serialization and durable dirty marks.

**Plan task types are not in `workflowTypeSchema`.** That zod enum is the create-task REQUEST validator; `plan_build` / `plan_chat` / `advisory` need a node id the generic form has no field for, so they are spawned by their own endpoints (`POST /repositories/:id/plan/...`) — the same arrangement `kb_author` already has. They live in the DB enum and in web's local `WorkflowType` union only.

**Completion greens the node** from the worker's `markTaskCompleted` (the only completion write; cancel and fail have their own functions, which is the point). Only `todo`/`in_progress` advance — `blocked_human` and `not_applicable` are verdicts a person entered, and a task finishing is weaker evidence than that. Status roll-up is DERIVED at read time (`rollUpStatus` in shared, one source for every view) and never stored: a `blocked_human` descendant makes every ancestor render blocked; green requires every descendant `done` or `not_applicable` — `not_applicable` must not prevent green, but must never render green itself either.

**Two triggers, one builder.** `createPlanBuildStep` (steps/plan/01-plan-build.ts) serves both the standalone `plan_build` task and the onboarding wrapper `10_8-plan-build` (index 14.5, after the KB and RAG exist, before the mirror is staged), because `onboarding_upgrade` reconciles template artifacts only and never re-runs onboarding steps — an already-onboarded repo can reach the builder no other way. The onboarding wrapper is opt-in (`askToRun`): its form warns of the token cost, defaults to skip and points to the Plan view's "Build from the knowledge base", the same builder later. The form keys on `askToRun` in the DETECT output, not on the option: the runner builds a form for any row with no saved schema, a `waiting_cli` one included, and reuses saved detect output, so a build in flight when the form shipped would otherwise park mid-build and drop its folded waves on the default skip. Only an explicit `buildPlan: 'skip'` declines (`planBuildDeclined`). The build is LEVEL-BY-LEVEL (wave 0 drafts root + level 1 via `selectAgents`; each later wave is thrown from apply() as a `MiningWaveError`, one agent per frontier node) because one pass cannot emit 400 nodes without truncating. Do NOT move it to `loop`: the runner's loop re-entry calls `resolveLlmPhase`, which asserts `stepDef.llm` exists — a mining-only loop step dies on its second pass with "reading 'prepare'" (measured, on a real repo). The frontier is recomputed from the DB every wave, and excludes `research`/`external` nodes (a blocker waiting on a person is not a system to decompose) and `taskable` leaves; per-wave agent ids (`plan-expand-<nodeId>-p<N>`) double as the asked-set, so a node is never re-asked even though apply passes are independent calls. Because a wave re-runs apply() with the CUMULATIVE result set and temp-ref creation is not idempotent, the fold is over `newAgentMiningResults` — `task_step_agent_minings.consumed_at` (migration 0132) is stamped on every row apply has folded right before the next wave dispatches and cleared on a re-roll, each row only at the run apply read (`consumeFoldedMiningRows`), so one another pass re-rolled meanwhile keeps its reply; for steps that never throw MiningWaveError the new field equals the cumulative set, so existing steps are unchanged. That set is decided once per pass, so each reply is also CLAIMED as it is folded (`applyAgentPatchOnce`, `_plan-prompt.ts`): its row's `consumed_at` is set, only while unset, in the same transaction as its patch, and so is the row's partial-apply note, since every later pass skips a claimed reply and a note written after the commit could be lost for good. Two apply passes over one wave, or one pass that re-runs apply in place after a wave that sent nothing, then write a reply once, and a reply another pass claimed counts as applied, so the builder's whole-wave re-roll does not fire on a wave that did land. 01, 02 and 03 all fold this way. A `ReopenStepFormError` consumes the rows apply folded and clears its detect output, form and answers in ONE transaction with `pause_form_on_retry` set, before it detects afresh, and writes the row only while the pass still owns it, since a Retry's reset keeps its own hold; a worker that dies before the new form is parked re-detects and stops at the form instead of re-sending the answered items with the old answers. The submit that led there can be redelivered, still carrying those answers, and a form submit carries no epoch to drop it by. While the hold is set, values a job carries are ignored, since the form has not been offered since. Once the form is parked, `isStaleSubmit` drops a submit older than the park. Every form park is stamped (`waiting_started_at`) in the write that parks it, not after, so there is no moment when a parked form has no park to be older than. A pass that dies between that write and marking the task waiting leaves the task `running`, and a stale submit landing on one parks the form again (`staleSubmitAction`) rather than only being dropped.

**Two modes, and the difference is the node status.** `from_repo` mines the KB and its nodes
arrive `done` because they describe code that exists; `greenfield` takes a written brief plus
any number of attachments and leaves them `todo`. A brief used to ride `from_repo`, which was
not inaccurate prompt copy but a project rendered as already finished. `from_md` (one inline
markdown document) is RETIRED from `planBuildRequestSchema` and deliberately alive in the
worker's `BuildMode`, so stored tasks stay retryable. An unrecognised stored value falls to
`from_repo` — a default rather than a throw, because that is what a revert would also produce.

**Clarifying questions come before the expansion** (`00b-plan-clarify`, index -0.5, opt-in per
task through `tasks.metadata.planClarify`, which the build route sets by default for a brief and
only on request for a knowledge-base build). The planner drafts root + level 1 from what the inputs
state, every assumption and conflict an open `decision`/`research` node directly under the root; a
questioner asks about it; the planner folds each round's answers in as a patch and marks every
answer `settled` or `open`, and open ones are asked again. The owner ends it, and 01 expands the
outline (its depth form says so through `outlineFromThisTask`). Planner and questioner are mining
SEATS (`STEP_MINING_SEATS`), not loop roles, so each runs on its own CLI. An answer the owner TYPED
reaches the planner as operator text; a suggestion they clicked was written by the questioner and
stays fenced (`ClarifyAnswer.suggested`), since a repository it read could have steered it; the route seeds the
questioner as a task step choice. Three decisions to keep. It cycles like 02, by waves and
`ReopenStepFormError`, NOT plan chat's self-revise: that reset deletes every round's agent rows and
supersedes their invocations, dropping the spend from statistics. Rounds live in
`plan_clarify_rounds`, and every move (`nextMove`) is decided from that table and the plan root, so
a Retry, a reopen and a redelivered submit all land on the same step; answers are written only
while `answered_at` is null, and a field id carries its round, so a stale submit for an earlier
round reopens the form instead. The route refuses a repository that already has a plan, but only
when the task is created, and a deferred build waits while its files upload; so the outline fold
also writes a round 0 naming the root it drafted (`root_id`, nulled if that root is deleted), and
the step refuses any other root (`assertOwnOutline`): one written before it started, or one someone
recreated while a round was parked. The api also refuses to delete the root, or to create one, while a clarifying build is open
(`refuseRootChangeDuringClarify`): through the questions AND through 01's depth form, since a root
rebuilt there by 01 alone would carry none of the answers; cancel the build to change it. A plan
chat is refused then too: its agent patches the whole plan and would race the answers being folded in. Behind
that, a deleted root with no replacement is simply redrafted, under a numbered agent id
(`clarify-outline-N`), since a step never re-sends an id it already has a row for. A
node's `sourceTaskId` cannot serve, since every later patch, a canvas edit included, rewrites it. Answer folds also drop an op that deletes the root or adds another, which would leave round 0 naming
none. 01 and 02 treat the WHOLE outline as this build's when round 0 names the current root
(`ownsClarifiedOutline`), since a canvas edit during the questions clears a node's `sourceTaskId` and
would otherwise take a `done` from_repo branch off the frontier. Its folds drop any node placed below the root
(`outsideOutline`): 01's frontier expands component LEAVES only, so a decision put under a
component would take that component out of the build with nothing reporting it.

**plan_chat** is one conversation on one card: a self-targeting `reviseLoop` re-parks the form every turn and the user ends it by submitting nothing. The transcript remains one conversation per node across tasks (`plan_node_messages`), because the revise resets the step row each cycle. An assistant turn records the provider of the invocation apply received, never the task's default provider.

Each answer captures the nodes (bodies and versions together) and edges in one repeatable-read transaction. The focused node, its neighbourhood, the bounded index and a complete dispatch snapshot all come from those arrays. The index gets its explicit share through `renderBoundedPlanIndexParts`'s snapshot overload; the existing database callers retain their behavior. The neighbourhood drops whole node blocks, the index reduces depth and then drops whole blocks, and both state omissions. Every node shown, including an index link target, carries the read's version. A node omitted from the prompt remains reachable in `/haive/plan-chat-snapshot.json`, a read-only JSON file outside the checkout, never through `.haive-data/plan.md`. The file is pretty-printed with each node field on its own line: the prompt tells the agent to search by node id and read the surrounding version, body and other fields. This keeps a large plan navigable by line-oriented tools without requiring `jq`; live readability for each CLI family remains a session check.

**Workflow plan proposals use the same owned snapshot.** `11f-plan-reconcile` and
`01f-external-plan-sync` read bodies, versions, edges and code-link focus membership in one
repeatable-read transaction. Their whole focus is the nodes code-linked to changed paths;
all focus nodes are fenced and shown with bodies and versions before the optional index.
The index starts at depth 4 through `renderBoundedPlanIndexParts`'s explicit depth parameter;
its default remains 3 for plan chat and existing callers. Fixed instructions, evidence and
whole focus reserve their actual size before the index spends the remaining share of the
96,000-character base prompt. Dispatch uses P4's measured augmenter budget and output reserve.
Every other node remains reachable in the same `/haive/plan-chat-snapshot.json` mount, with
P4's ownership validation, fs-safe write/removal and non-fatal boot reaper. New detections
persist the read, with the legacy markdown slot empty; old pending dispatches hydrate the read
and refresh their shown titles and versions together.

Approvals retain the existing proposal choices and human gate. Field updates, ordinal-only
reorders and deletes require the version recorded in that read. An unknown node or a missing
or different read version drops only its operation and is reported through the existing
dropped-op summary; code-link-only upserts retain their pre-P5 caller-version exemption.
The shared applier compare-and-swaps against the live version. A real stale CAS is reported
as a conflict and is never retried against newer content (`retryPlanConflict` remains for derived writes).
An oversized whole focus prevents dispatch rather than dropping a node; 01f holds its external
watermark when the focus could not be sent, including a dispatch-budget refusal, or no agent
output is available. Summaries name the cause: a whole-focus size refusal names the largest
focus node, and a dispatch-budget refusal reads as no agent output. Every watermark hold warns with repository id, since and a structured reason,
without plan content. Commit and path caps are disclosed to the agent and the form shows the commit cap; the reviewed
range is stamped after that partial review, matching 01e. Deterministic code-link staleness
marking still runs. The AST source-scan tripwire permits full renderers only in the named
bounded helper file under step sources; wrappers elsewhere are outside its coverage and
the complete committed mirror remains outside that scope.
The clarification step's other direct render now uses `renderBoundedPlanOutline`, preserving
its complete versioned outline and refusing it whole above an injectable 48,000-character cap.

Budgeted dispatch preserves the pre-budget argv-only fallback: when rules alone push a
prompt past the adapter's argument limit, it drops house rules first, then agent rules,
recording each omission. Rebuilds retain the repacked source prompt and the input/output
budget. This fallback applies to required plan chat as well as optional steps,
matching the pre-budget contract. A prompt still too large without the rules fails loudly.
An explicit provider choice fails the step on that build error, including optional steps;
without one the dispatcher may try other candidates before failing. Whole-focus budget
refusals degrade to no output: 01f holds the watermark and 11f finishes without a proposal.

The pending user turn is reserved whole first. Earlier whole turns are selected newest backward and rendered chronologically, with a dropped-turn count. The transcript share is 24,000 characters; a new user message has a 20,000-character limit shared by the opening request schema, follow-up submit normalization and web composer. A stored oversized pending turn skips the CLI and parks on a form showing its whole text for editing. The textarea uses an editor-only `initialValue`, not a validation fallback default, so clearing it stays blank; the runner converts older parked edit defaults before validation, and null optional textarea answers also end the conversation. An oversized form answer saved or queued before the limit takes that same path before worker validation: the original is inserted in plan_node_messages in the same transaction as the owned edit-form park, which checkpoints the pending question and clears the submitted values. A stable message id deduplicates redelivery. Older detections with the legacy pendingFromLegacySubmission marker move their original to that durable row too and clear the marker in the owned checkpoint. If a replacement or blank ending was already submitted, the checkpoint retains it and the same advance continues through normal validation and apply, without asking twice. A replacement that is also oversized is kept whole for editing, with both originals preserved. A refused owned checkpoint rolls back the transcript insert as well as the step write. A reset that clears step output therefore re-detects the whole original and offers the same edit form. The plan panel offers **Edit stored message**. Submitting the edited replacement preserves the original in history; submitting blank records an explicit end so the oversized turn is no longer pending. A pre-upgrade saved detection is hydrated with one versioned plan read while preserving the exact turn that pass owes an answer. After preparation, the runner checkpoints the hydrated detection through its existing owned detect-output write before dispatch (also when preparation declines the invocation). Plan chat and both workflow proposal steps therefore retain the same read, current titles and versions when CLI completion reloads the row. A proposal generated before hydration keeps the compatibility path; a newly dispatched proposal is filtered against the read the agent saw.

The complete base prompt stays within `PLAN_EXPANSION_CONTEXT_MAX_CHARS` (96,000). The dispatcher measures the actual attachments, ledger, guidance, capability boundaries and agent/house rules before repacking optional context. Its 128,000-character admission budget reserves 32,000 characters for output, so the final dispatched prompt remains at most 96,000 characters. These are conservative character budgets, not tokenizer measurements. Mandatory input that cannot fit is refused whole; user words are never cut to make room. The argv-only rule-block fallback above records each omission rather than silently trimming standing rules.

Plan chat opts into `requireAllUpdateVersions` through `applyAgentPatch`: ordinal-only and code-link-only existing-node upserts require a version too. Nodes created earlier in the same patch need no caller version for later updates, and the prompt says so. A neighbourhood omission line appears only when at least one node was omitted. All updates and deletes through the shared applier compare the loaded version atomically in the write; a concurrent edit between the applier's read and write is a conflict. A refused version is shown in the assistant turn, never retried against a newer read. The caller-version exemption never disables the atomic read-version fence described above. Snapshot-bearing cli-exec jobs use `removeOnComplete: true` and `removeOnFail: true`: their full-plan Redis payload is removed when execution completes or finally fails, while results remain in Postgres. `task_steps.detect_output` holds only the data needed to rebuild this turn: repository/focus identity and version, the single nodes-and-edges read, transcript and pending question; the legacy markdown slot is empty on new detections. No second owned snapshot or rendered prompt is added there. The per-invocation mount and non-fatal cleanup are described in [Secret and git-data masking](sandbox-masking.md).

**advisory** researches a non-code blocker and then STOPS: `02-advisory-decision` parks on a form and only the USER closes it — an agent concluding an unsigned contract is fine would turn a real blocker into a green tick.

**A sibling run too wide for one agent's reply is named, never sent.** The build-order step
(`03-plan-sequence`) asks one agent per undecided run for an upsert per child plus the links it
adds, and a patch holds `PLAN_PATCH_MAX_OPS` (500) ops, so a run past `SEQUENCE_MAX_RUN_CHILDREN`
(half of that) keeps its stored order and the finished step names it (`degradedNote`), and the
prompt states the op budget its reply has. `tooWideToSequence` is the one rule the fan-out and the
plan page's Order count (`computeSequenceProgress`) share, so the count never promises a pass that
would skip a group. A group counts as asked (`askedParents`) only while its agent row is `done`: a
reply rejected at apply (no patch, or one the applier refused) sets the row `failed`, so the next
pass asks that group again and the Order count keeps it. Each agent sees its node's neighbourhood, never the whole plan:
`buildPlanExpansionContext`, the helper 01 and 02 use, with the build-order number `#N` on every line
and no dependency information, and the context and the child list share one bound,
`SEQUENCE_CONTEXT_BUDGET` (96,000, as `PLAN_EXPANSION_CONTEXT_MAX_CHARS`). A child list at the cap
stays under it since `safeTitle` caps a title at 200 characters (MEASURED: no stored run came near the
cap, widest 33), and the helper keeps its own cap on a deep ancestor chain by dropping the most distant
ancestors behind one line that counts them. MEASURED on committed plan snapshots: the prompt p50 went
from 148,443 to 106,629 characters on a 7,983-node plan (870 agents) and from 119,003 to 106,622 on a
4,106-node one, while a 1,044-node plan grew slightly (103,099 to 106,909) as the sampled outline fills
the budget. Of the 9,312 `depends_on` ops sequence agents ever wrote, 9,288 joined two nodes of the
agent's own section and 24 were malformed, so the bounded view cuts no link an agent made.

**Sequence context pilot (opt-in per task).** Parity remains the default, with byte-identical
prompts. An administrator can select `contextArm: 'parity' | 'role-sized'` on `POST
/repositories/:id/plan/sequence`; an explicit selection from a non-admin is refused. The
selection is stored as `tasks.metadata.sequenceContextArm` only on the new task, and both
initial and continuation waves read it. Admins can also request `singleWave: true`, stored as
`sequenceSingleWave`, to end this pass after at most 12 agents. Detection persists that limit
and the resolved `contextArm` for recovery. The budget form names the chosen arm before
approval, and the end-of-pass disagreement review uses the same limit as dispatch. Both
registered step ids are tested through `apply`: 12 used agents with pending targets finish
without another wave, while a recorded edge contradicting an agent ordinal reopens the
disagreement form after fresh detection. More than 12 initial targets dispatch exactly 12. It
never writes a user preference or global configuration. `SEQUENCE_CONTEXT_ARMS` in shared
supplies both the request enum and the worker type. A missing or unknown stored value uses
parity; an unknown explicit value warns once per task per worker process (among its 256 most recent) across detection and
repeated dispatch, logging task identity and the parity fallback without the stored value. The
role-sized arm keeps the same exact-ref neighborhood, child list and build-order fields, and
caps only the title outline at `SEQUENCE_ROLE_OUTLINE_MAX_CHARS` (4,000), interpolated into the
prompt copy. Both arms omit dependency information; the role-sized prompt states that
cross-subtree dependencies outside the named neighborhood cannot be named directly. The context
plus child list still shares `SEQUENCE_CONTEXT_BUDGET`. The 4,000-character cap need not save
anything when ancestors and children consume that budget: zero-token synthetic checks with 250
capped-title children measured 109,172 → 86,175 prompt characters, while the same run under a
200-deep chain measured 109,371 → 109,622 (the new trade-off statement adds 251 characters). A
502-child group is still named and never dispatched. One live wave per arm requires separate
repository/plan copies: `loadAskedParents` spans tasks. The 12-agent ceiling is per pass: do not
Retry a completed experimental wave, since Retry deletes its mining rows and permits another
first wave while keeping the task metadata. One live wave per arm ran on a 279-node plan: the
role-sized arm cut the median cache write by about 42% but left 3 of 12 parents unordered and
disagreed more often, so the parity arm stays the default and the role-sized request option is not
adopted. Rollback is to omit the request option for new tasks or revert the code; no schema
migration is involved.

**"Start next" is STRICTER than the gate that refuses a task, deliberately.** `computePlanReady`
(`shared/plan/ready.ts`) picks the lowest-numbered node that is startable now: `todo`, no unmet
`depends_on` of its own, **no ANCESTOR with one**, no open task on it, and a unit of work
(`taskable` for components and developer-task decisions; a leaf for human decisions,
research and external work, which carry `taskable` only sometimes — MEASURED 10 of 16 research
and 4 of 12 external nodes). A non-taskable leaf decision is still something a person can
resolve: MEASURED on the 20-node elmont_novy plan, the four foundation tasks and hosting were
done, but the unanswered domain decision was not taskable, leaving the ready set empty while
both catalogue and revisions waited on it. Such decisions now appear as **Decide next**, which
opens their panel to record the answer and mark Done; `taskable` decisions still open the
new-task form. `nextUp.node.taskable` tells the browser which action to offer. The ancestor
half is the point, and it is the half `blockedById` deliberately omits: MEASURED, 1,286 of
7,079 taskable nodes in one plan carry no prerequisite of their own and 23 also have a clean
ancestor chain, and on another plan the
lowest-numbered node the DIRECT rule calls ready (#28) sits under two containers that are
themselves waiting, while the strict rule picks #65. Do NOT reconcile the two readings: a rule
strict enough to CHOOSE must not REFUSE, because choosing badly wastes a click while refusing
badly turns one wrong-direction edge (15 of 16 unsatisfiable deps were exactly that) into a
locked subtree. `POST /tasks` stays direct-only; the node panel's `ancestorBlockers` banner is
what explains the skip, and says out loud that it does not stop you. Cycles need no test of
their own — their members never lose their blockers, so rules 2 and 3 already exclude them and
everything beneath them. `nextUp` rides the plan overview (a property of the PLAN, like
`ordering` and `defects`); the SET behind the count is `GET /plan/ready`, served in the exact
shape `/plan/search` returns so the page filters it with the machinery it already has, capped
at 200 and REPORTING the cap.

**Human resolutions have a direct form.** A non-taskable decision is labelled **Needs your
decision**, and an external item **Needs action outside Haive**, with **Record decision** /
**Record outcome** actions. Neither offers a developer task or the grid's task checkbox;
taskable decisions still do. Decision kind badges are visible even though the creation picker
does not offer that kind. The form uses `FormSchema` / `FormRenderer`, shows the existing
question, requires an answer, and offers **Resolved**, **Still waiting**, and **Not applicable**.
Unresolved items default to Still waiting so recording partial progress does not green them.
An item's own `done` or `not_applicable` status changes the panel to **Human item settled**,
with guidance for reopening it instead of instructions to act. Resolution and advisory buttons
are hidden until its status is reopened; Still waiting keeps both available. The description
and recorded answers remain visible. A successful write that reloads a settled status also
closes an open resolution form, including when the status editor settled the item.
The endpoint `POST /plan/nodes/:nodeId/resolution` checks repository ownership and the item's
kind, then passes one versioned body-and-status upsert through `applyPlanPatch`. The question
and prior answers remain verbatim, with a new `## Decision` / `## Outcome` section appended;
an unclosed top-level fence is closed through `scanFences` before that section. The form holds
the question and version it opened on, so a concurrent edit returns 409 and keeps the draft.
No migration or CLI invocation is needed to record an answer. **Help me evaluate the options**
is a separate optional advisory run; research still ends at a human decision gate. The pure
`@haive/shared/plan-resolution` subpath holds the shared UI/API policy and form without pulling
the database or host filesystem into the browser.

**An advisory holds its question.** Open advisories are linked by `tasks.metadata.planNodeId`,
not by `plan_node_tasks`: they neither implement a node nor touch its code. Readiness includes
those metadata links in its open-task exclusion. The node detail names an open advisory so
the panel offers **Continue research**. Advisory starts take the repository's task-creation key
first (`boundedLockWait`: 409 `The repository is busy, try again` after 5 s), since a repository
delete holds that key and cascades into the plan node rows, then lock the plan node, reuse an existing
open advisory, or insert the new task in that transaction through `spawnPlanTask`'s injected
writer, which claims its START (`markQueuedForStart`) in the same transaction; `enqueueStart`
queues it only after commit, and a reused advisory is re-driven by `enqueuePlanTask`. Two tabs
therefore continue one run. The advisory's final form writes with its detect-time node version,
matching the question and body it actually showed: a direct answer or plan chat landing while
it is parked must conflict rather than be overwritten with stale text or status. A freshly read
version with a detect-time body used to bypass that protection.

**Impact answers "if I change this, what else must change?"** (`shared/plan/impact.ts`): an explicit BFS with a visited set, because the edge graph has cycles by construction and a recursive CTE without dedup would not terminate while one with dedup could not say where it stopped. Both caps are REPORTED, never applied silently. The mermaid source encodes nodes as a `pnode<32 hex>` token; the browser recovers the uuid from THAT, unanchored — mermaid prefixes rendered ids with its own render id, so a `^flowchart-` anchor binds zero handlers and fails silently.

The walk takes a SET of origins, because gate 1 asks the question of every component a spec named rather than of one of them. Two consequences. `depth` is then the distance to the NEAREST origin, which is the honest number — the per-origin walks it replaced recorded whichever origin reached a node first in list order, and MEASURED on a real task that reported 1 node at one hop where the multi-origin walk finds 72. And every origin is seeded as visited, so the walk never discovers an edge BETWEEN two origins: `renderImpactMermaid`'s `edges` option exists to draw those, and without it a multi-origin picture is a row of disconnected boxes. The diagram's `maxNodes` bounds HOPS only — origins are always drawn, so a caller with more origins than a picture can hold must decide not to draw one. **Code links** have one writer (the applier; the builder only links files it actually opened, with `evidence`) and rot is flagged, not guessed away: `11c-rag-reindex` marks links stale for the paths in `tasks.changedPaths`, and only re-assertion by an agent clears the flag — the difference between an impact view that is wrong and one that is merely old.

**Spec-writer integration:** when the repo has a plan, 04-phase-0b is handed a compact component index and must emit an `## Affected components` section naming `node:<uuid>` ids. `resolveAffectedComponents` (`workflow/_affected-components.ts`) parses those IDS — never the agent's prose, because name-matching picks the wrong node the first time two read alike — and walks the edge graph from all of them. It lives in its own module because two steps must agree on the answer: 04 stores it for the implementer's prompt (`_plan-impact.ts`, which states the invariant — agent and human reading different blast radii is worse than either reading none) and 06 renders it to the approver.

**Two things bound what the plan can do to that prompt, and both were measured on a 544-node plan.**

`recordTouchedPlanNodes` writes a `touched` link for every component the spec named, and `loadSeededPlanNodes` reads `implements` ONLY. Reading both made the step feed its own output back in: MEASURED on task 681f0f99, 5 links at task creation, +157 the moment 04 round 0 ended and +201 the moment round 1 ended, so 363 nodes were re-rendered IN FULL WITH BODIES — the seeded block went 9,493 to 232,365 chars and the whole spec prompt 219,412 to 441,506, against 43,641 for the same task with no plan. It compounds every round. That is the same role split `completePlanNodesForTask` relies on to avoid greening a node the task merely touched, so a reader that ignores the role is the bug, not the column.

`renderBoundedPlanIndex` then steps the index's DEPTH down until it fits `PLAN_INDEX_MAX_CHARS`, stating the reduction in the prompt. Depth, not a character slice: a slice ends mid-node and leaves a truncated `node:<uuid>` the writer can quote back as whole. The bound is a GUARD RAIL — 120k sits above every index measured on a run that went well, so nothing observed working is trimmed. Worth knowing before tuning it: the index is the DOMINANT term in every planned run, MEASURED at 93,035 of 124,215 chars (75%) for a 174-node plan, 115,620 of 133,331 (87%) for 193 nodes and 158,274 of 219,412 (72%) for 544. Whether a shallower index costs spec quality has NOT been measured; ~40k halves the spec prompt and is the experiment to run.

**The gate renders it as the plan canvas's own Impact view, not as prose.** The section carries `planImpact` on the form schema (`shared/schemas/form.ts`) and `PlanImpactSection` (`web/components/plan/`) draws depth groups → relation sub-groups → click-through rows, reusing the `PlanImpactList` the detail panel's Impact tab uses. It replaced one markdown list: MEASURED on a real task, 363 flat bullets in a `max-h-96` scroller holding 10,459px, with the distance an impact answer is ABOUT reduced to a `(2 hops)` suffix, nothing clickable, and a diagram seeded from `named[0]` ALONE that drew 19 of the 363 while reporting `mermaidOmitted: 0`. `body` is empty on such a section — one rendering, not two — and a section persisted before `planImpact` existed has neither and still renders as markdown, which matters because `task_steps.form_schema` is STORED and only rebuilt when it is null. 06's detect re-walks a payload that predates `mermaidDepth` rather than defaulting `reversed`, since a fabricated direction inverts every "Depends on" / "Depended on by" heading.

**The radius is a control, not a constant.** The gate carries the same reach buttons the Impact tab has, but over a FROZEN snapshot — so the resolver renders one bounded diagram per radius the walk reached and the buttons switch between them. The browser cannot draw its own: a hop in the payload carries no `viaNodeId`, and re-deriving a traversal there would put the cycle guard and the caps in two places. Only radii the walk actually reached get a button, because the panel's fixed 1-4 can afford one that returns nothing (it re-fetches) and a snapshot cannot.

`IMPACT_DIAGRAM_MAX_NODES` is the whole picture's budget, spent on ORIGINS first and on neighbours with what is left, so a wide named set draws origins alone. That is a real subgraph, not a row of loose boxes: MEASURED on the 161-named task, the first 40 named components carry 40 edges between them and only 4 of the 40 are isolated (217 edges among all 161) — which is why an earlier version that refused to draw past 40 origins was wrong. Origins are taken in SPEC order because which 40 got drawn has to be answerable, and "the ones the spec cites first" is checkable where a connectivity ranking is not. `namedOmitted` states the rest. A consequence worth knowing: nearest-first ordering means a wider radius only appends nodes that the budget then cuts, so once the picture is full it stops changing with the radius while the list keeps growing — the omission line says so. No count is ever subtracted from another: the diagram and the list walk different radii from different origin sets, so no arithmetic between them would be true.

**A conflicted pull is resolved as a conversation** (`plan_merge`, `01-plan-merge`). Save and Pull merge the remote into one scratch worktree per repository (`.haive/worktrees/plan-merge`, detached at the checkout's HEAD) and only ever fast-forward the branch onto the result; what conflicts outside the two mirror files goes to a task. A conflicted `.haive-data/plan.json` is merged three-way inside the merge itself (`resolveHaiveProjectionConflicts`, `worker/src/plan/projection-merge.ts`): `mergePlanMirror` over the merge base, ours and theirs (a missing base is no base), so the merge commit carries both installs' changes. A field both sides changed differently takes THEIRS in the file, as the flush does for a pending question, and the reconcile afterwards asks it. `plan.md` is rendered from the merged plan.json (`renderPlanMarkdownFromMirror`, the same bytes the flush writes), and the bytes go in through `hash-object`, `update-index` and `checkout-index`, never a path write. A side that does not parse, plan.json files with different roots, or a merge that fails fall back to the incoming side for that path with a warning (`PlanMergeAttempt.warnings`, logged); where one side deleted plan.json and the other kept it, the kept side stays, since dropping a plan is not a merge. A conflict anywhere under `.haive-data/state/` merges the whole project state record the same way: `mergeProjectState` over the merge base, ours and theirs, read from the trees, with a unit both sides changed taking THEIRS in the file (the post-merge sync asks it) and the result re-rendered by `renderProjectState` and staged through the same index calls; a file the merged record no longer holds is removed with `git rm -f`. A side that does not parse or a merge that fails takes the incoming side of every path still unmerged under the directory, with a warning, so none is ever left to the agent. The agent's working directory IS that worktree (`llm.worktreeRel`, carried on both the dispatch and the job), so the prompt names paths relative to it and a stray file lands in the merge, where the relocation sees it, never in the person's checkout. Asking for a change after the merge was resolved reopens it (`reopenResolvedMerge`): the worktree goes back to the merge's first parent and the remote is merged again, so the agent resolves the conflicts as git opens them, under the new guidance. That happens only while the worktree's HEAD is a merge commit that has not landed on the branch. Nothing of the previous answer is copied back into the files: a per-path copy could not restore what git records, a deletion, a mode or a directory/file choice, and silently reversed them. It is carried as reference text instead, so a choice the person did not restate is not rebuilt blind. Before the reset, detect records a `plan_merge.prior_resolution` task event (`sha` of the merge commit and `head`, its first parent) beside the transcript, since the revise loop resets the step row and the reopen resets the worktree; a crash between the record and the reset writes it once, and one between the reset and the merge still finds it. While the worktree stands on that `head`, the prompt renders the transcript (the agent's turns fenced as plan chat does, the person's not; the newest whole turns within 12,000 characters, with a count of those left out, through the same `recentTurns`) and, for each conflicted path, what the commit holds there, read with `ls-tree` and `cat-file` and never from the files (`merge-prior.ts`): the content fenced and cut at 6,000 characters per file, 30,000 in all and 40 paths, or that the path was deleted, was a directory, or sat under a file, and a path git moved out of a directory's way (`docs~HEAD`) also names the shape the answer gave the path it was moved from. A commit that can no longer be read is stated as unavailable and the pass goes on. It is labelled reference only: git's current conflict state is what is resolved, and the person's new guidance wins. The conversation is one task, which a confirm or a discard ends, so the newest record is the round, and a record whose `head` is not the worktree's HEAD is not shown. A cancel discards the worktree (`discardPlanMerge`) unless another `plan_merge` task of the repository may hold it: a live one, or a failed one opened after the cancelled one, whose Retry resumes the merge. `DELETE /plan/merge` cancels like the task page's Cancel action: it stops the conversation's live run, decides under the task's locks (a merge that completed or was cancelled meanwhile is left as it is and the route answers `cancelled: false`) and, only when it cancelled, clears the task's pause and queues the CANCEL job; the api, not the worker, commits that cancel. The plan page sends the task id of the merge it shows (`?taskId=`), and the route cancels nothing and answers `cancelled: false` when a different merge is open, so a stale panel never discards another conversation; without the parameter the route acts on the open merge as before. On `cancelled: false` the panel keeps a neutral status notice that the merge is no longer open (it completed, was cancelled or failed; nothing was discarded), shown while no other merge is open and cleared by the next merge, Discard or answer, and its Discard stays disabled while a merge it did discard settles. A merge that ends by itself leaves a notice too, from the task's status, never from a message: completed (merged and pushed), cancelled (its scratch worktree may be discarded unless another merge holds it, and a cancel does not undo what was already merged into the checkout) and failed (a Retry on its task resumes it while its scratch worktree is still there; a Save or Pull may discard it, and the notice links to the task). The panel's own poll sees most ends; when the page's refresh removes the merge first, or the step was parked when another page ended it, one bounded read of the task (up to three reads, 2 s apart) derives the same notice, and a failed poll read retries on the normal cadence instead of ending the poll. A Discard the person confirmed is quiet: a flag set at the confirm, before the request, keeps the poll and the read from announcing it, and it is reset when a merge is shown again, so a revived merge still announces its end. A reply that settles after the panel moved to a different merge is dropped; a merge that went away is not "different", so its last notice and refresh still happen. A form that stopped waiting answers 409 with the code `step_form_not_waiting` on the submit and the clarify routes, and the panel and the plan chat key on that code, never on the message. In the plan chat each node keeps its own draft in a page-owned store, taken when a send starts and restored on failure only when no newer draft was typed, and a transcript read that settles after the shown node changed is dropped. Opening a conversation (the api's `POST /plan/merge`), a Save or Pull's use of the worktree (`integrateOrigin`, which also refuses once a live conversation exists) and that discard each run under one repository-scoped lock (`lockPlanMerge`, `plan-merge:<repositoryId>`), so none of them can lose the worktree to another half way. Reviving a `plan_merge` task (any Retry, Resume or auto-resume) takes the same lock first (`reviveRefusal`), since a revived conversation takes the worktree back. A FAILED conversation keeps its worktree, because a Retry resumes it, and Save or Pull may still discard it. Conflicted names are judged on their bytes (`conflictedPaths`): a valid name holding U+FFFD is listed, one that is not UTF-8 is only counted. A listing that fails throws `git diff --diff-filter=U failed in <worktree>: ...` instead of reading as no conflicts, which made a conflicting merge report clean and left git's refusal of the commit ("unmerged files") to hide the cause: Save and Pull remove the scratch worktree with its merge, and a conversation keeps the merge for its Retry. The plan page shows the latest failed conversation after a reload, not only in the tab that saw it fail: `GET /repositories/:id/plan/merge` returns it as `failedMerge` beside any live `merge` (terminal outcomes ordered by completion time, creation time for older rows) until a later merge of the repository succeeds, with its task's Retry link; a live merge still alone gates Save and Pull. Cancelling the newest failed conversation surfaces an older failed one, and the notice stays after Save or Pull discards the failed merge's worktree, saying so.

For a plan.md-only conflict, a failed `cat-file blob :.haive-data/plan.json` is not evidence
that plan.json is absent. A successful, silent `ls-files --stage -z` listing proves absence
when no exact blob entry exists: children under a directory named plan.json and an exact
gitlink/tree entry (modes 160000/040000) are not a plan. An exact file/symlink entry whose blob
could not be read, malformed output or a failed listing throws `PLAN_INDEX_UNREADABLE`
before the markdown or its index stages change; Retry reads again. A positively absent or readable
but invalid plan retains the incoming-side fallback and warning. A genuinely missing indexed
blob can already fail the initial conflict listing; that earlier refusal also leaves the conflict
untouched. `plan-md-index-read.test.ts` covers both boundaries with temporary real Git fixtures.

**A failed Save or Pull records `last_error`; a refusal does not.** Both end a throw around the move in `return await recoverAfterMoveFailure(...)`, so the error reaches the outer catch, which writes `plan_mirror_state.last_error` (the plan page's "Snapshot error", cleared by the next successful flush) and rethrows. A refusal moved nothing and needs no banner: a task in flight, a set-aside or integration that was held or refused, or a merge conversation that opened under the move's lock throws `PlanMirrorRefusal` (`worker/src/queues/plan-mirror-queue.ts`), which the outer catches skip. The api answers both with a 409 carrying the message; the class never crosses the queue. An `AggregateError` from a put-back that failed after a refusal is a failure and is recorded. The text recorded and the 409 body go through `scrubErrorPaths` (`@haive/shared/logger`): an absolute path becomes `[path]` and every other word, git's included, stays; `recordPlanMirrorError` logs nothing itself, since every caller of `writePlanMirror` and the sweep log the original error once. The checkout preconditions inside the move (a failed `git status`, modified tracked files) record like the earlier ones (not a Git checkout, no origin, a detached HEAD). The Haive data Save (`save-haive-data` on the same queue, `worker/src/project-state/save.ts`) records nothing there: it runs inside `withoutPlanMirrorErrors`, a refusal is a structured `refusal` code and a failure after its commit is an `outcome: 'failed'` result that keeps the commit fields (`committed`, `commitSha`, `pushed`), so the plan page never shows a data Save's error as the snapshot error. The plan Save is unchanged.

**A Haive data conflict can start the same conversation without a plan.** The repository's
[Haive data page](onboarding-upgrades.md) shows a Save & push conflict's paths and offers
**Resolve with an agent**. Only that explicit action calls `startPlanMerge(repositoryId, {})`
(`web/src/lib/api-client.ts`, `POST /repositories/:id/plan/merge`), then opens the returned task
at `/tasks/:taskId`; no plan root or nodes are required. Showing the conflict starts no agent.
The action reports pending/errors, prevents concurrent starts or saves and leaves a task link
on success. A live `plan_merge` hold links to the existing task instead. These are separate from
the project-state and plan-field questions, which use their existing answer banners.

A plan Save & push also flushes and commits dirty portable project state in a separate
`chore(haive)` commit before the push, including after a landed integration and when a conflicted
Save resumes through the plan-merge confirmation. Its state commit uses the projection locks and
refusals described in [Onboarding template versioning](onboarding-upgrades.md); Save without push
keeps its plan-only commit behavior.

The mirror (`worker/src/plan/mirror.ts`) writes `.haive-data/plan.json` + `plan.md` from every plan-step apply and from `12-post-onboarding`; `persistDetection` imports it on clone. Both files are canonical, so the same plan writes the same bytes on every install. `serializePlanMirror` orders the nodes in tree pre-order (siblings by ordinal, then id), the edges by from, to and kind, and the code links by node, path, symbol and role, and plan.md lists a node's links in that edge order. The rows' read order is not: a seq scan and an index scan on `plan_nodes_repo_parent_ordinal_idx` return a root and its first child, both ordinal 0, in opposite orders, and a second install's Save once committed that reorder.

Plan mirror reads and writes (including import, reconcile, refresh, the dirty sweep and boot
hash stamping) take task key → plan mirror domain → repository row before opening the checkout.
The task key uses the existing five-second admission bound; the mirror domain retains its
ordinary wait policy. The row is held `FOR NO KEY UPDATE` with the existing 250 ms late-lock bound: `KEY SHARE`
alone permits the non-key UPDATE that acquires a root claim or publishes cloning. The shared
`projection` policy requires ready and no foreign live root owner. A pending preparation marker
alone does not own the root, so a ready read-only scan can import while its job is still counted.
Cloning, an error checkout, a foreign live claim or bounded row contention holds with structural
`holdReason: checkout_unavailable` (the existing `plan_mirror_held` code), a fixed `last_error`, and a dirty revision: a clean
row's revision is bumped once and a dirty row's is left alone, so a repository stuck unavailable is not rewritten every tick. A held boot
stamp only logs, so a clean unstamped row stays clean until its next edit. Neither mirror file nor a
read/import/base stamp changes. The next sweep retries after readiness; a held first import is
reconciled before an empty database can remove its unstamped incoming mirror. Missing anchors
are never recreated. Ordinary missing-checkout holds retain their existing code and behavior.
Import and reconcile take the ancestry key only with a nonblocking try after file preparation;
a busy try rolls back. Hold diagnostic/outbox writes have their own 250 ms bound after the
section unwinds; when a peer also blocks those writes, existing obligations survive and the
typed hold still returns. Database-only plan edits keep their existing admission.

The flush, import, reconcile and boot-stamp sections hold the task key and the repository row
`FOR NO KEY UPDATE` from admission to commit, across their checkout reads and writes and the
`gitOperationInProgress` Git spawns. Meanwhile every autocommit UPDATE of that row waits behind
them (root claim acquisition and renewal, cloning publication, api repository updates), and a task
Start waits on the tasks key and answers 409 only past its 5 s bound: the pattern and bounds of a
project-state write ([Worker restarts](worker-restarts.md), task Start). MEASURED for the flush
(throwaway Postgres 18, checkout on the host disk, a second connection probing both locks every
2 ms; the probed windows match the flush transaction within 20 ms): 0.20-0.37 s for 2,000 nodes with
2,000-character bodies (4.5 MB plan.json), 0.31-0.45 s for 20,000 nodes, 0.24-0.66 s for 78 nodes of
200,000 characters (15.4 MB), and at the 16 MiB plan.json cap 0.44-1.01 s for 20,000 nodes with
560-character bodies (16.7 MB) and 0.60-1.03 s for 20,000 nodes with 62,000 edges (16.5 MB; the byte
cap is reached near 63,000 edges, before the 100,000-edge cap). The first rewrite after a first write
was the slowest in every shape (0.93-1.03 s at the cap, 0.30-0.66 s below it); later rewrites at the
cap took 0.48-0.62 s, and the cause of the slow first rewrite was not investigated. Only the two cap
shapes reached 1 s; the lock order was left as it is.

Explicit plan Save/Pull take the renewing `mutation` root lease before preparation and before any
merge/domain/row lock, and retain it through commits, fetch/integration, re-sync, push and failure
recovery. Nested plan calls carry the registered owner rather than claiming twice. Every Git
command and every plan.json/plan.md write or removal by the mirror writer checks the owner's
last confirmed lease stamp; the set-aside and put-back file moves are not checked one by one.
Projection helper
transactions called by these plan operations drain their callbacks before releasing the lease,
including when the driver rejects while filesystem/Git work is outstanding. Existing task-holder,
merge-conversation and open-Git-operation refusals remain. The Save and Pull routes are admitted as
new work before they enqueue the job: `requireNewWorkAllowed`, then, after the merge-conversation
refusal and outside the handler's `catch`, the shared new-work fence in its own short transaction
(`admitUnderFence`), so a system that drains or is in maintenance answers 503 (a fence wait past its
bound, 409 busy) rather than `plan_snapshot_*_failed`, and nothing is queued. The worker is not
admitted: it holds the claim, and a job an admitted request queued must run. The lease therefore
starts after the route's fence commit, and for that span the maintenance drain counts nothing for
the request. The independent Haive-data Save has not gained this admission in this change.

Save and Pull answer 409 while a refresh is owed (`refresh_pending`), while the status is not
`ready`, and while another root claim is live; the api returns the worker's refusal text under
`plan_snapshot_save_failed` / `plan_snapshot_pull_failed` (the `checkout_unavailable` code does not
survive the queue). For the whole operation the lease also refuses Task Start, attachment writes,
reset, verify, remote relink and whole-plan deletion with the held kind's copy, and a refresh or
rebuild queued meanwhile waits (`RootClaimBusyError`, five-second delayed pickup). When the lease is
lost, or 14.5 minutes have passed since its last confirmed renewal (30 s before takeover), further Git
is refused, recovery's own reads included (`recoverAfterMoveFailure` stops at its first
`git rev-parse`). A half-done merge is then left as it stands, and the mirror holds it as an open Git
operation (`git_operation`) until a person finishes or aborts it.

The post-push base advance (`advancePlanBaseFromCommit`, after Save's push and after the
`01-plan-merge` push) runs on the plain database handle, not the settled-transaction facade: it only
reads Git (still behind the owner check under a Save) and writes the database base in one
transaction, and a failure is logged (`plan base not advanced after push`) because the push already
landed. `recoverAfterMoveFailure` keeps the facade because it restores files.

`seedPlanBaseFromCheckout` (the base seed before a Pull moves the checkout) takes the plan mirror
domain lock only and admits nothing itself; each caller owns what it reads: refresh inside its own
refresh claim, Pull inside the plan mutation lease, `00a-sync-base` and `01-plan-merge` as the task
that holds the checkout, the merge resolver on its own scratch merge directory. A new caller must
hold one of these or read a tree it made.

Preparation carries its actual renewing handle through the plan-only asynchronous scope in
`withRootClaim`. The policy verifies that handle's repository, owner, preparation kind and live
stamp before admitting a private restore while public status is cloning. The publication
transaction/savepoints and project-state restore implementation are unchanged, and the project-state
writer and sync they call apply the same policy under that handle ([Repository refresh](repository-refresh.md));
there is no boolean bypass. The legacy imports of a preparation run inside the same claim; only a
read-only folder scan holds none ("Preparation imports" in [Repository refresh](repository-refresh.md)).
Any other holder of a live root claim that re-syncs the plan carries its handle the same way
(`withPlanCheckoutAccess({ mode: 'projection', owner })`): the Undo of a left committed merge
sets the project files aside and re-syncs under its own edit claim, which the policy would otherwise
refuse as a foreign owner.

Rollback: settle plan saves, pulls, mirror sections and preparations, then revert worker/shared
code together and rebuild shared. Preserve dirty rows, incoming mirrors and all aside/staging
siblings; no migration or data rollback is involved. Reverting restores the checkout races.

**A move of the checkout Haive drives (00a's fast-forward, refresh, a plan Pull, Save & push and the `01-plan-merge` confirm) sets a dirty `plan.json` and `plan.md` aside first.** `plan.json` must hash to `synced_hash` and the database must hold a plan, else the move is refused naming it; `plan.md` is never judged. The mirror's revision is bumped before the files return to HEAD, and the re-sync after the move reconciles the new head's plan.json against `synced_snapshot` and flushes (`setAsideHaiveProjections`, `resyncHaiveProjections`; [Onboarding template versioning](onboarding-upgrades.md)).

**A flush writes only over bytes Haive has read, and reads the rest in.** `plan_mirror_state.synced_hash` (migration 0195) is the sha256 of the raw bytes of the `plan.json` Haive last wrote or last read in, or the sentinel `absent`: `writePlanMirror` stamps it after every write (a removal stamps `absent`, which no sha256 equals, so a plan.json that arrives later counts as unread; an empty plan.json never counts as synced, since Haive never writes one and rows stamped before the sentinel hold the empty string's hash), `importPlanMirror` and `reconcilePlanFromCheckout` stamp the bytes they read (hashed as bytes, never as decoded text, and only if, just before the commit, plan.json still holds them and no merge, rebase, cherry-pick or revert has opened), and `stampPlanMirrorHashesAtBoot` stamps clean unstamped rows whose file already equals the render. `writePlanMirrorLocked` throws `PlanMirrorHeldError` with nothing written and the row left dirty while a merge, rebase, cherry-pick or revert is open — `MERGE_HEAD`, `rebase-merge`, `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` or `sequencer` exists in the git dir (`gitOperationInProgress`, `repo/git-operation.ts`, shared with the project-state sweep; a git that cannot say fails the flush instead, see the failed-read rule below). `REBASE_HEAD` is not read: git leaves it behind after a rebase ends (a `--continue` whose last pick conflicted, or `--quit`), and a live rebase has one of the two state directories. `sequencer` is there while a multi-commit cherry-pick or revert has picks left, and is its only mark after one was resolved by `git commit` or dropped by `git reset`, or after a start git refused on a dirty tree. MEASURED on git 2.43.0 and 2.56.1: no normal finish leaves it, git reports the operation as in progress whenever it is there and refuses another multi-commit one, and `--continue`, `--abort` or `--quit` clears it. When plan.json exists and its hash is neither `synced_hash` nor the hash of the render about to be written (a pull git did without Haive, or a hand edit), the flush rolls back without writing, reconciles it into the database in a transaction of its own, then renders again from a fresh snapshot and writes (with no base and unwritten edits of its own it holds instead: nothing says which side is newer, and Pull is the explicit way to take the file); a file that cannot be read in as a plan (not JSON, not a plan, parentage that does not close, a different root) holds the flush with that reason instead. plan.json is replaced or removed only through a parked operation (`writePlanJsonIfUnchanged`, `removePlanJsonIfUnchanged`) that re-checks for an open operation and replaces only the exact bytes the flush judged, so bytes a pull lands meanwhile are kept and the flush holds. plan.json is written before plan.md, and a failed plan.md is thrown only after the stamp commits. Every read of plan.json stops at 16 MiB (`PLAN_JSON_MAX_BYTES`): a larger file is held or refused unread, and a render past it is never written. A row with no `synced_hash` (written before 0195 and not matching at boot) and an existing database plan adopts the file with a logged warning; when the database has no plan, it reconciles the incoming file first. Every step caller of `writePlanMirror` already catches and logs, and Save fails with the reason, so a held plan never fails a step. The sweep takes the 25 oldest dirty rows by `updated_at` and touches a row that failed or was held, so stuck rows cannot starve the rest. A row whose repository directory is gone and whose repository holds a plan is held by `flushPlanMirrorForRepository` before the plan is rendered (`PlanMirrorHeldError`, `checkoutMissing`; `last_error` says so and the sweep logs it at debug), so it costs no whole-plan read or warning per tick, while the short ordered checkout-admission transaction still runs and is written on the first tick after the checkout is back; a repository with no plan falls through, because its flush removes nothing and retires the row. The earlier missing-checkout optimization measured 14 statements, a whole-plan re-read and a 2.1 KB warning (about 18 MB per day) reduced to 5 statements and no log; the checkout gate now adds its lock and policy statements to that historical count. Held rows still take batch slots: a healthy row behind N of them waits floor(N/25) ticks, by design (`plan-canvas-smoke` C4).

**The three-way reconcile.** `reconcilePlanFromCheckout` (`worker/src/plan/mirror.ts`; Pull, Save after an integration, the `01-plan-merge` confirm, `persistDetection` when plan rows already exist and the row was stamped, and the flush above) takes the plan-mirror lock, reads plan.json, returns at once when its hash is `synced_hash`, and otherwise runs the pure `mergePlanMirror` (`@haive/shared/plan-mirror-merge`) over base, local and incoming. **Base** is `plan_mirror_state.synced_snapshot` (migration 0196): the checkout's plan.json as it was when Haive last read it in (`importPlanMirror` and every reconcile store it), NOT the merged result. A merged result would carry local-only nodes and local edits into the base, and the next pull would then read "in the base, missing from incoming" as a deletion by the other side, or an unpushed local value as agreed. Readers that want a row's counters select columns (`plan-mirror-queue`, `/plan/snapshot`), because the snapshot is the whole plan. **Local** is the database rendered exactly as the flush writes it (`renderPlanMirror`). **Incoming** is the file; a schema-v1 file cannot carry code links, so it keeps local's. With no base (a plan this install authored, or a row from before 0196) the merge only adds and incoming wins, as a reconcile did before it had one; the first read of a checkout stores the base. The merged result is applied to the database creating nodes with their own ids, and a node's `version` and `updated_at` move only when one of its fields actually changed (an unchanged node keeps the version an open editor holds, so a Pull that brings nothing new produces no 409); a status change stamps or clears `done_at`, and a changed node loses its plan-build `source_task_id`, the way `applyPlanPatch` does for a canvas edit. Delete wins only over a node nobody here touched: a local modification, or something modified under it, keeps the node and its ancestors. A title, body, kind, status or taskable both sides changed differently keeps the database's value and becomes a pending `project_state_conflicts` row, `plan/<nodeId>#<field>` with `{ v }` base, local and incoming sides; ordinal, parent, edge and code-link differences keep local and are reported (`PlanPullOutcome.conflicts` lists the questions, `nodesDeleted` the deletions). While a row is pending the flush writes the INCOMING value of that field into plan.json (the other side's file is not overwritten with this install's value before anyone chose) and renders plan.md from the database; the next reconcile re-asks until the two agree, closing a row whose field no longer conflicts or whose node is gone as `converged`, and deleting the plan closes the rows and clears the snapshot. Plan units are conflict units of the project state record (`isConflictUnit`; `isPlanUnit` names them), so the api lists them with the node's current title (`nodeTitle`, null once the node is gone) and the plan page answers them through the same banner; `blocksUpgrade` stays false, so a plan question never holds an upgrade or an admission, and the onboarding reset spares them, since it takes back files and the plan is not one. An answer (`answerPlanQuestion`, `worker/src/plan/answer.ts`, from `answerInTransaction`) takes the plan-mirror lock after the plan-merge and project-state locks and before any repository, conflict or node row is locked (a reconcile holds it while it writes all three, so a row lock taken first would deadlock against it), then takes the bounded repository KEY SHARE before the conflict and node rows; a live onboarding does not hold it, since nothing here writes a checkout file but the flush. A node that is gone, or whose field already holds the incoming value, closes the row `converged`; a field edited since the question was asked (no longer the row's `local`) refreshes `local` and answers `moved`. Take theirs writes the incoming value into the node (`version` and `updated_at` move, a status change stamps or clears `done_at`), keep mine leaves it; both set that field of the base to the incoming value (a node the base does not hold stays out of it), close the row and mark the mirror dirty, and the worker flushes right after the commit. The next reconcile of the file then finds base, file and database agreeing (take theirs) or reads this side's value as a local change since base (keep mine), and asks nothing. A snapshot stored as the base keeps each contested field at its previous base value so the question survives an unrelated pull. A Save or plan-merge confirm that pushes also moves the base to what it pushed, read from the commit taken before `pushBranch` (`advancePlanBaseFromCommit`) once that commit is in the remote branch and the branch tip still carries the same plan.json (a slower Save never moves the base back over a later push), so the other side's next change is not mistaken for a conflict with this install's own pushed value; a field still asked about keeps its old base. A question settled by a local edit to the incoming value moves that field of the base too, and one whose node is gone closes. A plan.json whose root differs from this plan's shares no history and is refused before merging, so it can never read as "every node deleted by the other side". Every node update, delete and path repair is fenced on the `version` read before the render, so a canvas edit committed during a reconcile holds it rather than being overwritten, and a deleted node with a child outside the deletion holds instead of taking that child by cascade.

**A remote branch can be positively absent even while its local tracking ref remains.**
An explicit `fetch origin refs/heads/<branch>` fails for a completely empty origin (MEASURED on
Git 2.43.0). After a failed fetch, `fetchOrigin` repeats the origin URL validation and uses the
same bound credentials for `ls-remote --exit-code --refs -- origin refs/heads/<branch>`.
Only exit 2 with empty stdout proves absence; malformed output, authentication or transport
failures, timeouts and reads with no exit status still fail the operation. That attempt's result
passes to `divergence` in Save, Pull and plan-merge detect: a verified absence ignores a stale
`origin/<branch>` without deleting it. The push still sends its pinned local commit without force,
so a branch created on origin after the absence read can reject the push normally.

**A failed git read is unknown, never a definite answer, and only an exit code says otherwise.** `divergence` (`worker/src/plan/merge.ts`, behind Save, Pull and the `01-plan-merge` step) reads a missing `origin/<branch>` as nothing to pull and throws on every other non-zero exit or unparsable count: `rev-parse --verify --quiet origin/<branch>^{commit}` exits 1 for the missing ref and 128 for a failure, `merge-base` exits 1 for no visible common ancestor and 128 for a failure. On exit 1 in a shallow checkout, `divergence` retries after up to two authenticated `fetch --deepen=50` rounds and throws if the checkout is still shallow and no ancestor is visible. It used to count a failed `rev-list` as 0 and any failed `merge-base` as unrelated histories, so a Pull whose git had failed reported success having pulled nothing. `branch --show-current` is read by `currentBranch` in `plan-mirror-queue.ts` (Save and Pull) and in `01-plan-merge.ts` (detect and the cancel path): a non-zero exit throws `git branch failed in <dir>`, and only exit 0 with empty output is a detached HEAD. `GET /plan/snapshot` reports `gitAvailable`, `tracked`, `uncommitted` and `hasOrigin` as `null` when their read failed: `ls-files --error-unmatch` exiting 1 is the only "untracked", `remote get-url --all origin` exiting 2 the only "no origin" (an origin with a fetch or push URL, git's rewrites applied, that the remote rule refuses reads as `hasOrigin: false`, so the page offers neither Save and push nor Pull), and a failed `rev-parse --is-inside-work-tree` makes the others null without reading them (exit 128 is every fatal failure, so a directory that is not a repository reads as unknown too). `committed` needs `tracked` true and `uncommitted` false. Every exit code named here was MEASURED on git 2.43.0 and on 2.54.0, the version both images ship, and the two agree. `branch` stays `string | null`: null is a detached HEAD or an unread branch, which cannot be told apart without a new field. The plan page renders null neutrally (`snapshotStatus` and `showsPushAndPull`, `web/src/lib/plan-snapshot.ts`): "Commit state unknown" in a neutral colour, never "Not committed", which needs `tracked` false or `uncommitted` true; Save & push and Pull stay offered, and "Link to origin", which says there is no origin, appears only when git said so (`hasOrigin` false) or while the snapshot loads.

**The same rule covers the origin reads, the worktree lists and the HEAD reads that feed a move.** `getOriginUrl` and `detectOrigin` (`worker/src/repo/git-push.ts`) read every effective fetch and push URL of `origin` (`git remote get-url --all` and `--push --all`, git's `insteadOf` rewrites applied): exit 2 on the fetch read is the only "no origin", a URL the typed-remote rule refuses (`isAllowedGitRemoteUrl`: https, http, ssh or scp-style) throws `OriginUrlError` (it names fetch or push, drops userinfo, query and fragment, and fences the address), and any other result (128 for a broken `remote.origin.*` value or a directory that is not a repository, the 124 of a timeout, the -1 of a run with no exit status) throws `git remote get-url origin failed in <cwd>: <output>`. The old `git remote` read gave the same exit codes and turned every failure into "no origin"; MEASURED on git 2.43.0 and on 2.54.0, and a bad `remote.origin.fetch` fails this read alone, since rev-parse, status, branch and symbolic-ref still exit 0 after it. Every network git call on origin goes through `originGitRun`, which re-reads and validates in the same call, and `hardenGitArgs` adds `protocol.file.allow=never` to every argv, whatever the verb or the remote is called. A failed read still fails Plan Save and Pull (with `last_error`), `00a-sync-base`, `11a-gate-4-push`, `12-worktree-cleanup` and `13-onboarding-push` with git's text, and a Retry reads again. A refused origin does not: `00a` warns and skips the sync, `11a`, `12` and `13` record it as `originError`, withhold the push and finish, and the merge resolver's pre-push fetch warns and its push halts the step for a Retry. `12-post-onboarding` and `99-run-app-ready` say in a comment that they must not fail (the first writes its artifact rows and the mirror in apply, the second keeps the runtime serving), so they record an optional `originError`, show one warning note and withhold the push fields. `repo/refresh.ts` answers `Not refreshed: could not read the remote (...)` beside a ready repository; a throw would set the repository to status `error` (`queues/repo-queue.ts`) and take its Terminal, Create task and Plan away. `isWorktreeRegistered` (`repo/git-workspace.ts`) is the one reader of `git worktree list --porcelain` for the plan scratch worktree, the cross-branch base worktree, a DAG issue worktree and `01-worktree-setup`: a non-zero exit throws `git worktree list failed in <repo>`, because read as "not registered" it sent the caller to remove a worktree that is (MEASURED: the setup step deleted the task's feature worktree and an uncommitted file in it, `worktree add` then refused the path as "missing but already registered", and the next Retry wedged on "workspace does not exist" until a `git worktree prune`), and `worktree-list-guard.test.ts` fails a second copy. For the merge itself, exit 1 of `rev-parse -q --verify` is the only "no merge open" or "no such ref" (`commitMerge`, `mergeIsOpen`, and the merge dir's `revParse` in `step-engine/git-merge.ts` that merge-baseline shares, see [Merge conflicts](merge-conflicts.md)); `commitMerge` and `mergeIsOpen` count a `MERGE_HEAD` only with the merge's state file (`mergeStateHeld`), since a branch or tag of that name answers too: a failed MERGE_HEAD read used to skip the merge commit, so `landPlanMerge` fast-forwarded onto its own HEAD (exit 0) and a Pull reported success having pulled nothing. Save and Pull require the root's own usable checkout (`requireUsableGit`, the probe the workflow steps use), so a root nested inside another repository never commits or pushes into the parent, and `GET /plan/snapshot` reads git only for a root with its own `.git` entry, never past its parent directory (`GIT_CEILING_DIRECTORIES`). `headCommit` (`plan/merge.ts`) throws on a failed `rev-parse HEAD` wherever the read becomes `before` for `recoverAfterMoveFailure` (Save, Pull, `integrateOrigin`, the `01-plan-merge` confirm, `landPlanMerge` and `00a-sync-base`; `refresh.ts` returns `Not refreshed: the checkout's HEAD could not be read (...)` instead): an empty `before` made every unmoved HEAD look like a landed move and took the re-sync branch instead of putting Haive's set-aside files back. Each of those reads happens before anything is set aside or moved (`00a-sync-base` reads it ahead of its set-aside for that reason), so a throw leaves nothing to undo. The read after the move stays nullable, since the checkout has moved by then, and `fastForwarded` comes from `integrated.landed` instead of comparing two reads. `recoverAfterMoveFailure` (`project-state/set-aside.ts`), which runs when a move throws, reads HEAD again to learn whether the move landed: it puts the set-aside bytes back only when HEAD is still `before`, and a HEAD that moved or cannot be read takes the re-sync branch instead (`resyncHaiveProjections`, `restoreKeptMetadata`, and a warning when the read failed) and rethrows the original error. MEASURED: a put-back after a landed move writes the stale pending bytes over the incoming `plan.json` (and deletes an incoming file that was pending deletion), after which the next flush reverts the other install's plan edits; the re-sync cannot lose content, since the sync base was rebased onto HEAD's record when the files were set aside, and costs only the staged index entry of a projection a person had staged. A plain `rev-parse HEAD` exits 128 for an unborn HEAD as well as for a failure, so a repository with no commit takes that branch too. `GET /plan/snapshot` takes the repository root from the row `requireOwnedRepo` loaded (`storagePath ?? localPath`; both are null while a repository clones, which is a real "no checkout") rather than from a second query whose failure read as one. `gitOperationInProgress` (`repo/git-operation.ts`, behind the plan flush, the project-state sweeps and the set-aside gates) asks `rev-parse --git-path` for each state entry, which exits 0 for every entry whether it exists or not and 128 for a corrupt `.git/config` or no repository (MEASURED on git 2.43.0 and 2.54.0, which agree). It used to skip a failed read as "no such entry", so a flush or a move went on into a tree with a merge or rebase open (MEASURED: `merge --ff-only` is refused over an open merge but succeeds during a rebase stopped at `edit`, so for a rebase this guard is the only protection). A checkout with no `.git` (an uploaded archive or an in-place folder, a supported checkout) has no operation whatever git answers there (`gitWorkspaceStatus` `absent`), and its plan files are still written. In a checkout that has one, a read that fails (128, the 124 of a timeout, the -1 of a run with no exit status), a `.git` that is a link and a state entry that cannot be read throw `GitOperationUnreadableError` (`git rev-parse --git-path <ref> failed in <repo>: ...`). The plan flush and the project-state sweeps let it fail the row: nothing is written, the row stays dirty, `last_error` carries git's text (not the hold's "operation open" copy, which the plan page would show), and the sweep goes on to the next row. The three set-aside gates (`restoreJudged`, `setAsideOnce`, `restoreProjectionsInTx`) throw the typed unreadable error before moving a file. Refresh catches it and keeps a usable repository ready with a refusal note; Save translates it into `git_operation_unreadable` and the other move callers fail before writing; `resyncHaiveProjections` answers false with a warning, and so does `settleProjections` through it, because their callers rely on them never throwing and the raised marks finish the job. A git dir outside the checkout is unreadable rather than an open operation; both the API Haive data status and the worker Save return the unreadable hold. A root with no own `.git` has no operation; an external gitfile is never followed to inspect its state. The `rev-parse --abbrev-ref HEAD` branch reads of the steps above no longer do: `00a-sync-base`, `12-worktree-cleanup` and `13-onboarding-push` throw on a read that gave no answer, `99-run-app-ready` treats any non-zero branch read as unreadable, withholds the push behind one warning note and warns in apply when a ticked push is dropped, and `01-worktree-setup` notes `currentBranchError` at its form and refuses in apply when no earlier step recorded a base, rather than guess `main`. `12-post-onboarding` reads no branch.

The snapshot's `originUrl` seeds the same origin editor as the repository list. After all effective
fetch/push URLs pass the existing transport check, `redactEditableGitUrl` removes credentials,
query and fragment from that response while keeping the non-secret SSH login and authority spelling
([Secret and git-data masking](sandbox-masking.md)). The checkout's origin is unchanged by the read.

`CONFIG_KEYS.PLAN_CANVAS_ENABLED` (admin toggle) off refuses new plan tasks and makes the onboarding step self-skip; existing plans stay readable and editable — hiding a plan someone made reads as data loss. Web: drill-down grid, not a graph engine (`components/plan/`); `plan-status.ts` is the single status→colour source; counts are server-computed. Live-Postgres coverage: `pnpm --filter @haive/worker smoke:plan-canvas` (202 checks).

Plan-page attention uses the shared presence clock and a page-owned pending registry, with
no additional overview or node-detail polls. Its reporter rules, cached-state bound and
repository/hour delivery are documented in [Human active time](human-time.md#plan-page-delivery).

Whole-plan deletion takes the renewing checkout mutation claim (through `withAdmittedCheckoutMutation`,
so a draining system answers 503) before `applyPlanPatch`, retaining
it through both physical mirror removals and cleanup. Cloning or a foreign root claim refuses with
409 `checkout_unavailable` before deleting plan rows. Existing plan confirmation/task refusals
remain first, and database-only node edits/list/detail remain available. The plan sweep/importer and explicit Save/Pull use the replacement exclusion described in the
mirror section above. Other independent checkout entries remain follow-up work.
