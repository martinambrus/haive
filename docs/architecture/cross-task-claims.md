# Cross-task claims

Slice 1 of [the plan](../plans/cross-task-claims.md): claims, the overlap check and hotspots,
read-only. Nothing parks. Slice 2 (partial park) is being built PR by PR behind
`CROSS_TASK_PARK_ENABLED` (default off); its storage exists (below) and nothing reads or writes
it yet. Slices 3 to 5 (holder awareness, facts, requests) are not built.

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
- **Actual files:** `refreshClaimActualFiles` runs after every DAG level checkpoint, at the end of
  `07` and at `10`. It reads the host git through the held worktree descriptor
  (`openDirNoFollow`), with a 10 s timeout: `merge-base HEAD <baseBranch>` (the base comes from
  `loadTaskBaseBranch`, the latest worktree-setup round, as every other base reader; a task whose
  latest round was skipped, so it works in the repository root, has no fork point and keeps
  expected files only), then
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
3. the caller's plan write;
4. the step and task ownership fence (`guardClaimWrite`);
5. the claim row, then the overlap events, each bounded on its own (a concurrent task delete
   cannot pin the repository-locked transaction).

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
`GET/PUT /admin/config/cross-task-claims`. Off: no writes and no refresh, and the api returns an
empty list. Existing rows stay.

## Slice 2 storage

Migration `0264` adds the rows partial parking will use; the plan's build order names the PRs
that write them. Only the release ledger has a writer so far (next section).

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
  (default `60`); no admin card until the switch has something to switch.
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

## Rollback

Switch the kill switch off to stop every read and write. Migrations `0259` (one table, one
`repositories` column) and `0264` (three tables, two nullable columns) are additive and roll
forward only ([Database migrations](migrations.md)). Reverting the releases code leaves the rows in place; nothing reads them yet.
