# Cross-task claims

Slice 1 of [the plan](../plans/cross-task-claims.md): claims, the overlap check and hotspots,
read-only. Slice 2 (partial park) is built behind `CROSS_TASK_PARK_ENABLED` (default off, switched on
the admin card): with it on, a DAG runs the issues whose files are free and parks for the rest
("Partial DAG execution"), and a single-agent plan parks whole before `07` ("Single-agent park"). Slice 3
tells a holder what later tasks changed and flags new shared files ("Holder awareness"). Slice 4
supports facts, history and announcement publication. Ordinary prompts deliver notices. Slice 5 (requests) is pending.

## The claim

One `task_claims` row per workflow task (migration `0259`). The worker writes it at `06b` apply
(`recordSprintClaim`, `worker/src/step-engine/task-claims.ts`) through `writeTaskClaim`
(`@haive/shared/task-claims`).

- **Expected files:** the DAG issues' `estimated_files`, or the single-mode top-level
  `estimated_files`. The top-level field keeps only its string elements and falls back to
  `undefined` for a non-array, so a malformed hint never fails a plan parse.
- **Components:** the `affectedComponents.named` ids of `04-phase-0b-pre-planning`, spelled
  through `canonicalUuid`. A non-array list, a null element or a non-string id is skipped; the
  other ids are kept and the claim is still written.
- **Actual files:** `refreshClaimActualFiles` runs after every DAG level or partial batch is merged
  (a level left open by a park included), at the end of `07` and at `10`. It reads the host git
  through the held worktree descriptor
  (`openDirNoFollow`), with a 10 s timeout: the task's fork point (see [Review
  scope](review-scope.md); the base comes from `loadTaskForkBase`, the latest worktree-setup round,
  as for every other base reader; a task whose latest round was skipped, so it works in the
  repository root, has no fork point and keeps expected files only), then
  `diff --name-only` against that fork plus untracked files. A failed read keeps the previous
  cache and its timestamp. A task with no claim row runs no git.
- **Paths:** normalised once at the write (`normalizeClaimPaths`: relative POSIX paths, no `..`
  escape, no control characters), sorted, and capped at 200 per list (`MAX_TASK_CLAIM_FILES`).
  The `*_truncated` flags are stored and shown. Readers bound legacy rows again.
- **Order:** `claimed_at` is strictly increasing per repository (`greatest(clock_timestamp(),
max + 1 microsecond)`), backed by the unique index `(repository_id, claimed_at)`. A re-plan
  rewrites files and components and keeps `claimed_at`.
- **Live:** a claim counts while its task is a workflow task that is not `completed`, `cancelled`
  or `failed`. How it ended is recorded once per tenure in `task_claim_releases` (see "Releases"
  below).

Not claimed: tasks on the `quick_bugfix` path (it has no `06b`). A task marked `dead_at` but not
terminal still shows. Slice 2 keeps both on purpose (the plan's settled defaults): a dead task can
recover, so its claim holds and its waiters can Proceed anyway, and `quick_bugfix` stays exempt.

## Write path and the failure rule

Lock order. Every step waits under `boundedLockWait` (repository 1 s, later waits
`LATE_LOCK_WAIT_MS`):

1. the repository advisory transaction lock (`taskClaimsLockKey`);
2. the repository row, KEY SHARE;
3. the step and task ownership fence (`guardClaimWrite`);
4. the caller's plan write;
5. the claim row, the planning dependency rows (parking on only, the waiter's own leaf rows,
   "Planning dependencies" below), then the claim facts and overlap events under a bounded wait (a
   concurrent task delete cannot pin the repository-locked transaction).

The sprint plan commits with the claim in one transaction. Any other failure in the observation
(lock timeout `55P03`, a claim or event write error) rolls the whole transaction back. The plan is
then persisted again in one fenced transaction with no observation bound. Fence errors
(`StepSupersededError`, `TaskCancelledError`) still reject. So a claim may be missing; the plan
never is.

With the kill switch off, or for a non-workflow task or a task without a repository, the plan
persists exactly as before: no transaction, fence or lock.

## Overlap

`claimOverlap(later.expected, earlier.expected + earlier.actual, hotspots)`: only the later
claim's expected files are compared, after hotspots are removed. Components only inform. Shared
components are listed, never counted as an overlap.

**Hotspots:**

- `DEFAULT_CLAIM_HOTSPOTS`: lockfiles, matched by basename.
- Changelogs, by basename: no extension, or `md`, `mdx`, `rst`, `txt`.
- The repository's `claim_hotspots`: exact repository-relative paths, edited on the repository's
  Tooling page; at most 256 paths of 1,024 characters, no wildcards.

Barrel `index` files and files marked as generated are not defaults.

**Events:** each claim write or refresh compares the changed claim with every other live claim on
the repository, in both roles (its expected files against an earlier claim's expected and actual
files, and a later claim's expected files against its own), so the pass is linear in the claims
held under the repository lock. Only pairs that include the changed claim can change; a hotspot
edit or a revived task records nothing until one member of the pair is next written, so the event
count below undercounts those pairs. It records one `task.claim_overlap_observed`
event on the later task per (later task, earlier task, file set), with payload `{ version: 1, files, readOnly: true }`.
The event id is a hash of that tuple, so a replay and a recurring identical set dedupe.
`activityEvents` hides it from the Activity feed. These rows are the install's would-park count
before slice 2.

## Visibility

`GET /tasks/:id/claims` (owner only, `no-store`) returns `readTaskClaims`, the only projection
that crosses the api.

- **Another user's claim:** file lists, component names, overlapping files, shared components
  and priority (`earlier`, `later`, `unclaimed`). No task id, title, owner name or timestamp
  (owner decision 2026-12-13).
- **Every entry:** `overlapIncomplete` is true when any list its overlap compared (the viewer's
  or the peer's) was cut to the cap; the panel then shows the omission note under "Overlapping
  files".
- **The same user's claim:** adds the task id and title.
- `readTaskClaims` filters `component_ids` to uuids before the `plan_nodes` lookup, so a bad
  stored id cannot fail the panel.

The task page shows it in the panel "Other in-flight work" (`web/src/components/tasks/task-claims.tsx`).

**Kill switch:** `CROSS_TASK_CLAIMS_ENABLED`, default on, with an admin card and
`GET/PUT /admin/config/cross-task-claims` (it also carries `parkEnabled` and `holderIdleMinutes`; a PUT
that leaves them out does not change them). Off: no writes and no refresh, and the api returns an
empty list. Existing rows stay.

## Slice 2 storage

Migration `0264` adds the rows partial parking uses; the plan's build order names the PRs
that write them. The release ledger and the dependency rows have writers ("Releases" and
"Planning dependencies" below); the release continuation reads them ("Release continuation"
below).

- `task_claim_dependencies`: one row per (waiter task, planning generation, unit, holder tenure).
  A unit is a DAG issue key or `spec` for single mode, so several holders per unit and old
  generations coexist. Holder tenure is `(repository_id, holder_claimed_at)`, copied at full
  microsecond precision; holder ids are plain values, so a deleted holder never erases a waiter's
  evidence, while the waiter's own rows cascade with it. `state` and `resolved_by_park_id` record
  how a row was resolved.
- `task_claim_releases`: the release ledger, keyed by tenure, so a second release of one tenure is
  a no-op insert and history survives a revival that takes a new tenure. No foreign keys.
- `task_claim_parks`: park identity (waiter, step row, generation, live wait stamp), state, the
  JSON resume journal and the Proceed actor (`SET NULL` when the user goes). A partial unique
  index allows one live (`waiting` or `resuming`) park per step.
- `task_steps.claim_wait_id` (a plain uuid naming the park) and `task_dag_plans.execution_batch`
  (the runnable-batch journal) are nullable and appended last.
- States are closed TypeScript unions over unconstrained text (`TaskClaimDependencyState`,
  `TaskClaimUnitKind`, `TaskClaimParkState`), so a later state needs no migration.
- Config: `CROSS_TASK_PARK_ENABLED` (default `false`) and `CROSS_TASK_HOLDER_IDLE_MINUTES`
  (default `60`, 1 to 10080), both on the claims admin card. The park box is disabled while claims
  are off.
- `packages/database/test/task-claim-protocol-db.test.ts` (gated) pins keys, cascades and the
  live-park index on real PostgreSQL.

## Releases

A claim's tenure is `(repository_id, claimed_at)`. When it ends, one `task_claim_releases` row
records how (`packages/shared/src/task-claim-releases.ts`). It is written while the claims kill
switch is on, whatever `CROSS_TASK_PARK_ENABLED` says, and first write wins (`ON CONFLICT DO
NOTHING`), so a later write never changes the outcome.

- **Outcome:** `landed` only from an immutable host observation for this tenure: a feature-stage
  `merge.landed` event (it also gives `landed_commit` and `landed_base`), a `task.pr_merged` event
  the PR poller writes when it sees the task's own PR merged while the task waits on it, or, for a
  row from before that event, `pr_state = 'merged'` with `pr_merged_at` at or after `claimed_at`.
  An event counts when its `claimTenure` is this tenure, or when it has none and is no older than
  `claimed_at`. A `failed` or `cancelled` ending is always `ended_without_landing`, and so is a
  completion with no such observation (keep, remove only, a closed PR, a manual finalize).
  The PR event carries the forge's merge commit when the forge names a full one, and that becomes
  `landed_commit`. If the local base lacks a landing, the continuation fetches that branch from
  origin at most once per release per minute in the worker. Under the checkout mutation lease it
  fast-forwards the base when the fetched tip contains both the landing and the local tip, then
  checks again. At the root, `merge --ff-only` updates the checked-out base, index and files as in
  `00a-sync-base`. Only a branch free in every worktree moves by ref alone.
  The cooldown applies separately to each base branch. The waiter stays parked during that
  cooldown or another fetch, if the fetch fails, if origin lacks a landing or if the local base
  has diverged. A busy root claim, a task working in the root, another merge claim, an open Git
  operation or a linked worktree holding the base also keeps it parked. So does an unavailable
  managed checkout, a missing, symbolic, unreadable or changed ref, a conflicting local file,
  a failed plan read, a refused projection set-aside or a Git refusal. After a Git refusal the
  worker does not try to prove that nothing was written: still holding the checkout lease and
  the merge claim, it runs one strict ownership hand-back over the two pinned commits and a
  project file resync, then clears the recovery pin. If either fails, the pin stays and the next
  poll recovers. An unreadable status, an `index.lock` or open Git operation, or a changed branch
  or commit also keeps the pin, without a hand-back. After a move the waiter
  stays parked until the worker releases its merge claim, restores file ownership, resyncs the
  project files and verifies every landing again. If the recorded base is unavailable, the
  waiter stays parked. After an interruption the worker waits for Git operations and
  `index.lock` to clear. Even a clean status can hide an ignored file or an empty directory.
  Recovery uses the diff from the original commit to the pinned tip even if another
  writer has advanced the base. This includes files the index missed and their parent
  directories. An attempt that reaches the hand-back also resyncs project files. A 55-second cooldown per
  repository leaves room for timer jitter between minute sweeps. The worker clears the pin
  on success and the waiter resumes once the base contains every landing. A hold mentions
  `index.lock` only when the worker saw that marker. Proceed anyway is refused
  (`claim_park_recovering`) while the pin is set. The API sees only the journal, so the
  refusal gives no diagnosis of the checkout. Retry, Stop and
  cancel supersede the park and leave its pin in the journal. If a failed or cancelled task
  still has a waiting park, the sweep also recovers its pin, rechecking the task under the
  directory lock and preserving the park state for Retry. The worker retries these pins
  at boot and every minute, even with claims off or the task ended. Each pass reads at most 100 pins,
  unattempted first, then the oldest attempt, recording `landingMove.lastAttemptAt` on the park that
  takes the repository cooldown before starting recovery. The locked read and the final clear
  compare the park state and the entire journal except that timestamp, since another attempt
  can update it before losing the root claim. A new landing poll for the same task also checks
  these pins before it continues.
  A landing with no named commit keeps its waiters parked until Proceed anyway.
- **Hooks:** every terminal transition asks for a release after its own transaction commits,
  detached, so the ending never waits on the claims lock: the completed, cancelled and failed
  settles in `task-queue.ts`, `dead-task-boot.ts`, and the api cancel, Stop and urgent-stop paths.
- **Reconciler:** `task-claim-reconciliation.ts` writes the release a lost hook owed (an ended
  claimed task with no row for its current tenure, 100 per pass). It runs once at boot, after
  `reconcileOrphanedSteps` and `redriveStalledTasks`, and every minute from the stalled sweep, in
  both cases detached; the sweep starts no second pass while one runs.
- **Revival:** a path that brings an ended task back (an answer, Retry, Resume, a fix-loop gate,
  a step reset) runs inside `withClaimRevival` (`task-claim-revival.ts`). For a task that is not
  terminal it runs the work without a lock, then checks whether the task's current tenure already has
  a release (an ending's hook released it after that read, or the task was revived while claims were
  off). If one exists and claims are on, it throws `ClaimRevivalRaced`; the transaction owner rolls
  back and prepares once more, forced. For a terminal claimed task, or on that forced run, it takes
  the new-work fence, the task-creation key and the claims key, records the ended tenure's release
  first, and re-reads the claim under the claims key. If that tenure has a release, the work runs and
  the claim then gets a new `claimed_at` above every claim and release of the repository. If it has
  none (another revival brought the task back while this one waited), the work runs as on the unlocked
  path, so a terminal read inside it raises the same race. A second race on the forced run is answered
  as busy: 409 with the repository-busy body on the api, the 30 s revival hold in the worker. A lock
  wait past its bound escapes as `55P03`, which the api also answers with 409 and the repository-busy
  body. A live claim whose tenure is already released also gets a new tenure at its next actual-files
  refresh.

## Planning dependencies

Slice 2 PR 4. With `CROSS_TASK_PARK_ENABLED` off the 06b prompt, the plan and the rows are as
before, apart from the two always-on changes at the end of this section.

- **Planner context** (parking on). `06b` detect reads the repository's other live claims
  (`readPlannerClaims`, `@haive/shared/task-claim-planning`; this task excluded) and `prepare`
  reads them again on every dispatch. The planner gets only file paths and component names,
  the data class the claims panel already shows across users ("Visibility"), bounded to
  `PLANNER_CLAIM_CONTEXT_LIMITS` (100 entries, 16 KiB of rendered block) inside
  `fencedAgentBlock`; a path or name the fence would alter, or one with a line break, is
  skipped. The context is advisory: nothing branches on the reply. It is held in memory between
  `prepare` and the prompt and never persisted in `detect_output`, so no step row or api
  response carries a peer's paths. The prompt itself is stored with the invocation, as every prompt is.
- **Dependency rows** (parking on). At 06b apply, in the claim transaction after the claim row
  (`recordClaimDependencies`, `@haive/shared/task-claim-dependencies`), each unit gets one
  `task_claim_dependencies` row per holder whose `claimed_at` is strictly earlier than this
  task's, compared at full microsecond precision; several holders per unit are kept. Overlap is
  on files only, never on components alone; `overlap_files` is capped at
  `MAX_CLAIM_DEPENDENCY_FILES`. A unit is each DAG issue, or one `spec` unit holding the union of
  the estimated files when the effective mode is single (the "Use single agent" override leaves
  `plan.mode` as DAG, so the effective mode decides). The tenure allocator runs under the claims
  key, so an edge can only point at an earlier tenure and no cycle can form. Internal
  `depends_on` is untouched.
- **Generations.** Each apply has one `planning_generation`. Every 06b apply while claims are on,
  whatever the park switch, marks the waiter's previous `unresolved` rows `superseded` in the
  same transaction when observation succeeds. The plan-only fallback skips dependency
  maintenance and persists an `unverified` admission; entry repair at 06c/07 supersedes
  earlier unresolved generations before dependencies can be trusted. This repair is required
  with parking on and best effort with parking off, where no parking decision consumes them: there
  the supersede runs in a savepoint, so its failure keeps the claim write and leaves the rows
  for the next 06b apply.
- **Admission.** The 06b output carries `claimAdmission`: `verified` when the claim and its
  dependencies were written, `unverified` when the plan-only fallback lost the claim, a list
  compared (including an earlier live holder's expected or actual files) was cut to its cap,
  or the park switch could not be read. Before `06c-dag-execute` and
  `07-phase-2-implement` the runner calls `repairSprintClaimBeforeImplementation`
  (`worker/src/step-engine/task-claims.ts`), which rewrites the claim and, with parking on, its
  dependencies, then marks the admission. With parking off it retries once on `55P03`. A repair that gates
  the step (parking on, a verified admission) waits 5 s for the repository and 750 ms for each later lock, under
  the 1 s another writer waits for the key, and tries three times (500 ms and 2 s apart). A task with no repository
  or already terminal has nothing to admit. With parking off it writes the claim and supersedes
  old generations without adding dependencies, and never fails the step; with parking on a
  repair failure fails the step. A config read failure warns
  and leaves the admission `unverified`, never acting as an explicit enable or disable.
- **Enabling parking applies to new plans.** A plan made while parking was off has no rows and
  no admission to repair; it gets them when 06b runs again.
- **Always on (claims on):** the supersede above, and `refineEstimateFromPlan` reads single-mode
  `estimated_files` as it reads DAG issue hints, keeping confirmed estimates.
- Gated controls: `worker/test/task-claim-planning-db.test.ts` (concurrent planners, replan,
  repair, privacy canaries, override-to-single).

## Release continuation

`advanceClaimContinuation` (`worker/src/step-engine/task-claim-continuation.ts`) resumes a waiter
after its holders release. The `claim` park's poll calls it (see "Claim park").
Its state is journalled in `task_claim_parks.resume_state` (`claimResumeSchema`,
`shared/src/task-claim-continuation.ts`, version 1). Each phase is written before the work it
guards and fenced on the park, the step's claim-wait pointer, the source step generation and the
planner generation; a stale writer is refused.

- **Switch:** with `CROSS_TASK_PARK_ENABLED` off no new journal starts (`disabled`), while a
  journal whose merge is already recorded still settles. A failed config read holds: it is
  neither an enable nor a disable.
- **Sync:** the waiter syncs only when every releasing holder's landing commit is proven to
  reach the pinned base (both names proven commit objects, then `isCommitAncestor`). An unknown
  or unreachable landing commit holds with a visible reason, never throws. The merge intent is
  journalled before Git runs; the pinned commit enters the waiter's own worktree through the
  merge resolver in `integration` mode (`openClaimSync` in `git-merge.ts`), with no push and no
  teardown. A replay that finds the merge already incorporated, or its conflict still open, runs
  the same root-to-sandbox hand-back as `openMerge`. A refused integration sync releases the
  merge-dir claim. Integration resolution never aborts or commits a merge it did not open: every abort
  or commit in the `resolving` phase first requires `MERGE_HEAD` to equal the pinned commit
  (`ForeignIntegrationMerge` in `merge-resolver.ts`, a commit-id check), and that refusal holds the step
  and releases the merge-dir claim.
- **Where it runs:** the poll gives the continuation the task's own worktree as `workspacePath`
  (`loadTaskWorktreeDecision`), because the shared task context carries the repository root. The
  dispatch params keep the root. Until 2026-12-23 the root was passed here too, so every landed
  holder left its waiter held; the control goes through `processTaskJob` for that reason.
- **Revisit:** one replanner dispatch per continuation returns keep, adjust or drop for every
  deferred unit, outside failure replanning's budget. The journal keeps only the dispatch
  envelope (ids, provider, prompt hash, timeout), never the CLI spec or its env: a replay
  rebuilds the spec and refuses to enqueue when the rebuilt prompt hash differs. A killed,
  cancelled, superseded or unanswered run is re-dispatched up to `MAX_CLAIM_REVISIT_RETRIES` (2)
  per generation; an invalid reply (schema, a missing, duplicate or unknown unit, a NUL) fails
  closed until Retry. `estimatedFiles` is normalised and capped at 200 paths.
- **Adjusted paths:** an `adjust` is admitted in the transaction that applies it: the claims key (5 s), the
  unit and dependency writes, the fence, then `admitAdjustedClaimUnits` adds the paths to the claim (it only
  grows; the cap cuts the additions, never a held path) and, with parking on, records the new edges, so the unit waits
  again on a path another task holds. The key is repository-wide, so every later wait is
  `LATE_LOCK_WAIT_MS`; a timeout rolls back and the next poll applies the journalled decision again.
- **Another user's holder:** the revisit prompt names it by file paths and component names only
  (no title, summary, commit message or id), inside fences.
- **Drops:** `supplied_by_holder` is accepted only when the holder's work was merged, and its
  evidence is recorded (`claim-drop-evidence.ts`); `undelivered` keeps its dependents blocked.
- **Boot recovery:** `hasCliWork` counts a step whose `claim_wait_id` names a live park
  (`waiting` or `resuming`), or a `released` park whose journal is `applied`, with a journal of the
  step's generation as CLI work, so a takeover demotes the step and keeps the merged sync. Any other
  marked row is reset with its park superseded in the reset's own transaction.

## Claim park

`parkForClaims` and `pollClaimPark` (`worker/src/queues/task-claim-park.ts`) park a step whose
deferred units wait on holders, and drive the continuation. A step reports its blocked subset as
`claim_blocked`; only the queue writes the park. `06c-dag-execute` and, for a single-agent plan,
`07-phase-2-implement` return it.

- **Park write:** one transaction fences the step rows, the `06b` source generation and the task
  pointer, writes the `task_claim_parks` row and the step's `claim_wait_id`, and stamps
  `waiting_started_at` one millisecond after the latest park stamp, on the database clock. The
  step keeps its completed DAG work, inputs and generation. Empty, duplicate, malformed or
  unadmitted units, and units with no unresolved edge, fail the step (`ClaimParkInputError`), never
  the job. With the switch off (`disabled`) or its config unreadable (`held`), nothing parks and the
  advance is re-queued after 15 s.
- **One poll chain:** each poll, release wake and revisit completion enqueues through
  `enqueueClaimParkPoll`, deduplicated by `claim-poll-<park>-<epoch>` with keep-last-if-active; a
  wake promotes a delayed poll rather than starting a second chain. The period is
  `CLAIM_PARK_POLL_MS` (15 s). An epoch bump leaves the old chain to end at the epoch guard. Release
  wakes run only while parking is enabled.
- **Holds:** before any journal write or merge, a poll checks task, global and budget Pause
  (`resolvePause`) and the provider hold. A held poll only heartbeats the row and shows the hold
  (setting `providerWaitProviderId` for a provider hold, so the wait reads as kind `provider`) and
  polls at the pause or provider period; the stamp is untouched. Once the hold lifts the row shows
  the park's own copy again.
- **Cancellation:** a running poll checks the task's status and epoch every 2 s and at the
  continuation's check points; a Stop or an epoch change ends it `superseded` with nothing more
  written.
- **Switch-off drain:** with the switch turned off, a park retires only its own revisit
  reservation, and only while that is unconsumed and unstarted (locked before the decision, in the
  order Stop and Retry use). A revisit already started finishes and its reply is ignored. Other runs
  are untouched. A park still owed a landing hand-back (`landingMove`) runs that recovery first,
  taking the root claim. While it cannot finish, the step stays held with no park banner (the view
  needs the switch), until the recovery succeeds or the user retries or stops the task.
- **Ending a parked step:** every writer that ends or resets a marked step supersedes its park in
  the same transaction (`supersedeClaimParks`): Stop and Cancel (api and worker), Resume's re-offer,
  Retry and rerun resets, the recovery reset and the abandoned-orphan requeue. The requeue passes
  only the row's id and marker, because it keeps the step's output and generation, so a `06b` row's
  dependency edges stay live. Slot-wait projections report a marked step as kind `claim` (list and
  detail agree). A merge-guidance answer re-offers the continuation as `pending` without closing the
  park's stamp, and the stalled sweep re-drives such a row if its enqueue was lost. The poll that
  picks the continuation up marks the task `running` in the same fenced transaction that moves the
  step (an unanswered guidance form keeps the task `waiting_user`), so boot's orphan passes and the
  stalled sweep, which select only `running` tasks, recover a continuation a crash interrupts.
- **Proceed anyway:** `POST /tasks/:id/claims/proceed` with the park's exact `parkId`
  (`api/src/lib/task-claim-proceed.ts`). Only the waiter's owner can act; another user's task reads
  as 404. One transaction locks the step rows, the task, the park and its dependency rows in the
  order Stop and Retry use, marks the park and its dependency rows `proceeded` (who, when), folds
  the park's wait into the step, re-offers the step as `pending`, marks the task `running` and
  writes `task.claim_proceeded`. The holder's claim is never touched. A repeat by the same user
  returns the same answer and writes nothing; a `resuming` park (its continuation already picked
  up), a dead, completed, cancelled or failed task, and a step no longer parked are refused. The
  advance is queued after commit, best effort, and the stalled sweep recovers a lost enqueue; with
  the park's leftover delayed poll the step still runs once (both orders are pinned in
  `task-claim-park-db.test.ts`). Partial DAG execution treats `proceeded` like `bypassed`: only an
  `unresolved` edge defers an issue.
- **A holder waiting on a person** (`holderWaitingOnPerson`, `shared/src/task-claim-holder-idle.ts`):
  the holder task is `waiting_user` or `waiting_pr`, its current step is `waiting_form` with a
  `waiting_started_at` stamp at least `CROSS_TASK_HOLDER_IDLE_MINUTES` old (global config, default
  60, measured on the database clock in the same statement), and it is not paused, budget-parked,
  dead, on a provider hold or an integration wait. A holder parked on a claim of its own is never
  counted, even with a merge-guidance form open: its stamp is the park's identity, not the form's
  open time.
- **Projection:** `GET /tasks/:id/claims` returns `{ claims, park }`; `readTaskClaimPark` is null with
  the kill switch off. The park lists its holders in a fixed order with the overlapping paths
  (truncated, and flagged when they are) and whether each waits on a person. A holder that belongs
  to another user is shown without its task id or title. The task page renders `claimParkBanner`
  (`web/src/lib/step-banners.ts`): the park's own copy (`CLAIM_PARK_MESSAGE`), plus the hold's words
  when the park is paused or held; "Proceed anyway" is offered while the park is `waiting` and is the
  primary action when a holder waits on a person. List, header and filters keep a needs-input status
  for a claim row whose step has a form waiting.

## Partial DAG execution

`selectClaimBatch` and `settleClaimBatch` (`worker/src/step-engine/dag-claim-batches.ts`) let
`resolveDagPhase` run a subset of a level instead of the whole level.

- **When:** `repairSprintClaimBeforeImplementation` answers `true` only with claims and parking on and a
  `06b` admission that is `verified` with its claim written. Any other plan (no admission, unverified, still
  unverified after repair) runs level by level as before and logs a warning. A plan that has journalled a batch keeps
  partial mode until it is replaced, whatever the switches say later; a config outage then defers the step 15 s, while
  a plan without a journal goes on with the level executor. The journal is read outside the config `try`, so a failed read
  fails the advance instead of passing for "no batch".
- **Selection:** the lowest unfinished level with a runnable issue. An issue waits while it has an `unresolved` edge of the
  current planning generation, or while a prerequisite from an earlier level is not settled (a split prerequisite
  counts once all its children are). A dependency hint inside one level never defers. An issue that already
  has a worktree or an invocation is never deferred: its work is paid for. With nothing runnable the step returns
  `claim_blocked` with the deferred issues.
- **Journal:** `task_dag_plans.execution_batch` holds the step row, the planner row and generations, the running
  batch and the settled issues. It is committed before the first worktree. `publishClaimBatch` writes it in one
  transaction, plan row first, then step rows in id order, then the task, and a level row last (a late reset holds step
  and task rows when it writes the level), fenced on status, round, generations,
  epoch and owner. A level is checkpointed only when all its issues are settled; review, escalation and dependency
  blocking see only the batch and the children a split adds to it. Replanning deletes the plan row, so no
  journal outlives its plan.
- **Retry:** `resetDagCurrentLevelForRetry` resets the running batch's level, else the lowest unfinished one, and takes the reopened
  issues out of the settled set. A settled issue's worktree path is cleared, because settling removed the worktree while the
  level stayed open; the executor then creates it again. It follows the executor's mode: partial when parking is on or the plan has a journal
  (`hasDagBatchJournal`). A late reset that already holds step rows leaves the journal alone; the next selection adopts
  the reopened issues.
- **Boot recovery:** `hasCliWork` counts a `06c` step with a journalled batch as CLI work, which covers a crash between the
  selection and the first dispatch.
- With parking off and no journal, the executor and the resets neither read nor write the column beyond the check for a journal.

## Single-agent park

`singleClaimBlock` (`worker/src/step-engine/single-claim.ts`) defers the `spec` unit before `07` dispatches, under
the same condition as partial mode (claims and parking on, a `verified` admission).

- **When:** the unit has an `unresolved` edge of the current planning generation. A fix round never parks, nor does a pass
  that already let its run dispatch (`implementationStarted` in the detect output, or a live invocation):
  its work is paid for. A DAG plan has no `spec` unit, so its own `07` pass never parks.
- **After the release** `07` reads the applied decision (`readSingleClaimOutcome`). `keep` implements the spec. `adjust`
  adds the remaining scope to the prompt as fenced data, for the life of the plan. `supplied_by_holder` with
  the merge recorded dispatches nothing and ends the step with `source: 'claim_supplied'`. `undelivered` fails
  the step. A drop holds only for the pass that waited, so Retry implements the work; Retry with AI keeps
  the pass and fails again.
- **Nothing to review:** `implementationSupplied` skips `07a`, `07b`, `08c`, `08c2` and `08d` while holders supplied all
  the work (that source, or every DAG issue `supplied_by_holder`) and the task has no change of its own, because
  they refuse an empty change set. It reads the change at each step, so work a later step writes (`08b`'s tests, an
  applied `08e` insight) is reviewed, and a change that cannot be read is not skipped. Gate 2 is the only human
  check of a task that skips them all.

## Holder awareness

Slice 3. A holder never parks, but a waiter that already ran its free issues has changed files, so the
prompts that implement or fix a task's code list them under "Already changed by another task"
(`readWaiterChanges`, `@haive/shared/task-claims`; `claimChangesBlock` and `loadClaimChangesBlock`,
`worker/src/step-engine/steps/workflow/_claim-changes.ts`).

- **Who:** live claims made after this task's (priority order), parking on or off; only the claims kill
  switch gates it. Earlier claims are not listed: a later task parks for them.
- **What:** their actual files (the git diff against the task's fork), hotspots removed, files this task's
  claim also lists first. At most 5 tasks of 30 files each and 8 KiB of paths, with notes for what was left
  out. A name that could break a prompt line is left out and counted.
- **Visibility:** the same user's task by its title; another user's as "Another user's task", paths only.
  Never an id, owner, spec or commit text. The list is fenced and the instructions stay outside the fence
  ([Prompt containment](prompt-containment.md)). They ask the agent to do its task and keep its edit to a
  listed file small, never to refuse work.
- **Where:** `07` (implement and fix pass), DAG coders and review fix coders, the `07b` and `08a`
  fixers, and the Retry with AI repair agent (`step-runner.ts`, owner decision 2026-12-24: it edits the
  task's files like any fixer). Testers, reviewers, `07a`, `08b`, `08e` and merge resolvers do not get it.
  The repair agent's list holds only tasks that claimed after its own task's claim, and Retry with AI
  follows a failed step: the failed task released its claim, and the revival gives it a new tenure
  last in line, so its list is almost always empty. Owner decision 2026-12-26 (T979): revived work
  keeps going last; it does not regain its place over tasks that claimed while it was down.
- **When:** read before each dispatch (`llm.prepare`, or once per DAG dispatch pass) and held in memory,
  so `detect_output` never stores another task's paths. `07` skips the read without `rerunGeneration`,
  which benchmark preparation's context lacks.
- A failed read gives an empty block and never fails a step.

**New overlap flags.** After an actual-files write (`refreshTaskClaim`), files this write added to the
task's list that another live claim's actual list already holds (hotspots ignored, either direction) write
one `task.claim_new_overlap` event on each of the two tasks (`recordNewOverlaps`); nothing parks.

- **Payload:** `{ version: 1, files }`, plus `otherTask: { id, title }` only when both tasks have the same
  user. Another user's task is never named. The event id hashes (event, task, other task, files), so a replay
  and a repeated identical set add nothing.
- **Shown:** on the Activity tab, unlike `task.claim_overlap_observed`, with a link to the other task for
  the same user (`ClaimNewOverlapNote`).
- **Actual files only:** a file that a claim only predicted is flagged once both tasks have changed it. A
  flag comes only with the write that first adds the file to a list, so a peer that was not live then (failed,
  later retried) is not flagged for files already listed.

## Slice 4 storage

Migration `0273` adds `task_claim_events` (one fact or announcement per publication key)
and `task_claim_event_deliveries` (one matched subset and delivery history per event and
receiving task). Deleting the source task removes the event and all its deliveries. Deleting
a receiver removes only its deliveries. The summary can be scrubbed while retaining the key
and scrub time. No retention job runs yet. The nullable `cli_invocations.claim_context`
column grants nothing on existing rows.

`projectTaskClaimEvent` checks the event, receiver and repository before returning the fact
label or announcement kind, matched paths and component names. Only tasks that shared an
owner at publication and still belong to that owner can see the source task id, title and
unscrubbed summary. The source page uses the same projection with no delivery, including
when no other task matched. It shows the original owner's subjects and links up to 20
receivers that still share that owner. A foreign page gets only the fact or announcement
kind, its matched subjects and an omission flag.

**Host facts.** The host writes these facts and their `visible` deliveries in the
transaction that changes the claim, release or park: with claims enabled for claim writes
and releases, always for Proceed (which reads no setting). No agent runs.

- `made` records the first claim and each new tenure, including a refresh or a successful
  revival rotation. Under the repository key, planning, repair, refresh and continuation
  adjustments compare the stored expected and actual paths as one set, plus named component
  ids. Only retained additions within a tenure produce `grown`. A prediction becoming actual,
  a truncation flag change or an unchanged retry adds nothing. Removing and later adding a
  subject again is a new occurrence. New overlaps keep their existing pair of Activity rows.
- Only unreleased live peers receive the non-hotspot paths and named components they share
  with the fact. On first contact the writer checks every matching peer, even a released
  one, for an existing `made` row whose original subjects match. It links that row to the
  unreleased claimant. It never creates a historical fact for an older claim.
- Only a winning release insert publishes `landed` or `ended_without_landing`. Unresolved
  waiters for the exact holder tenure that are still live and unreleased also receive the
  stored dependency paths, even after scope moves. A failed publication rolls back the
  release so reconciliation can retry it.
- Proceed keeps its audit row and publishes one `proceeded` fact per park. It groups just
  the changed edges by holder tenure and merges their paths, without taking a repository
  lock. A holder that has ended, was released or is on another tenure gets no delivery; the
  waiter's own row is kept. A failure rolls back the action. A successful replay writes nothing.

`CLAIM_FACT_LIMITS` bounds each stored list to 160 paths of 1,024 JSON-encoded bytes each
and 64 component names of 960 bytes each. A name too long is omitted whole. Each delivery
has its own `matchesIncomplete` flag (migration `0274`): set when that receiver's own match
was cut or when the source's claim list was truncated, never by another receiver's cut. The
source sees the event's flag and the number omitted at publication when known.
The writer inserts deliveries in batches of 64 in receiver order under the late lock bound.

**Task history.** The owner-only, `no-store` route `GET /tasks/:id/claims/events` returns
up to 15 projected items newest first and a task-local `nextCursor` for the next request's
`cursor`. Another owner gets 404. The Steps tab polls the head every 30 seconds and loads
older entries on demand, even after a task ends or with parking off. A same-owner title
links to the peer. Summaries render through `MarkdownView`. Activity and notifications
receive no additional rows.

## Slice 4 announcements (publication)

The managed `haive-claims` server offers only `announce`. It requires claims, a live tenure,
the full MCP surface, a capable CLI, a signing key and `CROSS_TASK_ANNOUNCE_ENABLED`
(default off, no admin control). The host stamps `claim_context` for implement and fix passes
of 07, issue and review-fix coders in 06c, fixers in 07b and 08a, and worktree Retry with AI
repairs of those steps. At launch the worker checks the grant again and supplies a private
`claims-mcp` token for the exact task, step row and invocation. Grok reads one MCP config
per task, so while announcements are on every Grok run of the task mounts the server script
and writes its config entry (a tool-free run still clears every managed entry). Without that
run's token the server lists no tool and refuses calls, and no run removes a granted sibling's
entry before the sibling starts. A Grok step summary mounts
no managed script at all, as before.

`POST /claims-mcp/call` checks both switches and locks the invocation, step and task under
the repository key. It checks the seat, generation, round, epoch, current step and tenure.
An invocation exposed to an inbound announcement cannot send. Each call names a
`contract_change`, `rename`, `removal` or `new_api` and at least one current claim subject.
Limits are 16 non-hotspot paths of 1,024 UTF-8 bytes each as JSON strings (including quotes
and escapes), eight named component UUIDs,
512 UTF-8 bytes of single-line summary and 4 KiB for the framed notice.

One transaction writes the source and one `prompt_pending` row per matching unreleased live peer
in either priority direction. Each row holds just the matched subset. The response reveals
no recipients. Eight publications per sending task include zero matches. An exact replay
returns the same acceptance without spending another slot, even after summary scrubbing.
Excess calls get 429. Eligible agents receive announcements in fresh prompts. Steering is pending.

## Slice 4 announcements (prompt delivery)

The overview and publication section describe PR 3. In PR 4a admission commits the channel as
`prompt_pending`, so a publisher crash needs no second call. The receiver's next fresh
ordinary workflow prompt takes up to four whole notices in address order, 8 KiB including
separators. The 4 KiB per notice includes the fixed legend and fence. Only the original
matched subjects still in scope are eligible. A delivery stores component names only, so a
title two announced components share qualifies only while the receiver claims every id
that carries it. Both tasks must still share the original owner for the summary to appear.

After template identity extraction, the runner adds the notices before provider packing.
A budget refusal retries without them. The owned invocation insert reserves the addresses,
stores the prompt and stamps the ordered ids, digest and inbound exposure in `claim_context`.
A lost address rolls back the insert and the runner rebuilds without it. A receiving run
cannot announce. Pickup and launch check the projection and both fresh switches again.
A stale queued prompt is superseded and rebuilt. An outage defers delivery and a confirmed
disable retires unsent notices.
The next recovery pass after switch-off retires pending notices (every 60 seconds, up to
100 rows per pass), but any notice still pending when announcements resume is delivered.

Codex app-server turn acceptance or the first real provider reply on any other transport
records `prompted`. Without a reply, only a run that exits zero with an answer and no error
confirms a recorded stdin write or an argv completion. That proves handoff only. A run that
ends any other way without a reply (a nonzero exit, a provider error reported with exit zero,
no answer, a superseded attach) returns its notices at once without spending a replay; a
timeout with no exit code is left to recovery. Recovery
runs before selection, at boot and every minute, up to 100 addresses per pass. It repairs
legacy `pending` rows, leaves live runs alone and returns pre-launch failures without
spending a replay. A crash after launch without evidence gets one replay, then
`uncertain`. A receiver ending or changing tenure closes pending work without retargeting.

PR 4b also covers DAG issue coders, reviewers and review-fix coders, workflow fan-out
agents and Retry with AI repairs of eligible steps. A pass reads the inbox at most once.
The 08e writer leaves notices pending because a linked writer cannot be resent. Its
Retry with AI repairs remain eligible. Neither 11d skill sync nor its repairs take notices.
Each fresh prompt with tools reserves its own notices. A lost agent link returns them.
Onboarding, tool-free agents, DAG advisors, merge resolvers, the replanner, recaps,
probes, benchmarks, release revisits and saved or replayed prompts stay out.
Steering and retention are separate.

## Rollback

Switch the kill switch off to stop every read and write, except a pending landing hand-back
(Switch-off drain above) and the `proceeded` fact a Proceed still publishes. Migrations `0259` (one table, one
`repositories` column) and `0264` (three tables, two nullable columns) are additive and roll
forward only ([Database migrations](migrations.md)). Reverting the releases, planning or park code leaves their rows in place;
with the switch off no new park is written. A plan with a batch journal must finish or be replanned before the partial
execution code is reverted: the older executor ignores the journal, so it would dispatch the issues that still wait on
a holder.
Migrations `0273` and `0274` are also additive and roll forward only.
