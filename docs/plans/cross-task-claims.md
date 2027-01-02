# Cross-task claims: tasks that see each other's work and park only the part that collides

> Status: slice 1 shipped 2026-12-13 in #1432 (read-only claims, overlap events, task-page panel, kill switch
> `CROSS_TASK_CLAIMS_ENABLED`, migration `0259`; topic file `docs/architecture/cross-task-claims.md`). Slice 2
> shipped 2026-12-22 (8 PRs, the last #1581; resume repair #1590) behind `CROSS_TASK_PARK_ENABLED` (default off) and was
> tested live on 2026-12-23; its build order and settled defaults are under Slices. Slice 3 (the "already changed by
> another task" block and the new-overlap flags) is built. Slice 4 is in progress with system facts and bilateral task history. Slice 5 has not started. Planned 2026-12-07 against
> `main` at `bac4fc700`.
>
> Owner decisions (2026-12-07, brainstormed in one session):
> - Response to an overlap is the **partial park** (DAG issues that collide wait, the rest run).
>   A plan that stays single-agent and still collides parks the whole task before `07`.
> - **The first task to claim has priority**; every later task waits. The holder never parks.
> - **"Proceed anyway"** is always available on a park.
> - **Hotspot files are exempt**: a built-in default list plus a per-repository list.
> - Release **on landing** by default. Early release from the holder's branch needs a
>   `release_hint` from the holder AND the holder's issue having passed review.
> - "First" means the first to **claim** (sprint planning), not the first created.
> - The holder is told which files a waiter already changed; a new overlap is flagged to both
>   owners and parks nobody.
> - Across users only **file paths and component names** are shared, never spec text or titles.
> - A holder waiting on a person past a threshold makes "Proceed anyway" prominent on its
>   waiters. The threshold is a global admin setting, **default 60 minutes**.
> - Inter-task communication: system-published facts and a structured `announce` first;
>   `request` and early release later. No free-form agent chat.
> - Workflow tasks only. Five slices, in the order below.

## Context

The idea comes from parallel Claude Code sessions that see what the others are doing, park the
part another session has already started refactoring, and wait for each other instead of
duplicating work.

Haive tasks never edit one tree at once: each runs in its own worktree on its own branch
(`01-worktree-setup`). Overlap costs later, in three ways:

1. **Merge conflicts when the second task lands** (`12-worktree-cleanup`, `00a-sync-base`). The
   merge resolver repairs them, at agent cost, and a merge is where subtle breakage hides.
2. **Semantic conflicts with no shared file.** A changes a contract, B builds on the old one;
   each passes alone and they fail together. File intersection cannot see this; the plan's
   component graph can.
3. **Duplicated or discarded work.** B refactors code A is rewriting anyway.

Nothing in Haive today looks at another task while it is running. `fileOverlapTaskIds`
(`_estimate.ts`) intersects `tasks.changed_paths`, but only for **completed** tasks, and only to
rank estimate anchors.

### What exists to build on

Resolve each by symbol; any line numbers are hints.

- **Plan components a spec named.** `04-phase-0b` emits `## Affected components` with
  `node:<uuid>` ids; `resolveAffectedComponents` (`_affected-components.ts`) parses the ids and
  walks the edge graph; `_plan-impact.ts` turns it into the implementer's prompt block. See
  [Plan canvas](../architecture/plan-canvas.md).
- **Files a DAG issue expects to touch / did touch.** `estimated_files` and `files_modified` on
  `task_dag_issues` (`dagIssueSchema`, `dagIssueResultSchema` in `shared/schemas/dag.ts`).
- **Files a finished task changed.** `tasks.changed_paths`, written by `10-gate-3-commit`, capped
  by `MAX_PERSISTED_CHANGED_PATHS`, queried with `?|` in `fileOverlapTaskIds`.
- **DAG execution.** `06b-sprint-planning` decides `single` / `dag`; `06c-dag-execute` supplies
  the coder prompt while `resolveDagPhase` (`step-engine/dag-executor.ts`) runs levels, barriers,
  merges and checkpoints, with the issue-advisor and replanner for escalation.
- **Parks.** `waiting_started_at` is the structural proof of a park; `deriveSlotWait`
  (`shared/step-engine/slot-wait.ts`) classifies waits by kind; `stalled-redrive.ts` re-drives a
  park whose poll chain was lost; `step-banners.ts` (`parkBanner`) owns the banner condition.
- **Merging the base into a task.** `git-merge.ts` and the rules in
  [Merge conflicts](../architecture/merge-conflicts.md).
- **Talking to a running agent.** Mid-run steering ([Steering](../architecture/steering.md)) and
  the per-task tool surface (`custom.apiUrl` in `sandbox/mcp-surface.ts`, authenticated by the
  task/MCP-token router).
- **How a task ends.** `12-worktree-cleanup` offers `merge_remove`, `create_pr`, `remove_only`
  and `keep`; `13-pr-wait` parks until an opened PR resolves.

## Design

### Claims

A claim is **derived**, never typed in by a person or an agent. For each active workflow task on
a repository it is the union of:

| Part | Source | When it is known |
|---|---|---|
| Expected files | `estimated_files` of its DAG issues, or the single-mode `estimated_files` (below) | at `06b` apply |
| Actual files | `git diff --name-only` of its worktree against its base | refreshed at each DAG level checkpoint, at the end of `07`, and at `10` |
| Components | plan nodes its spec named (the `node:` ids, depth 0 only) | at `04-phase-0b` |

Paths are repository-relative, POSIX, normalised once. The actual-files read runs on the worker
with the hardened host git ([Sandbox masking](../architecture/sandbox-masking.md)) and is cached
on a row, never recomputed per overlap check.

**Who holds.** A task's claim is created atomically at `06b` apply, under a per-repository
advisory lock (spell the uuid through `canonicalUuid`, per
[Integrations](../architecture/integrations.md)). The claim's creation time gives a total order.
An earlier claim always wins; the holder never parks, so waits form chains but never cycles.

**Release.** A claim ends when its task reaches a terminal status. What the waiter does then
depends on whether the holder's work **landed** on the base:

| Holder's ending | Landed? | Waiter on release |
|---|---|---|
| `12` `merge_remove` succeeded | yes | merge the base into its branch, then the revisit pass |
| `create_pr` and `13-pr-wait` saw the PR merged | yes | same |
| `create_pr` PR closed unmerged, `remove_only`, `keep`, failed, cancelled | no | continue on its current base; the banner says the holder's work did not land |

Release is driven by the holder's terminal transition (an event to every waiter) with the park's
own poll as the fallback; a lost poll chain is re-driven by the stalled sweep as every park is.

### Hotspot files

Exempt from file claims: a built-in default list, plus a per-repository list kept with the
repository's settings.

- **Default:** lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `composer.lock`,
  `Cargo.lock`, `go.sum`, `poetry.lock`, `Gemfile.lock`), changelogs, and generated files the
  repository already marks as generated.
- **Not default:** barrel `index` files. They merge easily, but they are also where exports
  collide; a repository can add them.

### The overlap rule

- **A shared file (after hotspots) parks.** It compares the waiter's expected files with the
  holder's expected and actual files.
- **A shared component only informs.** The component walk reaches far (one real task reached 363
  nodes); parking on it would park everything. It feeds the prompt block and `announce` instead.

### Partial park (DAG mode)

1. At `06b` detect, the planner is given the other tasks' claims: file paths and component names
   only, fenced as untrusted data ([Prompt containment](../architecture/prompt-containment.md)).
   It may plan around them; it is not told to.
2. At `06b` apply, each issue whose `estimated_files` hit a holder's claim gets an **external
   dependency** on that holder's claim. A level is free when none of its issues carries one.
3. `06c` runs the free levels as today. When the next level holds an external dependency, the
   step parks with a new slot-wait kind, `claim`, naming the holder (see Visibility). It writes
   `waiting_started_at`, so the banner, the "Waiting for slot" filter and the stalled sweep work
   unchanged.
4. On release (above), the waiter merges the base into its branch through `git-merge.ts`;
   conflicts go to the merge resolver as for any sync.
5. **Revisit pass.** One agent call reads the deferred issues and what the holder changed (paths;
   for a same-user holder also its commit message and summary) and returns, per issue, `keep`,
   `adjust` (a revised description and expected files) or `drop` (with a reason). This is the
   case where the holder already did part of the waiter's work. Reuse the replanner's
   contract (`replannerOutputSchema`) if it fits rather than adding a fourth agent role. Dropped
   issues surface as `dropped` on `06c` output, as replanner drops already do.
6. The remaining levels run.

Dependencies between a waiter's own issues are untouched: an issue that depends on a parked one
waits for it as it would today.

A coder whose `files_modified` reach a claimed file it did not predict does not park; both owners
are flagged and the merge resolver is the backstop.

### Single mode

`sprintPlanSchema` gains an optional top-level `estimated_files`, filled when the planner chooses
`single`. When those files hit a claim, the whole task parks before `07` with the same `claim`
kind, then follows the same release, sync and revisit (the revisit then sees one issue: the whole
spec). The planner seeing the claims first is what gives it the chance to choose `dag` instead.

### Proceed anyway

Every `claim` park offers **Proceed anyway**. It is a row (who, when, which park), it removes the
external dependency from the parked issues so they run at once, and it never revokes or shrinks
the holder's claim. It is an owner action on the waiter's task, behind the same auth and Origin
rules as every state-changing route.

### A holder waiting on a person

A holder waiting on a **person** for longer than `CROSS_TASK_HOLDER_IDLE_MINUTES` (global admin
setting, default 60) marks its waiters' parks: the banner says why they wait, and "Proceed
anyway" becomes the prominent action. The claim is never taken away.

- **Only human waits count:** gates, forms, and `13-pr-wait`. Measured from
  `waiting_started_at`, never from message copy. Mind `isAwaitingFormInput`
  (`web/src/lib/submit-state.ts`): a submitted form clears `waiting_started_at` before the worker
  moves the status.
- A holder whose agent is running, or that waits for a runtime or agent slot, is working; it does
  not count.
- `13-pr-wait` counts: release is on landing, so a PR sitting in review blocks waiters for as long
  as it sits there, which is the case the warning most helps.

### Holder side

The holder never parks, but it can wander into a waiter's work. A waiter that already finished
free issues has actual files. The holder's implementer and fix prompts get a block listing them
("already changed by another task"), built like `_plan-impact.ts`: best-effort, `''` when there is
nothing, never able to fail a step. When the holder's `files_modified` newly intersect a waiter's
actual files, both owners are flagged. Nobody parks.

### Visibility across users

Claims are per repository, and two users can run tasks on one repository.

- **Same user:** the other task is named and linked, with its title.
- **Other user:** only file paths and component names. No title, spec text, commit message or
  summary. Whether the owner's display name is shown is decided in slice 1.

This applies to the park banner, the task-page panel, the planner's input, the revisit pass and
every message below.

### Inter-task communication

No free-form agent chat, for three reasons: tasks can belong to different users, another agent's
words are untrusted input that could steer a run, and every exchange must be a row a person can
read and replay.

**System-published facts** (no agent writes these): a claim was made or grew, a new overlap
appeared, a holder landed or ended without landing, a waiter proceeded anyway. They are rows,
shown on both task pages.

**Structured agent messages,** through the per-task tool surface:

- **`announce`** (slice 4): "I am changing the contract of X." Fields: the paths and component
  ids it concerns, a kind (`contract_change`, `rename`, `removal`, `new_api`) and a bounded
  summary. The summary reaches only same-user tasks; across users only the structured fields do.
  Delivered by **steer** when it hits the receiver's claim and the receiver has a steerable live
  invocation; otherwise in the receiver's next prompt. Fenced as untrusted either way.
- **`request`** (slice 5): waiter to holder, e.g. "please keep X's signature". The holder's next
  prompt shows it as guidance, not as an instruction. Anything that would widen the holder's scope
  goes to the holder's owner to approve.
- **`release_hint`** (slice 5): the holder says the contested part is done. It only makes the
  system check sooner. Early release then requires that issue to have passed review, and the
  waiter merges the holder's reviewed commits from its branch, recording the commit it took. When
  the holder later lands, the waiter's sync on landing merges again, so later holder changes still
  arrive.

**Guardrails:** a per-task cap on messages, no message answers another (so two agents cannot
ping-pong), steering only for an `announce` that hits the receiver's claim.

## Data model (sketch)

Settle shapes at implementation. Allocate migration numbers then, columns last
([Database migrations](../architecture/migrations.md)).

- `task_claims`: one row per task holding a claim. Repository, task, `claimed_at` (the total
  order), released timestamp and landing outcome, cached expected and actual files, component ids.
- An external-dependency marker on `task_dag_issues` (the holder's claim it waits on), cleared by
  release or Proceed anyway.
- `task_claim_events`: the system facts, Proceed anyway, and the agent messages of slices 4 and 5,
  with a delivery status.
- Hotspot list: built-in constant in `@haive/shared`, plus a per-repository list with the
  repository's settings.
- `CONFIG_KEYS`: `CROSS_TASK_CLAIMS_ENABLED` (kill switch), `CROSS_TASK_PARK_ENABLED` (slice 2
  on top of slice 1's read-only view), `CROSS_TASK_HOLDER_IDLE_MINUTES` (default 60).

## Slices

1. **Claims, overlap check and hotspots, read-only.** Build the claims and the hotspot list, run
   the overlap check, and add a task-page panel listing in-flight work on the same repository and
   any overlaps. Nothing parks. Record every overlap that would have parked, as an event, so the
   install shows how often it would fire before anything waits. Acceptance: two tasks on one
   repository with intersecting expected files each show the other; a hotspot-only intersection
   shows nothing; another user's task shows paths and component names only.
   **As built** (#1432): one claim per workflow task, written at `06b` apply in the plan's own transaction (a failed claim
   never loses the plan); expected files come from the DAG issues or an optional single-mode `estimated_files`;
   overlaps are recorded as `task.claim_overlap_observed`, hidden from the Activity feed; the kill switch ships on
   (owner, 2026-12-13). Open follow-ups: T814 on the board.
2. **Partial park.** Planner input, external dependencies, the `claim` park kind, release on
   landing per the table above, the base merge, the revisit pass, the single-mode whole-task park,
   Proceed anyway, and the human-wait threshold. Acceptance: a waiter runs its free levels, parks,
   resumes when the holder merges, and drops an issue the holder already did; Proceed anyway
   releases at once; a holder ending with `keep` releases its waiters onto their current base; a
   worker restart mid-park re-drives the park.
   **Build order** (read-only design map on `d9c932064`, 2026-12-20). Every PR keeps
   `CROSS_TASK_PARK_ENABLED` off; the owner's enable control appears only in the last one.
   1. Claim inputs safe for enforcement, no migration: bounded claim write, malformed component
      arrays skipped, the canonical base resolver (`loadTaskBaseBranch`), and an overlap pass that
      compares only the changed claim with its peers (T814 items 2, 8, 9, 10).
   2. Durable protocol and configuration, one additive migration: dependency rows keyed by
      planning generation, unit (issue or the single-mode whole spec) and holder tenure; a release
      ledger keyed by holder and tenure; park rows carrying resume state and the Proceed actor; a
      step column naming the claim wait; a nullable batch cursor on the DAG plan; config defaults
      (park off, idle 60). No caller yet.
   3. Releases recorded and wakeups recoverable: one release reconciler after every terminal end,
      the landing evidence, and a boot and stalled-sweep pass, so a release that lands while the
      worker is down still wakes its waiters.
   4. Planner context and external dependencies at `06b` (fenced, file paths and component names
      only across users), derived under the repository claim lock; board T814 items 1 and 4 (claim
      repair after the plan-only fallback, single-mode estimates). Built 2026-12-20.
   5. Release sync and revisit as a replayable continuation: pinned base, `git-merge.ts`, the merge
      resolver, one revisit decision per deferred unit through the replanner contract. Built
      2026-12-20.
   6. The `claim` park, Proceed anyway (owner of the waiter, exact park id, never shrinks the
      holder's claim) and the human-wait threshold, with every UI projection.
      Split 2026-12-20: 6a (park, one poll chain, holds, switch-off drain, `claim` wait kind,
      Stop/Cancel/Retry, boot recovery) built; 6b (Proceed anyway, human-wait threshold, park projection
      and UI) built. **As built:** a holder parked on its own claim never counts as waiting on a person (its
      stamp is the park's, not a form's); the threshold's admin setting ships with PR 8.
   7. Partial DAG execution: a persisted runnable-batch cursor; free work runs, the step parks only
      when nothing eligible remains; claim waits never count as issue failures or spend fix-loop
      budget. Built 2026-12-22. **As built:** partial mode needs a `verified` claim admission; any other
      plan runs level by level with a warning.
   8. Single-mode whole-task park before `07`, the admin switch and idle threshold, acceptance. Built
      2026-12-22. **As built:** adjusted paths are admitted again when a revisit applies them; a task whose
      holders supplied all its work skips the review steps, which refuse an empty change set.

   **Settled defaults** (recommendations accepted under the owner's overnight rule, 2026-12-20):
   - Free siblings and later independent issues run in persisted batches; internal dependencies
     stay, and checkpoints cover only complete logical levels.
   - Release happens at terminal completion; landing is recorded when it is seen. Failed and
     cancelled endings take the no-sync path.
   - A released tenure stays released: a failed task that revives takes a new, later tenure and
     never regains its old priority. Ordinary replanning keeps its tenure.
   - A waiter syncs automatically only onto a base the holder's landing is proven to reach;
     otherwise it stays parked, visibly, with Proceed anyway.
   - Incomplete coverage (caps, a missing single-mode estimate, quick bugfixes) is shown as
     unverified admission, never as complete protection; when admission cannot complete, an
     explicit owner bypass is needed. Nothing parks on components alone.
   - Generated-file hotspots come from explicit git attributes plus exact-path overrides, never
     from filename heuristics.
   - A drop because the holder already supplied the work is kept in `06c.dropped` with the release
     and base evidence; its dependents are satisfied only after the holder's change is merged in.
   - Dead non-terminal tasks keep their claim (death is recoverable); their waiters see the hold
     and can Proceed anyway. `quick_bugfix` stays exempt and says so (T814 item 3).
3. **Holder awareness.** The "already changed by another task" block and the new-overlap flags.
4. **Facts and `announce`.** Event rows on both task pages; the `announce` tool, its delivery by
   steer or prompt, caps and fencing.
5. **`request` and early release.** The `request` tool and owner approval for scope; the
   `release_hint` path with its review requirement and recorded commit.

## Rejected

- **Free-form agent chat between tasks.** Cross-user leakage, agent-to-agent steering, and no
  replayable record.
- **An agent deciding whether two tasks overlap.** File and component intersection is
  deterministic; an agent adds cost and nondeterminism where neither is needed.
- **Checking at task start.** Only the prompt is known there, too weak to park on, and discovery
  and spec writing never collide. A cheap early warning from task embeddings can be added later.
- **Parking on component overlap.** It reaches too far; components inform instead.
- **Whole-task park as the main response.** Kept only for a plan that stays single-agent.
- **Priority by creation time.** An old idle task would block a busy one; the claim at `06b`
  orders tasks instead.
