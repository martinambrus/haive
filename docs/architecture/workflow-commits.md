# Workflow commits

`ensureGitExcludeEntry` (`repo/git-init.ts`) writes `.haive/` and `**/.claude/settings.local.json`
to `.git/info/exclude` at every `01-worktree-setup` and every `initGitWorkspace`. Linked worktrees
read the main repository's exclude file, so every Haive `git add -A` (gate 3, the DAG issue commit,
run-app, the initial commits) skips both. The second entry exists because Claude Code's "Yes, and
don't ask again" writes the approved command verbatim, secrets included, into that file, and a
person can run `claude` in the task terminal. Claude Code puts the same pattern in the host's global
ignore file, which the worker container does not have, so on the developer host the exposure does
not reproduce without `-c core.excludesFile=`. A copy the repository already tracks still commits.
Do not add the file to the secret-mask globs instead: that glob set is also what `carry-untracked.ts`
copies into every new worktree.

The shared `stageAllArgs` pathspecs also exclude atomic `.haive-tmp`, `.haive-alias-*` and
`.haive-park-*` artifacts at every depth (including companion name records). Gate 3 and DAG issue
commits use that argv for the real and scratch adds; Run app uses the same exclusions in its
preview scope. The KB commit filters its file list with the same exclusions before staging literal paths. Scoped skill directory adds use them too. These partial copies and retained versions never become task deliverables while
waiting for the legacy alias sweep's explicit recovery. Recovered old bytes live under the existing
ignored `.haive/alias-recovery/` directory.

Before `git add -A`, both gate 3 and the DAG issue committer run `assertDependencyCommitSafe`.
It checks uncapped untracked paths and tracked changes against the task's fork point, including
earlier issue commits, deletions and both sides of renames. Modified infrastructure and
third-party source refuse the commit. Restoring upstream source to its baseline is allowed.
Ownership comes from the baseline policy described in [Review scope](review-scope.md), never
a declaration introduced by the agent. Package manifests, lockfiles, patch files and project
integration code remain valid commit artifacts. `.patch` and `.diff` artifacts under the
project's `patches/` directory may mirror upstream package names; files inside installed
packages remain upstream even when they themselves are patches. This guard checks Git deliverables; ignored
installed source and ad-hoc scripts are constrained by the agent rules and review, rather than
being inspected by this path check.
Baseline and working Composer manifests are parsed independently, so a repaired manifest can
establish protection even when the committed copy is malformed; valid baseline evidence still
protects infrastructure when the current copy is broken or removes the framework declaration.

`10-gate-3-commit` generates its message with a pre-form LLM invocation. Detection remains
deterministic: the worker builds the commit-diff snapshot from the same staged, unstaged and
untracked files `git add -A` will include. The message invocation receives bounded before/after
excerpts from that snapshot, with unchanged edges stripped so edits near the end of large files
remain visible. Binary files, oversized content and files that could not be read carry metadata
only; truncation is explicit. A symlink or a submodule carries its target text with a `link` mark,
so a file turned into a link does not read as a content change.
The snapshot is against HEAD, because this message describes the pending commit rather than
the whole task's changes already committed by DAG execution or prior fix rounds.

An untracked nested repository without a checked-out commit is listed separately at gate 3.
The form explains that it can be committed inside, removed, or left out; the outer commit
stages the remaining changes and excludes that checkout. Apply rechecks its HEAD when the
form is submitted, since it may have gained a commit while the gate was waiting. This proof
precedes the dependency guard: only those exact untracked checkout boundaries are omitted
from its proposed deliverables, with tracked changes against the fork point still checked
in full.

A nested repository with a commit is refused at gate 3 when the add would put a gitlink in the
commit that HEAD does not hold and the commit's `.gitmodules` has no entry with that path and a
non-empty url (`_gitlink-registration.ts`, right after `assertDependencyCommitSafe` and before
`git add -A`). What the add would stage is worked out on a scratch index (`GIT_INDEX_FILE` in the
temp dir, filled from the real index with its assume-unchanged and skip-worktree flags, same argv
as the real add through `stageAllArgs`), so the real index is never written. `core.splitIndex=false` is set there because a split index writes
`.git/sharedindex.*` into the repository. The check reads modes and exit codes only. It runs when
the real index already holds a new gitlink, or the status lists an untracked directory (`?? dir/`),
a work-tree type change (` T path`) or an intent-to-add entry (` A path`), the three shapes a
repository can arrive in unstaged. A git failure refuses. It can leave unreachable blobs in
`.git/objects` after a refusal: the same content gets the same id, so a retry adds none and gc
prunes them. At gate 3 unborn repositories stay excluded, and a gitlink HEAD already holds is left alone.
The thrown text names each path and the two ways out, register it as a submodule or include its
files as ordinary files. Detect carries an optional `unregisteredGitlinks`, optional because the
payload is persisted and best effort since apply still decides, and the form lists it.

The DAG issue committer (`commitIssueWork`, `dag-executor.ts`) runs the same check on the issue
worktree, after `assertDependencyCommitSafe` and before its `git add -A`, with no exclusions, so
an unborn nested repository makes the scratch add fail and the step fail loudly, nothing
committed. The refusal is `unregisteredGitlinksMessage(paths, { key, worktree })`: the issue key,
each path JSON-quoted, the worktree as the task terminal sees it, and the two ways out. Way 1 is a
`.gitmodules` entry written into that worktree; the text gives no `git submodule add`, since git
does not run there. Step 06c fails, the issue stays accepted with `merge_status` null, and
`resetDagCurrentLevelForRetry` leaves it alone, so Retry commits it after the fix with no coder
dispatch and siblings already merged stay merged. A git failure inside the check fails the step
naming the issue, never skips the check.

Before any of that, it refuses a rebase, cherry-pick or revert open in the issue worktree, and
unmerged paths, with the rule and wording of gate 3 (below), reading the worktree's git dir under
the repository root. The
step fails naming the issue and the worktree, and Retry commits the issue once the operation is
closed, as after the gitlink refusal.

A `.git` inside a tracked directory is a different shape: status lists its files one by one
(`D dir/a`, `?? dir/inner.txt`), so no gitlink would appear and the add would flatten them, the
repository's history lost with the worktree. Gate 3, the DAG issue commit and Run app Finish refuse
it (`FlattenedRepositoryError`), scanning untracked entries only and reading no `.git` contents, so
a stray `.git` is refused too and the text does not claim each one is a repository. Run app Finish
also refuses the unregistered gitlink, with gate 3's text.

The first commit of a repository that had no git (`01-worktree-setup`, `12-post-onboarding`,
`03-upgrade-commit`, `05-upgrade-rollback-commit`) warns and continues (`initialGitlinkWarnings`), never refuses: a refusal would
stop onboarding of any uploaded tree holding a nested clone. Each path is stored as a step warning,
since the web does not render a step output's `warnings`. A failed check logs and continues. A first
commit that exits nonzero with HEAD moved is recorded as landed in `01-worktree-setup`, the one site
where it happens: 12 and 03 fail earlier, on the staged-name read.

When the DAG commit's `git add -A` stages nothing though the status listed entries, the changes are
inside a nested repository the branch already holds. The step commits nothing and stores a warning
per path. Whether anything is staged comes from the exit code of `diff --cached --quiet`.

A step warning renders as markdown, and each appended note is its own paragraph (a blank line between
notes, `stepWarningAppend`). Data inside a note (a path, ref, label or git output) goes through
`code()`, `codeLine()` or `literal()` (`step-engine/markdown-literal.ts`), or markdown rewrites it:
`__x__` turns bold, `\"` loses its backslash and line breaks collapse.

The invocation asks for a JSON `commitMessage` containing a subject and optional body and
instructs the agent to answer from the supplied changes without using tools. `disableTools`
is a best-effort optimization: adapters that support it disable built-in tools; the others
keep them available and remain eligible. The gate never switches away from the selected CLI
because it cannot disable tools. `toolProfile:'none'` still wires no MCP servers, including
on Muse where disabled built-in tools and deferred MCP tools can cause a provider error.
Git remains host-side. Change evidence is fenced at prompt-build
time. The selected provider's operator rules remain injected, including commit conventions;
the step's explicit JSON contract takes precedence where necessary. Evidence fencing covers
older persisted detect payloads that only have the diff summary. Repository
secret-mask policy removes denied file contents from the message context; it conservatively
omits tracked secret contents too and applies even with masking switched off. Git may not pair
a moved file (`status.renames=false`, content rewritten below the similarity threshold, or a move
over a tracked file), so a denied file moved to an allowed name arrives as a deletion plus an
addition or a modification, a moved file's old path can be recreated in place, and a protected file
staged then moved reads as `AD` plus an untracked copy: when any denied path appears in the change,
under any status, or the change list is capped and may not show every change, no file but a
deletion shows its content, only its path. A failed policy lookup leaves only the diff summary
available, never the unfiltered contents.

The LLM runs before the gate parks and its suggestion becomes the editable form default. The
web changes viewer stays hidden until the form schema is ready, so the terminal can mount
above it without shifting an already visible diff. Completed and skipped gates keep their
diff available, including older records without a persisted form schema. Generation skips
clean workspaces and non-git directories and is optional, with one re-roll for
unusable output: without a usable suggestion the form offers manual entry, never the old static
`feat: apply workflow changes` fallback. Apply uses the submitted message, or the generated
suggestion when the field is absent, and rejects an explicitly blank message before staging.
The optional fallback also applies when the worker supplies an empty or entirely disabled
provider list and dispatch returns no invocation; required LLM steps still fail in that case.
The user can still skip committing. After a gate-3 insight cycle (insights a person picked at a
parked gate 3; an automatic insight round is not one) the first gate 3 must park for a new human
answer, whether or not the cycle's checks failed. A failed cycle also needs the human gate-2
re-approval before it. The runner uses the existing latched approval guard to ignore every
preset and auto-submit source, including prior-task reuse, while keeping the freshly computed
form defaults. The submit route attests owner, generation and explicit commit choice atomically
with the answer; only matching evidence newer than the cycle's start (its `insight.continuation`
event, written in the handoff that resets the cycle's rows) and than any gate-2 re-approval can
advance that pass. A stale tab cannot supply it: the answer must name the row and park its form
was rendered for, else 409 `step_form_stale` (worker-restarts, form park marker). The cycle is
the task's latest apply-stage gate-3 `insight.continuation` event, read task-wide
(`openGate3Cycle`): events are append-only and no Retry touches them, so neither the task's
current round nor what happened to the pick's row since ends it. The requirement ends once a
gate 3 at or after the cycle's first round completed (done or skipped) before the current round,
or once the pick's own row, reset by a Retry after the pick, completed a new pass (generation
above the cycle's, done or skipped) at a round below the current one. Until then Retry, Resume
and boot re-entry keep an unanswered form parked; re-entry after the owner's answer (Resume,
takeover, a duplicate advance) uses that answer and does not park again. A task Retry that
re-offers parks while an accepted answer awaits worker pickup retains its closed wait, saved
values and attested generation, so it applies once without another decision, even when the gate
is the Retry's target. The gate row's own step Retry action resets its answer and generation, so
it asks again. A Retry of the pick's own row, or of a
step above it in the pick's round, pulls the task back below the cycle's round and bumps that
row's generation, yet the cycle stays open: the re-run gate 3 parks, since the cycle's edits are
still in the worktree. The re-run row's own answer, attested like any other (its generation,
newer than the cycle's event), ends the requirement. Either way of ending it needs the completed
gate 3 at an earlier round than the current one, so a gate 3 at or below the pick's round parks
even when a person already answered a later-round gate 3 (a Retry above the pick after the
post-cycle gate 3 was answered parks the re-run once more); that fails closed, and a later-round
row never settles it. Routing is the exception: `gate3InsightCycle` still reads the pick row's
round and generation, so such a Retry ends the cycle for routing only. The failed path has its own
requirement, read from the task's latest `insight.check` event (`failedInsightGate3ReviewRequired`):
while that event is a gate-2 re-approval, gate 3 parks for a new human answer whatever its round, so a
Retry that re-runs gate 3 below the approval's round (round numbers grow, and a Retry re-runs a lower
one) still parks it. The requirement ends once a gate-3 row at or after the approval's round and below
the current one, still done or skipped, carries the authenticated owner's `step.form_submitted` answer
for that row's current generation, created after that approval (event against event, compared in
PostgreSQL). The window is the cycle's: an answer covers the gates after it, never one a Retry reset
below it, so a gate 3 reset below an answered later-round row parks again, and an answer given below
the approval's round (a Retry pulled the task back and the person answered it there) settles only its
own row; both fail closed and settle on the next answer. A Retry that re-runs the answered row, or a
newer gate-2 re-approval, withdraws the proof and the gate asks again; a completion with no stamped
owner answer (an engine skip, an older record) ends nothing, so the next gate 3 asks once. Either
requirement parks the gate. A warning note
explains that the refreshed changes need review and a new commit decision. Inside the same cycle, a gate 2 kept because the accepted QA
review deferred its findings parks for the owner the same way (fix-loop). Ordinary gates retain
their existing preset behavior.
Step-runner retains the invocation through form submission
and recovery using its existing pre-form lifecycle.

The gate tests cover real git changes, message overrides, output validation, containment and
secret omissions. `step-runner-llm.test.ts` exercises the actual gate definition through
`waiting_cli` to `waiting_form` and submission. `workflow-commit-smoke.ts` fabricates its change
before gate 3 detection and verifies that the bypass LLM message prefills the form.

Whether there is anything to commit is decided by structure, never by git's wording (a localized or reworded git used to turn an empty commit into a failure). Gate 3 uses `gitCommitStaged` (worker `repo/git-commit.ts`), and the knowledge-base commit checks its private index the same way: `git diff --cached --quiet --ignore-submodules=none` exits 0 for nothing staged and 1 for changes, and anything else is a failed read that throws rather than reading as "nothing". The submodule flag matches `git commit`'s own check, which commits a staged gitlink move even under `submodule.<name>.ignore=all`. Gate 3 commits the whole index; with nothing staged it still commits while a merge is open, since `git commit` concludes it. It refuses during a rebase, cherry-pick or revert (`wholeIndexRefusal`), a merge stopped inside a rebase included, and over unmerged paths (`diff --diff-filter=U`, with or without an open operation; a failed read refuses), and asks before its `git add -A`, which would mark a conflicted path resolved, markers and all. A merge whose conflicts are all resolved and staged concludes. The step fails with `git commit refused during an open rebase; finish or abort it first`, or with `git commit refused: N unmerged paths (...); resolve them first` naming up to three, as its gitlink refusal fails it, and the form does not reopen. An open operation is read from the state entries in the git dir (`openGitOperation`, over `gitOperationMarker`), so a branch or tag named `MERGE_HEAD` is not one, and a state that cannot be read throws. The knowledge-base commit copies only the selected entries and deletions from the real index onto the parent tree in a private index, leaving unrelated staged work intact. The scoped callers retain missing owned roots when Git still tracks their contents or has their deletion staged: `gitStageScopedPaths` stages roots still in the index and includes already-staged whole-root deletions only in the commit scope, since `git add` rejects those missing paths. Never-tracked missing roots are omitted, and failed index or staged reads throw. An empty knowledge selection commits nothing. The knowledge-base commit refuses an open merge, rebase, cherry-pick or revert before staging and checks again before committing, even when every selected deletion was already staged.

Skill sync commits the files it wrote, as it wrote them, through the onboarding commit's private index (`commitRecorded`), so `git commit` never reads them again: what a person changed or added after the write stays uncommitted (see [Onboarding template versioning](onboarding-upgrades.md)). With something of its own to commit it is refused during an open operation in the same words, and it reads the worktree's status and `HEAD`'s tree; either read failing throws.

The knowledge-base commit (11b) runs when the learning step reports local learnings or deletions, an
investigation or kept knowledge-sync edits, or when the knowledge folders (`KB_PATHSPECS`) of the
task's worktree hold uncommitted changes: a Retry of the learning step can report none while an
earlier run's edits stand. A task with no worktree is not checked, since edits at the repository root
may be the person's own.

11b automatically includes Haive's learning writes and deletions. If a replay leaves a
written learning without a hash, its deletions also need review unless a verified write replaced the deletion. 11b includes files from accepted
01e and step 11 proposals that were clean before the run and still match its end snapshot.
A skipped, declined or unmeasured run grants no automatic selection. Other dirty files stay
unchecked. Auto-continue pauses for edits to a pending measured proposal and preselects those files
for confirmation. The form offers every path. Summaries name up to eight and count the rest. A human submit
reopens if an included file changes or another knowledge file becomes dirty. In composition,
11b restores `commit-reviewed` for push and cleanup. It can leave files dirty, so cleanup
still checks the worktree before removal.

Both knowledge commits use `commitKnowledgeTrees` in `_kb-commit.ts`. 11b calls it directly,
and the 01e approval calls it through `commitProposal` in `01e-external-kb-sync.ts`. Both run the
staged-credentials scan of gate 3 (`scanStagedCredentials`, scoped to the paths they staged) before
they commit. Unlike gate 3, which only warns, a candidate refuses the commit: the index is put back,
the form reopens with the file and the kind of finding named (never the matched text), and the
person removes it, or unticks the file at 11b, and submits again. Incomplete coverage (a limit hit,
an unreadable or binary file, or a failed Git read) is a warning after the commit, as at gate 3.
The scan reads the private index against the captured parent. `commit-tree` commits the tree
from that index and `update-ref` advances the branch only if the parent still matches.
A check after the scan also reopens the form for
worktree edits, recreated deletions or outside changes to the index on the selected paths.
After staging and before the scan, both steps restore the index and reopen the review if a
worktree file differs from the version 11b checked at submit or 01e recorded in `kbAfter`,
the staged blob differs from Git's representation of those reviewed bytes, a reviewed file
is missing from the index, or the index still contains a deleted path or any of its children.

Gate 3 saves the message, verification stamp, exclusions and credential scan in the step generation’s apply receipt before committing, then records the new HEAD sha and changed files, using the receipt’s unique reflog action to recover an interrupted commit without staging again. Gate 3 refuses an unconfirmed intent if the marked commit is missing or is no longer reachable from HEAD, including after an amend. A read git gave no answer for (`gitGaveNoAnswer`) is retried once; if it still has none, `tasks.commit_sha` keeps whatever an earlier round stored (NULL on a first round) and a step warning names the read; a plain non-zero exit still writes NULL. A NULL sha means `haiveOwnShas` cannot recognise that commit as Haive's own later.

Run app's Finish commits only what the form showed. The form pins the reviewed paths, their parent
commit and the tree built from them (`commitPreview`; Haive's projections and atomic-write temp files
are left out), and Finish commits that pinned tree with a compare-and-swap on the parent
(`commitGitPreview`, `repo/git-preview.ts`): an edit made in the terminal after the preview, or
other staged work, is neither swept into the commit nor lost. The reviewed paths start from the real index,
so a staged removal stays removed (an ignored file taken out of tracking is not added back) and
paths outside the scope stay at the parent. A reviewed path marked assume-unchanged or
skip-worktree makes the preview unavailable, since git would commit its staged bytes while the
diff shows the work tree. A preview taken with no edits reopens at Finish once the session has
some; a non-empty preview leaves later edits to other paths uncommitted. If the reviewed bytes or the branch
changed before Finish, the form comes back refreshed with a warning note asking to review the new
preview (older parked forms too, since the note is added outside their frozen schema); only the
parent mismatch reads as "branch changed", any other ref-update failure is an error. When the
preview cannot be built in full (a diff read failed, or more than 500 changed files) Commit is
hidden and the form says why: an oversized session is committed from the terminal, and Finish still
works without committing. Its commit refuses while a merge, rebase, cherry-pick or revert is open in
the checkout ("Finish or abort the open rebase before committing session edits."), since
`commit-tree` and `update-ref` run no check of their own. Before the ref move, the worker saves a
`step.app_session_commit` event with the ref, parent, tree, commit SHA and reviewed paths.
An event write failure stops the move. A failed ref move can leave an event, so the event
alone never proves that a commit landed.

Step Retry, task Retry and worker recovery can clear the preview and answers. Before building
another preview, detect reads this step's 20 newest such events, newest first, and takes the
first that matches the checked-out ref and HEAD (a failed attempt leaves an event of its own).
HEAD must be the exact commit with the recorded parent and tree, or the exact projection
put-back recorded directly above it. A match finishes any pending index refresh and shows the original
commit SHA in a note field. The note keeps the form parked under auto-continue even when
there is no origin and therefore no Push field. The recovered form offers Commit only when the
fresh preview has changed paths; a ticked Commit saves the displayed edits on top of the landed
commit. If the preview was empty when the form was built and the worktree gained edits since,
Finish reopens the form with them. With Commit unticked and nothing new, Finish rechecks the
match and records `committed: true` with the recovered SHA.
Selecting Push again resumes any unfinished put-back before pushing. A push failure remains
a best-effort note. With the original form still present, apply also recognises a landed
preview by parent and tree and rechecks the reviewed bytes.

A successful refresh marks the session event `indexRefreshed` for that commit. Later retries
skip the refresh, since a staged revert or removal of an added file also matches the parent.
An unmarked event still needs the check, including after a crash between Git and the event update.
The refresh refuses an open Git operation only when there are entries to reset. It resets
only reviewed paths whose index entries still match the parent (`diff-index --cached`),
preserving other staged versions, removals, conflicts and projections. It rechecks the tip
and branch before the reset. A failed refresh fails the step even during detection.
A different branch or foreign tip gets a fresh preview.
Its gitlink check judges the pinned tree, not the live index: the
scratch index is filled from `preview.tree`, only gitlinks it adds or changes against the preview's
parent are judged, and `.gitmodules` is read from that same tree, so a registration staged after the
preview does not count. Before the ref compare-and-swap, before the index reset, and on that Retry
before put-back and before push, `symbolic-ref -q HEAD` must still print the previewed branch
(exit 0), or still exit 1 (detached) for a detached preview. A switch found before the write
refuses with "branch changed"; one found after the ref moved skips the reset and names the branch
the commit landed on (at the push seam that text is the push's failure note). Git has no atomic
HEAD-and-ref check, so one process spawn between the second check and the index-only reset of the
reviewed paths stays open; at worst a reviewed path shows as unstaged on the new branch. A
detached preview has one more such window: `update-ref HEAD` follows a HEAD that was just attached
to a branch at the preview's parent, so the commit lands on that branch and the second check
refuses the reset.

Run app's Finish form treats Commit and Push as independent choices. A push with Commit unticked
publishes the branch's existing commits without staging or committing session edits; the ordinary
projection put-back still precedes the push and leaves unrelated staged and unstaged work alone.
The push keeps its existing best-effort failure note. Learning capture carries gate 3's structural
`committed` outcome separately from its SHA: a landed commit whose SHA could not be read is described
as recorded with its SHA unavailable, both in the prompt and in the deterministic fallback learning.
An explicit no-commit outcome retains the no-commit wording. An older detection payload with neither
a SHA nor a recorded outcome says that its outcome was not recorded, rather than inferring it from
message text.

Every diff builder redacts both content sides with the committed-secret scanner
before artifact persistence. This covers `.haive/gate3-diff.json` (gate 3 and Run app),
`learning-knowledge-diff.json`, `kb-commit-diff.json` and `external-kb-diff.json`.
Learning extras, including learning operations and investigation drafts, use the
same rule as git-backed files. Redacted entries carry `contentWithheld`, lose their
`editPath` and stay read-only; a redacted preview must never overwrite actual files.

The files/raw and files/content routes recheck all four names under `.haive/`,
including legacy artifacts outside the current workspace but inside the repository
anchor. Redaction parses JSON before scanning each content side, so escaped source
is not scanned as serialized JSON. NUL content is withheld in full. Malformed or
partial artifacts return a valid withheld diff artifact whose unreadable entry
shows the policy marker, rather than raw text or an unparseable marker response.
Raw artifact reads are bounded to 128 MiB (including JSON escaping) and refuse larger
files. Existing repository files and Git contents are unchanged. The ordinary
worktree/editor/archive endpoints still serve actual files; these are separate from
the named diff artifacts. Existing artifact files are rechecked on serve, not backfilled.

## Origin

Gate 4, worktree cleanup (base and pull request), post-onboarding and its step 13 push, Run app
Finish, plan merge confirmation, and Save & push for both the plan and Haive data preview the
effective push destinations. Before pushing, Haive checks every fetch and push address of
`origin` against the approved identity, including Git rewrites. The preview redacts addresses
after comparison.

When a CLI switch restarts plan merge detection, Haive clears the previous confirmation and
asks for approval of the destination it reads.
If a task with an existing origin loses its repository link, Gate 4 replaces the push checkbox
with an explanation and refuses a requested push before restoring projections.
A Run app session parked before the upgrade has no saved destination, so Finish puts back
Haive's files and refuses the push with steps to push by hand.
Plan Save & push asks for a refresh if Haive could not read origin.

## Tree re-check at submit

Gate 3's change list, diff preview and freshness rows are what `detect` saw when the form was
built, while `apply` stages everything (`stageAllArgs`), so an edit made while the form was parked
used to be committed unseen. `detect` now stores `tree` (`_gate3-tree.ts`): `base`, a sha256
`fingerprint`, and `files` (8-hex digest per path, kept only for at most 100 paths and 16 KiB of
path text because the row is shipped to the web). It is read BEFORE the status read and the diff
artifact, so an edit after it can only cause an extra reopen, never a missed one. At a person's
submit `apply` reads the same scope again immediately before `git add`; a different fingerprint
throws `ReopenStepFormError` (`notice`, `reuseFormValues`). The runner re-detects, re-parks with
the new change list and a warning note that says nothing was committed and names at most 8
changed paths (added, removed or modified, JSON-quoted code spans), and re-offers the person's
`commit` and `commitMessage`; the suggested message is not regenerated. Nothing is staged,
committed or pushed on the refused submit, and the next submit compares with the refreshed `tree`.
A file that keeps changing therefore blocks the commit until it stops; the notice names it.

What counts is what `git add -A` would stage: the paths of `git status` read with the `stageAllArgs`
pathspec (`stagePathspec`), unioned with the files changed since the fork point (`readChangedFiles`,
the same union as the stamps). Neither passes `--ignore-submodules=none`: git 2.56 (the worker image's)
does not stage a submodule HEAD move that `submodule.<name>.ignore = all` hides, so neither does this
read (git 2.43 did stage it; measured in the worker image, 2026-12-25). Each path counts by what it is: a regular
file by its size, bytes and owner execute bit (the only mode git records), a link by its target
(never followed), a nested checkout by its HEAD, which is all the add records of it. A nested
checkout whose HEAD cannot be read is marked unread rather than making the change unknown. Files are
read whole while they fit a 512 MiB budget per read, taken in path order. A file larger than what is left of it is
read by its first 8 MiB, so size never makes the re-check unreadable; which files that covers follows
the order, so past the budget the notice can name a file that did not change. Ignored files,
`.haive/` (through `.git/info/exclude`) and the `.*.haive-park-*`, `.*.haive-tmp-*` and
`.*.haive-alias-*` artifacts never count; gate 3's own `.haive/gate3-diff.json` is left out by name
(untracked it is listed by status, staged it is listed by the fork-point diff). `.haive-data/**`
is staged by `git add -A`, so it counts. Each path on disk also records whether the index removes it from
HEAD while an ignore rule covers it (`git diff --cached --diff-filter=D` with the same pathspec, then
`git check-ignore`): `git rm --cached` of a tracked file that an
ignore rule covers leaves its bytes unchanged, yet `git add -A` keeps the removal and the commit deletes
it. A changed path marked assume-unchanged or skip-worktree can also keep its staged bytes.
Gate 3 shares Run app's flag check before building the diff. Detect saves the previewed paths,
including rename sources. Before the real add, even on unattended and root-mode submits, the
check covers those paths plus the staged paths (staged only for older forms). Unrelated flags
are left alone. The refusal names up to eight paths, counts the rest and gives two
`git update-index` commands to run in the repository Terminal. They cover every flagged path, each
quoted for the shell, and target the linked worktree's own index when present. Submitting a refused preview always
reopens the form for a fresh review, regardless of the commit box. Once the preview succeeds,
`rerunPreForm` runs the message generation skipped during refusal. Ordinary staging or committing
in the terminal between park and submit does not change the fingerprint. `changeFingerprint` (the stamp fingerprint) is untouched:
it also lists the park, tmp and alias artifacts, so the re-check is a separate read.

No fingerprint check, committing as before: a park from before the field (no `tree`), a task with no worktree
(root mode: no `tree` is recorded, as `taskChangeFingerprint` reads none), a form-time read that
failed (`fingerprint: null`), an unattended submit, an unchecked `commit`, a page flip and a pick
of insights (the last three return before staging). Unattended means the runner filled the form
itself and passes `autoSubmitted: true` to `apply` (task pre-answer, prior-task values, zero
fields, step defaults, all one branch of `step-runner.ts`). Gate 3 declares no
`autoSubmitDefaults`, `reuseLastCompletedFormValues` or `alwaysWaitForUser`, so
`tasks.preAnswers['10-gate-3-commit']` is the only source it can receive. An unattended submit skips
the tree re-check but reopens a refused preview. A redelivery after a crash
loses the flag and can reopen at most once. Fail closed: known at form
time and unreadable at submit refuses with a notice and commits nothing; if the refreshed
detect cannot read either, it stores `fingerprint: null` and the next submit proceeds.

Limits: what neither fingerprint reads (uncommitted edits inside a nested repository, which the outer
commit does not record), past the budget what follows a file's first 8 MiB, the window between the
re-check and `git add`, and one more full change read per gate-3 detect and per submit. A submit writes one observation stamp
(`recordGate3Tree`) whose `apply` says what it did: `commit` (it went on to stage, whether or not a
commit landed), `refused` (tree re-check or refused preview, including a page flip), `skip`, `picks` or `approval_required`.
Other page flips and failed checks write none. The stamp and the trailer share one read of the
change.

## Sensitive-path attention at the gates

Gates 2 and 3 each show one fixed **Sensitive paths** status row for CI workflows,
agent configuration/hooks/personas/skills, database migration directories and secret-pattern
paths (`_gate-attention.ts`). This is informational: neither approval nor commit defaults change.
Both reuse the House rules change reader (dirty/untracked plus the task fork point), so deleted
files, rename sources and clean DAG commits count. Agent directories come from the CLI catalog;
rules files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) at any depth count too. Secret paths use
the effective commit-context masking policy: default deny globs and carve-outs, repository
allow rules and deny extensions, even with masking off. Tracked paths count. A failed policy
lookup keeps the defaults and marks the row INCOMPLETE.

The row groups by category, reserves one named entry per matched category before filling its
30 category/file slots, and counts omissions while naming the affected categories.
Paths are capped at 500 Unicode code points with an explicit truncation marker, JSON-quoted in safely delimited inline
code spans, then bounded again when rendering persisted data. A failed inventory shows INCOMPLETE,
never a clean claim. These locations are display data only; no new evidence enters prompts.
Bidirectional formatting controls (U+202A–U+202E, U+2066–U+2069) and Unicode line separators
are visible escapes; truncation never splits a surrogate pair.
Optional detect fields preserve older payloads; already parked form schemas stay frozen.

## Staged credential attention

Before gate 3 parks, `_staged-credentials.ts` scans added lines in a scratch index built from
the real index plus `stageAllArgs` (the same operation apply will run). The scratch helper is
shared with the gitlink check and preserves assume-unchanged and skip-worktree flags; it never
writes the real index. Thus unstaged and untracked files that Commit will stage are included.
The diff starts at the same frozen fork point passed to the Sensitive paths inventory
(`resolveDiffBase` / `readChangedFiles`), so already-committed DAG issue changes count too.
With a clean tree there is no scratch staging: committed task changes are read directly from
the index, and a known base equal to HEAD skips the scan. An unavailable task base falls back
to staged-only coverage and states that committed task changes may be missing, even on a clean tree.
Apply scans the actual index against that frozen base again after staging and before committing;
older detection without a base retains staged-only behavior. Only counts and fixed
coverage reasons remain in apply output, since generic recap prompts can receive it. Detailed
locations and incompleteness are saved as best-effort step warnings in markdown, a list item per
candidate with its path in a code span. Ordinary warning-write failures cannot block this informational scan;
TaskCancelledError and StepSupersededError propagate, including through scan/preview catches.
Scratch indexes and their companion locks are removed after success, Git failure and cancellation.

The fixed **Staged credentials** status row names only file, new-side line and the existing
scanner's pattern kind. It never keeps patch bytes, error text or any part/hash of a matched
value. Only added lines count; removed lines and context are not nominated. The scanner already
exports its pure text rules through `_credential-scan.ts`; onboarding behavior is unchanged.
Git textconv and external diff drivers are disabled, renames are read as deletion plus addition,
and literal pathspecs keep repository names from becoming options or patterns. Both diff reads
pass `--text`. Git numstat may still report `-` under `-diff` / `binary` attributes, so those
records receive a forced-text probe capped at 64 KiB (or the injected per-file limit if smaller).
The change inventory leaves deletions out (`--diff-filter=d`): they add no lines.
Each probe is one git spawn, so at most 200 records are probed. Later `-` records are left unread
and counted as not probed (reason `binary probe limit`); the text files after them are still scanned.
A NUL-containing or overflowing probe is disclosed as binary without spending text-file slots
or the total patch-byte budget. A complete probe without NUL is scanned as text; zero added
lines are clean.
Invalid UTF-8 in a path, hunk header or file marks that file unreadable and scanning continues
with later files. Unreadable patches and exceeded limits produce INCOMPLETE with fixed reasons;
timeouts say time limit and output overflow says byte limit (oversized for a per-file patch).
A clean bounded scan adds no row and makes no exhaustive coverage claim.

Limits (injectable for tests): 500 non-binary patch candidates, 512 KiB per text patch,
8 MiB of patches total, 2 MiB per change inventory, 100 retained candidates, 64 KiB and 200 records
for binary probes, and 20 seconds
for each scan including fork-point resolution and scratch preparation for the preview.
Index-copy listings retain the gitlink helper's repository-sized 64 MiB budget instead of the
change-inventory cap; staging commands retain Git's normal 64 MiB budget too. Only the scan's
diff/numstat reads use its smaller output caps. Output overflow is disclosed as byte limit.
Mode-only records
with zero added lines spend no file slot. Limits and omitted hits are stated in the row.
These are patch-byte limits, so a large single added line can be unavailable. Paths are capped
at 500 Unicode code points and JSON-quoted inside CommonMark code spans whose delimiters are sized to
the path. No new location or match data is included in agent prompts. New detect/output keys
are optional: pre-deploy detection still applies, and already parked forms stay frozen. Edits
made after the preview reopen the form at submit (Tree re-check at submit); what the actual-index
scan finds in the staged files is reported by its counts and warnings and never blocks or reopens
the gate. There is no credential validity check and the
shared scanner's placeholder exclusions and lexical blind spots still apply.

## Verification stamp and commit trailer

Gate 3 records what each check found about the tree it commits in `tasks.verification_stamp`
(`{version: 1, round, build, checks}`, `_commit-verification.ts`; `build` is the Haive build stamp).
A step reset clears outputs, so the row is the durable copy. It is written only after gate 3's commit
landed: a failed commit, "nothing to commit" and an unticked Commit leave it, the last commit wins,
and a stamp that cannot be built writes null.

Checks: `tests`, `lint`, `typecheck` and `smoke` (08), `test_management` (08b), `validation` (07b),
`browser` (08a), `review` (08c), `qa` (08d). The code audit and house rules are not in it. Values:

- `none`: the run has no row for the check, no command was detected for the slot, or the runtime was
  not probed.
- `not_run`: the row is not done; the slot is turned off, unticked, stopped by its environment or a
  failed dependency install, or killed; no slot ran; or the result is skipped, manual, unreviewed,
  incomplete or covers only part of the change (a test pass that needed a filtered rerun, which
  classified the failure as flaky, is one).
- `passed` / `failed`: the check completed. Validation follows gate 2's predicate, so `VALID` with
  advisory issues or a `FAIL` dimension reads passed although its role adapter says incomplete. An
  advisory review verdict or an unrefuted upstream finding reads failed.
- `accepted_risk`: failed, and this round's gate 2 approved.
- `stale`: a passed or failed result whose `verification.tree` completion fingerprint differs from the
  tree being committed, cannot be compared (a task with no worktree has none, nor does a change
  past the fingerprint's limits) or has no pre-work read beside it. With no such event,
  the row is from an earlier round or the tree changed since the gate 2 decision. Validation is stamped
  at its validator passes, so a change after the last one reads stale, the fixes of a fixer pass that
  ended the loop included. "Changed during the check" with an unchanged completion tree counts
  as fresh.

A repository can opt in to a commit trailer (Tooling page, "Commit verification";
`repositories.verification_trailer_enabled`, off by default). Gate 3 then appends one line after the
person approved the message, so no model writes it:

```
Haive-Verification: tests=passed lint=passed browser=not-run review=passed
```

`none` checks are left out (`Haive-Verification: none` when all are). The line joins an existing
trailer block as git decides one (`verification-trailer.ts`) and replaces any line of that name below
the subject, its folded lines included. Step 12's squash writes a new message, so it appends the line
again from the stored stamp. With the switch off both messages are unchanged.

Limits: KB and skill commits (11, 11b, 11d), run-app and onboarding commits get no line. The line
describes the tree gate 3 committed, not commits made after it. A tree that is clean at gate 3 (a DAG
run whose issue commits hold everything) gets no stamp and no line. A forge-side squash can drop the
line. `git interpret-trailers --parse` does not read it below a `---` line in the body;
`git log --format='%(trailers)'` does.

## Gate signal modes

Two gate signals have an admin setting, `off` (default), `observe` or `enforce` (Admin, workflow tab;
`GET/PUT /admin/config/gate-signals`; registry `GATE_SIGNALS` in `@haive/shared/constants`). A later
signal is one registry entry plus its evaluation in `_gate-signals.ts`. An unknown or unreadable
stored value reads `off` with a warning, so a config read that fails does not block.

- Stale check: a check of this round whose completion tree differs from the current tree. Only
  `stale` stands: `unknown` and "changed during the check" do not, so a task with no worktree never
  stands, and neither does a change past the fingerprint's limits.
- Check tamper: the task's history holds a flag. The history is cumulative, so a reverted edit still
  stands; a scan that could not run does not.

Gate 2 reads the settings again when the decision is applied, so a form parked under another mode
follows the current one. Under `off` nothing changes. Under `observe` an approval with a signal
standing writes one hidden `verification.gate_observed` event per gate row and rerun generation
(signals with paths or check names, never contents) and blocks nothing. Under `enforce` approving
needs a written reason (`overrideReason`, trimmed, at most 1000 code points) or the form reopens with
a note; rejecting never does. The field is human-only, so no pre-answer, reused answer or default
passes the block. One reason covers every signal standing when the decision is applied, one that
appeared after the form opened included. The accepted reason is stored as `acceptedBlocks` in the
gate 2 output and in the commit's stamp, never in the trailer or in a prompt. A database read error
under `enforce` fails the step; under `observe` it only warns.

Not gated: gate 1 and gate 3, the gate 2 that a gate 3 insight cycle skips, and `quick_bugfix`, which
has no gate 2.

## Task outcomes

Admin → Workflow → **Task outcomes** (`TASK_OUTCOMES_ENABLED`, default off) enables collection,
the Statistics card and [Step 11](learning-reconcile.md) context. Turning it off retains existing
events and stops the sweep. The ordinary PR workflow and its claim observations remain independent.

The existing PR poll writes `outcome.merged` or `outcome.closed_unmerged` with the PR state in one
transaction. The event carries the PR number and landed SHA when known. Its time is the forge merge
time when available, otherwise the observation time. One stable id per task and PR makes replay a
no-op. A direct push alone adds no PR event. Polling stops at close, so a reopened PR stays
closed unmerged even if it later merges. A merge after **Finalize now** is never observed because
the task has left `waiting_pr`.

At most hourly the same worker checks the last 30 days of merges and recorded pushes (11a, pushed
step 12 feature landings and committed Run app pushes). It reads the fetched default branch
(`origin/HEAD`, otherwise the configured repository branch, using the local branch if there is no
tracking ref). It never fetches. Repositories share 200 first-parent commits per sweep. The first
repository rotates after a full pass. A shortened pass leaves the first unvisited repository
next in line. An in-memory cursor resumes an unfinished page walk while the tip stays unchanged.
A new tip or a worker restart starts the walk at the newest commit again. A fast-moving tip can
keep older commits beyond the repository's share of the budget.

The landing's first-parent diff must cover every recorded task path (the reviewed paths for
Run app). An empty list or a gate 3 list at the 200-path cap cannot establish coverage. Only
a merge can proceed without a path record. A fast-forward can land a merge of the base into
the task branch, whose first-parent diff shows the base changes. The gate 3 list is the union of
every round's commits, not the net change, so a file one round edits and a later round restores
stays listed and is absent from the landing: such a task is not observed, and neither is one
whose list reached the cap.

For a task with multiple recorded gate 3 commits or a DAG plan, a single-parent landing must
also differ in patch id from the task's last recorded commit. The worker skips an identical
patch or an unavailable comparison. This avoids counting a revert of just the last fix when
several rounds edited the same file. A squash can still qualify.

The worker compares both directions with `git patch-id --verbatim`, newest commit first.
The first matching patch decides the outcome. An unreadable patch before that match leaves
the outcome undecided. Commit subjects and clock order play no part.

An inverse writes `outcome.reverted` with the landed and reverting SHAs and the reverting
commit's date. Subsequent sweeps check only commits after the recorded match. A forward match
supersedes a recorded revert with `outcome.reapplied`; coverage is not proved again, since the
first event was written only after it passed. Each successor names the event it replaces
and has a deterministic id derived from it. Statistics and step 11 ignore superseded events,
even when the successor falls outside the statistics window.

Only an exact inverse of the selected patch counts. A partial revert of that patch is missed,
and path coverage alone cannot prove that the patch represents the whole task. A re-apply
with a different patch id leaves the task marked reverted. A base sync can put a landing or
revert behind a second parent, and a history rewrite can remove it. In either case the sweep
can miss a revert or leave an earlier revert recorded. Missing objects, oversized patches
and scan limits can also leave a change unclassified.

Step 11 gets up to five distinct earlier tasks with recent reversions or unmerged closures from
the same owner on this repository. Task id, date and single-line title travel inside the untrusted
fence. All four events stay out of Activity.
