# Learned step guidance: injection records and held counters

`step_guidance` holds lessons about how Haive's own prompts asked for the work. 11e
(`11e-prompt-guidance.ts`) proposes them from validator `PROMPT-DEFECT` reports and a person
approves them; `augmentPromptWithLearnedGuidance` (`guidance-context.ts`) appends the active ones
to a step's prompt. Since self-improvement-memory-lessons P0, the host records which items each
prompt carried and whether the defect came back after it, so an item that did not hold is no longer
promoted. Measurement only: nothing writes "fixed", nothing demotes or archives an item, and no
count claims that a lesson works.

## Injection record

- Each `guidance.injected` event carries payload version 1, step id, `shown` and `omitted` item ids,
  attempt round and generation, and `cli` (the provider name) when known. It omits `cli` otherwise.
  No guidance or prompt text is stored. When known, the CLI follows the sorted shown ids as
  a separate input to the event id hash below. Events without a CLI and injection misses keep
  their original identity.
- After provider selection and dispatch checks, `pending.record` calls `recordGuidanceInjection`
  (`guidance-events.ts`) before the invocation insert. A skip plan has no CLI. If planning throws
  or a guard refuses or defers the prompt, the scope-exit flush records it without `cli`.
  Recording failures only warn and leave the prompt byte-identical. The step runner passes the
  dispatch identity (`step-runner.ts`, the `llm` dispatch). `guidance-dispatch-wiring.test.ts`
  reads that source and pins the identity, the augmented prompt staying the one the provider plan
  is made from, and the invocation recorded on the row the identity names with that prompt; the
  DAG and fan-out sites are pinned at run time (`dag-executor.test.ts`,
  `step-runner-mining-retry.test.ts`).
- The injection transaction starts with `SET LOCAL lock_timeout` (2 seconds) and
  `SET LOCAL statement_timeout` (5 seconds per statement): a held advisory or guidance-row lock,
  or a slow statement, rolls back the measurement and reaches that same warn without changing
  the augmented prompt. The limits are injectable for real-Postgres controls. Recurrence at 11e
  keeps its existing failure semantics and does not use these dispatch-path limits.
- If the recorder fails, `pending.record` tries to leave a durable miss by writing one
  `guidance.injection_missed` event (same identity, shown-set id spelling and ids-only payload; its
  own try/catch, a failure only warns). It runs in its OWN transaction under the same two limits,
  takes no advisory lock and writes no `step_guidance` row, so it does not wait behind whatever
  failed the recorder. Without it, a prompt that carried an item but left no event read at 11e as an
  item that was withheld, and its re-raise promoted the item. Irreducible: when the recorder and the
  miss write both fail (database unreachable), nothing durable exists and 11e reads
  `observed_not_injected` as before.
- Event id: sha256 over the event name, task, step row, round, rerun generation, a null invocation
  slot (the spelling of `learningOutcomeId`, [Learning reconcile](learning-reconcile.md)) and the
  sorted shown item ids, followed by the CLI when known. For the same dispatch and shown set,
  a replay or later pass on the same CLI inserts nothing. A different CLI gets its own event.
  A later pass of one identity (a loop pass or automatic redispatch) that shows
  other items, because another task changed the approved set, records its own event, stamped when
  that set was built: the time recurrence compares against the report. Retry moves the generation
  and records a new event; a fix-loop round has new step rows.
- `injected_tasks` counts DISTINCT tasks: bumped only when the insert happened and no other
  injection event of the task names the item, under a task-scoped advisory lock
  (`guidance.injected:<canonicalUuid(taskId)>`), in the same transaction as the insert. An item
  first shown by a later pass is bumped once; one an earlier event of the task names is not bumped
  again. It never touches `occurrences` or `updated_at` (the ranking key and its tiebreak).
- Coverage: the step runner's `llm` dispatch, each agent-mining fan-out agent
  (`dispatchMiningAgents`, under the agent step row's identity) and the DAG coders: the level
  coders of `06c-dag-execute` and its review-loop and advisor fix coders, under the 06c row's
  identity. Lessons are approved against the task's fix target, so the DAG wrapper
  (`augmentDagCoderPromptWithLearnedGuidance`) keys on that (`loadHistoricalFixTargetStepId`), not
  on the DAG step's own id. A DAG reviewer, advisor, merge fixer and replanner carry no guidance and
  write no event (the merge fixer and replanner write no new code). Coders of one step row that show the same set share one event. A fan-out step can never be a
  fix target (`unsupportedPinnedFixTarget`), so no item is approved for one: the fan-out wiring is
  inert today and costs the gate reads only. A replayed mining prompt (`replayVerbatim`) is not
  augmented again. Order everywhere: attachments, ledger, guidance, terseness.

## Recurrence at 11e

- 11e runs when an active item recurred even if nothing is new; that run auto-submits an info form
  (no park, `shouldRun` stays read-only). An item the SAME task created at an earlier 11e is not a
  recurrence on retry: own rows keep their disposition but an active candidate needs an
  independent row (`source_task_id IS DISTINCT FROM` the task).
  Known gap: independence is read from `source_task_id`, which the approve upsert never changes, so a
  row this task re-approved (an archived item, or the loser of two tasks approving at once) can count
  once on a retry of 11e (the recurrence id caps it at one per task and item).
- Each active recurrence is classified once per task and item (event `guidance.recurred`, id over
  task and item, event and counter in ONE transaction; a DB error fails the step). A retry of 11e
  counts the outcome that event holds in its step output, not one recomputed since (a later
  injection can turn an observed report into a re-raise):
  - `re_raised_after_injection`: an injection event of this task named the item before the NEWEST
    invocation reporting its fingerprint (compared in SQL, microseconds kept). Bumps
    `re_raised_after_injection` only.
  - `injection_unrecorded`: no injection event qualifies, but a `guidance.injection_missed` event
    of this task names the item before the report: the prompt carried it and the record failed.
    The `guidance.recurred` event is written (one classification per task and item) and NO counter
    moves, `occurrences` and `updated_at` included: the item was possibly shown, so it is neither
    held nor withheld. 11e's list words it as "whether it was in this task's prompt was not
    recorded" and its apply counts `injectionUnrecorded`. An injection event always wins over a miss.
  - `observed_not_injected`: never shown, omitted by the caps (`MAX_ITEMS`, `MAX_CHARS`), or shown
    after the report. The old `occurrences` + `updated_at` bump.
- 11e prefers the newest qualifying `guidance.injected` event with a recorded `cli`. A newer
  event without `cli` cannot override it, even if a reviewer runs after a refused, deferred
  or otherwise unsent prompt. Coders sharing a row
  and shown set share an event only on the same CLI. Sending that set to A, then B, then A
  leaves B newest because the last send reuses A's event. For any event without `cli`, including
  legacy events, 11e uses the provider of the first invocation on that row at or after injection.
- A repo row and a global row for one fingerprint are each classified and recorded.

## Reading the counts

"Applied in N tasks, re-raised in M of them" shows on the repository tooling page (only when
N > 0) and in 11e's active-item list (omitted when both are 0, which is every item that predates
recording). M/N is not a failure rate: a task counts in N at dispatch, and in M only if it reaches
11e's apply, so failed, cancelled or unfinished tasks bias M low. A prompt that was built and then
never sent still counts in N. None of the three event types shows in the Activity tab
(`web/src/lib/activity-events.ts`).

## Schema and rollback

Migration `0257` adds `injected_tasks` and `re_raised_after_injection` (`integer NOT NULL
DEFAULT 0`), followed by nullable `motivation` in migration `0275`. 11e writes `motivation` on insert
only when step 11's `defectLinks` match the report's fingerprint and reporting invocation; a
conflict, a recurrence or a tombstone never writes it. Reverting the code restores the old bump
and leaves the columns and events unread; a later migration may drop the columns. The miss event
needs no migration (`task_events.event_type` is free text); a revert leaves its events unread and
the old classification, which files an unrecorded item under `observed_not_injected`.
