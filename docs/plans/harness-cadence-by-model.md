# When Haive's checks run: harness cadence by model

> Implementation review: 2026-11-12 against `3426c8c34`; corrections are folded into the relevant sections.
> **P0 measured; P1 measured form shipped** (2026-12-16): per-repository, default off, non-DDEV,
> DAG coders excluded. The request path (D3, D5, DDEV and Haive-run classification) remains planned;
> P2 is parked. Created 2026-10-13. One source is reviewed: Naresh Jain, "Are Harnesses Worth the
> Cost?", martinfowler.com, 13 October 2026. The owner approved shipping the measured form first.
> The test-edit half of the article is already planned as `aide2-harness-lessons`
> P6 and is not repeated here. Keep this file current by editing the section a change belongs to.

## Context

The user asked what Haive could take from the article. Every Haive claim below was read on `main`
`cc786ca0f` on 2026-10-13; none was measured on the dev install yet.

## The source

A greenfield Java BFF (HTTP API, a downstream Order API, Kafka, deferred creation with a 202 and a
monitor link, exact 429/503/502/400 error contracts) was built 10 times per arm in isolated
containers and judged by 178 acceptance tests the implementer could not see. The harness was
guides before the agent acts (OpenAPI/AsyncAPI specs, request/response examples, an API skill) and
sensors after it acts (contract conformance, API tests on HTTP values and side effects, coverage),
run continuously during implementation. Both models ran at low reasoning effort.

| Model | Arm | Accepted | Tokens | Time | Est. cost |
|---|---|---|---|---|---|
| GPT-6 Sol (frontier) | harness | 10/10 | 11.3M | 19m 53s | ~$2.68 |
| GPT-6 Sol (frontier) | none | 10/10 | 1.08M | 6m 51s | ~$0.41 |
| GPT-6 Luna (cheap) | harness | 10/10 | 22.9M | 35m | ~$0.27 |
| GPT-6 Luna (cheap) | none | 3/10 | 5.86M | 15m 56s | ~$0.09 |

- Unharnessed Luna passed 94.8% of checks on average; every failed app passed at least 144/178. The
  misses sat at seams: the timeout boundary of deferred creation, missing monitor links, an extra
  Kafka header and a `null` field, a 415 where 400 was specified, and an env-var name mismatch
  (`ORDER_API_API_KEY` read, `ORDER_API_KEY` supplied).
- The author's name for the mechanism is "executable attention": a requirement stated in the brief
  loses influence during implementation, and a red sensor brings it back.
- Recommendation: continuous checks for cost-optimised models with inconsistent results; for a
  frontier model keep the independent acceptance check but run it once as a final gate. "What
  changes with model capability is not whether independent sensors are needed, but when they run."
- The agent must not weaken an expectation to turn a check green.
- Caveats the author states: 10 runs per arm, one service, one language, low effort, an unusually
  detailed brief; costs are API-equivalent estimates and exclude writing and maintaining the
  harness; guides and sensors were added together, so their shares are unknown.

## Findings in Haive

These findings describe the baseline before P1 shipped.

- **F1. Haive's sensors run only as a final gate, for every model.** 07 (`07-phase-2-implement.ts`)
  is given no verify or test command: its prompt names a command only for the browser re-check on a
  fix round (`browserVerify`). The checks run afterwards as separate steps (07b review, 07c DDEV
  reconcile, 08b tests, 08 verify, 08c review) and reach 07 only through `loop_back`, one round
  later, in a fresh CLI process (`docs/architecture/fix-loop.md`). That is the article's frontier
  arrangement, applied to every model. What 07 does get is generic: the default agent rules
  prepended to every prompt dispatch (`docs/architecture/agent-rules.md`) include "Own the
  verification" (`DEFAULT_AGENT_RULES`, `shared/src/constants/default-agent-rules.ts`), which asks
  the agent to run the tests and a type check this environment can run. So the gap is not "no
  verification asked" but "no exact commands, and nothing Haive classifies or records": the agent
  guesses the commands, and for a DDEV repository it cannot run them at all, since the sandbox has
  no `ddev exec` (`docs/architecture/ddev-runtime.md`).
- **F2. Some of the commands to hand over exist before 07, some do not.** A repository's declared
  commands are read by `loadDeclaredVerifyCommands` (`_task-meta.ts`) and shown by `06-run-config`;
  08 resolves detected ones (`08-phase-5-verify.ts`). Both exist before 07 runs. 08b's file-scoped
  selective test command does NOT: `buildSelectiveCommand` takes the files 08b's own tester reported
  creating or updating, so it exists only after 08b has run, and reaches a later fix round as
  `testRun.command` in the diagnosis. None reaches 07's initial pass.
- **F3. Haive has no notion of a model tier.** No symbol classifies a model as frontier or cheap.
  Deriving one from a model id would key logic on a value that changes with every release, so a
  tier has to be an explicit setting, not a lookup.
- **F4. Spend per step is already recorded** (`docs/architecture/model-pricing.md`,
  `docs/architecture/statistics.md`), and `fix_loop.requested` events count rounds. The article's
  comparison (acceptance, tokens, time, cost per arm) can be read from existing rows.
- **F5. Checks no agent can repair already stay out of the loop**: `classifyTestEnvFailure`, the
  enumerate guard, and the NOT RUN verify slots. The article does not address this; Haive is ahead
  here, and P1 must keep it: a check that is NOT RUN at 08 must reach 07 as NOT RUN, never as a
  defect to fix.
- **F6. Expectation weakening is `aide2-harness-lessons` P6.** 08b's `DECIDE_PER_FAILURE` lets the
  tester decide the test is wrong. P6's cheap half (a prompt line plus a host-side record of test
  edits per fix pass, shown at gate 2) is the plan for that; this article is a second source for it,
  nothing more.

## Phases

### P0. Measure the gap before building anything

Pick one finished workflow task with a detailed spec on a NON-DDEV repository with declared verify
and test commands and its test framework at the repository root, so every command can run inside
the sandbox from 07's working directory and P0 needs no bridge (P1 covers DDEV and frameworks below
the root). The repository is one the user owns and trusts: in both arms its code runs inside 07's
credentialed CLI container, as it already does whenever an agent runs the project's tests, so P0
adds no exposure, but it is not the credential-free boundary P1 needs for any repository. Re-run
it from the same base on the dev install, 07 on a cheaper model, in two arms:

- **A:** as today, which includes the default rules' generic "Own the verification" instruction
  (F1). A therefore measures generic verification, not none; the comparison is generic against
  exact commands. The rule is not disabled in A, since that is not a state any user runs.
- **B:** 07's prompt extended by hand (a local patch, never committed) with the commands 08 would
  resolve for this repository (declared, else detected) and the full test command, and the
  instruction to run them before finishing. 08b's selective command is not available on an initial
  pass (F2); on a fix round B also names the last `testRun.command`, which is a display string that
  runs correctly from the root only because the fixture's framework sits there.

At least three runs per arm, each on its own copy of the repository state (the AIDE² P1 rule). Read
per arm: `fix_loop.requested` rounds, which step sent each one back, gate-2 outcome, and tokens,
time and spend for 07 alone and for the whole task. Repeat once with a frontier model on 07 to see
whether B only adds cost there, as the article found.

Decision rule, written before the run: acceptance first, cost second. B qualifies only if its
gate-2 outcomes are at least as good as A's (no more rejected or unfinished runs, and no
unrecovered failure that ends a run early, which would cut rounds and spend for the wrong reason).
Only then is cost compared, as whole-task spend per ACCEPTED outcome (total spend over the arm's
runs divided by its accepted runs), not spend per attempt. When acceptance is equal the two agree;
when B accepts more, per-attempt spend would reject the article's own result for the cheap model
(~$0.09 to ~$0.27 per attempt, but ~$0.29 to ~$0.27 per accepted run, at 3/10 against 10/10). B
is worth building if its spend per accepted outcome falls or stays flat. That ratio needs an
accepted run in each arm: an arm with none gets more runs, up to the article's 10. If A still
accepts none and B accepts at least three, acceptance decides and B's spend is reported, not
compared; if both accept none, or B accepts fewer than three, P0 is inconclusive and the fixture is
too hard for this comparison. A cheaper 07 alone does not count, since
the article's harness costs 3-4× more inside the implementation step. Local only: the patch and any
CLI preference change are snapshotted and reverted after. Rollback: revert the local patch.

P0 runs in isolated scratch task state and queues, with a pinned fixture and provider/model/effort
configuration. Alternate/randomize arm order, keep rules, RAG and caches comparable, and report
all attempts (infrastructure holds and unknown outcomes included). A successful gate approval is
not alone ground truth: run the same independent acceptance checks on both arms. Three runs per
arm are a pilot; equal rates there do not establish statistical non-inferiority. Record uncertainty
and keep P1 conditional on a repeatable benefit. Restore only the local settings this experiment
changed, using compare-and-swap so a concurrent user edit is not overwritten.

#### P0 results (2026-12-16)

Owner-approved run, 2026-12-15 to 2026-12-16. Ledger and raw measures, untracked:
`.claude/tmp/codex-run/HC-P0/` (`ledger.md`, `protocol.md`, `session/measures/<run>.txt`).

**Setup.**

- **Fixture:** a synthetic TypeScript library, a weighted cache, pinned at commit `93c20f0`, onboarded once. One fixed task, "Add coalesced asynchronous loading to the weighted cache", with a fixed spec. Full workflow.
- **Acceptance:** a hidden suite of 35 tests run on the gate-2 candidate and on the final tree, never shown to any agent or used to answer a form. Every gate answer came from the spec alone.
- **Cheap pair:** Codex `gpt-5.6-sol` at medium effort on every step.
- **Frontier pair:** the same, except implementation (07, initial and fix passes) ran on `gpt-6-astra` at low effort, pinned per task.
- **Arm A:** today's flow.
- **Arm B:** a local patch. 07's prompt carried the exact test, typecheck and lint commands 08 runs (resolved by 08's own resolver), with an instruction to run them before finishing. A fix pass also carried the last test command. The patch was enabled per task through an allowlist holding only the running arm-B task.
- **Order:** A1, B1, A2, B2, A3, B3, then FA, FB.
- **Spend:** notional USD, priced at list prices, since the accounts are subscriptions. No run had unpriced calls or missing usage.

| Run | Accepted | Fix requests | Calls | Tokens | Whole-task spend | 07 calls / spend | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | 35/35 | 6 | 177 | 56.2M | $82.12 | 6 / $4.11 | 232 min (includes operator waits) |
| B1 | 35/35 | 0 | 37 | 8.1M | $12.58 | 1 / $1.24 | 42 min |
| A2 | 35/35 | 2 | 57 | 19.8M | $25.74 | 3 / $3.10 | 72 min |
| B2 | 35/35 | 0 | 37 | 9.9M | $14.32 | 1 / $1.65 | 43 min |
| A3 | 35/35 | 2 | 55 | 17.6M | $24.84 | 3 / $2.94 | 73 min |
| B3 | 35/35 | 0 | 37 | 9.7M | $14.04 | 1 / $1.08 | 42 min |
| FA | 35/35 | 6 | 106 | 30.9M | $47.07 | 6 / $3.33 | 110 min |
| FB | 35/35 | 2 | 53 | 13.5M | $20.83 | 3 / $1.42 | 65 min |

**Decision rule, applied.**

- **Cheap pair:** acceptance was equal (3/3 each). No run was rejected, unfinished or ended early by an unrecovered failure.
  - Spend per accepted outcome: A $132.70 / 3 = **$44.23**; B $40.94 / 3 = **$13.65** (0.31x).
  - This is not the preregistered ceiling, since A needed 6, 2 and 2 fix rounds.
  - **B qualifies.**
- **Frontier pair:** acceptance was equal (1/1). A $47.07, B $20.83 (0.44x); 6 against 2 fix requests. Not the ceiling. One pair is indicative only.
- **07 alone:** B's 07 never cost more than A's in the same pair. B needed one 07 call where A needed three to six, because A's fix rounds re-enter 07. The extra check instructions did not visibly inflate B's single call: 0.8M to 1.6M tokens, against 2.8M to 3.1M across A's three or more calls. The article's 3-4x implementation overhead did not appear on this fixture.

**Limits of the evidence.**

- **Sample size:** three runs per arm is a pilot, and one frontier pair is a single observation. Equal acceptance is not statistical non-inferiority.
- **One fixture:** a small TypeScript library, with no DDEV, PHP or database work.
- **Shared stack:** the runs used the shared dev stack with a per-task allowlist, not the isolated scratch task state and queues this plan asked for.
  - No other task ran during any run, and the owner's tasks were untouched.
  - Stores grew from run to run. Measured from A3 on: stored review findings 113 to 161, RAG query log 577 to 1,034, project RAG corpus up one entry per run (that run's brief). Later runs could therefore retrieve more prior material.
  - Alternating the arms spreads this, but does not remove it. Knowledge base, learning and global stores were unchanged.
- **Extra spec rounds:** the gate-1 scope questions are model-generated per run. A1, A3 and FB were offered only "reject" with a question about thenable values, answered from the spec with the same text each time, so each had one extra spec round. These are spec rounds, not repair rounds.
- **Served model:** Codex reports only the requested model, never the served one.
- **A1's wall time** includes operator waits, so time is a secondary measure.

**Rollback done.** The local patch was reverted at idle on 2026-12-16 12:10 UTC, after a hash check. The per-task pins were removed by compare-and-swap, and the allowlist was deleted.

**What it means for P1 and D1.** By the rule written before the run, P1 is worth building for the cheap model. The frontier pair pointed the same way. That favours D1's broader option, but one pair cannot decide a default. P1 stays unapproved until the owner decides.

### P1. Shipped: measured checks inside implementation, per-repository and default off

Owner decision, 2026-12-16: ship HC-P0 arm B's measured form first. The Tooling page exposes
"Run checks during implementation", backed by `repositories.checks_in_implementation`, default
false for existing and new repositories. There is no model-tier lookup or automatic opt-in.

When enabled, 07's initial and fix prompts carry the exact test, typecheck and lint commands
resolved by 08's own `resolveSlots` plus `applyDeclaredCommands`, respecting the task's verify
switches. A fix pass also carries the last completed earlier `08b-test-management` test command.
Disabled or unavailable slots are listed as `NOT RUN (off or unavailable)`; command data is
wrapped by `fencedAgentBlock`. The measured instruction text is retained, with a production
heading and a supplemental `phpLint` row when 08 resolves both JS and PHP lint.

This ships only for non-DDEV 07 invocations in the integration worktree. DDEV is excluded because
08 runs its slots host-side through `ddevExec`, unavailable in the CLI sandbox. DAG per-issue
coders keep their existing prompts and final gate (D4). DAG-mode 07 FIX passes remain eligible:
they run in the integration worktree that 08 checks. Only per-issue DAG coders are excluded.
Setting off and DDEV leave 07's prompt byte-identical to the baseline.
07's step output records `implChecks: { included, slots }`, counting runnable verify slots,
including supplemental PHP lint, and excluding the last selective test command.

The agent runs these commands in its existing CLI sandbox, as in P0. Results are agent-reported;
this form adds no Haive-run classification or credential-free check container. Runtime failures
cannot be classified before a command runs. 08, 08b and the independent review gates still run.
The root-relative display string for the last selective test retains P0's limitation for a
framework below the root; the request path below needs a structured command and cwd to remove it.
Rollback: switch the setting off. The additive column and stored attribution can remain.

#### Planned: request path, D3/D5, DDEV and Haive-run classification

The planned request path would let 07 (initial and fix passes) ask Haive to run a check by
slot (lint, typecheck, tests, and on a fix round the last selective test run; a lint request runs
every lint 08 would, including the separate `phpLint` 08 resolves beside a package.json lint
script, each with its own verdict, per `docs/architecture/fix-loop.md`) and get its classified
result back. 07 works in `01-worktree-setup`'s integration worktree, the tree 08 checks, so both
read the same files. A DAG coder does not: it edits its own per-issue worktree until the level
merges (`docs/architecture/review-scope.md`), and a check run on 08's path would not see its edits.
DAG coders stay excluded under D4; any later extension would need an issue-bound runtime.
In this planned path the agent requests a slot instead of receiving a raw command, for two reasons:

- **DDEV.** 08's DDEV slots run host-side through `ddevExec`; the sandbox has no `ddev exec`
  (F1), so a handed-over command cannot run there.
- **NOT RUN is decided after the run, not before.** `classifyTestEnvFailure(framework, output)`
  reads the run's own output, and runner loss is read from `ddevRunnerLife` before and after a
  non-zero exit (`execSlot`, `08-phase-5-verify.ts`). A prompt built before the run cannot know
  either, and both can change while the agent works.

So each check is resolved and classified by the code its owning step uses, never a second resolver
or classifier (where it executes is D5): lint, typecheck and the full test
command as 08's `execSlot` resolves and classifies them, and the
selective test run as 08b's `runTestCommand` builds it, from a structured `TestCommand` (kind,
args, and a `cwd` for a framework below the root). 08b persists only the flattened display string
(`testRun.command`) today, which cannot rebuild that `cwd`, so the request path needs 08b to persist the
structured command it ran. Two inputs those runners take from earlier steps do not exist yet on
07's initial pass, and the request path supplies them itself:

- **Where a non-DDEV check executes, and under what capacity.** This is open (D5). A DDEV check
  runs in the task's runner through `ddevExec`, which the runtime budget already counts and which
  holds no CLI credentials. A non-DDEV check has no such home, and every obvious transport breaks
  one of four constraints any answer must meet:
  1. **No self-deadlock.** A step command reserves an agent-pool slot (`runStepCommandInSandbox`,
     `docs/architecture/runtime-capacity.md`) while the requesting 07 invocation holds its own
     until it finishes. A second reservation waits on its own caller's capacity: at
     `MAX_PARALLEL_AGENTS=1`, or with every slot held by 07 runs, it times out as NOT RUN.
  2. **No uncounted workload.** Sharing the caller's lease still starts a second sandbox
     container, two agent-sized workloads under one lease, which breaks the pool's RAM cap.
  3. **No credentials.** Project commands run with no auth volume and no provider env, since the
     project's own code runs there (`docs/architecture/sandbox.md`, "A step's project commands run
     in the sandbox"). 07's own container has both, and clearing the exec's env leaves the mounted
     credentials readable, so executing inside 07's container is out.
  4. **Killable.** A timed-out or cancelled check must stop without stopping 07, and must not keep
     writing the worktree or holding capacity after its result is returned. The current runner
     gets that by force-removing its disposable container; a killed `docker exec` client leaves
     its process running (`runtime-capacity.md`, "A runner is settled only when nothing runs in
     it").
  The candidate that meets all four: a disposable, credential-free check container as today,
  whose capacity is reserved when 07 is admitted with the setting on (the invocation is admitted
  at the weight of both), so the check never queues behind its caller. Where the combined weight
  cannot be admitted (always at `MAX_PARALLEL_AGENTS=1`, where 07 takes the only slot), 07 is
  admitted alone as today and every check request returns NOT RUN at once, naming the capacity
  reason; the final gate still runs those checks. Nothing waits, and the cap is never exceeded.
  Whether admission can carry the combined weight is what D5 must settle before the request path is built.
- **The test framework.** 08 reads it from 08b's persisted detect (`08-phase-5-verify.ts`), which
  does not exist before 08b runs. Without it a Playwright slot gets no browser provisioning and
  `classifyTestEnvFailure` runs with `null`, so a missing browser would come back failed rather
  than NOT RUN. The request path runs 08b's `scanTestInfra` itself.

A check returns one of: passed, failed with its output, or NOT RUN with the reason. A NOT RUN
result tells the agent the check is unavailable and not its to fix, which keeps the fix-loop rule
that no agent effort goes to a failure no agent can repair. How the agent asks (an MCP tool on the
task's existing surface, or a file-based request the step polls) is D3. Rules the result keeps:

- Lint keeps 08's scoping, which is partial. Only a direct phpcs run is filtered to the lines the
  change wrote (`_lint-scope.ts`); a package.json or composer lint script and a declared lint
  command are unscoped, and their exit decides alone (`docs/architecture/fix-loop.md`). A scoped
  result names the change's own violations. An unscoped failure is returned marked unscoped, with
  its output, and the prompt tells the agent to fix only violations at lines it changed and to
  leave the rest, as 08's own diagnosis does for pre-existing phpcs violations.
- The task's own verify selections win. A slot is available only where the repository setting is on
  AND `06-run-config`'s per-task checkbox for it (`verifyRunTest`, `verifyRunLint`,
  `verifyRunTypecheck`) is checked; an unchecked slot answers NOT RUN, "turned off for this task",
  and never runs.
- Check output is repository-controlled text and is contained like any other: bounded, and wrapped
  by `fencedAgentBlock` before it reaches the agent, with Haive's verdict (passed, failed, NOT RUN,
  unscoped) and its instructions outside the fence, as the fix loop keeps `guidance` outside the
  diagnosis fence (`docs/architecture/prompt-containment.md`). Every D3 transport must do this.
- The prompt says not to weaken a check to make it pass; P6 records whether that held.
- 08, 08b and the reviewers still run as today: the final gate stays independent of what the
  implementer ran and reported.

Why a setting and not a tier lookup: F3. D1 is settled: off for everyone. Model-based defaults
need separate per-step evidence; P0 measured cadence, not per-seat tolerance.

Planned request-path verification: prompt tests for both setting values; a selective test request for a framework below
the root runs from that framework's directory, as 08b ran it; a check request on a fixture repository runs
exactly the command 08 runs for that slot; a missing program and a test-environment failure each
come back NOT RUN, not failed; a check requested at `MAX_PARALLEL_AGENTS=1` returns NOT RUN at
once with the capacity reason, never waiting on its own caller's slot; a check sees no CLI
credentials and leaves no process behind after a
timeout or a Stop; a DDEV repository's check runs host-side and returns; one live task
with the setting on, where 07's transcript shows the requests and their results, and 08 still runs
its own checks. Rollback: the
setting is additive; off restores today's prompt.

**Request admission.** The check transport accepts a fixed slot id, never an agent-supplied shell
command, cwd, container id or repository path. Bind it to the live invocation, task epoch and
worktree; re-check cancellation, ownership, task choices and the repository switch at execution.
Deduplicate retries by request id, serialize checks on one worktree and cap calls/output/time per
invocation so a model cannot start an unlimited deterministic loop. A returned verdict names the
tree revision or dirty-tree fingerprint it checked; later edits invalidate it. For a second check
container, reserve and account RAM as well as slots through the existing governor; a configured
slot count alone does not prove capacity. Drop the extra reservation when the invocation ends,
including cancellation and worker recovery. These are gates on either D3/D5 transport, not a
reason to execute project commands in the host worker.

**Live pair on a real task (2026-12-24).** One real task (Bun in 08's package-manager detector,
a T883 leftover) ran twice on a private onboarded copy of Haive: Sonnet 5.6 at medium on
claude-code, quick-bugfix path, the same answer at every form and the same declared test and
typecheck commands (lint off). Only `checks_in_implementation` differed. Both runs kept their
branch and merged nothing, and the setting was restored afterwards.

| | Off (A) | On (B) |
|---|---|---|
| 07 cost, tokens, turns | $0.360, 580k, 8 | $0.401, 812k, 11 |
| 07 shell calls | 7 | 12 |
| Cost from 07 to gate 3 (07, 07b, gate 3) | $0.815 | $0.912 |
| 07 start to gate 3 | 374 s | 400 s |
| 08 first pass | passed | passed |
| Fix rounds | 0 | 0 |
| Diff | 2 files, +84/-4 | 3 files, +97/-3 (one more test file) |

A's transcript shows only its own targeted vitest runs; B's shows the declared build, test and
typecheck commands, so the setting did change what 07 ran. Whole-task cost (A $1.33, B $1.10) is
not comparable: A's first three calls wrote the prompt cache cold and B's read it warm.

Reading: on a task the implementer gets right without checks, the setting costs about 12% more
from 07 on and saves nothing, because 08 had no failure to prevent. One easy pair cannot show the
benefit P0 measured; that needs a task whose first 08 pass fails with the setting off. The default
stays off until such a pair has run.

**Search for a harder pair (2026-12-24 night, owner decision 86).** Same settings as the first pair,
on three real leftovers chosen for wider changes (3 to 9 files, shared readers, existing tests):
T369 items 16-17, T816 item 11 and T821 item 10. Each ran first with the setting off, and B was to
run only on a task whose first 08 pass failed. None did, so no pair ran.

| | A1 | A2 | A3 |
|---|---|---|---|
| 07 cost, turns, shell calls | $0.790, 22, 20 | $0.888, 24, 21 | $0.643, 14, 13 |
| Cost from 07 to gate 3 | $1.603 | $1.566 | $1.225 |
| 08 first pass, fix rounds | passed, 0 | passed, 0 | passed, 0 |
| Diff | 9 files, +157/-17 | 4 files, +122/-11 | 8 files, +62/-29 |

With the setting off, 07 still ran checks of its own in every run: targeted vitest and
`tsc --noEmit` in all three, the full worker suite in A1 and A2, and `turbo run typecheck` in A3.
On this repository Sonnet 5.6 at medium already checks its own work before 08, so the failure the
setting would prevent did not occur in four runs out of four (the first pair's A included). That is a
small sample on one repository and one model; P0's gain was measured on a cheaper model. Two
implementers reported that the full worker suite inside the agent sandbox fails tests for reasons
unrelated to the change (for example `spawn unzip ENOENT`), which an implementer must tell apart
from its own failures; not checked further. The default stays off, as decided; a pair on a cheaper
model or another repository is what could still show a benefit.

### P2. Config-name mismatch check (parked)

The article's one failure that a cheap deterministic check catches before any test is env-var
names: compare the names a change reads against what the runtime supplies (`.ddev/`, `.env*`,
compose). Parked until a Haive run shows a failure of this shape; none has been recorded. A check
for it must not rely on the framework's error wording.

## Open decisions

- **D2.** Whether P1's check requests are also open to 08b's tester passes, or stay with the
  implementer only.
- **D3.** How the agent asks Haive to run a check in P1: an MCP tool on the task's existing MCP
  surface (`mcp-surface.ts`), or a request file the step watches. Either way the run goes through
  the owning step's runner, and every CLI 07 can run on must be able to make the request.
- **D5.** Where a non-DDEV requested check executes. It must meet P1's four constraints (no
  self-deadlock, no uncounted workload, no credentials, killable). The candidate is a disposable
  credential-free container whose capacity 07 reserves at admission, with an immediate NOT RUN
  wherever that combined weight cannot be admitted (one-slot installs included); the alternative
  is a separate
  check lane in admission. Rejected, each for one constraint: a second lease (1), sharing 07's
  lease (2), executing inside 07's container (3 and 4).

## Decided

- **Owner, 2026-12-16 — D1:** default off for everyone.
- **Owner, 2026-12-16 — D4:** DAG coders are left to the final gate for now.
- **Owner, 2026-12-16:** ship the measured form first; D3, D5, DDEV support and Haive-run
  classification remain planned.
- **Owner, 2026-12-24:** switch the setting on for the next real task that fits, compare cost and
  result with it off, then decide the default. First pair recorded under P1.

## Relation to other plans

- `aide2-harness-lessons` P6 owns test-expectation weakening (F6) and P7 owns trying cheaper models
  on narrow seats; P0 here can share P7's local snapshot-and-restore procedure.
- `docs/architecture/fix-loop.md` is the rulebook P1 must keep: diagnoses only for project-owned
  high/critical defects, never a round spent on a failure no agent can repair.
