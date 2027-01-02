# Review scope

Ownership is a separate boundary from change causality. Newly installing a module makes
its integration relevant to acceptance checks; it does not authorize auditing or rewriting
its internals. `_dependency-policy.ts` classifies Drupal core as infrastructure and conventional
contrib, vendor and node_modules locations as third-party. Composer scaffold roots and Drupal 7
core layouts are recognized.
Core detection checks both the baseline and working tree at every recognized web root,
including nested Drupal 7 installations; deleting the bootstrap marker cannot disable protection.
Drupal 7 layout rules apply only at roots where that marker was detected, so a nested site does
not claim unrelated project directories such as top-level `modules/`.
An operator can declare exact maintained package directories in
`.haive-data/dependency-ownership.json` (`{"ownedPaths":["web/modules/contrib/company_module"]}`)
on the task's base branch. The policy is read from the fork point; an agent's working-copy or
task-branch declaration cannot claim ownership. A recorded base branch that git resolves no fork
point from fails the load, so the commit guard refuses. A task with no recorded base branch gets no
ownership at all: `HEAD`, which can hold the task's own commits, is then read only for the framework
evidence (which only adds protection) and as the guard's diff base. Core cannot be exempted. Other
framework layouts remain governed by the prompt rules; this classifier is not a sandbox write filter.

07b and 08c assign upstream classification on the host, independently of the reviewer's
`in_scope` claim. Upstream findings remain visible, marked for a user decision at gate 2.
Absolute finding paths are resolved relative to the actual sandbox worktree, using the most
specific known workspace root rather than its containing repository mount.
Missing or unnormalizable finding locations have unknown ownership and are report-only too;
they cannot establish that a framework or package complaint belongs to project-owned code.
When persisted detect output predates dependency policy, both reviewing steps reload it
from the worktree before assigning findings. A legacy local fixer prompt without that
context has no repair assignments; its next validator pass reloads the classification.
Upstream findings never become automatic repair assignments or refuter work. Validation stops its local
fix loop when upstream findings are present. Medium and low advisories never piggyback on a
high or critical finding's automatic repair diagnosis. Review dimensions assess task behavior
and existing project contracts; they do not mandate new translation or other subsystems.

## Fork point

`01-worktree-setup` records the task branch's base: the commit a new branch was cut from, or the
merge base when it enters an existing one. It goes into the step's output as `baseCommit`, beside
`baseBranch`, which every reader takes, and into `tasks.worktree_base_branch` and
`worktree_base_commit`, which only 01 reads, so a Retry (which nulls the output) keeps the commit
while the base branch is the same. Every fork-point read resolves through `resolveForkPoint`
(`orchestrator/fork-point-personas.ts`) from `forkBaseOf` the 01 output, or `loadTaskForkBase` for
the dispatcher and the claim refresh (`repo/task-worktree.ts`). It takes M, the merge base of HEAD
and `refs/heads/<base>` (the plain name when no local branch has it, so a tag of the same name never
wins), and answers:

- M when there is no record (a task set up before migration 0267), when M is the record, when the
  task branch no longer contains the record (rebased away), or when the base was merged or rebased
  into the branch: its commits are then part of the base.
- The record when the base branch no longer resolves, moved back or aside, or holds the whole task
  branch (merged back, as on a task reopened after step 12). The merge base alone would answer with
  older commits, or with HEAD and therefore no change. Once such a task commits again, M is what
  the base holds, and the change is what came after it.
- Nothing when a git call gives no answer.

The reads of the change against the fork point use `STORED_OBJECTS_GIT_ENV`, so replace refs and
grafts cannot move what they answer. One known limit: a person fast-forwarding the base into a task branch that has no
commit of its own looks like a merge back, so the change then lists the base's commits too (more is
reviewed, never less). `project-state/branch-revert.ts` computes its own merge base against the
merge target and is not a task fork read.

Every reviewing step (07a, 07b, 08a, 08b, 08c, 08c2, 08d) is scoped by ONE collector,
`collectImplementationFiles` (`_impl-changes.ts`). It unions the fix target's agent-reported
`filesTouched` (07's, or a pinned custom target's), the DAG issues' `filesModified`, the dirty worktree (`git status --porcelain -z`,
so no name arrives C-quoted and counts twice), every file the change added or changed since the
fork point (the fork point against the working tree: a DAG coder commits and merges each issue, so
a file it did not report is in no other source) and every file a commit since then deleted
(`git diff --name-status -z <base> HEAD`: a house rule can cover a removal), caps the list at 100
and REPORTS the cap (`changedFilesBlock`'s COVERAGE notice orders the agent to state what it
was not given) — a silent cap once had a reviewer approve 100 of 150 files as though it had
seen all of them. The list is not a convenience: `worktreeGitfileMask` bind-mounts an empty
file over the worktree's `.git` for every cli-exec invocation, so inside the sandbox there is
no `git status` and no `git diff`, and everything an agent knows about the change has to
arrive in its prompt.

An untracked nested repository is a checkout boundary, marked `unborn` or `with commits`,
never a new file whose contents the parent task wrote. Review its integration; its interior
needs separately listed changes or demonstrated blast radius to enter scope. The lint line
map omits the boundary itself: a measured set containing only nested repositories has an
empty scope, rather than a failed read that would run lint over the whole repository.

A read that fails is never "no change". The committed half is read only against a real fork point: a
base branch that is unrecorded, or gone with no recorded commit, or a `merge-base` that fails or
outlives its bound, would
otherwise diff against HEAD and, on a DAG task's clean tree, list nothing. Such a read, like a
failed `git status`, sets the set's `scanError`: every reviewer's list then carries a COVERAGE
paragraph saying it may miss files, the stored coverage carries `scanFailed`, and gate 2's
validation, review, audit and QA rows read PARTIAL (the validation row says whether it happened
before any fix or after one). The lint scope's `collectChangedLineMap` reads the same way and, when
it cannot, runs lint unscoped with its note; the house-rules change read (`readChangedFiles`) does
too when a base branch is recorded, so a gone base reads as unread rather than as the dirty files
alone (with no base recorded, the dirty files are a single agent's whole change). `.txt` counts as
documentation only for prose names (README, CHANGELOG, LICENSE, NOTICE, AUTHORS, CONTRIBUTING) and
under `docs/` or `doc/`; `requirements.txt` and `CMakeLists.txt` are code.

A pass after a fix is given the change as it stands, not as detect saw it: the 07b and 08a fix
passes re-collect it and carry the list on their output, so the next validator or re-tester lists
the files the fixer created, 07b's stored coverage is that pass's, and 07b re-decides the
documentation protocol from it (MEASURED on a live run: a fixer's new `images/icon-check.svg` was
missing from the re-validator's list and coverage read 2/2 of 3). A list from a failed scan never
stands in for detect's, and a fixer's failed re-scan puts the re-validation on the code protocol:
nobody can tell whether the fixer added code. Gate 2's Implementation validation row reads 07b's
coverage the way the review rows read theirs, and holds Approve when 07b was given a capped list or
when the change could not be re-read after a fix (`changedFilesCoverage.scanFailed`): then nobody
knows whether the fix added files, and the House rules row is PARTIAL for the same reason (it says
only that the change could not be fully read, since its data does not say when). The 07b
re-validator and 08a's re-tester are each told so in their prompt, beside detect's list. 08a's
verdict is behavioural, so re-testing the failures exercises the fix whatever a list names, and 08c
re-collects the change at its own detect, so gate 2's Browser testing row takes no mark.

Only 08a requests `browserScan` version 1 at detect and after each fix. Its fork-to-working-tree
scan includes deletions and file modes so a staged move from PHP to README.md keeps the PHP
source visible. Other callers keep their existing rename handling. The browser repair decision
requires a complete, nonempty list with measured text edits to existing regular files and no
nested checkout. A missing or failed rescan leaves the earlier list for the prompt alone.

Each path carries the LINES this change wrote (`lines 12-18, 45`, `new file`, `deleted`,
`no line changes (mode or rename only)`). Measured against the task's FORK POINT (above), not HEAD,
because the two execution paths commit differently and only the fork point covers both: single-agent work is still uncommitted at review time (the first commit is
`10-gate-3-commit`), while `dag-executor` commits every issue and merges it in, so a DAG task's
tree is CLEAN by 07b and `git diff HEAD` reports nothing. `git diff <ref>` compares the WORKING
TREE to that ref, so one call covers committed and uncommitted work together. Line numbers come
from the hunk headers' `+` side, which is the file as the agent will read it.

ABSENT is not "unchanged". A path git never saw (an agent-reported file, a diff that could not
be read) carries no note, and both the prompt legend and the scope fence say so explicitly:
the whole file is in scope. Narrowing on a measurement nobody made is the one direction this
must never fail in.

`SCOPE_BOUNDARY` (`packages/shared/src/step/prompts.ts`, re-exported by the worker's
`_scope-fence.ts` and shared with the on-disk agent templates so the inline persona and
the file that OVERRIDES it cannot drift) is therefore keyed on lines, not files:
in scope = the lines the change wrote, the function or block each sits in — an edit's effect is
not confined to the edited line — plus blast radius (callers of a changed signature, consumers
of a changed schema, paths the change makes newly reachable). It used to be "the files this
change touched", which made a pre-existing defect anywhere in a 5,000-line file a blocking
finding against a three-line edit; MEASURED across 102 runs of one task, ~450 blocking findings
sat on legacy code the task never touched, each costing a capped fix round whose fixer then
REWROTE that legacy code (one worktree: 71 dirty files against a plan of 23). Out-of-scope
findings are never dropped, only re-dispositioned — `## INSIGHTS` for the peer/lens reviewers,
`in_scope: "no"` for security, the markdown report for 07b. Verify's phpcs verdict is held to the
same lines (see [Fix loop](fix-loop.md)), through `collectChangedLineMap`: the prompt collector's
caps (20 ranges per file, 100 files) must never decide a verdict, so that map is uncapped, and
every diff file header is read only before that file's first `@@`, since a removed `-- x` line
shows as `--- x`. A binary or mode-only change prints no header and no hunk, so the changed paths
come from `git diff --name-status -z` against the same base, and a path no hunk measures counts
whole: the list cannot tell a mode change from a binary one, so a chmod of a legacy file holds
every violation in it to the verdict. Without that list, or without a base, the map is null and
the verdict unscoped.

An EMPTY change set fails the step (`assertReviewableChange`), at the prompt-build boundary
rather than in detect() so a replayed `detect_output` is guarded too, and always before
dispatch. It used to render a fallback telling the agent to work the change out from the
workspace — which it cannot, so it guessed, and the verdict it returned covered nothing. A skip
would be worse than a failure: at gate 2 a review with no findings is indistinguishable from an
approval. The two ways to get an empty set are reported as different diagnoses, since
`dirtyWorktreeFiles` no longer swallows its own error — a failed scan names git's message, a
scan that ran and found nothing says the implementation wrote no files.

The DAG per-issue reviewer is scoped the same way: its list is the issue's files and the lines it
wrote, measured in the issue's worktree against the integration branch it forked from (the coder's
own list when that cannot be read), under the same report-only fence. A finding the reviewer marks
out of scope goes to its insights and never to the fix coder, so a fix round cannot rewrite code the
issue never touched.

**Review is where a workflow run's time goes, and in DAG mode HALF of it is spent before the
merge.** MEASURED across five runs of one task, per-issue DAG reviewers against total
`06c-dag-execute` CLI time: 184 of 369 min (Opus 5 max), 59 of 109 (Opus 5 medium), 39 of 72
(Opus 5 medium, no plan), 131 of 349 (gpt-6-astra) — consistently ~50%, and the merged result is
then reviewed AGAIN by 07b, 08c, 08c2 and 08d. On the max-effort run that is ~487 of 1,096 CLI
minutes, 44% of the whole run. That per-issue layer is the `sprintReviewEnabled` checkbox on
06-run-config ("AI-review each issue before merge"), default ON.

**Do NOT reach for that checkbox as a cost lever — it is two features under one flag.**
`resolveReviewPhase` (the ~50%) reviews issues that SUCCEEDED, as the merge gate
`runLevelMerge` keys on. `resolveEscalationPhase` (issue-advisor -> replanner) handles issues
that FAILED, costs nothing when none did, and sits inside the same `if (plan.reviewEnabled)`.
So turning review off ALSO turns off failure recovery, and the `coderFailed.length > 0 &&
!plan.reviewEnabled` branch then fails the whole level on one failed coder. Both halves landed
the same day — `e37a39c7` (per-issue review gate) and `79e321ad` (escalation hierarchy) — which
is how they came to share a flag. Neither `dag-review-smoke` nor `dag-escalation-smoke` runs
with it false, so that combination is UNTESTED as well as unsafe.

Splitting them is the fix: escalation always available, per-issue review the toggle. Only then
is the default an empirical question — and what has NOT been measured either way is whether
07b/08c/08c2/08d catch what the per-issue reviewer catches. Retrofitting review onto a failure
is NOT the alternative: it gates SUCCEEDED issues before merge, and by the time a defect
surfaces at 07b, `cleanupLevelWorktrees` has destroyed the per-issue worktrees. The retroactive
path already exists and is the fix loop, in the integration worktree.

Two neighbouring numbers to read before concluding anything from a DAG run: `issueCount` and
`levelCount` (`06b-sprint-planning.output`). Levels are BARRIERS, so parallelism tracks the
level shape and not the issue count — MEASURED, 4 issues in 1 level ran 32 min wall against 72
CLI (2.25x), while 5 issues in 3 levels ran 111 against 109 (0.98x, i.e. the DAG bought no
concurrency at all and still paid per-issue worktrees and merges), and 13 issues in 5 levels ran
215 against 369 (1.72x). A single-issue level is a pure barrier; the leading one is the
deliberate convention-setter, the trailing ones are integrators. No rule here is safe to derive
from those five points — they vary by model and by effort — but a run whose wall time ~ its CLI
time is a DAG that serialised, and that is worth looking at before blaming the model.

**Similar code is reported, not changed.** Every implementing pass is told to leave the same
code or defect it finds outside the task alone and to list it instead: 07 as `similarSites`, the
DAG level coder and the DAG fix coder as `similar_sites`. `ingestReviewRun` reads the fix coder's
JSON for this field and its `concerns`, which reach the ledger. Gate 2 shows the union of every 07
round and every DAG issue as a status row after its checks, and the person acts on an entry by rejecting
with feedback that names it, which reaches 07 as a human directive. A site whose file a round after
its last report edited is MARKED, not dropped (`editedInRound`): that round may have edited the file
for something else, and dropping the site would then hide one still left unchanged. The mark reads
the fix target's `filesTouched` (07's, or a pinned custom target's), the agent's own and possibly incomplete account, so it is a hint and never
proof, and the row says the agent LEFT each site unchanged when it reported it rather than
asserting the site is unchanged now. A manual retry of 07 replaces that round's pass, its reports
included, exactly as it replaces the pass's summary and `filesTouched`: a retry means "redo this
step", the edits the pass left stay visible to every reviewer through the dirty-worktree scan, and
the rerun reads the same code. `quick_bugfix` runs no gate 2, so gate 3 shows the row whenever no
gate-2 decision exists.

The lists are display copy and are kept that way. They are sanitised on the way in and again on
read (`_similar-sites.ts`): a path must be single-line, fence-safe and inside the repository, and
a reason is collapsed to 200 chars. They never enter the task ledger, for the reason
`REPO_IS_DATA_ACTING_LINES` gives: an editing agent's prose relayed into later prompts is how
hostile repository text travels. `task_dag_issues.similar_sites` (migration 0165) is MERGED per
pass rather than written, because an advisor retry re-runs the coder into the same row. The DAG
schema reads a malformed list as `[]` (`.catch`), since a strict field there would turn a finished
coder into `failed_unrecoverable` over a list only a person reads.

**Out-of-scope findings reach gate 2 too.** 08e offers the `## INSIGHTS` lines agents wrote for
this task to act on, but auto-continue pre-answers 08e with an empty pick (`06-run-config`),
`plan_tasklist` runs gate 2 without 08e, and `quick_bugfix` runs neither. So gate 2 lists every
insight nobody picked at 08e in its own row after the similar-sites row (`_gate-insights.ts`), and
gate 3 shows it when no gate-2 decision exists. 08e's picks are subtracted by title and location
across every round, since its `i-N` ids are positions. The row is display copy under the same rules
as similar sites: each field collapsed to one line of at most 200 chars and escaped, the list cut
at 30 with the rest counted, and nothing of it entering a prompt. Both gates project the
loader inventory before persisting detect output: only the five legacy fields (`id`,
`sourceStep`, `title`, `location`, `description`) are stored, each collapsed and clipped to
200 chars. Positional ids retain their pre-filter positions. Inventory identity, pick state
and source references stay out of the gate snapshot; the formatter clips again for older rows.

## Test edits measured during repair

Gate 2 shows repair test records in an informational row; gate 3 loads it when no gate-2
approve/reject decision exists. It identifies invocation, round, pass and immutable before
reference, and shows hashes plus contextual line-diff hunks. LCS strips equal ends before
its one-million-cell safety bound; larger comparisons honestly say too large to diff.
Each hunk has three context lines and a 40-line/6-KiB cap; each pass has an 80-line/12-KiB
cap; the gate caps patches at 240 lines/32 KiB, allocates newest-first and states cuts.
Once that budget is spent, remaining paths keep identities without computing another LCS. Only the latest 30 passes
are loaded as metadata before gate detect persists them; patch text is loaded in form preparation, and the row states that limit. No measured
change reads no change to the classified test paths, not a claim of universal coverage. When a
withheld secret test file kept its size and mode, the pass says so and reads no measurable change
instead, since a same-size content edit to it cannot be seen.
When a pass changes a withheld or denied path, under any status, it stores no content for any
of its files, since a move shows as a delete plus an add and could carry the secret to an
allowed name; the pass keeps its hashes only, and so does every later pass of the task, where
the moved bytes would be an ordinary file's before-image (gate 3's commit excerpts follow the
same rule).

The row inherits the similar-sites trust boundary. Paths are re-sanitised and escaped.
Before patch construction and again before display, CRLF/lone CR become LF and U+0085,
U+2028/U+2029 become visible escapes. The shared CommonMark fence helper measures the
real normalized patch before choosing a longer outer fence. A react-markdown regression
renders hostile CR/fence/link content and proves it stays in the code block; fixing the
fence to three backticks makes that control fail. Patches are display evidence, never a
verdict on weakening and never a gate-decision change.

Only host-measured, re-sanitised paths reach 07b validators and 08c reviewer/refuter seats,
inside their own data fence, capped at 100 paths with omissions and unavailable captures
disclosed. Empty notices add no prompt whitespace. Stored patches, content and arbitrary
record prose never enter a prompt or the task ledger. Capture and content availability
are described in [Fix loop](fix-loop.md#test-edits-during-a-repair).

## Check-tamper evidence

Verification-lessons P1: `_check-tamper.ts` (framework tables, multiset diff, history, display),
`_check-tamper-scan.ts` (git and image reads), `_check-tamper-store.ts` (the event). The scan
itself only observes; whether its flags hold gate 2 is the `checkTamper`
[gate signal mode](workflow-commits.md#gate-signal-modes). `TAMPER_OBSERVE_ENABLED` is a constant, not a setting; false restores P6's repair-only
capture, classifier, gate row and notice, and nothing reads the event. Some P1 changes stay in
both modes: the BEFORE payload keeps `worktreeRel` (finish resolves that tree when set; no P6 site
sets it), begin reads for an existing BEFORE once more, a begin that did not own the invocation
still records `not captured` and then throws `StepSupersededError` so the stale dispatch stops
(P6 went on to enqueue), and finish runs an empty SAVEPOINT scope.

08c's enterprise-only `test-quality-reviewer` maps each changed behaviour to an asserting test
(changed tests first, then existing module tests). It flags no-throw-only assertions,
self-fulfilling mock/stub or self-set-value checks, timing dependence and missing tests for
new error handling. Standard still adds only operational; none/poc add no lenses. Like the
other lenses it reports the change as written, uses `SCOPE_FENCE_INSIGHTS`, and sends blocking
findings through the existing refuter panel, `review_findings`, gate 2 and fix-loop diagnosis.
It never runs in 08b. The lens excludes every check-tamper class, deriving its list from
`TAMPER_CLASSES` in `_check-tamper.ts`: added skip/focus markers, added fixed waits, added or
raised retries, deleted or renamed-away tests, a static net drop in test declarations,
lowered coverage thresholds and edits to check-defining files. A flagged test may have a separate
assertion defect; only that different defect belongs in the lens finding.
Enterprise 08c dispatches six parallel seats (peer, security and four lenses) against the
default `MAX_PARALLEL_AGENTS_PER_TASK` cap of five, so one reviewer waits for a slot.
That wait adds wall time only, with no extra spend beyond the added test-quality lens;
standard's cost is unchanged.

The api's seat pickers and the task list's usage strip list a lens only where the task's stored
level dispatches it: `codeReviewSeatRuns` (`@haive/shared`), which 08c also dispatches by. The
level is null, read as none, until it is set, mostly by 06-run-config, so no lens is listed before
that; with no task every seat is listed. 08d's adversaries follow the same rule
(`adversarySeatRuns`): 2 at poc, 4 at standard, 6 at enterprise, none without a level. 08d is
skipped at none or with no level (`adversarialQaRuns`, its `shouldRun`), so it lists no seat there,
its PoC verifiers included. 08c's
refuter seats are listed only while the admin's refutation pass is on and runs its full panel of
three lenses (`refuterSeatRuns`, which 08c also picks its lenses by): fewer lenses run one generic
refuter on its own seat (`refuter`), listed only then, and a failed settings read lists every seat.
A 08c whose detect has run is listed by the settings it stored there, which the run prefers to the
live ones. 08d's PoC verifier seats follow the same two rules for its verification pass
(`verifierSeatRuns`). Its generic verifier has a seat too (`qa-verify`), listed whenever the pass is
on: 08d asks it about every advisory finding with a proof, whatever the lens count. Each
lens has an onboarding preset and agent spec, and a
repository's `.claude/agents/<lens>.md` takes precedence over the persona in 08c, so a change to a
persona changes its spec too. The JSON reply shape is the exception: every 08c reviewer prompt says
its reply contract applies regardless of an agent definition, since the specs prescribe their own
output section. The simplicity and test-quality presets came after the other two; a repository that
recorded its agent choice before them is not offered them at upgrade (`applies` keeps to the
recorded list), so 08c runs those two lenses there on its own persona, as before.

When on, P6's begin and finish capture every writing pass, first authors included: a step whose
LLM spec needs `file_write`, a step with `editsCodeOrTests`, a fix consumer, the retry-AI fix
agent, a fan-out agent dispatched with `file_write`, a DAG level coder, the DAG review coder and
the DAG merge-fix agent. Every begin states whether its pass is a repair (`repairPass` is a
required argument). These added passes are captured only for a task with a fork point (the
`01-worktree-setup` base branch); P6's own repair passes are captured as before, fork point or
not, and their scan reads `unknown` with the reason `no fork point`. A required capture write at a
P6 site still refuses dispatch; a site P1 added warns and continues, at begin and at settlement.
When on, a BEFORE also records `repairPass`: settlement refuses on an error for a repair pass or
an older row without the field, and warns and continues for a recorded first-author pass at a P6
site; that warning path writes the pass's `not captured` after reference best-effort, so the task
is tainted as for an abandoned pass (if that write fails too, the pass continues untainted). A
begin that lost ownership refuses (`StepSupersededError`); a settlement that lost ownership publishes only the unavailable, task-tainting
after reference, and the caller's own ownership check refuses. After P6's after-manifest, the host scans the
change against the fork point: `git diff --name-status --no-renames <fork>` plus untracked files
name the candidates, filtered to test-evidence paths (`isTestEvidencePath`). The fork side is
read by one `ls-tree` with literal pathspecs and one batched `cat-file`; the working side is P6's
held-descriptor image. Limits: 1,000 candidate paths, 16 MiB of bytes, 100 flags per pass and one
20 s deadline for the whole scan. A deadline, a git failure or an unreadable input reads as
`unknown` with a reason, never as clean. A denied (secret), non-regular or oversize path, and text that is not valid
UTF-8 or holds a NUL byte (a UTF-16 file, for one), counts as unavailable and keeps only the deletion and check-definition flags, which git proves without bytes.

Flags carry class, API, file and line: skip and focus markers, fixed waits, added or raised retries,
deleted test files (git `D` status only; a rename is a delete plus an add), a static net drop in
test declarations, lowered or removed coverage thresholds (for a negative Jest cap: a larger
magnitude, or zero; embedded ones in `package.json` and `vite.config.*` too; a removed threshold
reports line 1, one moved unchanged does not flag; a removed match counts in any file the coverage
scan reads, so a deleted `lines: 5` object in a test that mentions coverage flags too), and edits to
check-defining files (CI, test, lint and coverage configs, test and lint scripts, personas,
AGENTS.md / CLAUDE.md, skills).
APIs live in one named table per framework (Jest, Vitest, Mocha, Playwright, Cypress, PHPUnit and
Pest, pytest, unittest, Go, RSpec, JUnit, .NET), keyed on API names; messages are never matched.
Pest's `->skip()`, `->skipOn…()`, `->skipLocally()`, `->todo()` and argument-less `->only()` count
only in a Pest declaration chain (after a closure end, or an `it`/`test`/`describe` statement), so a
query's `->skip(10)` or a collection's `->only([...])` does not flag. A PHP test declaration is a
PHPUnit method or annotation, or a Pest `it()`/`test()` call with a description or an `arch()` call
at the start of a statement, comments and string bodies aside; a bare `test()` is the running test
case and is not counted. The JavaScript, TypeScript and Ruby counts skip comments and string bodies
too. In JavaScript and TypeScript a method call, `RE.test(v)` for one, is no declaration, except
`test` or `it` on a test context or runner (`t`, `st`, `tt`, `Deno`, `QUnit`, `globalThis`).
Occurrences compare as multisets of the fork side against the working side, so moving or removing
an existing marker never flags; retry settings compare by their maxima and a value stops at a
comment (`//`, `#` or `/*`). Key-style retry settings (Vitest's `retry:` and a `retries` key) are
read only in runner config and setup files, `vite.config.*` included, so a test of
an application's own retry option does not flag; call-style APIs (`jest.retryTimes`,
`vi.retryTimes`, Mocha `this.retries`) are read in every JavaScript test source too. There a
`retry` or `retries` key also counts where it sets a test: the options object that is a
declaration's second argument (`it('name', { retry: 2 }, fn)`, Vitest's `{ count }` form
included) and `describe.configure({ retries })`. In `package.json`, the `retries` and `retry` keys
of the `jest` and `mocha` blocks are compared too. A literal `0` in any retry setting, Cypress's
all-zero `retries` object included, turns retries off and is not reported; NUnit's `[Retry(0)]` is
the exception, since it counts attempts and the test then never runs. A
`vite.config.*` is test evidence (captured and scanned) but not a check-defining file, so a plugin
edit does not flag. Every source test the classifier knows, Cypress `*.cy.*` files included, is test
evidence as well. P6's own row, notice, counters and patch budget see the legacy test-evidence
paths only (`isLegacyTestEvidencePath`).

One `verification.check_tamper` event per task (a deterministic id, updated in place under a
per-task advisory lock inside P6's invocation, step, task transaction) keeps the latest 30 passes.
Each pass keeps only the flags it introduced, at most 100, with omitted counts; a per-flag
occurrence high-water mark, keyed on file, class, API and a setting (for a marker its normalised
text with its trimmed line, read within 200 characters either side; for a retry its value; none for
the other classes), outlives the window, so a
later pass re-showing a marker does not take it over. A pass whose P6 after reference already committed is settled: a lost reply, replay or
restart never rescans or re-attributes. Activity hides this event and P6's capture events: the
gate rows are where a person reads them.

Gate 2 shows one informational row, "Check tamper observation" (OBSERVE); gate 3 shows it when no
gate-2 approve or reject exists. Newest pass first, capped at 32 KiB / 240 lines with the cut
stated; detect persists only the displayed records plus counts. 07b validators and 08c reviewer
and refuter seats get the flagged paths only (re-sanitised, in a data fence, at most 100, with
unavailable and omitted counts), never content. A flag is evidence, not a verdict: approval is
unchanged and a skip the spec asked for is legitimate. Enforce, a flag blocking approval until a
person accepts it with a reason, is a later owner decision (plan D5).

Blind spots: lexical only, no framework is run; P6's skipped trees; a merge-resolver LLM merge is
not captured; a retry option anywhere else (`.each(table)('name', …)`, a third argument, a nested
object before the key) is not read; a Pest chain whose arguments hold a closure with a body is not
read; a commented-out PHPUnit, Python, Go, Java, Kotlin or C# test still counts as declared, and
JSX text counts as code; a settlement whose transaction failed and was swallowed leaves that pass out
of the tamper row (P6's row shows it as not captured). Rollback:
set the constant false; the event rows stay unread. No migration.

## Implementation change sizes

`@haive/shared/change-size` is a server-only subpath, absent from root and web-safe barrels.
The asynchronous initializer loads `web-tree-sitter` **0.27.3** (MIT, published 2026-12-14)
and precompiled grammars from `@vscode/tree-sitter-wasm` **0.3.1** (MIT, published 2026-04-07).
Both versions are exact lockfile pins, with no install-time native build. The runtime and the grammar
package move independently while the runtime still loads the grammars' ABI (14 and 15): before the
0.27.3 bump all 16 bundled grammars were loaded and parsed under it, and `CHANGE_SIZE_DEPENDENCIES`
stamps both versions on every `change_size.measured` event. The worker's production
COPY steps retain the root pnpm store and shared package dependency symlinks, including WASM.
Initialization can also take runtime/grammar bytes. The initialized calculation takes only file
paths and base/head text or bytes, uses loaded grammars and performs no filesystem IO.

Metric version **1** supports Python, PHP (including `.module`, `.inc`, `.install`, `.theme`, `.profile` and `.engine`), JavaScript/JSX and
TypeScript/TSX. Its projection counts statements, declarations, expressions, comparisons, names,
literals and an `EndBlock` after each statement/class block. Python assignments avoid counting
an expression-statement grammar wrapper twice; comprehensions include their loop/filter clauses.
PHP variables count once, without the nested name wrapper. JavaScript/TypeScript declarations
include declarators; syntax-only parameter/argument wrappers and punctuation do not count.
Interpolated strings retain expression names. Simple string quote delimiters, comments and
formatting do not count. Literal/name replacements add one and delete one; structural churn
ignores their values. This is Haive's syntax metric, not Python AST parity or a cross-language
ranking. The pinned `has_negative` fixtures count 21 units for the loop and 14 for the generator.

Myers alignment gives minimum added/deleted counts; net is added minus deleted and churn is their
sum. Above 512 edits or one million alignment operations, monotone unique-line anchors approximate
unmatched spans as replacements and set `approximate` on the file and total. An empty side after
trimming equal ends gives an exact insertion/deletion count regardless of the edit budget. Input is capped at
1 MiB per side and 100,000 units; parsing cancels through a progress callback after 250 ms.
Invalid UTF-8, binary input, syntax errors, missing grammars, unreadable bytes and exceeded parsing
limits yield a null file result. Unsupported extensions yield null without reading their bytes
or spending the host byte budget. The total's `nullFiles` exposes those holes; its numeric sums
cover only measured files.

The host reader starts with `collectImplementationFiles` (which delegates to `collectChangeSet`),
including reported files, committed DAG changes and dirty/untracked additions. A measurement-only
`git diff --name-only -z --no-renames <frozen-base> --` supplements that list with every tracked
path changed against the frozen task base, including uncommitted removals and a staged move's
old path. Together with the collector's dirty/untracked paths, this covers both sides of staged
and unstaged moves. A file move counts the old file's full unit projection as deleted and
the new file's as added: an unchanged three-unit file gives added 3, deleted 3, net 0 and churn 6.
This is separate from renaming an identifier, which replaces one unit.
It excludes test paths, documentation,
generated markers/names, declaration files, lockfiles, vendored dependencies and build output, and
lists touched and excluded paths. Path exclusions split the path once, use a set of segment
names and linear basename checks, including generated/minified names with dotted suffixes.
Header-based generated exclusions read the base, or the head
for an added file, so adding a marker to existing implementation cannot hide its change.
The inherited 100-file scope cap, a normalized measurement path union over 100 files, or a failed
scope scan makes the whole measurement unknown. A failed supplemental diff is a retryable unknown
and leaves no frozen attempt record. An aggregate byte budget is 16 MiB.
The reader's direct `merge-base`, measurement `diff`, `ls-tree` and `cat-file`
calls each have a 10 s timeout. Scope-collection git calls inside `collectImplementationFiles`
and `collectChangeSet` keep `gitExec`'s default short timeout (10 min). All use hardened git; base
blobs are read by object id, and working bytes use fs-safe reads anchored at the repository root
while the integration directory stays held. Reported paths are normalized with `toSafeRel` and
deduplicated before reading; an invalid name contributes one null file. No measurement runs
inside the agent sandbox.

`07a-code-simplify` records `changeSizeBefore` at detect and carries `changeSize.before`,
`afterSimplify` and `afterFixup` in output. Each pass measures the diff against the frozen task
fork point, not against the preceding pass. The fixup size stays explicitly unknown if it has
not run. Measurements retain a base commit and a canonical hash over sorted path/base/head byte hashes,
including untracked working bytes and explicit entries for exclusions and coverage gaps. Committed
measurements also bind base/head tree OIDs, so unread unsupported bytes remain identified by their
tree pair. No source contents are stored.

Versioned `change_size.measured` task events retain attempt evidence when output is reset. Their
deterministic primary keys include task, step row, round, rerun generation, invocation, pass and
phase. Detect has no invocation yet and uses the attempt's before key. After records retain the
before event reference and before measurement. A primary-key conflict keeps the first record;
a replay reads it before measuring again, including when the first measurement was unknown.
Counter loading is lazy, so a missing dependency cannot break the step registry import.
Import/initialization failures have the distinct reason `Change-size counter unavailable.`.
They and other environment/failed-scan faults return a retryable unknown without inserting
an attempt row, so a later call can measure. Original errors are logged through structured
`err` diagnostics. Per-file containment refusals and confirmed absence remain file-level results;
other read or git failures make the whole measurement unknown. Cancellation is checked per file
and before persistence, and `TaskCancelledError` passes through every catch without freezing
a partial measurement. Other measurement or retention failures leave an explicit unknown and
do not change the simplifier result, its fixup routing or the step's success/failure. Reverting the implementation
removes measurement writes; existing additive jsonb keys and event rows can remain harmlessly.

Gate-3 delivery preparation uses the exact commit SHA returned by commit/recovery, never a later
HEAD for a committed delivery. Parser initialization, writer reads and measurement share the 30 s
wait deadline; late work cannot persist an event. Preparation remains unaccepted in memory until
owned finalization writes the version-2 `change_size.delivered` envelope in its transaction.
The server-safe `delivered-size` contract requires an explicit unknown reason and retains partial
and approximate flags; these totals are observational and cannot enter complete/exact headlines.
Deterministic event IDs bind task, epoch, step row, round, generation, outcome and delivery SHA; replay
keeps the first record. Worker/API resets append a structural delivery invalidation in the reset
transaction, preserving the old event. Latest terminal unknown/invalidation suppresses earlier
measurements. Earlier unversioned delivered events have no measurement consumers and do not prove
acceptance. See [Delivered change size](statistics.md#delivered-change-size) for eligibility.
