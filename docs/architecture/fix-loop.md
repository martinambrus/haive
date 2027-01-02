# Fix loop

Automatic repair diagnoses from 07b and 08c contain only unresolved high or critical findings
in project-owned code. Medium and low observations stay visible at gate 2. Host-classified
upstream findings are report-only, even when newly reachable or labelled in scope by a reviewer.
07b stops its local validator/fixer loop when such findings appear. Infrastructure defects are
never repair assignments; a blocking failure requires a user decision. A reproduced contributed
module failure can be resolved with the minimal package-manager-applied patch under the task
boundary, never by committing edited dependency source.
Older persisted validation outputs without structured issues remain report-only on replay;
a verdict and prose summary alone cannot establish a high/critical repair assignment.

A step after 07b and before gate 3 that declares `editsCodeOrTests`, or any custom prompt step,
sends the task back through validation when it succeeds and the final change differs from 07b's
stored snapshot (`queues/validation-recheck.ts`). Prompt capabilities select a provider. Omitting
`file_write` or even `tool_use` leaves the provider's shell able to edit a writable worktree.
Fresh 07c and 07b rows run at the next round without spending a fix round.
A `validation.recheck_requested` event records the return address so a restart or Retry resumes
after the late step. A validation fixer that changed the root `.ddev/` tree, or a 07b whose
snapshot could not be read, hands off to 07c and then 07b the same way. Those hand-offs are bounded
per task by `maxFixRounds`; at the bound, or when the run list has no 07c before 07b, ordinary
verdict routing applies, with its cap, oscillation guard and escalation. A final snapshot that
cannot be read after two attempts fails the step retryably (`ValidationSnapshotError`).

A downstream step that finds a blocking defect returns `loop_back` instead of failing: the
queue bumps the round, records the diagnosis as a `fix_loop.requested` task event and
re-enters at `FIX_LOOP_TARGET_STEP_ID` (`_fix-loop.ts`), which is `07-phase-2-implement` and
is HARDCODED. Nine steps emit one (07b, 07c, 08, 08a, 08b, 08c, 08d2, 09), and 07 is the only
reader of `loadFixLoopDiagnosis`, so a round in which 07 does not run is a round in which
nobody reads the defect.
`recordFixLoopRequest` and both escalation gate builders scrub worker storage paths through `scrubWorkerErrorPaths`, preserving relative and container repair paths.

A task pin may name a module step as the fix target instead (see Task types); every gate admits it when the step is a capable module step on a static pinned run list. The router then resolves that step in place of 07 and fails the
task before any reset when it is unregistered, is not a module step declaring the pinned
`fixConsumer` version, is off the run list, or belongs to a module that is deactivated or
whose schema setup failed. The round is not entered then: a `loop_back` records no
`fix_loop.started`, a gate Continue no `fix_loop.continued`, and neither resets a step or spends
a round of the cap. The oscillation and cap legs record the next round's request before the
router runs, so a refusal after them leaves that request behind. A module whose schema is still
being set up routes, and the advance parks as it does for any module step. The step reads the
defect through
`ctx.host.loadFixLoopDiagnosis()`, which is null unless a request of the current START is recorded for
its own round: `round > 0` is also true after a revise-loop fork, so it never decides a fix round.

A request belongs to a START generation. `claimTaskStart` writes the `task.running` event in the same
transaction that claims the task (`queues/task-queue.ts`), and every `fix_loop.requested` carries that event's id as
`startEventId`. A stamped request counts only when it names the task's latest `task.running`, so a request
left by an earlier START cannot make a revise round look like a fix round. A request recorded before the stamp
existed has a missing or null `startEventId` and counts at its round under every START, as it did before: those tasks keep the
old cross-START exposure until they finish, rather than skip a fix round at deploy. One predicate decides it for
every fix-round reader: `isFixRound` (07's DAG `shouldRun`, a pinned target's run decision and repair read), guard
decisions, the diagnosis read and the gate-directive lookup. The history readers (prior-round context, same-check
repeats, honored constraints, oscillation, the round cap and the task-history digest) still read every generation.

A pinned target is never skipped, as 07 is not: the api refuses Skip on it (`canSkip` is false),
boot rejects a step that declares `fixConsumer` together with `allowSkip` (`fix-consumer-skippable`),
and at a round a recorded request of the current START entered its own `shouldRun` cannot skip it (07's `shouldRun`
answers true there for the same reason). Round 0 keeps the step's own run decision.

Recovery addresses a round as (task, step, round) at an epoch, never by step id: resets, step
ownership, Retry and Resume, the boot passes, the stalled sweep and dead-task revival treat a
pinned target's round as 07's. `custom-fix-recovery-db.test.ts` (worker) and
`custom-fix-retry-db.test.ts` (api) run both targets through the same scenarios and require
equal traces. The one target-sensitive check is the dead-task judge, which also refuses a pinned
target this worker cannot run (see [Worker restarts](worker-restarts.md#dead-tasks)).

An unroutable target's failure UPDATE refuses `failed`, `cancelled` and `completed`
tasks in the same statement as its epoch check. Stop does not move the epoch and
can leave a finished source row owned, so the row lock alone cannot protect its
failure. A late loop-back or Continue keeps Stop's diagnosis and completion stamp,
including the stamp used by Stop attribution and settlement re-drive, and records
no new unroutable event. The shared `writeTaskFailed` enforces this for every caller,
including an unqualified `markTaskFailed`, a missing revise target and gate Abort;
recovery must reopen the failed task before a fresh failure can replace it.
Retry remains the explicit revival path; Stop needs no epoch change.
If a gate Continue picked up an already-failed task and its target cannot run,
the gate closes while the original failure text and completion stamp remain.
No new `fix_loop.unroutable` event or replacement explanation is written to the
failed task. This deliberately preserves the first failure and its settlement
identity; the routing refusal remains in the worker log, and Retry still works.

**The target is fixed; what varies is whether 07 runs.** In DAG mode
(`06b-sprint-planning.output.mode === 'dag'`) 07 used to skip at EVERY round, so every
loop_back wrote a diagnosis nothing consumed and re-ran the whole review chain against
unchanged code until the round cap. MEASURED on task 681f0f99: 07 `skipped` at rounds 1-4,
three `fix_loop.requested`/`fix_loop.started` pairs all sourced from `08b-test-management`,
none consumed. That was permanent, not transient — the loop enqueues only the target and the
forward walk never goes backwards, so 06b never re-runs and its round-0 mode stands for the
life of the task. `shouldRun` splits by ROUND instead: `06c-dag-execute` owns the initial
build (round 0 still skips), 07 owns every fix round. Learned guidance follows the same split:
lessons are approved against the fix target, so the DAG coders of `06c-dag-execute` read them
under 07's step id (`augmentDagCoderPromptWithLearnedGuidance`), never under their own.

Repointing the target at `06c-dag-execute` is NOT the alternative, for four structural
reasons. `resolveDagPhase` derives its cursor as `levels.find(l => l.checkpointedAt === null)`,
so after a successful build every level is checkpointed and it resolves without dispatching an
agent; the per-issue worktrees were removed at checkpoint; `buildCoderPrompt` has no diagnosis
channel; and `PATH_REQUIRED_TARGETS` (`execution-paths.ts`) is a `Record<string, string>` that
cannot hold two targets for one emitter. (`_prompt-defect.ts` lists its guidance sources
separately and attaches their guidance to the task's fix target.) The tree a fix pass must edit is `01-worktree-setup`'s integration
worktree in BOTH modes, which is exactly what 07 already uses.

A module or prompt step's `DataEdgePlanError` is an input/plan failure, never an implementation repair
assignment. The runner excludes it beside `StepOutputContractInvalidError` before consulting
`fixLoopOnError`, whether the required-input pre-dispatch check or the module's own
`ctx.host.loadRoleOutput` raises it. The step fails and 07 is not reset. A prompt producer in structured-output mode uses
`StepOutputContractInvalidError` for an oversized reply, missing/invalid raw JSON envelope, version mismatch
or invalid contract data; even an error-loop hook cannot turn it into an implementation repair.

`CliLoginRequiredError` also bypasses `fixLoopOnError`: the failed step keeps its structured
inline login hint, including a direct plugin-install apply that uses no CLI invocation handler.
`CliAuthRetryableError` instead parks that direct path in `waiting_cli` with the normal idle
marker and queues a same-step advance after 30 seconds. It spends no fix round. Queued CLI,
mining and DAG admission waits use the free transient-retry policy documented in
[Sandbox](sandbox.md).

**A round must not be spent on a failure no agent can repair, and that verdict has to be
reachable without a human.** `08b-test-management` is the worked example. Its fix loop is
driven by `testsPassed`, and `null` there means "not a defect" — `fixLoop.evaluate` returns
nothing, so no round is spent and a `degradedNote` reaches the person instead. Two guards
produce it, and they cover different classes: the enumerate guard (`buildCollectCommand`, a
`--list` whose non-zero exit means the runner loaded nothing) catches a LOAD failure, while
`classifyTestEnvFailure` (`_test-env-guard.ts`) reads the RUN's own output for an ENVIRONMENT
failure. The second exists because the first is structurally blind to it: Playwright builds its
list task set without `createGlobalSetupTasks`, so `--list` never runs globalSetup — MEASURED,
a container with no browser binaries listed 50 tests and exited 0 while the real run died at
`chromium.launch()`, and five consecutive fix agents each re-derived that diagnosis and wrote
it to a field nothing read. The classifier keys on error IDs Playwright raises itself
(`registry/index.js`'s "Executable doesn't exist at", `registry/dependencies.js`'s "Host system
is missing dependencies"), never on the decorative install box beside them, and claims nothing
for a framework whose output has not been measured. It applies from pass 0, unlike the
enumerate guard — a browser missing from the container is never something the tester's own
first pass could have caused.

`08a-browser-verify` keeps an executed browser check failed when the worker measures a main
document HTTP 5xx on the selected runner page and the complete change consists of ordinary
edits to root README or CHANGELOG prose. `_browser-env-guard.ts` checks the evidence. Both paths
require complete, nonempty DDEV logs for a 5xx, except for an explicitly omitted database. A partial read still supplies fatal diagnostics. Before accepting a match, 08a searches tracked files in the task tree
for the changed basenames, excluding those files and Markdown, text and reStructuredText files
(`.md`, `.txt`, `.rst`). Only a clean no-match permits the verdict. A tester's blocked navigation must match the request
and status measured during preparation. On a tester pass the health probe supplies its own
measurement. An error page or log alone cannot establish cause. The worker records the reason,
source, status and matching failure indices in `environmentFailure`. Only a match covering every
failure stops both repair loops. Gate 2 shows FAIL with the reason and defaults to Reject.
A mixed report keeps every failure at the gate. The fixer prompt and diagnosis give the measured
status as context and list only unresolved failures for repair. A fixer pass keeps all failures
without exclusions until a re-test establishes a new verdict.

A failed 08a tester pass can also establish `base_reproduced` on an
app-runner project. This covers a single blocked read-only GET or the failures from one
health probe. Before booting the base, the worker checks the first fresh task sample
against the digest of the original probe's normalized title and body. At the character limit the
worker compares only the prefix through the last complete token. A missing digest or a
prefix that cannot be aligned makes replay inconclusive. For a later navigation reported
only by the tester, every sample must contain all distinct cited project paths and positive line numbers, with exact case.
At least one must remain after excluding hosts, URLs and installed code. An unknown absolute root,
an unsupported source path, an ambiguous Drupal layout or an unparsed source or template extension followed by a digit within 32 characters makes confirmation inconclusive, except when the digit belongs to a recognized query value, HTTP status or product version.
If a citation looks like the suffix of a path containing spaces, the worker refuses the tester report or skips that frame in a page sample.
A named exception must also agree. The worker resolves the
fork point from the latest 01 output and the held task tree, with no fallback to HEAD.
Verified Git blobs and executable bits go into a private directory inside the disposable
runner. The export refuses links, submodules, missing objects and trees over 50,000 entries
or 512 MiB of file data. The runner uses the task runner's image ID, recorded install and
launch commands and internal port. Installs use the same default bridge as the task runner.
The replay has no sandbox network, published ports, task database or checkout mount.
Cancel aborts the task's replay even during startup. The owner releases admission after
bounded teardown. Cancel and the CLI boot and shutdown sweeps exclude replays from
generic removal. The replay sweep checks the install, task, attempt, expiry and name
before removing an orphan by full ID with its anonymous volumes (`docker rm -f -v`).
If the bounded wait for a create reply times out, cancel checks for the orphan and the periodic sweep catches it if it appears later.
Untracked configuration such as `.env` is absent from the base tree, so apps that need
it end inconclusive.

Two pairs of responses on the same boots must agree on destination, exact status and a
digest of the whole page body after normalization. A body that reaches the 64 KiB cap
or any difference between normalized bodies makes the replay inconclusive.
The failed check and screenshots stay at Gate 2,
which defaults to Reject and names the short base SHA when automatic repair stops.
A healthy base keeps the repair path. Inconsistent or generic responses, unavailable
capacity and a ten-minute deadline also leave routing unchanged. On DDEV, for a failure
that would otherwise be eligible, the worker records one skipped `browser.base_replay_finished`
event per START saying replay is unavailable, and leaves the START's claim unspent.
When the task text names the request path, an exception name or source location on the
failing page or in the tester's report, the worker records the reason as inconclusive
(skipped on DDEV, which is classified first) and leaves the claim available. The first fresh task sample can reveal such a match.
Every pre-boot exit leaves the claim unspent, including an unavailable fork point or
a capacity refusal. A later eligible round can retry even the same failure.
The worker commits the claim at the start of boot, at most once per START.

`08-phase-5-verify`'s lint follows the same rule. A missing `vendor/bin/phpcs` (exit 127, as on a
site with no composer.json) and a phpcs run that used its whole 600 s cap read as NOT RUN with a
note, never as a failing check: no fix round can install a linter or speed one up. Gate 2 still
shows such a check as a NOT RUN row with its note and does not pre-select Approve, and the learning
step names it beside "passed": 08's own verdict counts only what ran. Only the clock tells a DDEV
kill from an exit 1, so the step times the flagged run rather than reading its exit.
Tests 08b wrote or changed that have no verdict get the same NOT RUN row and do not pre-select
Approve either, whether its run found nothing runnable, did not start or finish, or was turned off
on 08b's form. The canonical status reads `not-run` for them and for a pass that wrote no test
alike (`test/canonical-check-result-contract.test.ts` pins it), so gate 2 tells them apart by the
written count; a skip or a complete pass that wrote no test keeps its INFO row and the default.
Any DDEV slot that fails because its runner went away reads as NOT RUN the same way, since no agent
can bring the runner back: `execSlot` reads the runner's lifecycle before the run and again after a
non-zero exit (`ddevRunnerLife`), and a runner now gone or stopped, or one whose `StartedAt` moved (a
`docker restart` kills the exec and is up again by the time anyone looks), counts as lost. A probe
Docker could not answer says nothing, so the failure stands.
And the verdict itself is scoped to the change: phpcs keeps its own file scope and also writes its
JSON report (`--report=full` first, since the first `--report*` flag replaces the console report,
then `--report-json` and `--basepath`) under `.haive/verify/`, which gate 3 never stages, and only
an ERROR or WARNING at a line the change wrote blocks (`_lint-scope.ts`, over the uncapped
`collectChangedLineMap`). MEASURED on a Drupal 7 clone: a change adding only clean code had blocked
on 35 violations already in the module. The diagnosis lists one `path:line` per blocking violation
and the count of pre-existing ones, telling the fixer not to clear them. The report is read whatever
phpcs exits with: a project's `ignore_errors_on_exit` or `ignore_warnings_on_exit` makes it exit 0
over violations. When the report cannot be written or read, the exit code decides as before: exit
0 passes as it is, and any other exit runs the original command again and keeps its verdict, marked
"lint verdict unscoped". A project lint script (composer or package.json), whose arguments and
output Haive does not control, is always unscoped, so those two settings decide its verdict. The trade-off: a change that makes an UNCHANGED line violate (an
import it stopped using) counts as pre-existing and does not block.

A root package.json lint script used to hide phpcs: lint was ONE slot, and the JS script won. When
`lint` resolves to a package.json script, verify now also resolves `phpLint` (a composer lint/phpcs/cs
script, else phpcs.xml) and runs it as a second lint with its own scoped verdict, its own `### php
lint failed` section and its own gate-2 row. The one `runLint` checkbox covers both. A repo with a
single lint runner gets no `phpLint` key, so its detect, output and gate rows are unchanged, and an
old persisted payload reads as one lint.

Detection searches only the workspace ROOT, so a repository can declare its own commands on its
Tooling page (`repositories.verify_commands`; `applyDeclaredCommands`). Per slot: a key left out
keeps detection, `null` turns the slot off, and a string replaces the runner. A declared or off lint
replaces both lint slots, `phpLint` included. A declared command runs as one shell string, `sh -c`
on the host and `ddev exec --raw -- bash -c` with the string quoted once in DDEV, so nothing in it
expands in the runner's own shell. Its verdict is unscoped, like a project script's. A declared
command whose own program cannot start reads as NOT RUN with a note, since it is a repository
setting to correct, not a defect a fix round can repair. An exit 127 or 126 alone does not prove that,
since a script that started can pass either through, so after one verify probes the command's first
word in the same environment (`command -v`, and `-x` for a path); only a probe that fails makes it NOT
RUN. A first word that is not a plain program name proves nothing, and the exit stays a failure. A failed declared test is checked for
Playwright's own missing-browser errors whatever 08b detected, since it may drive Playwright from a
directory 08b never looked in; browser provisioning still follows 08b's detection. Gate 2 lists a turned-off slot
as off, never as a missing runner, so it raises no "Tooling below the root" row, and every
root-only notice ends by pointing at the Tooling page. `06-run-config` shows the declared commands.

**A check that could not run is NOT RUN, never failed and never passed.** A task worktree starts
without `node_modules`, so a Node check stopped at a missing binary and opened a fix round
(MEASURED: `turbo` not found, exit 254). `_node-deps.ts` installs once before the checks when the
workspace has a `package.json`, a lockfile and no `node_modules` or `.pnp.cjs`, for a package
script or declared command in 08 and an npm, npx, pnpm, yarn or bun run in 08b, through the slot's
own runner, limits and egress. 08b's detect-time probe for a missing `.env` installs the same way
first when the task's DDEV runner is already up and serving, so such a task still parks at the form
rather than spending a tester and a fixer pass; a failed install skips the probe. It leaves the committed tree as it was: root manifests and lockfiles
are restored, and `node_modules` and `.pnpm-store` go into `.git/info/exclude`, since every commit
stages with `git add -A`. It takes the package manager's default store, so a later agent's
`pnpm add` finds the store `node_modules` was linked from. When it fails, its `node_modules` is
removed and each check that needed it is NOT RUN with the same note, so no round is spent. A worker
restart during the install leaves a partial `node_modules`, which reads as installed. A check whose
process was killed (exit 137, usually out of memory) or aborted (exit 134, which Node reports at its
heap limit) is NOT RUN on both runners, except a 137 from a DDEV run that used its whole time budget,
where the kill is the deadline's own. MEASURED on T858: the worker's typecheck needed about 3.8 GB
against a 2 GB sandbox heap, and the fix round its 134 opened could change nothing. A host timeout,
or a wrapper that reports the abort as its own exit 1, is exit 1 and
stays a failure. Canonical verify output with such a check reads `incomplete`, not `passed`.
A package script runs with the root lockfile's manager in 01a's order: pnpm, bun (`bun.lockb` or
`bun.lock`), yarn, npm. On DDEV a manager the web container lacks is NOT RUN; its note suggests
`corepack_enable` for pnpm and yarn, never for bun, which corepack does not provide.

08b's CREATE prompt keeps the project's test type as the default and suggests property tests
when the code and available tools fit. It allows a new test dependency only when nothing installed
covers the need, and asks the writer to install it and update the lockfile: the host installs
nothing for a package added while `node_modules` is present.

**08b picks the runner per changed test file.** A monorepo's unit tests belong to their packages,
while detection sees only the root. For each JS or TS file, `runnerForFile` walks up from it to the
nearest directory below the root that declares a runner: a config file, a `package.json` `jest` key,
or a runner that `scripts.test` runs. A dependency list declares nothing. The file's own import of
`vitest`, `@jest/globals` or `@playwright/test` (never an `import type`) chooses; a file importing
none is Playwright's when it imports a `test` from somewhere (Playwright has no globals), else the
first declared of vitest, jest, cypress and playwright. A declared runner runs in that directory, or
at the root when only the root has its config. A runner the directory does not declare, or a file
under no declaring directory, takes a root config of the runner the file names, else the
repository's primary runner, so a repository with one root config and no declaring subdirectory runs
as before. Each runner and directory is one command. The step failed if any command failed, passed
only if every group ran and passed, and is otherwise NOT RUN with each group's reason. Dependencies
are installed at the workspace root only. The patterns that read a test file and test output stay
linear, since a repository writes both.

**A Playwright web server that cannot start runs no test**, so 08 and 08b report NOT RUN and no fix
round starts. `classifyTestEnvFailure` reads Playwright's `Error:` line naming `config.webServer`
(volatile wording and the only signal, since it exits 1 either way) and only when no summary line
shows that tests loaded; `config.webServer.command cannot be empty` and any unrecognised failure
stay failures. A change that stops the app booting lands here too, so the note asks for that check.

`repositories.checks_in_implementation` is a per-repository opt-in, default off (HC-P1 measured
form). At fresh dispatch, 07's initial and fix prompts include 08's resolved commands only for
non-DDEV integration-worktree invocations, including DAG-mode 07 FIX passes in the worktree
that 08 checks. Only 06c's per-issue DAG coders are excluded; their prompts stay unchanged.
Off or DDEV preserves 07's prior prompt bytes. `_impl-checks.ts` uses 08's `resolveSlots` and
`applyDeclaredCommands`, honours the task's verify switches, lists unavailable slots as NOT RUN,
and fences repository command data. A fix pass also names the last completed earlier 08b test
command. 07 output records `implChecks: { included: boolean, slots: number }`; slots counts runnable
verify commands (supplemental PHP lint included), not the last selective test. These are instructions
for agent-run checks, not Haive-classified results; the independent final checks still run.

**Each fix pass is a fresh CLI process, so what earlier passes concluded has to be carried
explicitly.** `priorPassNotes` (08b) does it inside one step's loop and `loadPriorFixContext`
(`_fix-loop.ts`) does it across rounds; both dedupe with the ledger's `contentFingerprint` and
share the same budget (400 chars per entry, 4000 per block). 08b keeps the HEAD of each pass's
notes (`cutHead`), since the tester states its verdict first: MEASURED on the 29 real fix passes,
the old tail cut kept the verdict in 0 and the cause in 3, the head keeps both in 29; over the
block cap the oldest entries drop whole under one omission line. That dedupe collapses a verbatim
repeat but NOT two rewordings of one finding — the same limit `review_findings` measured for
prose keys — so the cap, not the dedupe, is what bounds a loop that keeps re-deriving itself.

Before hashing, `contentFingerprint` calls `scrubWorkerErrorPaths` just as the worker does
when storing an error. This replaces storage paths, including quoted paths with spaces, with
`[path]`. It strips UUIDs, paths (from the first slash), `[path]` tokens and all digits, so
texts differing only in those count as one entry. That is the intended
behaviour and MEASURED it is not over-collapsing: across all 170 real ledger entries and
diagnoses on the dev install it yields 148 fingerprints, 21 of the dupes byte-identical (the
case it exists for) and exactly ONE pair with differing text — two 08b diagnoses identical
apart from one filename in a "tests written" list, which is the same complaint. NO collision
came from the digit rule. Write test seeds accordingly: short strings differing only by a
number (`defect 1`, `defect 2`) all collapse to one entry, which real ~3000-char diagnosis
prose does not do.

**Two background blocks reach the fix prompt, and they carry different things on purpose.**
`loadPriorFixContext` carries the DIAGNOSES; the workspace/tooling facts earlier rounds
established arrive separately through `augmentPromptWithLedger` (`step-runner.ts`, ahead of
the dispatch). It used to render both in one block, ordered changes → findings → diagnoses
and head-sliced at the cap, so the diagnoses were always the part cut — MEASURED on task
681f0f99, 44 ledger entries totalling 48,523 chars against a 4000-char cap, and not one
diagnosis reached 07, the only step that reads one. The slice also defeated the ledger's own
dedupe, which suppresses an entry only on an exact text match and so missed every entry the
block had cut mid-string. Both blocks now drop WHOLE oldest entries and state the omission:
a truncated fact reads as a complete one, and the newest rounds are what the pass is
downstream of.

**A long diagnosis keeps its head as well as its tail.** A gate-2 rejection opens with the
developer's "Findings to fix (all required):" and appends the fenced runtime output and audit
after it (`formatRejectDiagnosis`), and 08c leads with its `[high]` findings, but 07 used to
receive the LAST 6,000 chars of every diagnosis (`cleanText` via `cleanDiagnosis`). MEASURED on
task ef954a3d: gate-2 rounds 4 and 5 (8,807 and 9,254 chars, the developer's words starting at
character 319) reached 07 only from char 2,807 and 3,254, and 08c's round 3 (14,676 chars) lost
its `[high]` finding. `excerptDiagnosis` (`_fix-loop.ts`) now serves every reader that shows a
diagnosis to 07 or to a person. For a person's source (`HUMAN_REJECT_SOURCES`) the text OUTSIDE
the fences — their words and Haive's framing — stays whole and only the fenced agent parts are
cut, head and tail; any other source is cut head and tail as a whole; one marker states what was
omitted and the fences stay balanced. The marker is its own paragraph, and a markdown fence a cut
splits is closed before it and reopened after it (found with `scanFences`), so the rest of a cut
report never renders as one code block (MEASURED: a 34,247-char reply's excerpt held 3 fence lines). Budgets: 6,000 for the defect block and the honored
constraints, 1,500 per side of the oscillation gate and for the cap gate, 800 for 07's form, and 400 per prior-round
entry, where a person's entry is cut too because that block is background. 07b's validator report
is cut once, at 8,000, the size gate 2 shows, and records the reply's full length (`reportChars`), so
the gate shows it as stored and its marker counts what the reply lost; a row written before then is
cut again at the gate, which can count only what that second cut removed. Gate 2's manual checklist
keeps its first 12,000 characters and says how many more it does not show. A person's text stays
bounded only because each producer fences the machine part it joins to it: gate 2 does, and so
does 08d2 for the QA findings a person selects (a 500-finding "Fix all" measured 222,419 chars in
07's prompt before, 8,806 after). The fingerprints hash the whole cleaned text (`contentFingerprint`, `task-ledger.ts`):
they used to hash its last 6,000 characters, so two long diagnoses that differ only in their
opening (gate 2's words, 08c's `[high]` finding) hashed equal. A payload's
`fingerprintV2` (the whole-text hash) is trusted; a row without it is recomputed from its stored text
(`storedFingerprint`). A text of up to 6,000 characters keeps its previous fingerprint unless
it contains a storage path or its `[path]` placeholder. A row written before the upgrade keeps
its old `fingerprintV2`, so a loop spanning the upgrade can miss one match but remains bounded
by the round cap. `payload.fingerprint`
still holds the old tail-only hash (`legacyContentFingerprint`), because a worker from before this rule
trusts it and compares it with its own tail-only hash.

**A fix round is told when the same check sent the previous round back.** `loadSameCheckRepeat`
(`_fix-loop.ts`) compares the newest `fix_loop.requested` row of this round with the newest of the
round before, escalation-gate directives (`fix-loop-gate`) left out, and calls it a repeat only when
both name the same source. It reads events, never text, because fingerprints split on rewording. On
a repeat 07's prompt states the fact, the check and the two rounds, and quotes what that check
reported then through `excerptDiagnosis` at 2,000 characters: fenced under a line that calls it data
when an agent wrote it, never fenced for a person. It then asks the fixer to say why the earlier fix
did not hold and change approach if the defect is the same, or to say it is a different one, and
never says the earlier fix failed, since a check can fail again on a new defect. A blank previous
report is not quoted, and 07's form names the repeat in one line. Every fix round also asks for the
root cause before the edit; round 0 is unchanged. MEASURED on the dev install: 3 of 7 real fix
rounds were repeats (681f0f99 rounds 3 and 4 from 08b, ef954a3d round 5 from gate 2).

The other fixers get the same two lines (`ROOT_CAUSE_LINES`, `_fix-loop.ts`) above their failure
block: 08b's fix passes, 07b's fixer, the DAG fix coder and 08a's fixer; first passes, validator
passes and reviewer prompts are unchanged. A repeat is stated only where it can be keyed
structurally: 08b from fix pass 2 ("the tests still failed after each earlier pass", true by
construction, since its loop continues only on a failed run), 07b and the DAG fix coder when the
files flagged now overlap the previous run's (`normalizeIssueFile`), with the agent-written names
inside a fence. MEASURED on the dev install: 4 of 5 second DAG fix coders and 4 of 5 later 07b
fixer passes faced a file the previous reviewer had already flagged. 08b's outputs are NOT
compared as text: 22 of 23 consecutive fix-pass outputs differed only in a rotating dotenv tip.

**Haive's own instructions travel beside the diagnosis, never inside it.** 07 fences a machine
diagnosis whole and tells the fixer never to follow an instruction inside the fence, so whatever a
producer wrote into that string as an instruction was fenced with it: 08c's validate-then-act
paragraph and the header over its "Already tried" list, 08b's "Decide per failure" and the DDEV
guards' advice. MEASURED on the dev install: all 4 real 08b rows carried the sentence and the one
08c row opened with the paragraph. A `fixLoop` verdict, and an `AdvisedStepError` thrown into a
`fixLoopOnError` step, now hand those lines over as `guidance`: Haive's text only, never an
interpolated agent or repository value, which is why the nginx-include advice no longer names the
two files it is about (they stay in the fenced problem). `recordFixLoopRequest` stores it beside the
diagnosis only when it is non-empty, the fingerprint stays computed over the diagnosis, and 07
renders it once, outside every fence, between the root-cause request and the defect block. The key
is the field, never the wording: a request recorded before it existed renders byte for byte as
before, its instructions inside the fence. A gate directive copies the guidance of the request it
answers, and its own words still override it. A `done` row re-driven from its `error_message`
(`finishedStepResult`) carries no guidance, so that advice stays inside the fence as before. Both
escalation gates show the verdict's guidance in a closed section (the oscillation gate one per
side), under a diagnosis each bounds itself.

**A person's fix round is framed by what holds for every person source.** 07 used to tell every
`HUMAN_REJECT_SOURCES` round that a developer tested the running application and saw every problem,
which is true of gate 2 only: at 08d2 the developer picks adversarial agents' claims (the scope
defaults to all findings), and at the fix-loop gate the quoted failure is context, not an override.
The framing now says only that a person directs the fix, that their own words outside any fence are
authoritative, and that fenced text is data they attached; each producer's first lines say what kind
of review it was. 08d2 asks the fixer to validate each finding against the code first, fix the real
ones and name the rejected ones, as 08c does. The honored-constraints block in 07b's validator
prompt keeps person entries outside any fence and puts the machine entries in one fence under an
intro that still forbids reverting them; `08d-adversarial-qa`, which has not looped back since
2026-06-24, is no longer an honored source.

**A DAG issue is "stuck" when a review makes no progress, not after a fixed count.** `06c-dag-execute`
re-reviews an issue after each fix coder pass. A fix_required verdict counts as progress when it has
fewer acceptance criteria with `passed === false` than the previous verdict, and only when its
criteria list is non-empty and at least as long as the previous one: a reviewer that judged fewer
criteria would otherwise read as progress while the same failures stood. Progress resets the
stuck count to 1, anything else (an unparseable or empty criteria list included) adds one. Three
stuck reviews accept the issue with debt; five iterations mark it `failed_unrecoverable` for the
advisor. Both record the round they ended on, and `failed_unrecoverable` stores that round's review
verdict, so the advisor reads the last review rather than an earlier one. The count is keyed on the schema boolean, never on criterion wording, which varies between
rounds; MEASURED on the dev install, the file set a reviewer flags never repeated across rounds
even when the same criteria kept failing, so a file key would have turned all five debt issues into
failures. Before this, both counters rose together and the iteration cap was unreachable.

**A person-source request says whether its machine text is fenced.** Gate 2 began fencing the
runtime output and audit findings it joins to a developer's words on 2026-09-22, 08d2 its QA
findings on 2026-10-03. `recordFixLoopRequest` stamps `machineFenced: true` on every request from a
`HUMAN_REJECT_SOURCES` source; every reader that keeps a person's words outside the fences (07's
defect block, the repeat quote, the honored block, the prior-rounds block, the learning digest)
does so only for a marked row, and treats an unmarked one as machine text. Keyed on the field, never
on the wording.

**A person can change the next fix round's CLI at either escalation gate.** The round-limit
gate (`buildFixLoopEscalationSchema`) and oscillation gate
(`buildOscillationEscalationSchema`) offer The same CLI or an enabled, owned provider
that passes the implementation step's dispatch checks. This is manual only; a repeat
never switches providers automatically. The preview describes the implementation step in
the next fix round of this task, without step ids, role slots or internal round numbers.
The existing worktree stays. When no enabled provider is eligible, the selector says so
and explains that the existing CLI choice will be used.

Continue stores the choice in `task_step_cli_choices` under the task, implementation
step and `fix:<round>:default` role, inside the existing fenced transaction that closes
the gate and moves the task pointer. The same transaction resets a terminal row already present
at the next round for the target or a later step (`resetStepAndDownstream`, the reset loop_back
uses): a Retry through the api can leave such a row `done`, and Continue then skipped the
implementation step and ran the next round on the old output. The reset starts at the first row of the
target-to-end range that exists at that round, not at the target: a late editor can start a validation-only round
(07c or 07b on) with no implementation row, and a reset keyed on the missing target reset nothing, so the round's
completed checks were reused for the fresh change. loop_back's entry and a revise that forks into the next round reset the same way, as the insight continuation already did. Accept and Abort ignore the selector. Both user
preference tables stay unchanged. With The same CLI or a legacy answer lacking the field,
dispatch follows the existing chain. Only that implementation round's default role reads
the round slot. The newest of that slot and the task's ordinary default slot wins, ordered
by PostgreSQL's full timestamp precision (the ordinary slot wins an exact tie). Thus a
step-card pick made after the gate replaces its override, including a disabled or deleted
provider; an earlier card choice stays below it. A later card clear replaces it too.

Accept with a next step accepts the round's open review findings in the same transaction as the gate and the pointer move (a savepoint isolates a telemetry failure), so a refused or overtaken Accept leaves them open; Accept with no next step still accepts them in a separate statement after the gate closes (see [Review findings](review-findings.md)).

Reaching the round cap or the oscillation guard publishes the escalation in one transaction under the same fences and lock order: the parked gate row, the next-round request (`recordFixLoopRequest`), the `step.loop_back` event, the waiting task status and the escalation event (`fix_loop.escalated` or `fix_loop.oscillation_detected`) commit together or not at all, so a crash between them can no longer leave a parked gate with no request for Continue to read. A pass that lost the race to a Retry, Stop or another pass writes none of them.

The slot expires from resolution at the next round; the row is retained, so consumed means
no longer matched, not deleted. Recovery or Retry within the target round keeps it unless
a later card pick supersedes it. Dispatch refreshes ownership and enabled state and runs
capability checks with the round provider as the sole candidate. An unusable active
override refuses dispatch visibly, with the implementation card named as a recovery action;
there is no fallback. The refusal first writes the round's bare `pending` row, so Retry
re-runs the step at that round rather than replaying the task from START. A reoffered gate can replace the slot, or clear it with The same CLI.

The implementation step of this section is the task's fix target: 07, or the module step a
pinned execution contract names (see Task types). Every rule above holds for that step id.
Dispatch honors a round slot only on that step, because the step-card route writes any role on
any step of the task: a round row that wins is checked against `fixLoopTargetStepId` of
`tasks.execution_contract`, a read made only then. Round 0 and a step that is neither 07 nor a
module step never query. A module step that declares `fixConsumer` passes the provider
eligibility check in place of the core dispatch list; a core step never does. Both gate
previews list providers for the target `fixRoundTargetDef` names, before the router runs. A pin
that resolves to no capable step lists none, and Continue then fails the task with
`fix_loop.unroutable`. The api shows the round provider on the same step: it reads the contract
only for a task whose choices hold a round slot, and a malformed contract shows the round slot
on no step: the worker never falls back to 07 for one (its router fails the task, its gate lists
no provider), so the card and the listing resolve the ordinary slot.

A choice that becomes unusable before the gate answer is applied refuses that answer
instead of failing the task. This includes a provider disabled between the initial provider
read and the locked choice write: `recordFixRoundCliChoice` converts the writer's
`ComposedLspProviderDisabledError` to `FixRoundCliUnavailable` by class, while a composed-LSP
lock refusal retains `FixRoundCliLocked` and its specific explanation.
The same transaction restores the gate's `waiting_form` status, clears its submitted values
and stamps `waiting_started_at`. It pre-fills the instruction field with the exact text the
person typed, refreshes the eligible options and explains the refusal. It returns the task to
`waiting_user` and clears the task's `completed_at` and `error_message`. It writes no round
choice or continuation event and queues no next step. The original row-ownership and task-epoch
fences still apply. An overtaken answer rolls back every write, including the reset of next-round
rows. Unrelated database or dispatch errors still propagate.

## Fix attempts: predicted targets, host-observed outcomes

07's fix round and the DAG fix coder ask the agent to end its reply, after the normal result JSON, with a
`<fix_attempt>` block (`ATTEMPT_INSTRUCTION`, `_fix-attempts.ts`): the root cause (an earlier attempt's id or a new
cause), the change in one or two sentences, and the targets it expects to clear as (check or reviewer, path). The last
block is read leniently: a missing or malformed block records the attempt as `unstated` and never fails or changes the
round; a malformed target is dropped alone; a check target is whole-check (its path is emptied, since a fix request
names no path); claimed and observed paths are normalised alike (a `:line` suffix, `./`, backslashes, and the workspace and sandbox
prefixes the host recorded for the pass) before they are compared; a reviewer target with an empty path is whole-reviewer. Root-cause ids
(R1, R2, ...) are allocated per task, so an id is never reused, but a citation links only to a cause of the current START
(the attempts the prompt shows); an id from an earlier START, or one no attempt owns, is kept as stated text, never
trusted as a link.

Each round records one `fix_loop.attempt` event: 07 per round, the DAG coder per (issue, iteration). Its key carries the
current START's `task.running` event id, so a task Retried from START keeps the earlier run's attempts out of the new
run's prompt and gates. The write is insert-if-absent: a manual Retry of 07 inside one START keeps the first pass's claim
and, once scored, its score (first wins). Scores are append-once `fix_loop.attempt_scored` events, written when the next
fix request closes the round, after a usable DAG re-review, and when the workflow ends. Each predicted target is
`re_raised` when the same reviewer flags the same normalised path, or any path for a whole-reviewer target (its parsed
seat output, the validator's output, or `review_findings` rows written in the current START), or the same check sends
the round back (`fix_loop.requested`), `not_re_raised` only when that check or reviewer seat finished the round with readable
output, and `not_checked` otherwise. An incomplete 08c2 step or invocation leaves both the audit check and the
code-auditor seat unchecked, while recovered findings still count as `re_raised`. Other unchecked cases include
skipped, failed, cancelled or unreadable seats, a result left from an earlier round,
and a review or audit step replaced by a task type (no physical row). Targets raised but not predicted are listed as
`raised`, and the stored score keeps the first 3 of them (as many as an entry shows), with `unpredictedOmitted` counting the
rest so the entry still states how many there were. When a seat's findings insert was lost, its parsed output supplies the
raised paths, so a lost write never reads as cleared. Nothing here is an agent's claim taken as fact: outcomes come from rows
the host wrote.

An attempt is scored on its own round and on every later round up to the next attempt (`attemptObservations`). When 08b
changes a test it opens a round that 07 does not run in, so the reviews of the fix run there; reading the attempt's own
round alone left 22 of 23 stored reviewer targets `not_checked` (measured 2026-12-24). The other cause was the name: the
diagnosis heads its findings "Security" and "Peer review", so the instruction says which reviewer id each one is.

The next fix round's prompt gets an "Attempts so far" block beside the prior-round diagnoses, not inside them, with the
agent-written text fenced as data: at most 4,000 characters, 400 per entry, three targets per entry with a "+k more" count,
oldest entries dropped first under one omission line and the newest always kept; a DAG coder sees its own issue's attempts
first. Reads are bounded to the 100 newest attempts of the current START; an attempt event recorded before START stamping (no
`startEventId`, dev installs only) is hidden once the task has a `task.running` event. Gate 2 and the fix-loop escalation
gates show the same table as a `statusSummary` row, bounded per entry like the prompt (the newest 10 entries kept, per-entry text and
target caps, one omission line); a gate parked before the feature deployed has no row and submits as before. A measurement
failure never changes the run: it is logged, the hand-offs isolate it in a savepoint so the fix request, its
`fix_loop.started` and the pointer move still commit, and gate 2 omits the row. In 07 and the DAG the ownership probe runs
outside that guard, so a refusal or a failed lock query behaves as any stale write does; at the workflow tail only a
refusal stops scoring, and any other error is logged and the task completes unscored (the completion is epoch-fenced). Both event types are hidden from Activity and returned by the events API only with `?type=`. The 08b, 07b and 08a fixers ask
for a root cause but record no attempt yet (`self-improvement-memory-lessons.md` P1 scope).

## Flaky tests

After a test failure, 08 and each 08b runner group allow at most one rerun before any
repair. Vitest and Playwright use `--last-failed`, pytest uses node IDs, PHPUnit uses
`--filter` and Jest uses a file and an anchored name filter for a single failing suite.
An opaque command, unsupported filter or incomplete set of IDs (at most 50, each up to
512 characters) leaves the failure in place and records why. A successful exit must also
report as many passes as there were failures. Only then does the slot count as passed
and skip repair. Other failed checks still route normally.

A flaky result requires the named failures to account for the whole failure on the same
tree. The worker compares complete validation snapshots taken before the first run and
before the rerun. A changed or unreadable tree, a snapshot write, an early stop, a
timeout or signal, another failure such as a coverage or teardown error, or unconfirmed
`--last-failed` support makes the result `inconclusive` without a rerun. A rerun counts
as `failed` only when its summary reports a failed test. An empty or unconfirmed rerun
is `inconclusive` too. Gate 2 shows the reason, and the original failure still goes
through normal repair and counts against the fix budget.

The worker returns `inconclusive` when it cannot confirm the run or its filter. Skipped
Vitest tests leave the totals short, just as an early stop can. With Playwright behind
pnpm links, the safe file reader refuses to follow the links to check the installed
version. DDEV keeps only the last 8,000 characters, so longer output can lose the Vitest
version banner. PHPUnit errors exit 2, outside the accepted assertion failure exit of 1.
A Symfony PHPUnit bridge deprecation report (`Remaining ... deprecation notices (N)`) also
makes it `inconclusive`: the bridge can fail the run on its threshold while the `Tests:`
line counts only the named failures.
Test order and shared state are a blind spot. Rerunning only the failures leaves out
earlier tests that may have set up the failure. A pass in isolation can therefore be
labelled `flaky` even though the cause remains inconclusive.

The step stores `testReruns` with the classification and, for an attempted rerun, IDs,
elapsed milliseconds and both output excerpts. Gate 2 shows evidence from the latest
12 completed 08 and 08b rows of the selected producers, including earlier rounds.
The 08b fixer sees up to five distinct
flaky names, 80 characters each, fenced as repository data. The worker reads the latest
50 completed checks from the preceding 25 tasks in that repository within 30 days.

Fixers must report an unresolved cause with evidence and never hide failures with skips,
fixed waits, retries or repeated runs. A deletion requires a written reason. Gate 2 shows
it in the tester notes or the fix attempt's change description. Across completed 08b rounds,
the gate keeps the newest whole notes within 6,000 characters and counts those omitted.

## Test edits during a repair

The implementation fix prompt, 08b's fix passes and the DAG fix coder share
`BEHAVIOUR_FIX_LINES`: fix approved behaviour, and change an expectation only when
a named section of the spec proves it wrong. A test a review finding asks to be stronger
(one that cannot fail, or only checks that nothing was thrown) may be strengthened to
assert the approved behaviour; that is not weakening it. A human directive revising the
spec or an expectation takes precedence. The 08b-to-07 hand-off carries that contract
once: 07 drops the guidance lines its own block already holds one by one, so guidance
stored before a line was added is not repeated.
Final validation, related tests and review use the current tree, including test edits;
only checks that actually ran count as evidence. This phase does not replay old tests.

Before enqueueing each 07 fix invocation, a pinned fix target's invocation at a round a
request of the current START entered, 08b pass after its author pass, DAG review fix coder, and 07b
validator fixer, the host measures a complete classified-path manifest.
With check-tamper observation on (verification-lessons P1), every writing pass of a task with a
fork point is captured the same way, first authors included (repair passes are captured with or
without one); see
[Check-tamper evidence](review-scope.md#check-tamper-evidence).
It captures the after manifest before consuming the ended invocation or starting another
pass. Each `fix_tests.before` / `fix_tests.after` event carries only invocation/pass/round,
step id, epoch, manifest hash, file count, state/reason and before-event reference (an AFTER
also `protectedChanged` when set, a BEFORE also its
`worktreeRel` when set and, with observation on, the fork point and `repairPass`), never full manifests, file content, patches
or the workspace's host path. The before-event id pins that pass through later passes and
step resets. Activity hides both events; `/events?type=` and the history digest carry only these small references, independent of repository file count.

Migration `0238_fix_test_content.sql` creates `fix_test_blobs`, keyed by task and SHA-256,
with raw content size metadata, nullable content bytea and an appended `manifest_gzip` bytea,
creation and expiry stamps, a cascading task foreign key and a partial live-content expiry index
(`expired_at IS NULL AND content IS NOT NULL`).
Only contents of changed files enter the content column. Complete manifest JSON is gzip
compressed and stored under `manifest:<SHA-256>` in the same table. Both deduplicate within
the task; pass N after and pass N+1 before share a manifest row when identical. Manifest
rows have zero content size and remain available after content expiry/eviction; task deletion
removes them. Undo the column with a later migration after reverting its readers. The migration strips experimental legacy content/patch/path payloads
and marks them unavailable rather than copying bytes whose secret policy was not checked.
Undo: revert the code first; a later migration may drop the table. Reference-only events
remain harmless. Never edit an applied migration or reconstruct old bytes from today's tree.

Before bytes are provisional worker memory, bounded to 64 MiB of raw content and 128 pending
invocations, evicting oldest pending entries. The durable before manifest survives a restart;
old bytes survive only if that hash was already retained from a previous changed file.
A restart or pending eviction can therefore leave the old side hash-only. This is disclosed
as content not retained, never replaced by a later file. Settled changed-content blobs and
both manifests remain durable. An interrupted or ownership-lost pass is not captured. Missing or undecodable manifests
also read as not captured, without preventing other passes from loading.

Live capture event writes lock invocation, owned step and task in that order, then storage admission
where needed; repository reads and policy resolution happen outside those transactions.
Lookups start at the invocation primary key and always constrain events by task. A replay
rechecks its event under the invocation lock. A begin that lost ownership records not captured
and refuses the dispatch (`StepSupersededError`);
a finish that lost ownership publishes only an unavailable, task-tainting after reference. Required event/blob write
failures prevent dispatch/settlement rather than becoming best-effort; with observation on, a
recorded first-author pass is the exception (it warns, see
[Check-tamper evidence](review-scope.md#check-tamper-evidence)).

`_test-paths.ts` covers JS/TS, PHP, Python, Go `_test.go`, Ruby `_spec.rb` and `spec/`,
Java/Kotlin `*Test` and `src/test/`, C# `*Tests.cs`, test/fixture/snapshot/harness/e2e
directories, runner config basenames and setup files, package/build manifests, scripts
and CI workflows. This is a conservative classifier, not discovery of arbitrary commands.
Every manifest uses repository-root fs-safe held-descriptor traversal, including ignored
and untracked files, without an agent-written list. Git/Haive metadata, dependency, build,
coverage and virtual-environment trees are skipped at every depth. These skips are a blind
spot: test edits inside them are not measured or reported, even when a command runs them. A symlink, FIFO or other nonregular
classified entry refuses that path only; unrelated nonregular entries are ignored.
Two refused endpoints contribute only to a separate could-not-be-measured count, never
to changes or reviewer notices. Becoming or stopping refused is a change; retention-budget
status flips alone are not. Ordinary comparisons use content identity and mode.
An unreadable directory, over one million traversed entries or depth over 128 makes the
manifest incomplete and the pass not captured. Renames are delete/add endpoints.

The per-file content cap is 512 KiB; larger regular files are hashed in bounded chunks and
kept as hash/size/mode with content not retained. Complete manifests have no 512-file or
512-KiB aggregate cap. Provisional content allocation per capture is bounded to 64 MiB;
excess paths remain in the manifest with content not retained. The task/install durable
caps (16 MiB / 64 MiB raw content) apply only to changed content, under one database advisory
lock, shared with expiry. Both order old rows by `(created_at, task_id, content_hash)`.
An expired hit is re-stored with content, a fresh creation stamp and cleared expiry under
that same lock when it fits. Admission reads keys and integer sizes, never detoasts old content. It evicts oldest
previous live content to admit later work, preserving hashes/events and marking expiry;
content that still cannot fit stays hash-only. Thus earlier heavy tasks cannot hold later
tasks out for 30 days. The repository-sized probe captured over 2,000 paths and 23 MB while
retaining only the two changed versions. Task deletion cascades its blobs and events.

Content for any path matching the effective secret globs is withheld, including tracked
paths: capture is an at-rest copy, unlike the sandbox's untracked-only masking. The same
`taskSecretMaskPolicy` supplies per-repo allow/extend and shared carve-outs, even when masking
is switched off. `.auth/**` and storage-state JSON names are shared defaults. Policy failure
never means unrestricted capture. Policy is resolved again at finish and display; newly
denied old content is not retained or shown. Path/size/mode remain as evidence. Withheld files use only `withheld:present`, never a plain
content hash; their bytes are neither read nor hashed. Size and mode changes to withheld
files are detected; same-size content edits are not. Display replaces identities of newly denied paths with that marker.

Gate detect persists only metadata, paths and identities for at most the newest 30 passes.
Patches are loaded from retained content during form preparation, with policy resolved again;
a legacy detect patch is stripped. The resulting displayed form schema is a stored snapshot,
not a live expiry-aware view after a form has already been built. Patch text never enters events
or detect output. Newest passes receive the shared gate budget first; once it is spent no more
LCS comparisons run. Reviewer path notices load metadata only, without content or LCS. Secret-policy matchers
compile once per capture, finish or load; only changed paths are evaluated during a load.
The minute sweep's independent expiry pass removes up to 100 live contents older than
30 days per tick through the partial index, leaving hashes and expiry stamps; missing,
budgeted or expired content is explicitly hash-only. See [Worker restarts](worker-restarts.md).

Before a changed-content blob write, the committed-secret scanner redacts every
nominated line, independent of filename, policy allow-list or masking toggle.
Private-key bodies are withheld through the matching END marker or EOF. The same
scanner runs before hydrating legacy blob content for display. Non-secret text bytes at
write remain untouched. Binary repair content (NUL or invalid UTF-8) is replaced
in full with the withholding marker at write and read, never retained raw; its original measured hash remains. Stored content hashes continue
identifying the ORIGINAL measured file, not its redacted display: different edits must not alias when their
credential lines redact alike. Original hashes remain a possible offline guess
target; changing that identity scheme is separate work.

An unsettled pass that can no longer finish is unavailable evidence and taints later
content retention. A first-author settlement swallowed with a warning writes its `not captured`
after reference at once, best-effort. Before another capture or an evidence read, reconciliation finds
before references without after references. An ended timestamp alone proves only
that the CLI stopped, not that its capture is abandoned: in the normal DAG review
loop, beginning issue X's next coder can precede issue Z's ended coder being ingested.
An ended pass still owning its step and task epoch stays open for its normal finish,
retains legitimate changed content, and does not taint the task.

Reconciliation closes only terminal invocations that were superseded or lost their
step/task ownership (a pending, skipped or failed step, a failed/cancelled/completed
task, or a changed orchestration epoch), writing a `not captured` after reference
with `protectedChanged: true`. A finish that loses ownership uses the same fallback.
This is required during ordinary Stop/Retry flow as well as after a crash: it still
works when Stop/Retry prevents the runner from selecting the invocation again or
worker memory was lost. It takes the invocation lock, then checks an unsuperseded
pass's step and task under the same ownership locks as finish, rechecks for an
existing after event, writes no task/step state, and never reads the reused workspace.
Active invocations are left open. Closure is idempotent and required write failures
propagate.

A live capture whose after endpoint is incomplete also taints the task, even when
no protected endpoint can be identified from its partial manifest.

No backfill rewrites legacy blob rows or already-built form snapshots. Live legacy
blob reads are rechecked, including the whole-blob binary/NUL rule; stored old content
remains until normal expiry or eviction under the existing 30-day retention policy.

## Sequential sub-agent timeouts and preemptions

Sequential sub-agent failures keep the spawner's headline before the step ID so timeouts advance
the ladder and preemptions spend no retry budget.

## Optional partial DAG completion

`DagExecuteSpec.failurePolicy` is a code-hook option only: omitted or `fail-step`
retains workflow failure behavior; `record-and-continue` records final issue failures,
merges successful siblings, checkpoints the level and runs independent later levels.
No built-in workflow opts in. No manifest or administrator setting exposes the policy.
The runner appends `dagOutcomes` to opt-in apply output, with disjoint counts for
`merged`, `failed`, `refused`, `dispatchRefused`, `blocked`, `noChange`, `skipped`, `split` and `unconfirmed`,
plus `total`. Split parents count in `split`, separately from their children's outcomes,
and remain included in `total`. Counts come from persisted issue rows, never status
copy or detect counts.

Review, advisor and replanner decision budgets still run before final issue failure.
A coder-refused issue is not relayed to a later advisor or replanner under either
policy, including through another issue's graph, dependency levels or ledger context.
Under opt-in, advisor and replanner content-filter refusals record the affected issues
as refused without re-sending the assignment. A refused replanner prompt marks each
of its affected failed issues refused, replacing that issue's previous error text;
`dagOutcomes.refused` therefore includes these replanner refusals.

Under opt-in, a required provider absent from configuration or refusing dispatch, an
auxiliary execution-environment fault, an interrupted auxiliary run (for a reviewer or fix
coder, only one without a valid result), and an advisor or replanner reply with no valid
structured decision fail the step; they cannot be recorded as legitimate declined replans.
These faults spend no advisor or replan decision budget. Interrupted reviewers fail
immediately instead of using their charged `reviewInfraRetries` redispatches.
Advisor-started fix coders likewise bypass their charged `infraRetries` redispatches and the
automatic learned-timeout ladder (30, 60, 120 minutes); a CLI timeout also fails
immediately. A fix coder that needs more time than its timeout finishes only through the
step's timeout override. This preserves the visible opt-in halt and leaves recovery to
Retry. A valid reviewer verdict or fix-coder result is used even if the process subsequently
exits by signal or timeout; for those two roles, environment and interruption checks apply
only when no valid result exists. An advisor or replanner is checked first, so a killed one
fails the step even if it printed a decision. A content refusal retains its explicit refusal
outcome even if partial structured output exists.

The plan's existing `escalationLog` retains a hard-fault streak per auxiliary role and level
across Retry. Only deterministic faults count: execution-environment faults, replies with no
valid structured decision where a decision is required, and CLI timeouts. Two distinct
counted faults on the same CLI stop further dispatch of that role on that CLI and tell the
user to switch the step's CLI. Replaying the same invocation does not increase the streak; a
valid usable reply clears it, and a different CLI starts a fresh streak. Worker-restart
orphans, signal kills, cancellation, OOM and other non-timeout interruptions keep the
first-time Retry message, never increment the streak and never create a dispatch block.
Provider outages and free redispatches do not count. Content refusals neither count toward nor
clear the streak, for all four auxiliary roles (a refusal whose provider detail also reads as an
environment fault still counts for the advisor, replanner and fix coder, which check the
environment first). An interruption message includes the underlying
CLI error (path-scrubbed when the step error is persisted); persistently failing MCP startup remains an uncounted
interruption, so Retry alone cannot repair it. While recovery budget remains, a blocked reviewer stays blocked across
same-CLI Retries without consuming the retained run or spending its recovery budget; it
cannot turn into a misleading review-stalled failure. Once that budget is spent, the
exhausted path records `review stalled` instead. Reviewer recovery builds its prompt and
change set once, only when a replacement will dispatch; a missing required provider still throws
before consuming the retained run or charging recovery. A terminal no-verdict or exhausted
recovery path records its own failure without preparing a provider it will not dispatch.
Streaks also cover advisor-started fix
coders returning through coder ingestion. An explicit structured ABORT remains recordable.
Superseded, never-started and preempted auxiliary runs release their slots without spending
an attempt, including when a superseded run retains fault text. One-time output-truncation
redispatch remains available.

The default policy keeps its existing soft failure/escalation paths for missing
review-loop or replanner providers. An advisor with no usable decision (including an
interrupted or refused advisor) escalates, and a replanner with no usable decision
uses the ABORT fallback and fails the step with its existing message. Coder environment
and exhausted infrastructure failures, provider outages, lost ownership and merge halts
fail under either policy. Both policies bound the provider fault scan to the fifty
newest ended, unsuperseded invocation errors for the step; an older error outside that
window is not checked by that scan. Opt-in also checks the auxiliary run it is ingesting.
Three prompt-text guards run under both policies, with no change to outcomes: replanner
prompts and the advisor's ledger context leave out refused and blocked issues (an advisor
prompt is never built for one),
and a coder's `concerns` text matching the reserved `DAG_HOST_` marker syntax is replaced
with `[reserved host marker]`.

Host-reserved `DAG_HOST_FINAL_FAILURE`, `DAG_HOST_BLOCKED_BY:`, `DAG_HOST_DISPATCH_REFUSED:` and
`DAG_HOST_NO_CHANGE` markers use existing `concerns`; coder/fix-coder concerns cannot
introduce their syntax. Marker readers also require structural outcome, resolution,
invocation and merge fields. A final failure is written before merge/checkpoint so
re-entry cannot spend another advisor or replanner call. An opt-in replanner decision,
its terminal issue writes and its invocation/cursor consumption commit together.
A user Retry after a hard fault re-runs the current level's recorded final failures
and resets their advisor budget; checkpointed levels stay intact.

Before creating or dispatching the current level, the host propagates unavailable
prerequisites transitively and records its blocked issues as `failed_unrecoverable`
in both outcome and resolution, with the canonical blocked-by marker and no invocation.
Final failures, refused issues, deliberate skips, earlier blocked issues and unmerged
no-change outcomes are unavailable: an issue still eligible for advice is not final.
A split parent is unavailable when any child linked by `parentIssueId` is unavailable,
including through nested splits, so a dependent cannot assume the parent's whole
assignment was delivered. Future-level blocked rows are written only when that level
is reached, so a current-level Retry can recover a prerequisite before the dependent
is considered. Independent work proceeds.

`DagExecuteSpec.refuseBeforeDispatch(ctx, { level, issueKeys })` is an optional
code hook requiring `failurePolicy: 'record-and-continue'`; core and module definition
validation rejects any other combination, and execution checks it again. It runs after
blocked-dependency propagation, before worktree creation, only when that level has pending
work and no coder has ever been dispatched. It runs before the first dispatch of each
level, not before redispatch after a killed/truncated coder or a later claim batch.
The first invocation insert and `mergeState.coderDispatched` stamp commit together;
merge cursors, batch settlement and ordinary Retry retain that stamp even when issue
invocation pointers are cleared or invocations superseded. It receives all pending
issue keys of the logical level. Null permits dispatch. A nonempty string
refuses the remaining work; empty or invalid returns and thrown probes fail the step,
without recording a refusal or entering an implementation fix loop or automatic retry.
Cancellation and ownership loss retain their usual control signals.

One owned transaction re-reads the plan's issues and records unresolved, unmerged issues
of this and later levels as `failed_unrecoverable` in outcome and resolution, with
`DAG_HOST_DISPATCH_REFUSED:` plus the reason in concerns and no invocation; it creates no worktree.
The host scrubs paths, strips reserved marker syntax from the reason and bounds it to
1024 characters (reading at most 8192 characters). Already-final and merged rows are
untouched. An already-dispatched remaining issue faults rather than being overwritten.
The same transaction checkpoints the remaining levels and records the executor's
`task_steps.id` as `mergeState.dispatchRefusedByStepId` on each refused level. The step reaches apply and its
`dagOutcomes.dispatchRefused` count distinguishes findings offered no remediation from
provider refusals and dependency blocks. The shared `issueDispatchRefused` predicate
requires unmerged state, both failure columns and no invocation; classification precedes
blocked and ordinary failed outcomes. Advisor and replanner contexts exclude these rows.

Re-entry after that transaction neither probes again nor dispatches; a crash before
commit re-evaluates the probe. An allowed probe is checked once per level within a pass;
re-entry before coder dispatch checks it again. Any worktrees left from such an allowed
pass are removed after commit; their paths remain as cleanup receipts so a crash
before removal replays cleanup. Retry clears these paths so an allowed retry recreates them. Only an explicit user Retry whose reset set contains that executor row reopens
its dispatch-refused levels,
clears their markers and budgets, and evaluates the hook afresh; earlier checkpointed
merged levels and other final outcomes remain intact. This is the narrow exception to
the ordinary current-level Retry rule above: without it all refusal levels would stay
checkpointed forever. Both API and worker resets use the database helper; worker-initiated resets,
including boot recovery, never reopen a refusal. Retrying a downstream step keeps it intact.
An eligible Retry also resets ordinary stuck failures in the current open level.

No migration is needed. Rollback first disables hooks and new opt-ins and retains a capable
executor while partial or dispatch-refused tasks can resume; retain the outcome rows and markers for
reporting. An older executor must not reinterpret checkpointed partial levels.

## Insight check rounds

A nonempty manual or automatic 08e batch with at least one journal-reported `applied` item
returns a version-1 `insight_revise` continuation through `reviseLoop` to 08. Empty selections and
batches without an applied report retain the ordinary successor, including ordinary late-editor
revalidation for uncertain edits, after any outstanding automatic-mode human decisions are offered.
Before completing an automatic visit without a continuation, 08e refreshes the unacted inventory
and uses the same manual-identity rule as detection. Earlier-cohort decisions and declined or
unconfirmed writer items stay selectable; minor/nit classifications remain report-only.
A manual submission completes without reopening again, including an empty selection.
In automatic mode, a manual fallback offers at most 30 decisions and states how many
were omitted. Those items stay in the unacted inventory. When a page creates a check
continuation, its checkpoint revisits any remaining page; an ordinary manual checkpoint
with no omitted decisions still completes without another selection.
A claim of application is not a claim that checks passed.

The insight handoff invokes the same validation snapshot decision as other late editors. A
moved tree starts fresh 07c/07b rows with `resumeStepId = 08-phase-5-verify`; an unchanged
tree starts fresh 08 directly. The configured forward tail includes a fresh code review and
returns to an owned 08e checkpoint. After a manual batch with no omitted decisions that
checkpoint does not ask for a second selection; an automatic batch refreshes the inventory for
its next bounded cohort. Both publish checkpoint ownership in the required continuation event. Every existing
downstream row in the target round is invalidated, even when Retry changes a previous direct-verify route into a validation route whose target
has no row yet. Runtime recheck bounds and return-address handling remain unchanged.

The snapshot reads each changed file whole within one 512 MiB budget per read, in path order, and a
file past the budget by its first 8 MiB, so a large change never reads as unknown (a same-size edit
past that prefix, in such a file only, re-runs nothing). Its change list uses
`--ignore-submodules=none`, so a submodule HEAD move that the repository tells status to ignore
counts.

The snapshot read honours Cancel: it calls the step's `throwIfCancelled` before each attempt, each
file and each chunk of a file, and rethrows `TaskCancelledError` rather than reading it as an unknown snapshot. The
queue-level recheck owns a task-status/epoch poll for the duration of its snapshot read (2 seconds,
like the step runner): Cancel, Stop and an overtaking Retry abort at the next attempt, file or chunk
check. The poll is released on success or failure and also covers insight handoffs. Git's initial
changed-file read and a single in-flight chunk read remain bounded but uninterruptible.

Insight rounds write no `fix_loop.started` and do not consume `maxFixRounds`. A blocking
check inside an insight round still enters the ordinary implementation fix loop and spends
one of its own allowances. Neither journal history nor spent fix allowances are reset.

## Gate-3 insight choices

Gate 3 always loads insights independently of gate 2 and the automatic switch. When
verification, the pinned review producer and 08e appear in that order before gate 3
and gate 2 also precedes gate 3, every remaining insight, minor/nit included, is offered
with an empty selection and prior reports
are also available for explicit revisits. Form pages contain at most `INSIGHTS_AT_GATE`
choices. Changing `insightPage` and submitting browses without an editor or commit,
clears the page's selection and states the omitted count. Manual 08e uses the same
navigation, including fallback pages which produced no applied edit (T687 #13).
A stored or pinned list without 08e keeps the ordinary commit path and offers no picks;
its insights remain summary-only. No existing pin is expanded. Gate-3 detect persists
only the shared clipped choice projection with stable occurrence ids. Apply validates
the selected ids against that saved page and reloads the full inventory before intent;
a selected id no longer present refuses visibly, never becomes an empty commit approval.
With zero insight identities, detect and apply omit `insightSummary` and
`findingsSummary`, and the form omits the Insight summary section. The existing LLM
recap and ledger path remain in use, including on legacy zero-summary snapshots.

A nonempty pick records a required `gate3` intent and a v1 `insight_revise` continuation
with `mode: gate3`, `stage: apply`, before any staging or commit. Fresh 08e uses only that
persisted selection and bypasses classification and its usual form. Before any pick
starts editing, preflight requires ordered verify/review/08e destinations, gate 3 after
08e, and gate 2 before gate 3 so a failed verify can obtain a fresh approval. Its outcome hands
off with `stage: checks` through the existing validation recheck and fresh 08/review
tail, including uncertain writer outcomes and declined outcomes whose worktree changed
or could not be read completely. An all-`not_applied` batch skips that check continuation
only when host digests from the original gate-3 intent and after the writer match.
The gate-3 intent precedes every 08e writer pass; an 08e Retry keeps that baseline rather
than accepting edits from an interrupted pass as already checked. The journal stores
`worktreeBeforeDigest: { sha256, incomplete }` and `worktreeUnchanged`; step output records
`checksSkipped: { reason: 'all_not_applied_unchanged', batchId }`. A decline's reason may
be blank. A writer's report alone cannot prove no edits: the outcome model permits a
`not_applied` item with changes and does not roll files back. Any applied or unconfirmed
item retains checks. Missing or legacy digests, incomplete snapshots, truncated file reads and nested
checkout directories cannot prove equality and retain checks too. Complete snapshots
force `--ignore-submodules=none` on both status and fork-point path reads: a repository
may hide a changed gitlink with `ignore=all` even though staging includes that move.
The owned checkpoint skips only
gate 2, and only when verification never failed and the cycle's latest 08d2 row (rounds from the
cycle's first round) is not a done `accept`. An accept waives nothing and defers its findings to
gate 2, so gate 2 runs. A gate 2 kept for that reason inside an open gate-3 cycle is latched like
the failed path's: it ignores task/type presets, prior-task reuse, saved answers, queue payloads
and every auto-submit path, keeps the form's computed defaults and parks for the owner. Its answer
needs the owner's matching `step.form_submitted` event for the row and generation, newer than the
cycle's `insight.continuation` event, and the route binds it to the form's row and park stamp like
every latched gate. No `gate2_approved` is recorded, since nothing failed. The requirement ends with
the cycle (workflow-commits says what ends one: a Retry of the pick's row does not); outside a cycle
gate 2 keeps honouring its presets, deferred findings or not. Configured checks on either side still
run.
Approval of that QA-kept gate 2 advances to the following gate 3 without writing a
`gate2_approved` check event; the cycle event still forces gate 3 to park for its own owner answer.
The latest completed QA row is ordered by round, then `run_seq`, then `created_at`, descending
(the latter two defend ties; the normal table has a unique task/step/round index).
Gate 3 regenerates its diff, message and form. Earlier commit/message approval is not
reused, and empty selection retains the existing staging and commit path.

A failed ran 08 check, fixable boot error or other non-cancelled 08 failure records
required `insight.check` state before leaving its row. Successful repair never clears
it. Only a new gate-2 approval records `gate2_approved`. While approval is pending, gate 2
ignores task/type presets, prior-task answer reuse and every auto-submit path. It keeps
the form's own computed defaults, rebuilding unanswered persisted schemas without preset
overlays, forces `autoSubmit: false` and parks for the owner. A saved answer or queue
payload alone cannot approve: the owner-authenticated submit route must have recorded an
explicit decision for that row and rerun generation after the latest failed insight check.
The worker validates that saved answer against the persisted schema and moves the row to
`running` before apply, so a second owner POST during apply is refused and cannot replace
the recorded decision. Malformed feedback returns a form-validation failure before reject
diagnosis formatting. Required `step.form_submitted` evidence is checked again under the
owned row/task fence before `gate2_approved` is written. Gate 2 without a latch retains its
existing behavior. This task-wide latch survives
Retry of the original request/source independently of continuation validity. Gate-3
apply checks it before navigation, picks or Git and revises to gate 2 while pending.
After a gate-3 insight cycle, whether or not a check failed (a failed one also needs that human
gate-2 re-approval first), the first regenerated gate 3 uses the same runner approval
guard: no task/type preset, prior-task reuse, saved synthetic answer, queue answer or
auto-submit variant can apply it. It keeps computed defaults and parks with
`waiting_started_at`. Its answer requires the authenticated owner's matching
`step.form_submitted` event for the row and generation, newer than the cycle's
`insight.continuation` event and than `gate2_approved`.
The route also refuses a stale form: a latched gate's answer must name the row and park its form
was rendered for (see worker-restarts, form park marker).
The requirement survives Retry (of the pick's own row or of a step above it included), Resume and
boot takeover until a gate 3 completes after the cycle as workflow-commits describes (at or after
the cycle's first round, or the pick row's own re-run, completed before the current round); on the
failed path it lasts until a completed gate-3 row at or after the approval's round and below the
gate's own carries the owner's answer written after the latest `gate2_approved` (workflow-commits);
a configured late editor introducing another
round between the gates does not clear it.
A warning note in the form explains that the refreshed changes need a new commit decision.
Gate 3 outside a gate-3 cycle, including after an automatic insight round, retains ordinary
auto-continue behavior.
A pinned list without that destination refuses instead of running off-list. The quick
path now has a dormant gate 2 activated by the same latch. Insight work itself spends
no fix round; actual blocking checks retain the ordinary fix loop and cap.
