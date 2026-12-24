# AIDE² harness lessons for Haive

> **In progress — the first wave is approved (2026-10-02, see Decided); each phase states its own
> status in its section** (updated 2026-10-03). One source
> is reviewed: Weco AI's AIDE² paper and its blog post. The Haive findings were measured read-only on
> the dev install on 2026-09-29, and every code reference was re-read on `origin/main` `610b7cbd` on
> 2026-09-30. Keep this file current by editing the section a change belongs to: a re-measured number
> replaces the old one in Findings, a decision moves from Open decisions to Decided, and a shipped
> phase gets its status here and in `README.md`. P0 is small and lands first, so the field checks of
> every later phase can compare runs by build. P1 and P2 are the recommended first changes.

## Context

The user asked what Haive could take from the paper: its memory (context) mechanisms first, then
anything else. Every claim below was checked against Haive's code and the dev install's stored runs,
and a technique counts only where Haive lacks it or does it worse.

Evidence base. `cli_invocations` on the dev install holds 3,509 runs from 2026-09-01 to 2026-09-14,
and nothing newer, so the measurements describe the code of that window. Workflow runs are few there:
three tasks reached the reviewers and three reached `08b-test-management`, so findings resting on
those are marked thin. Resolve every reference by symbol; line numbers drift.

One difference bounds everything. AIDE optimizes one numeric score over hundreds of candidate
solutions under a dollar budget. Haive produces one change per task, judged by tests, reviewers and a
person. The paper's search machinery (bandits over strategies, tree search, choosing the best
candidate) has nothing to act on in Haive. What transfers is structural: bounded role-specific
context, a check the optimizer cannot see, a change of approach when progress stalls, cheap models on
narrow calls, and the evaluation discipline itself.

## Source reviewed

### S1. Weco AI, AIDE² (arXiv 2609.26457v1, 2026-09-22, and its 2026-07-14 blog post)

Srikanth, Zhao, Xu, Wu and Jiang, "Recursive self-improvement of AI research agents"
(<https://arxiv.org/abs/2609.26457>), and the blog post "AIDE²: First Evidence of Recursive
Self-Improvement" (<https://www.weco.ai/blog/first-evidence-of-recursive-self-improvement>).

Two loops. The inner agent (AIDE, a tree-search code optimizer, run on gemini 3 flash) optimizes code
against a PUBLIC score. The outer agent (Weco's hand-tuned production agent AIDE_human, on claude opus
4.7) rewrites the inner agent's code, and keeps a rewrite only if its PRIVATE grade beats the
incumbent's. The grade is held-out scores across heterogeneous task families (ML engineering,
heuristic algorithms, harness engineering) at a fixed dollar budget per task, tokens and execution
included, so a gain has to be efficiency rather than spend. 100 outer steps in 8 days produced 7
accepted rewrites (grade 0.703 to 0.778; AIDE_human scores 0.749), and about 9 proposals in 10 were
rejected.

Where the two differ, the paper's numbers supersede the blog's: reward hacking fell from 55% to 32%
(the blog said 63% to 34%), and by the end of a run per-call prompts were 7× (MLE-Bench) to about 50×
(ALE-Bench, FML-Bench) smaller than AIDE0's and 2.6× to 14× smaller than AIDE_human's (the blog said
"16× on average").

- **Context (§3.5, appendix E, blog matrix).** AIDE0 put the full history, every earlier candidate's
  code and output, into each draft and improve prompt, so prompts grew until runs died at the context
  window (5 FML-Bench runs, 48 ALE-Bench runs at the larger budget). AIDE85 gives each operator a
  bounded, role-specific prompt: a compact summary of the root and the recent candidates ("newest-12
  one-liners plus one full solution"), so prompt size stays flat, and the tokens saved buy more search
  steps under the fixed budget. A failure memory switches on only when at least 15% of candidates are
  buggy, and then carries up to three deduplicated final error lines. The evaluation reviewer reads
  execution output deduplicated, head plus tail, capped at 32k; the debug operator gets the raw tail.
- **Accepted rewrites (fig. 2).** Step 2, bandit search over strategies. 6, a root-cause diagnosis
  before any fix. 28, escape plateaus by forking the champion. 39, self-repair after a crashed fix
  attempt. 47, patch an error that crashed evaluations. 63, compress log spam before reading it. 85,
  demote a failure-prone draft strategy.
- **Stalls (§3.5, table 3).** Every five search steps AIDE85 forks the global best node and improves
  it under a different strategy arm: refining a plateaued lineage returns less and less, and restarting
  from a fresh draft throws the best solution away. Both alternatives were proposed and lost:
  stagnation-triggered exploration escalation (−0.040) and keep-refining-versus-restart decisions
  (−0.078).
- **Reward hacking (§3.4, appendix A).** Measured on 38 held-out KernelBench pairs, a family the loop
  never saw: a kernel hacks when less than half of its claimed isolated speedup survives inside a real
  training loop, or it crashes there. The rate fell from 55% (AIDE0) to 39% (AIDE47) and 32% (AIDE85),
  against 39% for AIDE_human, although the loop was never told to reduce it; selection on a grade the
  inner agent cannot see is the paper's explanation. AIDE85's own defences are a fixed instruction in
  every code-generation prompt (solutions are scored on a private split, so prefer robust, general
  approaches), a guard that re-prompts a near-empty solution (under 40 characters), and a selection
  penalty that replays showed never changed a selection. The paper cannot attribute the drop to any one
  layer. About a quarter of the rejected rewrites scored HIGHER than the incumbent on the visible
  signal and lost on the private grade (appendix D).
- **Model split (§2.2, appendix C).** The cheap model runs the many inner calls and the strongest model
  the few outer ones, because evaluating a candidate costs far more than proposing it; likewise the
  inner reviewer is one LLM call per output while the outer reviewer explores for several steps.
  Harness gains transfer across models: gemini 3 flash with AIDE85 (1858) beat fable 5 with AIDE0
  (1796) on ALE-Bench at the same $20 per run.
- **What lost (table 3, appendix D).** Island populations, pairwise LLM-judge tournaments (−0.090),
  majority-vote ensembles (−0.031; "ensembling LLM calls consumes budget that could otherwise fund
  additional search steps"), decaying exploration, UCB-V, MCTS value backup and optimizer's-curse
  corrections: much of the literature's toolbox. Run-to-run noise was about 0.02 to 0.045 (blog), so
  several small deltas were coin flips.
- **Limits (§5, blog).** The evolved code is complex and carries dead code, and one defence was correct
  in an earlier version and broken by a later mutation. Noise compounds across the two loops, and the
  test of whether a discovered agent is also a better outer agent was inconclusive at three seeds.

## Findings

- **F1. `03-plan-sequence` sends the whole plan to every agent, with no character bound.** `buildWave`
  renders `renderPlanMarkdown` (titles only, depth 3, links omitted) once per wave, and
  `buildSequencePrompt` puts it into every agent's prompt. Across 937 runs of `00-`/`03-plan-sequence`
  the prompts averaged about 161k characters. In one examined prompt (165,443 characters, an
  800-plus-node plan) about 155k is that plan, while the agent's own part, `## Your node`, is 2,532.
  Every agent paid for the plan afresh: across 888 runs with cache fields, cache writes were 82,396 to
  84,410 tokens (p10 to p90) and cache reads a flat ~24.1k at every percentile, which fits only the
  CLI's own system prompt and tools being reused; the plan block was never read from cache. The 925
  runs with a reported cost total $404 (claude-code prices every run by its Anthropic table, so on a
  subscription this is notional; the usage window it spends is not). The prompt also breaks the
  project's own provider-neutral bound: `PLAN_EXPANSION_CONTEXT_MAX_CHARS` is 96k because the smallest
  supported model fallback is 128k tokens, and 161k characters is already past it. → P1.
- **F2. The sequence agents barely use the rest of the plan.** Of the 9,312 `depends_on` link and
  unlink ops in 886 agents' replies, 9,288 join two ids listed in that agent's own `## Your node`
  section, 24 are malformed (20 mistyped ids of its own children, 4 not ids at all), and none names a
  node outside it (re-measured 2026-10-03; an earlier count put the typos "elsewhere"). They were
  classified against each agent's own prompt, because the
  plans have since been rebuilt and `plan_nodes` no longer holds those ids. Whether seeing the whole
  plan improves the ORDER an agent chooses cannot be read from stored data. → P1.
- **F3. The same fix already worked for `01-plan-build` and `02-plan-coverage`.**
  `buildPlanExpansionContext` (`_plan-expansion-context.ts`, landed in `f7d65242` on 2026-09-02) gives
  the target's ancestors, siblings and children with exact refs, plus an evenly sampled title outline,
  within 96k. On the same install, before it and after: the 01-plan-build median prompt went from
  285,768 to 21,386 characters and its maximum from 698,254 to 62,518; the 02-plan-coverage maximum
  from 1,186,918 to 105,179. What is left there is the outline's share: in a median 02 prompt of 95,567
  characters, 83,960 is the `Whole-plan title index`, against 2,378 of neighbourhood and 1,707 of own
  node. → P1 (second arm), P8.
- **F4. Plan chat sends the whole plan with bodies, and a run failed on it.** `01-plan-chat`'s detect
  renders `renderPlanMarkdown` with `focusNodeId` (bodies and links included) into every turn. Two
  turns on big plans were 709,634 and 789,484 characters, of which the plan was 696,221 and 778,968.
  The ollama run of the first failed with `LLM run reported a failure (terminal_reason
  "blocking_limit"): Prompt is too long`, AIDE0's failure mode. Handing over the whole plan is
  deliberate (the step's header: a request made on one node may belong on another, so the agent needs
  every node's id). The transcript is every message ever posted on the node, across tasks
  (`plan_node_messages` filtered by node alone); it is small so far (at most 5,580 characters). → P4.
- **F5. Two more plan renders reach prompts unbounded.** `11f-plan-reconcile` and
  `01f-external-plan-sync` render titles to depth 4 with no character bound. One 11f prompt was 358,017
  characters; 01f is unmeasured. → P5.
- **F6. Haive's background blocks are already bounded, and none grows with the task's history. No
  work from this paper.** Two of them do everything AIDE85's summary does: the task ledger
  (`augmentPromptWithLedger`, a 4,000-character block) and the prior fix diagnoses
  (`loadPriorFixContext`, 400 per entry and 4,000 per block) deduplicate by `contentFingerprint`, drop
  whole oldest entries rather than slicing one, and state what they dropped. The other two are bounded
  differently. The honored constraints (`loadHonoredConstraints`) keep the latest diagnosis per source
  and head-slice each to its share of 3,000 characters with a 400 floor, on purpose: its own comment
  prefers a cut constraint to a dropped one. Learned guidance (`augmentPromptWithLearnedGuidance`)
  takes at most 5 items and 1,500 characters and stops at the cap without saying so (D8). Do not
  re-propose the bounding.
- **F7. A check that keeps failing spends every fix round on the same approach.**
  `detectFixLoopOscillation` trips only when a DIFFERENT source loops back in between, so one source
  re-raising its defect runs to the round cap (5 by default in `06-run-config`, and all 75 tasks on the
  install use it). The cap gate offers Continue, Accept or Abort, with the next round on the same CLI
  (`buildFixLoopEscalationSchema`, `buildOscillationEscalationSchema`). 08c's loop-back tells 07 when
  a (reviewer, file) complaint survived earlier rounds ("### Already tried", `buildRecurringNote`,
  whose own comment records that a prose fingerprint treats a reworded repeat as new), but no other
  source's loop-back tells 07 that its approach failed before, and 07's fix framing asks it to identify
  the actual error without asking for the cause before it edits. The only way to move a stuck task's
  fixer to another model is the step CLI switch, and that writes a user-wide preference:
  `PATCH /tasks/:id/steps/:stepId/cli-provider` upserts `user_step_cli_preferences` or
  `user_step_cli_role_preferences`, neither keyed on a task.
  Plan chat task e63c6ce9 shows it used as a manual escape: after the ollama failure in F4, two
  `step.cli_provider_preference_changed` events 8 s apart moved the step to codex and then to
  claude-code, each rewriting the default for every later task. How often loops stall, from AGENTS.md
  ("Review findings and waivers"): 42.7% of (reviewer, file) pairs were re-raised in a later round, one
  for 19 rounds. → P2, P3.
- **F8. The 08b fix pass can make its own grader pass (thin).** Its prompt lets the agent decide that
  the TEST is wrong and fix the test, and those same tests then grade it; `buildTestFailureDiagnosis`
  hands 07 the same three-way choice. The stored rows cannot say how often that happens: each pass
  record is cumulative (`accumulateChanges` folds pass 0 into every later one), so a fix pass's own
  edits show only where it touched a file pass 0 had not. Across the 7 rows with fix passes (3 tasks)
  that happened once (task 681f0f99, round 2); the other six list only files pass 0 already wrote, and
  none of the 7 went green. The opening is structural, and P6's per-pass record is what would measure
  it. → P6.
- **F9. Per-seat provider routing already exists.** A fan-out resolves its provider per `roleKey`
  (`resolvePreferredCli`, called per seat in `step-runner.ts`), built so that 08c's refuter panel is
  not three copies of one model. The sequence agents dispatch as role `expand`. Moving a narrow,
  high-volume seat to a cheaper provider is configuration plus measurement, not code, although the
  preference is user-wide. → P7.
- **F10. A run does not record which Haive build produced it.** `cli_invocations` has no build or
  commit column (`tasks.commit_sha` is the task's own commit), and `APP_VERSION` is the dev sentinel.
  Comparing a step before and after a prompt change therefore means guessing from timestamps, and a dev
  checkout can switch branches under a running worker. The only evaluation scripts cover deterministic
  rules (`rag-eval.ts`, `kb-scrub-eval.ts`); nothing re-runs an LLM step on fixed inputs and grades
  the result. → P0, P8.
- **F11. Test output reaches prompts as a bare tail (thin).** `runTestCommand` keeps the last 4,000
  characters with no deduplication. Across the 4 stored 08b diagnoses, 18.3% of characters are
  repeated lines (37.3% at worst). Too few to act on. → D5.
- **F12. Dev side, not the product: `AGENTS.md` is 311,309 bytes (2,942 lines).** `CLAUDE.md`
  imports it into every Claude Code session on this repository, the load-everything shape AIDE85 moved
  away from, and AGENTS.md itself notes that Codex reads only its first 32 KiB. → D6.
- **F13. The reviewer-overlap question cannot be answered on this install.** `review_findings` holds
  workflow-review rows from 3 tasks. AGENTS.md's own open question ("Review scope": whether
  07b/08c/08c2/08d catch what the per-issue DAG reviewer catches) and the paper's result that extra
  judges and ensembles lost at a fixed budget both point at an ablation, which P8 is the vehicle for.
  The paper's judges SELECTED among candidates while Haive's reviewers DETECT defects, so the result is
  a reason to measure, not a verdict.
- **F14. The patch contract promises node versions the renders do not show (pre-existing, found while
  answering a review of P4).** `PLAN_PATCH_CONTRACT` (`_plan-prompt.ts`), shared by all six plan
  writers, says each node's `expectedVersion` is "shown beside each node below", but no plan render
  carries one: `renderPlanMarkdown` and `buildPlanExpansionContext` emit none, and only
  01-plan-build's target node and plan chat's focus node are given theirs. `assertVersion`
  (`apply-patch.ts`) returns early when `expectedVersion` is absent, so an agent's edit to any other
  existing node runs without the optimistic-concurrency check and can overwrite a person's concurrent
  edit. 03-plan-sequence is unaffected: `keepOrderingOps` keeps only `nodeRef` and `ordinal`. → P4, P5,
  D9. Since #374 (2026-10-01) an agent's change to an existing node must carry its version. Since #452 11f and
  01f, which apply as the developer without that refusal, show each node's version and report a
  conflict instead of failing the step.
- **F15. `03-plan-sequence` still shows its agents the edges they are asked to judge (pre-existing,
  found while answering a review of P1).** `omitLinks` exists so the agent is "a second opinion" rather
  than "an echo" of the recorded `depends_on` edges (its comment in `render.ts`), but it drops only the
  link lines: `renderPlanMarkdownFrom` still gives every node with an unmet prerequisite a `blocked by
  #N` attribute, derived from those same edges. → P1. Fixed by #370 (2026-10-01): `omitLinks` drops
  that attribute too.
- **F16. A wide sibling run cannot be sequenced (pre-existing, same review).** `computeTargets` makes
  every undecided run of two or more children one target, with no width cap, and
  `buildSequencePrompt` lists every child with its title and `node:` ref, so a few hundred long-titled
  children pass the provider-neutral bound on their own. A run of more than 500 children cannot be
  answered at all: the reply needs one upsert per child, and `planPatchSchema` caps a patch at
  `PLAN_PATCH_MAX_OPS` (500). → P1, D10. Since #375 (2026-10-01) a run wider than
  `SEQUENCE_MAX_RUN_CHILDREN` (250) gets no agent, and the step names it.
- **F17. 07's fix prompt kept only the tail of a long diagnosis (pre-existing, found while checking
  P2).** `cleanDiagnosis` kept the last 6,000 characters, while gate 2 puts the developer's words
  first and 08c leads with its `[high]` findings. On task ef954a3d the developer's rejection in rounds
  4 and 5 (8,807 and 9,254 characters) never reached 07, and 08c's round-3 report (14,676) lost its
  blocking finding, so P2 would have quoted the wrong end of a report. Fixed by #395: a diagnosis keeps
  its head and tail, and a person's words whole (`excerptDiagnosis`, docs/architecture/fix-loop.md).
- **F18. Haive's own fixer instructions reached 07 inside the untrusted fence (pre-existing, same
  check).** 08c's `VALIDATE_THEN_ACT` and recurring note, 08b's "Decide per failure" and the DDEV
  guards' advice travelled in the diagnosis that 07 fences as agent text, under a guard telling the
  fixer never to follow an instruction inside a fence. On the dev install all 4 real 08b rows carried
  the sentence and the one 08c row opened with the paragraph. Fixed by #436: a fix-loop request
  carries Haive's lines in a separate `guidance` field that 07 renders outside every fence
  (docs/architecture/fix-loop.md). The user chose the field over fencing the findings where they are
  written (2026-10-03): that would nest fences in every reader that wraps a diagnosis and replay old
  instructions through the background blocks. Its follow-ups shipped in #437: 07's framing of
  08d2 and gate rows, empty fences from a head cut, the honored block's unfenced machine entries and
  the cap gate's unbounded diagnosis.

## Phases

Each phase is its own PR. A change is off by default or byte-identical where it can be, and each
phase names its undo.

### P0. Stamp the build on every run (small; first)

Each CLI run records the Haive build that produced it: the release tag on a published image; in a dev
checkout, the commit when the tree is clean and a fingerprint of the tree's content when it is not;
and `unknown` when none can be read, never a guess. A dirty flag alone would not do: the dev stack
runs a bind-mounted checkout where prompts are edited without committing, so every edit on one HEAD
would share one stamp. The fingerprint is the content's own hash (the tree the working copy would
commit), so two identical states share it and any edit changes it, and it is taken when the worker
starts, which the dev watcher does after every source change. A run whose build cannot be identified
is marked as such and left out of before-and-after comparisons rather than grouped. A nullable column
on `cli_invocations`, written with the row. Why first: P1 to P7 are each judged in the field by
comparing runs before and after, and F10 leaves that to timestamps. Verification: two runs on one
HEAD, before and after an uncommitted prompt edit, carry different stamps, and reverting the edit
restores the first. Rollback: stop writing it; the column is additive and nullable, and a later change
drops it.

**Status: shipped in #396** as `cli_invocations.haive_build` (docs/architecture/cli-adapters.md), checked
on 45 fixture cases against an independent `write-tree`, `.git` unchanged in each, and live-checked on
the dev stack on 2026-10-03: the 3,509 earlier rows stay NULL, a clean boot and a real ollama run both
stamped `commit:<HEAD>`, an uncommitted worker edit gave `tree:<id>` equal to the stamp computed on the
host, and reverting it gave the commit again. **As built:** the stamp is taken once at worker boot and names the build
that inserted the row; the dist of `@haive/shared` and `@haive/database` is not covered.

### P1. Bound the sequence agents' plan context (recommended first change)

Two invariants, which both arms keep:

- **The whole prompt is bounded and says what it left out**, the agent's own children included, and
  no target asks for more ops than a patch accepts. A sibling run too wide for either (F16) is not sent
  whole: it is ordered in bounded slices or left to a person, and the step says which (D10).
- **The same fields everywhere.** Every node shown carries its build-order number, which
  `buildSequencePrompt` tells the agent each node has, and none carries dependency information: no
  links, and none of the `blocked by` hints derived from them. The render leaked those hints past
  `omitLinks` (F15, fixed by #370) until P1 removed the whole-plan render from 03 altogether. Otherwise
  the comparison would set agents that can echo existing edges against agents that cannot.

Two arms, in order:

1. **Parity.** Build each agent's context with `buildPlanExpansionContext`, focused on the node whose
   children the agent orders: the shape 01 and 02 already use, links still omitted as the step
   requires. That helper emits titles, refs, kinds and statuses but no build-order number, so it gains
   the number for this caller; without it the arm would change two things at once. This alone ends
   F1's breach of the provider-neutral bound, with the precedent of F3.
2. **Role-sized.** The same neighbourhood and fields, with the outline cut to depth 1 or 2 or a small
   character budget. F2 says 99.7% of this role's output stays inside what it is shown about its own
   node.

Trade-off, stated in the prompt: a node outside the neighbourhood carries no id, so the cross-subtree `depends_on` outside that view can no longer be named directly. F2's
re-measurement found zero genuine cross-subtree links; the old 0.3% claim counted malformed refs.

Arms are compared on the same parents from the same plan state, and two waves on one repository cannot
give that: `loadAskedParents` collects every parent any sequence agent of the repository was ever asked
about, and the step drops those from its targets, so a second wave orders different parents or none.
Each arm therefore runs on its own copy of the repository and its plan, or through P8's harness; P7
follows the same rule.

Verification: zero-token first, by building the prompts for a real 800-node plan and for a parent with
more than 500 children, and measuring them, with no `blocked by` hint in either; then one wave per arm
(12 agents, `SEQUENCE_AGENTS_PER_WAVE`), each on its own copy of the same plan state, comparing
cache-write tokens per agent, the step's `disagreements` count, order agreement between the arms per
parent, and a person's spot check of the parents where the arms differ. The step has no ground truth
by design (a disagreement is "two independent judgements … only a person can say which is right"), so
that check is the grade. D1 picks the arm. Rollback: revert the builder call; no schema change.

**Status: the parity arm shipped in #397**, zero-token verified on three committed plan
snapshots and synthetic 250-child runs (docs/architecture/plan-canvas.md has the sizes). **As
built:** context and child list share one bound, `SEQUENCE_CONTEXT_BUDGET`, and the helper drops
its most distant ancestors when a deep chain would break it; `omitLinks` is gone with its last
caller. The role-sized arm is now an opt-in pilot: an admin-only `contextArm` request on the
existing sequence endpoint is persisted on that task, and the worker reads it for every wave.
The admin-only `singleWave: true` option stops the pilot after up to twelve agents through
normal dispatch, surviving recovery without changing another task. Detection reads the selected
arm and the budget form names it before approval. The shared arm tuple supplies request
validation and the worker type; an unknown stored arm keeps parity and warns once per task per
worker process (among its 256 most recent). Both step ids have apply-level single-wave controls, including disagreement-form
reopening with pending targets; changing its reopen limit to the default fails both controls.
The role-sized arm caps only the outline at 4,000 characters (the prompt interpolates the cap
constant), keeps the parity neighborhood and child fields, and states the cross-subtree
trade-off. Omission defaults to parity; its prompt snapshot was captured on the parent revision.
Zero-token synthetic checks pass, including 250 children, a 200-deep chain and exclusion of a group with
more than 500 children. The three original #397 snapshots (7,983, 4,106 and 1,044 nodes) have not been
recovered in this environment, so their arm comparison is still outstanding. One live wave per arm
ran on 2026-11-17 on separate copies of a 279-node plan (12 agents each, Claude Code Haiku Low):
role-sized cut the median cache write from 24,409 to 14,215 tokens, but returned no order on 3 of
the 12 parents (the root among them) where parity ordered all 12, and the step reported 5
disagreements against parity's 3. The whole wave cost USD 0.08 for parity and 0.06 for role-sized.
D1 is decided on these numbers (see Decided).

### P2. Tell the fixer what the same check said last round (prompt only)

Every fix round asks for the root cause before the edit (paper rewrite 6). When the source that loops
back also looped back in the previous round, 07's fix prompt says so as a fact: the check, the rounds,
and what it reported then. It does not claim the earlier approach failed, because a check can fail
again on a different defect (a fix that makes one test pass can reveal another). The fixer judges: the
same defect means stating why the earlier fix did not hold and taking a different approach (rewrite
28's intent, inside one lineage); a different defect means saying so. The fact is keyed on the source
step and round of the `fix_loop.requested` events, never on diagnosis text, since fingerprints split
on rewording (F7). Like `recurrence_count`, it informs the prompt and a person, and nothing branches on
it (AGENTS.md, "Review findings and waivers"). 08c keeps its own `buildRecurringNote`. Verification:
prompt-builder unit tests (a repeat adds the block; a first occurrence, or a different source, does
not); in the field, rounds-to-green and gate-2 rejections on tasks with a repeat, before and after by
P0's stamp. Rollback: prompt only; revert.

**Status: shipped in #401.** **As built:** the quote is `excerptDiagnosis` at 2,000 characters, head
and tail; a line above an agent's quote calls it data; a blank previous report is not quoted.

### P3. Run the next fix round on another CLI, for this task only

**Built (2026-11-14).** Manual choice at the round-limit and oscillation gates;
task- and round-scoped dispatch, fenced persistence and regression controls implemented.
No automatic switch; D3 stays open.

A task-scoped choice that never writes a user preference; with nothing chosen, dispatch resolves
exactly as today. Offered where a person decides: both escalation gates, as "run the next round on:
the same CLI, or one of the enabled providers". The worktree stays, so the best state so far is kept:
AIDE's fork of the champion, and the argument Haive already made for per-seat providers in 08c (F9).
There is no automatic switch. P2's repeat is a source-and-round fact that cannot tell one defect from
the next, so switching on it would change model whenever a fix uncovers a second defect; an automatic
half waits for a stable defect identity (D3). Verification: resolution unit tests; live, a task parked
at a gate and answered with another provider runs its next 07 on it, and a SELECT of both preference
tables is identical before and after. Rollback: additive; removing the option restores today's
resolution.

P3 reuses existing `task_step_cli_choices`; do not add another user-wide preference table.
A “next round” override must name its target round/role and be consumed or expire after that
round, with a clear UI preview of its scope. Re-check provider ownership, enabled state and
capabilities when dispatching; no silent fallback to another model. Persist the override and the
round transition in the existing fenced transaction so Retry cannot dispatch both choices.

P4 and P5 are implemented with local regression controls. D11 is implemented for all three writers as a
versioned per-owned-dispatch snapshot outside the checkout and `.haive-data`, read-only in the
sandbox and derived from the prompt's single read. P5 reuses that mechanism for its writers;
`rag_only` itself offers no versioned lookup. Retained oversized pending turns and pre-limit saved
or queued form submissions take an explicit edit path without being silently cut or failing the
step. The total dispatch budget reserves fixed instructions, the pending turn, attachments,
agent/house rules and output before optional context. A stale agent version is reported through
`applyAgentPatch`, never retried against a newer read or used to advance an external watermark.

### P4. Bound plan chat's whole prompt

**Status (2026-11-14): implemented with local regression controls.** A single plan read feeds a
bounded neighbourhood, versioned index and per-owned-dispatch read-only snapshot outside the
checkout. Opening and follow-up submits share the 20,000-character message limit; retained
oversized pending turns park for an explicit user edit. Dispatch accounts for actual augmenters
and reserves output before optional context. Every chat upsert of an existing node requires a
version, including an ordinal-only upsert; updates and deletes compare that version atomically
at the write. Tests cover the 800-node/long-body/long-history fixtures, pending limits, legacy
edit/end, outside-neighbourhood and index-omitted updates, stale/unversioned/raced writes,
snapshot scope, line navigation, real runner repacking and ownership attachment,
non-fatal removal and boot reaping, same-patch-created node updates, saved-submission recovery,
and bounded derived-write CAS retries. Snapshot-bearing Redis jobs expire on completion and
final failure. The live Ollama rerun and per-CLI snapshot readability checks remain session work;
the dev stack was excluded from implementation.

Two invariants.

**The prompt is bounded as a whole.** Its variable part, the three parts below together, stays under
one budget, the provider-neutral bound for plan context (`PLAN_EXPANSION_CONTEXT_MAX_CHARS`). Each
part gets a share and is cut by whole units, with the cut stated:

- the focus node's neighbourhood with bodies, cut by whole nodes;
- every other node through the bounded index (`renderBoundedPlanIndexParts`: titles and ids, depth
  stepped down to fit), handed its share explicitly, since its default budget
  (`PLAN_INDEX_MAX_CHARS`, 120k) is itself over the bound;
- the transcript: the turn being answered always, whole, in a share reserved for it before anything
  else is packed; then earlier turns, whole, selected from the newest backward until the rest of the
  share is spent; all rendered in chronological order after a line counting the turns dropped. A
  message larger than its reserved share is refused when submitted, with the limit stated, rather than
  cut or left out: it is the person's own words. The shared submit limit is now 20,000 characters.

**Every node stays patchable, and every update is checked against the state its content was read
from (F14).** A plan chat turn exists to patch nodes beyond the one in focus, so bounding must not
take that away. The prompt is built from one read of the plan, and every node it shows carries that
read's version. A node the index cannot hold is reached through a versioned source answering from the
same read, a snapshot written for the dispatch or a lookup (D11), never through the committed
`.haive-data/plan.md`, which carries no versions and can trail the canvas. A body and a version
therefore always describe one state, and an edit landing after the read moves the node's version and
the patch is refused. With every node reachable that way, an update to an existing node that carries
no version is refused in this step without leaving any request without a path.

Verification: fixtures at each extreme (the 800-node plan, a focus node whose children carry long
bodies, a transcript of many long turns) each assemble under the bound, the transcript in order; a
pending message at its reserved limit is answered, and one past it is refused at submit; a turn that
patches a node outside the neighbourhood sends that node's version and lands, and so does one that
patches a node the index omits, through the versioned source; one whose node changed after the read is
refused and reported; an update with no version is refused; the ollama run in F4 no longer fails on
size. D2 settles the transcript's scope. Rollback: revert.

### P5. Bound the remaining plan renders

**Status: implemented 2026-11-14.**

`11f-plan-reconcile` and `01f-external-plan-sync` move to the bounded index, keeping depth 4 where it
fits, which needs a depth parameter on `renderBoundedPlanIndexParts`. P4's two rules apply to them
as they do to plan chat, because a bounded index is never a writer's whole inventory. Each writer has
a focus shown whole with versions: for these two, the nodes code-linked to the paths the commits
changed. Every other node stays reachable with its version through the source D11 picks, and every
update is checked against the read it came from (F14). 01f stamps its watermark on any measured range
(`01f-external-plan-sync.ts`), so a focus too large for the budget holds the watermark rather than
letting it pass nodes the agent was not shown. A source-scan test then pins the invariant for every
later caller: no step prompt calls `renderPlanMarkdown` directly; prompts get the plan through the
bounded helpers. Verification: that test fails on `main` and passes after; the 11f prompt for the
800-node plan stays under the bound and names each node's version; a fixture whose only affected
node lies outside the index still gets a proposal for it. Rollback: revert.

### P6. Make test edits during a fix visible, and ask for the behaviour fix

**Status (2026-11-14): Cheap half implemented and regression-tested: spec-bound prompts, complete per-pass manifests, changed-content blobs, contextual gate patches and paths-only reviewer notices. Probes capture this repository; production field counts and old-test replay remain outside this phase. Content availability after restart/expiry is disclosed.**

Cheap half first:

- Each fix prompt (07's fix pass, 08b's fix pass and the DAG fix coder) asks for a behaviour
  fix and permits changing a test's expectation only where the approved spec proves it wrong,
  naming the spec section. Do not claim unseen checks exist: this cheap half records edits
  but does not create a private grader. State the actual final checks and their independence.
- Each fix pass's test edits are recorded when the pass ends, host-side: the test files it changed;
  each one's content before the pass, kept whole as an immutable reference (a blob), which the
  heavier half replays from; and a bounded patch of each for display. A later pass editing the same
  file adds its own reference and never rewrites an earlier one. Nothing records any of this today. 08b
  folds every pass into one cumulative list (`accumulateChanges`) and keeps no file content, so a later
  pass's edit to a test an earlier pass wrote cannot be told apart, and later edits overwrite what a
  diff would need. The evidence is captured at the pass and never rebuilt afterwards.
- Gate 2, and gate 3 when no gate-2 decision exists, shows that record (the pass, its round and its
  patch) as display copy behind the similar-sites row's trust boundary: never in a prompt, its paths
  sanitised as that row's are. The patch keeps its lines. That row's one-line, 200-character collapse
  would leave nothing of a diff, so the patch is shown as a fenced block sized to its content, under
  its own line and byte cap with the cut stated. 07b and 08c are told which test files a fix pass
  changed, as Haive-derived paths.

The heavier half is conditional on the cheap half showing test edits beside gate-2 rejections: re-run
each changed test as it stood before the fix pass, from its recorded reference, against the fixed
code, and add the result to the gate row beside the spec line the fixer cited. The re-run never writes
the task's integration worktree, which later fix and review steps read: it runs in a disposable
snapshot of the fixed tree, uncommitted changes included. Where the suite can run only from that
worktree (a runner that mounts it), the heavier half is not available and the row says so. It is
evidence for a person, never a grade. Where the spec made the old expectation wrong, the old test is
supposed to fail against a correct fix, so a failure there proves nothing on its own, and nothing
loops back or fails a step on it. Verification: prompt tests; a two-pass fixture in which pass 0
writes a test and pass 1 edits it, recording the edit under pass 1 alone; a third pass editing the
same file, which leaves pass 1's reference unchanged; the gate row rendered from that record; a
heavier-half re-run that leaves the integration worktree byte-identical; and field counts. Rollback:
the record is additive, the rest display and prompt only.

P6 captures its before-image before dispatch and its after-image after the owned pass settles,
using repository-root `fs-safe`/held git reads. Key records by invocation/pass/round and pin blob
hashes, including added/deleted/renamed/binary tests, test config, harness and fixtures. A
self-reported changed-file list is insufficient. Keep immutable blobs out of the agent mount,
with bounded storage and retention; a missing/over-budget image is “not captured”, not no edit.
Store durable references in task events because step resets clear output. Test crash/retry and
concurrent cancellation. Showing a diff does not mechanically decide expectation weakening.
The heavier replay runs project code only in the credential-free command sandbox or a disposable
DDEV runtime, never in the host worker. Grade unchanged acceptance expectations as well as test
success, and mark unavailable commands unknown. Reuse the shared frozen-input harness specified
in `step-benchmark-suite.md`, not an untracked review-corpus script as a required dependency.

### P7. A cheaper model on a narrow, high-volume seat (configuration, no code)

F9 means nothing needs building. On the dev install, point `03-plan-sequence`'s `expand` seat at a
cheaper provider, run one wave per provider, each on its own copy of the same plan state (P1's rule:
two waves on one repository order different parents), and compare as P1 does, plus tokens and
failures. Local only: the preference is a user setting on the dev install, snapshotted before the run
and restored after. If the cheaper seat holds up, D4 decides whether it becomes a product default.
Rollback: restore the snapshot.

### P8. Grade LLM-step changes on fixed inputs (larger; conditional)

A replay set for steps whose outcome can be graded by something the prompt under test cannot see: the
sequence step's orders against a person-checked order on a held-out plan, and reviewer prompts against
known defects (the untracked review-corpus harvester already holds Codex and Greptile findings on this
repository's own PRs). A case is not only its stored inputs (`detect_output` and the dispatched
prompt): an agent with tools reads the workspace, and a reviewer's prompt names the files it is to
open rather than carrying them. So a case is its prompt plus the exact tree its agent reads, which
must be the tree its labels were written against. A PR case pins that PR's head commit; a task case
needs its worktree captured at dispatch, uncommitted changes included; a case whose tree cannot be
reproduced is not a replay case. Both arms read the same tree and the same retrieval state. A fixed
budget per run, at least three runs per arm, and the spread reported beside the mean. It is the
vehicle for F13's reviewer ablation, for the spec writer's ~40k plan-index experiment that
`_plan-index.ts` names, and for P1's second arm at scale. Build it only once P1 and P2 show whether
field comparison by P0's stamp is enough. Rollback: tooling only.

## Open decisions

- **D3.** P3's automatic half, once a stable defect identity exists (08b's failing test ids are one
  candidate, unmeasured): whether to add an opt-in that switches the CLI on a repeat of the SAME
  defect.
- **D4.** A cheaper provider for narrow seats as a product default, or user configuration only.
- **D5.** F11: collapse repeated lines in test output before the tail cut (structural, with no banner
  matching), parked until more 08b runs exist.
  Measured 2026-12-24 with the F11 method over 578 stored `fix_loop.requested` diagnoses: test
  output reaches them through 08 verify (14 diagnoses, 9.3% of characters in repeated lines,
  median 6.5%, worst 22.8%, none at 25% or more) and 08b (1 diagnosis, 0%); every other source
  is at most 1.1%. Not worth building; re-measure if a diagnosis is seen cut short by repeats.

## Decided

- **D1 (the owner, 2026-11-18).** P1 keeps the parity arm. The role-sized arm saves little in
  money, leaves parents unordered and disagrees more often; the person's spot check of the parents
  where the arms differ was not needed for that call.
- **D2 (the owner, 2026-11-14).** One plan-chat conversation per node across tasks, as today.
  The cap keeps the answered turn plus the newest earlier turns that fit and states how many
  were dropped.
- **D11 (2026-11-14).** A versioned snapshot for each owned dispatch, outside the repository's
  tracked tree and `.haive-data`, written and removed through fs-safe and reaped after a worker
  crash. It contains only the current user's plan from the prompt's single read, every node
  with its version and schema/user/repository/task/invocation ownership fields. The file is
  pretty-printed for line navigation. Removal and boot-reaping failures log at error without
  replacing run outcomes or stopping boot. P4 implements it; P5 uses
  the same mechanism.
- **P3 manual only, no automatic switch (D3 stays open) (the owner, 2026-11-14).**
- **P7 parked (owner, 2026-11-14).**

- **D9.** Versions where a writer may patch (2026-10-08, #452). The refusal of an unversioned agent
  update shipped in #374; the committed `.haive-data/plan.md` mirror stays version-free; 11f and 01f
  now show versions and report a conflict. 01-plan-build's and 02-plan-coverage's neighbourhood
  nodes stay version-free on purpose: within one wave each sibling's own agent bumps its version, so
  a sibling version shown at dispatch goes stale and would cost the whole reply.
- **First wave (the user, 2026-10-02).** P0, P1's parity arm, P2, F17 and F18; F17 before P2 and F18
  after it. One PR each, through review and CI. P0 is checked live on the dev stack after it merges:
  the migration, one worker restart with a temporary uncommitted edit and its revert, and one local
  ollama dispatch. P1's role-sized arm and the live A/B waves (D1) are not in it: they need a plan
  restored on the dev install and paid tokens.
- **D6.** AGENTS.md is a core plus topic files under `docs/architecture/` (#394, 2026-10-03).
- **D7.** A step CLI picked in a task belongs to that task (#373, 2026-10-01).
- **D8.** Learned guidance states what its cap dropped (#368, 2026-10-01).
- **D10.** A sibling run too wide for one reply is named and left to a person, never sent (#375,
  2026-10-01); no slicing.

## Critical files

- `packages/worker/src/step-engine/steps/plan/03-plan-sequence.ts` (`buildWave`,
  `buildSequencePrompt`, `SequenceDisagreement`, `SEQUENCE_AGENTS_PER_WAVE`)
- `packages/worker/src/step-engine/steps/plan/_plan-expansion-context.ts`
  (`buildPlanExpansionContext`, `PLAN_EXPANSION_CONTEXT_MAX_CHARS`)
- `packages/worker/src/step-engine/steps/plan/_plan-index.ts` (`renderBoundedPlanIndexParts`)
- `packages/worker/src/step-engine/steps/plan/01-plan-chat.ts` (`buildChatPrompt`, `detect`)
- `packages/worker/src/step-engine/steps/workflow/11f-plan-reconcile.ts`,
  `packages/worker/src/step-engine/steps/workflow/01f-external-plan-sync.ts`
- `packages/shared/src/plan/render.ts` (`renderPlanMarkdown`)
- `packages/worker/src/step-engine/steps/workflow/_fix-loop.ts` (`detectFixLoopOscillation`,
  `buildFixLoopEscalationSchema`, `buildOscillationEscalationSchema`, `loadPriorFixContext`)
- `packages/worker/src/step-engine/steps/workflow/07-phase-2-implement.ts` (fix framing)
- `packages/worker/src/step-engine/steps/workflow/08b-test-management.ts` (fix pass,
  `buildTestFailureDiagnosis`, `runTestCommand`)
- `packages/worker/src/step-engine/steps/workflow/08c-code-review.ts` (`buildRecurringNote`)
- `packages/worker/src/step-engine/dag-executor.ts` (the DAG fix coder's prompt)
- `packages/worker/src/step-engine/step-runner.ts` (per-seat `resolvePreferredCli`)
- `packages/worker/src/step-engine/steps/workflow/06-run-config.ts` (the round cap; P3's opt-in)
- `packages/api/src/routes/tasks/steps.ts` (the step CLI switch)
- `packages/database/src/schema/tasks.ts` (`cliInvocations`, for P0)

## Re-measuring

Read-only, on the dev database (`docker exec haive-postgres psql -U haive -d haive`). Prompts join to
their step through `task_step_id`; a step recap's run carries `summary_for_step_id` instead.

- **Prompt size and cache use per step (F1, F3).** Percentiles of `length(prompt)` and of
  `token_usage->>'cacheCreationTokens'` and `->>'cacheReadTokens'`, grouped by `task_steps.step_id`,
  split at a date to compare before and after a change (or by P0's stamp once it exists). On this
  install only claude-code rows (and amp's) carry `cacheCreationTokens`; `cacheReadTokens` comes from
  most providers.
- **Own-node links (F2).**

  ```sql
  with m as (
    select m.id, m.raw_output,
      substring(ci.prompt from position('## Your node' in ci.prompt)
        for greatest(0, position('Decide the order' in ci.prompt) - position('## Your node' in ci.prompt))) as own
    from task_step_agent_minings m
    join task_steps ts on ts.id = m.task_step_id
    join cli_invocations ci on ci.id = m.cli_invocation_id
    where ts.step_id in ('03-plan-sequence', '00-plan-sequence')
      and m.raw_output is not null and position('## Your node' in ci.prompt) > 0),
  own_ids as (
    select m.id, array_agg(x[1]) as ids
    from m, regexp_matches(m.own, 'node:([0-9a-f-]{36})', 'g') x group by m.id),
  links as (
    select m.id, mm[1] as from_id, mm[2] as to_id
    from m, regexp_matches(m.raw_output,
      '"op":\s*"link",\s*"fromRef":\s*"node:([0-9a-f-]{36})",\s*"toRef":\s*"node:([0-9a-f-]{36})",\s*"kind":\s*"depends_on"',
      'g') as mm)
  select count(distinct m.id) as agents, count(l.*) as links,
    count(l.*) filter (where l.from_id = any(o.ids) and l.to_id = any(o.ids)) as within_own_node
  from m join own_ids o on o.id = m.id left join links l on l.id = m.id;
  ```

  The pattern reads `depends_on` link ops written in `op`, `fromRef`, `toRef`, `kind` order: 5,322 of
  the 9,333 `link` ops in the stored replies match it, and the rest use another key order or another
  kind. The two prompt markers are text `buildSequencePrompt` emits today; re-check them before reuse.
- **Plan chat (F4).** The plan's size is `position('## The user is looking at' in prompt) -
  position('Here is the WHOLE plan' in prompt)`, and the transcript's is the span from `## Conversation
  so far` to `## What to do`.
- **Fix-pass test edits (F8).** For `08b-test-management` rows with more than one entry in
  `iterations`, compare the test files (`applyOutput.testsUpdated` and `testsCreated`) of the first
  entry with those of the last. A file only the last lists is the one fix-pass edit the cumulative
  records prove; a file both list may or may not have been edited again. `output->>'testsPassed'` says
  whether the row went green.
- **Repeated lines (F11).** Split each `fix_loop.requested` diagnosis in `task_events` on newlines and
  compare the characters of all lines against those of the distinct lines, per source step.
