# Merge conflicts

The DAG's level merge and the merge resolver (`12-worktree-cleanup`, `00a-sync-base`,
`13-onboarding-push`) share the git core in `git-merge.ts`. Each fix agent edits the conflicted
files, and the host verifies, stages and commits, so a fixer must never start from what an earlier one
left. The following rules keep it that way, each MEASURED on git 2.43 and 2.54:

- **Unmerged paths are read with `-z`** (`unmergedPaths`). Without it git quotes a name holding a quote
  or a non-ASCII byte, the quoted name reads as a deleted file, and its conflict markers were committed.
  A failed listing is unknown, never an empty conflict set: callers deciding a commit or an abort
  require the read and throw; report-only callers retain the nullable result.
- **A conflict is told from a refused merge by MERGE_HEAD naming the merged ref** (`openMerge`). A
  refusal (a local change or an untracked file in the way, a ref git cannot resolve) opens nothing and
  exits with the codes a conflict does, and used to send fixers into a tree with no merge in it. It
  now halts with git's own reason.
- **`merge --abort` refuses once a file the merge staged is edited**, a fixer's edit to a cleanly
  merged file, and used to leave that half merge for the next fixer. `abortMerge` puts those paths
  back from the index, each by its bytes, and aborts again. An abort that still fails halts the step
  with a `merge.abort_failed` event, and nothing is dispatched into the merge. A merge open for
  another ref is an earlier attempt's and is aborted before a new one opens.
- **A person's own checkout is never written to.** The worker's `/host-fs` mount is read-write, so under
  `HOST_REPO_ROOT` nothing is put back from the index and a merge open for another ref is left alone:
  both halt and name what blocks them.
- **A same-branch merge halts while another task works in the checkout.** A same-branch merge
  (00a's divergence merge, 12's `merge_remove` on the base, `13-onboarding-push`) opens in the
  repository's checkout itself, so a task working there without a worktree of its own would have its
  tree changed under it. As 00a's fast-forward does, the set-aside counts such tasks
  (`checkoutHoldingTasks` with `rootOnly`, this task left out), and each section that opens a merge
  there, or clears an earlier attempt's merge first, takes the repository's task-creation lock
  (`lockRepositoryTasksKey`) and counts them again before it moves anything. Every task's start takes
  the same lock to move it from `created` to `queued` (`markQueuedForStart`), so none becomes a holder
  between that count and the move; a create with a repository takes it before its insert, as every
  other holder does, so no create inverts it with the repository row or the database-snapshot lock. An api start waits
  at most 5 s for that lock (`TASK_START_LOCK_TIMEOUT_MS`) (`boundedLockWait`, `api/src/lib/repository-busy.ts`; the plan-merge
  start's wait on its own lock too) and otherwise answers 409 "The repository is busy, try again",
  having created and queued nothing; the bound is lifted once the lock is held. The worker's movers
  wait without a bound, since none of them retries.
  A count above zero halts the step with "N other task(s) working in this checkout; nothing was
  merged. Retry this step once it/they finish(es)." and nothing is merged or aborted. A cross-branch
  merge runs in the shared `<base>--base` worktree and is not fenced.
  The opposite direction is fenced at START: a task that would work in the checkout itself
  (`decideTaskWorktree` says root) is refused with 409 "A merge is still open in the repository
  checkout. Finish or abort it, then try again." while a same-branch merge is open there
  (`assertRootMergeIdle`, `api/src/lib/root-merge-busy.ts`, run under the same task-creation lock).
  Every re-drive of a root task takes the same check under the same lock and answers the same 409
  before it writes or queues anything: task and step Retry, AI Retry, Resume, Skip, a CLI switch that
  re-runs a step, a form or clarification answer that reopens a failed task, and the worker's
  allowance, form and fix-loop reopening (`taskRootMergeBusy`, `shared/src/root-merge-busy.ts`).
  Dead-task revival reads it as a transient hold: the task stays dead, the reason is logged at info
  and `retryHeldRevivals` tries again once the merge settles. The claim's own task is left out,
  since its Retry is what resumes the merge. A live task's continuation (an answer to its own
  merge's clarification, an auto-continue wakeup) is not a re-drive and is not checked.
  Open means a live merge-dir claim on the root whose step's `merge_resolve_state` is same-branch and
  not done or pushing, judged by the worker's own `liveClaimHolder` (shared): a completed task's, a
  skipped step's or a torn-down cancelled task's claim is stale and refuses nothing. It also means a
  merge a cancelled task left open and recorded (`merge.left_open`) that is not yet settled. An
  immediate create-and-start is rolled back. Worktree and cross-branch tasks start as before.
- **A merge dir holds one task's merge at a time, by a claim and fenced sections.** A cross-branch
  merge runs in a worktree named from the base branch alone (`main--base`), shared by every task
  merging into that base, since git allows the branch in one worktree. A step takes the dir in
  `merge_dir_claims` (one row per dir, `claimMergeDir`) before its first git write there, under
  the dir's advisory lock (`inMergeDirLock`, key `hashtextextended('merge-dir:<mergeDir>', 0)`), in
  a transaction of its own so the claim is committed ahead of the writes it covers. The claim is the
  same step's again on a re-entry, a Retry or a base-sync round, and the same task's from an earlier
  step. Another task's claim halts the step, naming that task, without touching its merge; the Retry
  asks again. It is released by the owning pass, in the section that removes the base worktree and
  records `done`, or in the section that records a halt leaving no merge of the step's own open or
  landed and unpushed (nothing opened, git refused it, or it was aborted cleanly); by `handleCancelTask` once a docker listing shows no cli sandbox of the task left (the cancel
  first marks every unended run of the task superseded, so one still queued refuses to create its
  sandbox after the listing, and the listing counts created sandboxes as well as running ones; a run
  that read its last superseded check just before the cancel and creates its sandbox just after the
  listing is still missed, until the superseded poll stops it within 5 s; running-list item #262)
  (`releaseTaskMergeClaims`, each claim deleted under its dir's lock, so a section the old pass is
  inside finishes first), since the cancel commits before the fixer it ran is stopped; a listing that
  fails, times out or still shows one keeps the claims, skips the dir-touching teardown and the
  finish record, and fails the CANCEL job for the stalled re-drive; or by the foreign key when the
  task goes. A completed task, a
  skipped step, or a cancelled task whose `task.cancel_finished` event exists is stale: the next
  claim takes the row over and its abort cleans the leftover. The event is written after the
  release, so it also covers a claim that committed after the release read the task's claims; a
  cancelled task without it still holds, since its fixer may still be running, until the stalled sweep gives its teardown up and writes the event with `abandoned: true` ([worker restarts](worker-restarts.md)). A
  failed task keeps the claim while its own merge is open (`MERGE_HEAD` is the step's) or has landed
  and is not yet pushed, since its Retry resumes it. It also keeps the claim on a failed Git read unless the worker confirms the
  directory is absent. A failed `git worktree add` halts the step the same way: the claim is released only when the
  base directory is absent and the repository confirms the feature has not landed. A crashed worker's claim stays held until boot re-drives the step.
  A Retry takes the claim again at every phase but `done`.
  When a Retry of 00a chooses Skip or another base, apply checks the claimed checkout against the
  saved merge, aborts its own open conflict before releasing the claim and keeps the claim on failure.
  Skip counts only when the form offered it. If the fetch or comparison failed and the base
  stayed the same, apply fails with the merge, its resolution and the claim intact for Retry.
  Every host-side write to the dir in `merge-resolver.ts` runs in `withMergeDirSection` except the
  network-bound ones (the pre-push fetch and the push, below) and the re-sync of Haive's own files
  that precedes the push: one transaction that holds the lock, reads the claim FOR UPDATE and requires
  it to be this step's, checks with a plain read (`taskWriteTarget`: the pass's epoch, and not
  failed, cancelled or completed) that the task is still live, and refuses with `StepSupersededError`
  before `fn` runs. The task row is not locked: a lock there deadlocked with a Retry, which writes
  its step rows before the task row. A Cancel, Retry, Skip or Stop lands on the task row at once and does not
  interrupt a section in flight; every section that starts after it, including one already queued
  on the lock, reads the task as moved on and is refused, and the cancel's release waits for the
  section in flight. Waiters poll
  `pg_try_advisory_xact_lock` in a fresh short transaction per attempt (100 ms doubling to 1 s), so
  none holds a pooled connection between attempts (the pool is 10; blocking waiters starved it and
  the holder's own pool write). `fn` writes the database through its `tx` only: a pool write waits
  on a row the section holds, and the step row is never locked (a pass's own `updateOwnedStep` would
  wait on it). Reads a section needs (the secret-mask
  policy, the squash message, a fetch credential) are made before it. A landed feature merge is saved as
  `squashing` in a section of its own (squashed or not; the phase means "landed, not yet done"),
  with the merge commit's sha (`squashMergeSha`) ahead of any reset, so a crash between the reset and
  the commit re-enters it. `squashMergeCommit` decides in a fixed
  order, on parents, trees and ancestry only: a feature already contained in the base tip recorded
  at the first open (`baseShaBefore`) has nothing to squash, unless the recorded merge, `ORIG_HEAD`
  or HEAD shows this merge's interrupted squash (a two-parent commit on that tip), which goes to
  the proofs below instead; HEAD at that tip is a reset already
  made, committed only when the recorded merge commit has that base as its first parent and
  matches the staged tree (a legacy row without a recorded sha requires `ORIG_HEAD` to prove a
  merge of base and feature); HEAD with that tip as its one parent is a squash already made,
  accepted on the same proof against its tree. A recorded merge sha suffices when `ORIG_HEAD`
  is missing or overwritten: a crash after the soft reset resumes the commit, and a crash after
  the commit accepts it without resetting or recommitting. Parent and tree mismatches still halt.
  A feature branch that moved after the merge does not break either proof;
  HEAD as the feature's merge is reset and recommitted unless its tree equals the base's. An
  unproven reset or squash halts the step with its claim kept. Otherwise (a person's commit on
  top of the merge, a moved base, an empty net diff) it keeps the merge commit and records why
  (`squashSkipReason`, shown by `12-worktree-cleanup`), so a squash never folds in a commit that is
  not the merge's own.
  A stop after git landed a clean feature merge and before its section saved would replay with the
  landed tip as `baseShaBefore`: no squash (unsquashed history pushed), no `merge.landed`, the merge
  as the undo point. So step 12 (`squashable`) saves the base tip as `preMergeBaseSha` in a section of
  its own ahead of the merge, while `baseShaBefore` is unset. A replay keeps it only when HEAD is that
  tip, or a merge whose first parent is that tip and second parent is inside the feature, with the
  whole feature in HEAD (parents and ancestry, never the message); `baseShaBefore` takes it, the
  merge is a no-op, and the squash and both landed events come out as in a run without a stop.
  Any other tip (a person's commit on top, a hand merge, a feature that moved on) is measured
  afresh, as before; when a recorded tip differs from it, it already holds the feature and a squash
  was asked for, the history is kept and `squashSkipReason` says why (a first pass has no record, so
  a tip that moved before it is judged as it always was). Only a read that shows another tip measures
  afresh: a git error in the proof (the parents of HEAD, the feature tip, the ancestry) throws and
  keeps the record, since measuring the landed merge as the base would lose the true one for every
  later retry. Every halt that merged nothing (refused, set aside, held, unaborted, files not put
  back, plan base unread, merge directory held by another task, the early ones included) drops the
  record while HEAD is still the recorded tip, ahead of its own status write, so a merge a person
  makes on that tip before the retry is never read as this step's. One case cannot be told apart: a
  merge of the feature on exactly the recorded tip that this step did not make looks like its own and
  is squashed as asked. It arises from a person's hand merge between a thrown exit that left the
  record (an error in the merge section or in the proof, a section refused as superseded, Stop,
  cancel) and the very next attempt, and from a merge made on the forge and fast-forwarded in. No
  content is lost and the push is not forced. The other merge steps record nothing. Controls:
  `merge-base-recovery.test.ts`, the limitation included.
  After a squash, cleanup deletes a feature or DAG issue branch only when its current tip is
  contained in the recorded merge's second parent, using compare-and-delete against that tip.
  A moved or unreadable branch, missing recorded evidence, a symbolic ref, a checkout holder or a
  refused delete keeps the branch, with structured `branchLeftovers` output, a
  `worktree.branch_leftovers` event and a step warning. Cleanup checks detached worktrees' own
  `rebase-merge/head-name`, `rebase-apply/head-name` and `BISECT_START` through fs-safe under the
  repository anchor, preserving `branch -D`'s rebase/bisect refusal. An unreadable worktree listing
  or operation state retains the branch as `unreadable-worktrees`; it never throws out of apply
  after the merge landed. Git has no atomic checkout-and-ref check, so a checkout or operation
  started after the final holder read can still race deletion. Symbolic refs are refused before
  deletion, and `update-ref --no-deref` also prevents following one introduced after that check.
  Ref absence is checked before requiring recorded merge evidence: Retry after pruning the merge
  object succeeds for an already-gone branch, while a junk loose ref (`rev-parse` exit 1 but
  `show-ref --verify --quiet` exit 128) stays as `unreadable-branch`. After deletion, including an
  already-absent ref on Retry, `git config --remove-section branch.<name>` removes upstream config;
  exit 128 means no section and succeeds idempotently. Other config failures are reported as
  `config-cleanup-refused`, even though the ref is gone. Leftover copy gives a human explanation
  and repository-terminal recovery guidance; structured reason slugs stay in fields. Events record
  observed tips and Retry appends no duplicate for the same branch and tip (legacy events without
  tips cannot deduplicate). Legacy squash rows without a recorded merge keep existing branches.
  No decision reads message text.
  The pre-push fetch also runs outside a section, into a ref only that pass names
  (`refs/haive/pre-push/<step>/<uuid>`, no `FETCH_HEAD`, no tags); the section then records
  `origin/<base>` from it and counts how far the base is behind, so a pass that lost the claim moves
  no shared ref. Each pass deletes its own ref when it ends; a crashed pass's leftovers are swept
  only in the sections that end the step (`done`, or a halt), never at a pass's start, since two
  passes of one step can be fetching at once. A failure to record it warns and pushes the local base,
  as a failed fetch does. A refused origin (`OriginUrlError`) gets the same warning at the fetch, and
  the push then refuses it and halts the step for a Retry. The push runs outside a section, since it is network-bound, and sends the
  commit a section read from the base ref (read in the repository's own checkout, whose refs the
  base worktree shares; a tip that cannot be read halts the step rather than pushing by name, and
  the plan merge and plan mirror refuse the same way) (`<sha>:refs/heads/<base>`, with the upstream set afterwards; a failed upstream setup does not fail the push, it is logged and
  added to the step's warning), so a pass that
  lost the dir can push only what it merged. The directory is keyed rather than the repository
  because two repository rows can share one local path. The DAG executor needs none: its integration
  worktree is the task's own feature worktree, which `findBranchClaimant` keeps to one task.
- **A nested repository a fixer leaves in a resolved path is not committed** (`completeMergeHostSide`).
  The check is limited to the resolved paths, since a gitlink the merge itself brought in elsewhere is
  not the fixer's, and it is skipped when no path was sent to a fixer. Only the single-merge
  resolver halts on `NestedRepositoryRefusal`, aborting the merge and reporting the reason and
  paths. DAG and plan merge keep their bounded fixer passes. A directory
  that replaces a conflicted file never reaches this check: the marker read refuses it first.
- **What a fixer changes outside the conflicted files is moved aside, never committed or lost.**
  Before a fixer is sent in, the merge dir is recorded as one git tree built in a scratch index,
  untracked files included, with what the merge staged (a tree built from
  `diff-index --cached HEAD`, so its cost follows the merge, and written through
  `update-index --index-info` on stdin, so a name that is not UTF-8 keeps its bytes), the paths it
  is sent to resolve, `HEAD` and `MERGE_HEAD` (`captureFixBaseline`, 1.8 s cold on a 39,378-file
  repository). Every listing these read is bounded at 64 MiB rather than execFile's 1 MiB default,
  which 300 changed paths under a deep directory pass, and a listing cut short checked nothing. For
  a directory/file conflict those paths include the one git moved the file away from: git gives the
  file a name of its own (`foo~HEAD`), reports only that and stages the directory side, so keeping
  the file means deleting the directory and putting the file back (MEASURED on git 2.43 and 2.54).
  The partner is found by content, the same blob beside it on its side where the other side holds a
  directory, never by the name git chose, and only where that side changed it since the merge base:
  git takes the directory cleanly where it did not, so an identical sibling is no partner. Files git
  ignores are left out and stay where a fixer leaves them, never committed: they are where a
  person's running tools write (build output, logs, caches), and recording them would hash every
  dependency tree, MEASURED at 43,305 ignored files (835 MB of `node_modules`) beside 1,972 tracked
  in a worktree of this repository. What counts as ignored is settled then, kept as a blob
  (`git status --ignored=matching`, which names a directory only when a rule ignores the directory
  itself: 26 entries for those 43,305 files). A fixer resolving `.gitignore` otherwise made a file
  under a rule it dropped read as new and be moved, and hid a recorded file under a rule it added,
  which the restore then wrote over (MEASURED on git 2.43). So the tree taken once it ends starts
  from the recorded one, and only a file new since is judged by the rules it leaves; a `.gitignore` moved aside and
  put back is followed by a second snapshot, so a file only the fixer's own rule hid is moved too. While secret
  masking is on (the default), the deny-list's files (`.env`, `.env.*`) that the merge's own index
  does not track are read-only empty mounts in the fixer's sandbox, so it cannot change those, and
  such a file is left out of both snapshots, masking on or off: at a same-branch root the sandbox
  holds `.git`, where a snapshot's blob would hand the fixer back what the mask hides. One the merge
  added is tracked there, so the sandbox leaves it readable and both snapshots read it. Both
  snapshots and the restore read
  `.gitattributes` from the empty tree (`GIT_ATTR_SOURCE`, git 2.40) with `core.autocrlf` off and
  `core.fileMode` on, so no clean filter or line-ending conversion stands between the bytes recorded
  and the bytes put back, and a change of the executable bit is seen where the repository ignores
  modes (MEASURED on git 2.43 and 2.54: otherwise a lossy clean filter's output came back, and LF
  for CRLF). That bit is the only permission git records, so a fixer's other permission changes are
  neither compared nor reported: recording them would take a walk of the whole tree before and after
  every fixer, and setting modes to git's view would widen a person's own 0600 files. Once it ends,
  on every outcome and before the merge is committed or aborted, whatever it changed outside those
  paths moves to `.haive/merge-leftovers/<task>/<run>/files/` beside a `manifest.json`, and the
  paths are put back from the tree (`relocateFixerChanges`). git recreates a file it puts back with
  its default mode, so each keeps the permission bits of the file it replaced, never wider than git
  wrote it, the executable bits following git where reading is allowed: a person's own 0600 file
  came back 0644. A deletion there is put back too, and reported like a move, since at a same-branch
  root it can be the person's own. Those permission bits live only in memory until the put-back ends, so once
  anything has moved nothing in the relocation throws on running out of descriptors (a throw lost
  them, and a Retry put a 0600 file back 0644): a file whose mode cannot be read is left in place
  and a path that cannot be read is not put back, both reported as leftovers, and an unread parent
  counts as existing, so its owner is left as it is. The manifest and directory-owner probes run before any move and may rethrow. The commit then
  stages only the paths the fixer was sent to resolve, so neither a stray nor a person's own
  uncommitted work at a same-branch root is swept into it, where `add -A` took both. What a fixer
  staged itself outside those paths is put back in the index as the merge had it, byte for byte so a
  name that is not UTF-8 is unstaged too, `.haive-data/` and gitlinks included although they stay in
  the tree, since `commit` takes the whole index and a fixer at a same-branch root can run git;
  MEASURED on git 2.43, git refuses to open a merge while the index holds a staged change, so the
  recorded index is the merge's own, and the manifest names each blob taken out. An index that
  cannot be read, or that still holds what the fixer staged after a few tries (another git process
  holding its lock), stops the step before anything is committed, and the recorded tree is kept for
  the retry. The index is put back even when the tree cannot be read (a mask policy, snapshot or
  diff that fails), since it needs only the recorded index. A person's own edit made there while the
  fixer ran cannot be told from the fixer's and is moved with it. The index is refreshed after the
  restore, since git rewrites the files and `merge --abort` refuses their stale stat data. git
  writes what it puts back as the worker, so those paths, and the directories git created for them,
  are handed back to the merge dir's owner; a directory that already stood keeps its own. The merge and
  the abort are handed back the same way (`openMerge`, `abortMerge`, which the plan merge's
  `mergeOriginInto` and `abortMerge` go through too): run as root over a tree the sandbox user owns, git writes a conflicted file and a directory it creates as root, which a fixer
  cannot rewrite or add to (MEASURED). The paths that differ from the commit before the merge, or
  from `HEAD` before the abort, and the directories above them that root owns, go to the sandbox
  identity (whoever owns the tree, since a tree the sandbox reaches through its mode bits is accepted
  as it stands), one `diff --name-only -z` per call, and the index is refreshed since a chown moves ctime and
  `merge --abort` refuses stat data that moved. Hand-back returns valid parent directories up to
  the first non-UTF-8 component. The worker logs the path and skips that component and the rest
  of the path. Each hand-back stat is strict: a proven missing path or an fs-safe containment refusal
  (`isPathContainmentError`, stable code `EPATHCONTAINMENT`) needs no ownership change. In
  particular, a directory replaced by a symlink leaves no file beneath it Haive may hand back;
  nothing is chowned through the link. Every other stat failure (including EACCES) remains unknown:
  an unreadable path is recorded as a failed hand-back. Strict callers (projection put-back and merge Undo) throw `MERGE_HAND_BACK_FAILED` and remain retryable; ordinary callers warn. A successful
  retry hands back the same changed paths. The fixer relocation reads the directory owner strictly
  before any move or restore and throws `MERGE_OWNER_UNREADABLE` on failure or disappearance,
  preserving the baseline and all fixer bytes for Retry. It never restores with an unknown owner;
  conservative reads after a move still retain the in-memory undo, as described above.
  A fast-forward of the checkout is handed back the same way from the commit before it
  (`handBackAfterMove`): 00a's on the checked-out branch, a repository refresh's, and a plan Pull's,
  Save's or confirm's. On success the plan callers hand files back after the transaction commits.
  On failure `PlanLandingError` carries the pre-merge commit to `landPlanMergeWithRecovery`
  while the task-creation lock still holds. A move to the pinned tip gets a strict hand-back
  even if the checkout is clean. A failed plan, 00a or refresh fast-forward can also leave HEAD
  unchanged after writing files. While still inside the move section, `recoverFailedMove`
  checks porcelain status including untracked files, Git operation markers, `index.lock` and the
  original branch and commit, using the same checks as claim landing. After a failed move,
  every non-held status, including clean, triggers a strict ownership hand-back over the two
  pinned commits, including paths the index missed. Claim landing settles a Git refusal after
  one successful hand-back and project file resync.
  No recovery resets the tree or removes a lock. An uncertain read, lock, open operation or
  failed hand-back refuses the move with a reason. This covers a killed Git child while the
  worker survives. Only claim landing journals its pins across worker death.
  In the checkout, Haive's projection files and their directories
  (`.haive-data/state/**`, `plan.json`, `plan.md`) are left out of all three hand-backs: the worker
  writes them, and `restoreKeptMetadata` restores the owner and mode a set-aside captured only on a
  file the worker still owns. A worktree is never set aside, so there they are handed back like any
  other path; `knowledge_base/` and `learnings/` are handed back everywhere. `.haive/`,
  `.haive-data/` (other writers keep them) and gitlinks are never moved; a link or a name that is
  not UTF-8 stays and is reported, a link with its target in the manifest, since a scratch worktree
  removed later takes the link with it. A name is judged by its bytes (the plan merge's
  `conflictedPaths` too), since a valid one can hold U+FFFD, the character an undecodable byte reads as. A directory a fixer made where a file stood
  gives way to the file only once everything in it has moved: git replaces such a directory whole
  and takes what is left in it along, so one still holding something is kept and named. The recorded
  tree is spent once used, and one whose merge a person finished or aborted meanwhile moves nothing:
  putting its paths back would write merged files into a tree with no merge open. A tree git could
  not record is reported the same way rather than read as a fixer that changed nothing; the fixer is
  still sent, since halting there would stop every merge whose scratch `add` fails (a clean filter
  the worker lacks). Each relocation is a `merge.fixer_leftovers` event and a step warning. Its
  manifest is written before anything moves and marked once that event is written (a `reported` file
  beside it), so a relocation a restart cut short, or one whose event was never written, is reported
  by the task's next relocation. A pass refused at the save that follows the move writes the event
  and leaves the mark off, since it puts no warning, so the next relocation names that move in one.
  Cleanup removes only a base worktree Haive can prove it created, without `--force`, and
  setup uses `--force --force` only to recreate an interrupted base checkout
  before this step row recorded a fixer run, after verifying the registration, and only while the checkout holds
  nothing but its `.git` file: once git began copying files, comparing them with HEAD goes through attributes and case
  folding, which can read local work as clean, so that checkout is left to a person with the command to run. The plan merge's agent pass (`01-plan-merge`) is
  handled the same way, its note going into the conversation rather than a step warning, since the
  revise loop resets the row every turn. Its recorded tree is kept for the whole merge rather than
  spent, as a `plan_merge.fix_baseline` task event beside the transcript, since a Retry resets the
  row and only that conversation can resume its open merge. Retry with AI can write in the scratch worktree only on an
  answer pass with a verified fixer baseline. A collect pass can remove the worktree without
  another check, so it refuses the repair. What a fixer or repair left is
  moved aside before the next is sent in (`llm.prepareWorkspace`) and before Save or Pull removes
  the worktree, reported by the event alone; Save or Pull fails and keeps the worktree when that
  cannot be done. Save and Pull move it aside and write that event in a transaction of their own,
  committed (and the manifest marked) before the merge's transaction, so a later failure of the
  merge takes back no report; an index git would not give up still commits the report, then fails. A tree git could not record is kept the same way, so every later fixer of that
  merge is reported unchecked, a later pass's before its fixer is sent in, rather than a fresh
  record taking in what one left. A merge a pass opens is recorded afresh, since an earlier merge of
  the same two commits was another tree. A conversation that resumes its own merge also reports
  what its earlier relocations never did. Nothing is recorded under `HOST_REPO_ROOT`: the sandbox
  mounts a local-path repository read-only, so no fixer can write there. A cancel runs no step
  code, so it moves nothing aside: a task's worktree is removed whole, a fixer's changes with the
  rest of the task's work, and a same-branch root is left as the fixer left it, merge still open.
  That open merge is reported, never settled on its own, since a cancel cannot prove the merge
  open in a directory is the task's. Before it releases its claims, and under each directory's lock, the CANCEL
  appends a `merge.left_open` event `{dir, ref, head, mergeHead}` for each directory a merge step in
  `resolving`, `pending`, `awaiting-guidance` or `squashing` (or a DAG level with a conflict in
  flight, in the task's integration worktree) recorded, and only where MERGE_HEAD is the commit of
  the ref it was merging and the directory is not a host checkout (`isHostCheckout`, a person's own); one per directory and merge head, so a re-driven cancel adds none. The task
  page shows it with an "Abort merge" button behind a confirm (`POST /tasks/:id/merges/abort`, owner
  only, cancelled tasks only, naming a directory an unsettled event reports).
  Every step-12 section that lands a merge commit on a named local base branch (clean merge, fixer finish,
  by-hand commit, squash replacement) appends `merge.landed` `{dir, repoPath, landedOn,
baseShaBefore, baseShaAfter, landedAt}` in the same transaction as the step state, so it
  survives a step reset and a crash before `reachDone`; a re-entry with the same tip writes
  none. Under the lock of every directory the step recorded, the CANCEL then appends one
  `merge.left_committed` when the latest landing is still contained in `refs/heads/<landedOn>`
  (`recordLeftCommittedMerge`, read-only; pushed merges and host checkouts included). A git
  timeout or database fault throws (the re-drive retries); a deleted branch or repository
  cannot be confirmed, warns and reports nothing, so it never holds the teardown. The task
  page says the merge stays committed and was not undone; nothing undoes it on its own.
  Once `task.cancel_finished` exists the owner may press "Undo merge" behind a confirm that names
  the branch and both shas (`POST /tasks/:id/merges/undo`, cancelled tasks only). The worker job
  (`undoLeftMerge`) holds the directory's lock, the repository's root claim and the checkout
  fence, and moves `refs/heads/<landedOn>` back to `baseShaBefore` only when it is still exactly
  the task's own merge commit, proven by the recorded base and feature parents (a squash must
  also match the merge's tree). A base-sync landing and an event without that evidence stay
  report-only. The branch always moves inside one `git update-ref --stdin` transaction
  (`withGitRefTransaction`, `repo/git-ref-transaction.ts`): `start`, an `update` that is a CAS on
  the merge sha, `prepare`, which takes and holds `refs/heads/<branch>.lock`, then the working-tree
  move, then `commit`; any failure sends `abort`. A git that exits before acknowledging `start`
  is found by an empty `start`/`abort` before the set-aside and the index refresh, and refused
  with one generic early-exit reason keyed on the missing acknowledgment, not on stderr wording
  (a git without ref transactions, before 2.27, is one such case). A failure after `commit` is
  acknowledged is not a refusal: the branch has moved, so it is reported as "moved back, but a
  later Git cleanup step failed" (`GitRefTransactionCommittedError`), projection recovery still
  runs, and Retry finishes the rest. Under the held lock the worker
  re-reads which worktrees hold the branch and refuses if that changed. A branch checked out in
  the repository's own checkout or Haive's transient base worktree is moved there by a two-tree
  `read-tree -m -u` (matching `reset --keep` in the measured cases, without writing HEAD or taking
  the branch lock itself), after re-checking that the checkout is still on that branch
  (`symbolic-ref`) at the merge commit; one checked out anywhere else is refused. A plain `git checkout` of the branch takes no ref lock, so a switch
  after that last re-check is not excluded. Each protocol round trip has its own timeout, and a
  stuck `update-ref` gets `abort` and EOF before SIGTERM, with SIGKILL only last, since git cannot
  remove its lock file after SIGKILL; a lock left by a kill stays until a person removes it.
  The wait after SIGKILL is bounded too (1 s): if git still has not exited, the worker logs its
  pid, unreferences the child, destroys its pipes and throws a `GitRefTransactionError`, which
  Undo records as a retryable refusal, so a git stuck in the kernel never holds the job or its
  claims. Haive's projection files are set aside and put back around the move. Before the
  set-aside, after the index refresh and again under the held ref lock,
  `gitOperationInProgress(checkout, repoPath)` refuses an open merge, rebase, cherry-pick or
  revert, because `read-tree -m -u` (unlike `reset --keep`) would rewind the branch under it; it
  reads a linked worktree's git dir under the repository root as the fs-safe anchor, and a state
  it cannot read refuses retryably. A git failure keeps a
  bounded excerpt of stderr with the remote credential and absolute paths scrubbed. The outcome is a
  `merge.left_committed_settled` event: `undone`, or `moved`/permanent `refused` (base moved,
  pushed, host checkout, no evidence), each final; a refusal a person can clear (a live claim, a
  busy root claim, an unknown remote, an origin with more than one push destination, since only
  one is checked, local changes, staged changes in the checkout, a base checkout that switched
  or detached, a Git operation open in the checkout, a changed set of worktrees holding the
  branch) leaves the report open to try
  again. The moved-away commit stays reachable
  as `refs/haive/undo-left-merge/<task>/<baseShaAfter>`, so an undo is reversed with
  `git update-ref refs/heads/<branch> <baseShaAfter> <baseShaBefore>`. That ref is written just
  before the ref transaction, after the projection and staged-change checks, so a refusal there
  leaves none, and its presence on redelivery marks an admitted attempt. An Undo killed after
  `read-tree -m -u` but before `commit` leaves the branch and HEAD at `baseShaAfter` with the
  index and the touched paths at `baseShaBefore`; the redelivery finishes only the ref move,
  without writing the checkout, when all hold: the retained ref exists, the checkout is on the
  branch at `baseShaAfter`, `write-tree` equals the tree of `baseShaBefore`, and every path that
  differs between the two commits is clean against the index (no assume-unchanged or
  skip-worktree flag, no untracked or ignored file, no name that is not UTF-8), checked again
  under the held ref lock (`interruptedCheckoutMove`). The touched paths go to `ls-files` and
  `diff` as `:(literal)` pathspecs in batches of at most 32 KiB of arguments, since neither
  accepts `--pathspec-from-file`, so a large set never exceeds the argument limit and a name is
  never read as pathspec magic; every batch must pass. A staged change anywhere else or an edit
  to a touched path keeps the old refusal. An `undone` settlement, or one marked
  `resyncRequired`, owes a re-sync of Haive's project files until a later
  `merge.left_committed_resynced` event for the same directory and `baseShaAfter` records that
  `resyncHaiveProjections` succeeded (the reader's `resyncOwed`); the job writes it once, under
  the directory's lock, only after the re-sync returns true. While it is owed the report shows
  that the files were not re-synced and offers the owner Retry (`POST /tasks/:id/merges/resync`,
  cancelled tasks after `task.cancel_finished` only), which re-enqueues the Undo job under its
  own job id, so a press while that job waits or runs joins it. On a settled report the job
  re-syncs without repeating any Git write or recreating a deleted feature branch. First it hands
  the moved files back to the sandbox user only if the repository root or the recorded base worktree
  is the sole checkout holding the branch at `baseShaBefore`. If that checkout is gone or the
  branch has multiple holders or an unexpected one, the job skips hand-back. An unreadable holder
  list or a failed hand-back keeps the report owed. A report settled `undone` before the
  completion event existed reads as owed once; one Retry re-syncs and clears it. The worker job
  (`abortLeftMerge`) runs under the directory's lock and records `merge.left_open_settled`
  `{dir, mergeHead, outcome, reason}`: `refused` while a live task's `merge_dir_claims` row holds the
  directory (`liveClaimHolder`, the staleness rules `claimMergeDir` uses), `moved` with nothing
  aborted when HEAD or MERGE_HEAD are no longer the reported ones, otherwise the fixer's changes outside
  the conflict are moved aside if a `fixBaseline` for that head and merge head is still recorded
  (reported unchecked when not) and `abortMerge` ends the merge. A `refused` outcome (a live holder,
  an abort git refused, a job that threw) leaves the report open with the reason shown and the button
  offered again; `moved`, `aborted` and `aborted-by-next` close it. For a same-branch merge both
  `moved` and `aborted` also put back the projections its set-aside moved away, with the owner and
  mode it kept (`settleProjections`; a legacy kept map and its handoff marker commit in one
  transaction before anything is restored, and a guarded state save that updates no row rolls the
  handoff back and stops the settlement; once the outbox owns a capture, an absent path does not hold
  the settlement open, while a real restore failure still does), and a `moved` reason then says so; a put-back that throws, or
  whose re-sync did not finish, fails the job, which is retried rather than settled, so the report
  stays open until the owner and mode go back. A cancel that finds such a merge already
  gone reports nothing but puts the files back the same way at once. A failure while recording a
  report throws, so the cancel is re-driven before `task.cancel_finished`. The task page polls
  every three seconds for that event and any pending Abort, Undo or re-sync outcome. After
  five minutes it stops and asks the viewer to reload later. Each accepted merge action
  starts a fresh five-minute wait. When the latest finish marker carries `abandoned: true`,
  the page warns that a worktree or sandbox may remain, even without a merge report.
  That marker still allows the owner to undo an eligible merge or retry a re-sync.
  A resolver that clears a stale
  merge before opening its own first moves that task's fixer changes aside under its report
  (`relocateLeftOpenFixers`, halting instead while the index still holds what the fixer staged),
  then (`peekOpenMerge` before the abort, `noteAbortedByNext` after) settles
  the report of the same directory, head and merge head with `aborted-by-next` and warns on its step;
  for a same-branch merge it first takes what that task's set-aside kept into its own state
  (`takeLeftOpenKept`), so its own end restores those files' owner and mode. That write commits on
  its own before the abort, not with the section: once the merge is gone, nothing finds that task
  again.
  A cancelled plan merge is the exception (`discardPlanMerge`, from `handleCancelTask`): the worker
  moves aside what the recorded fixers left, aborts the merge and removes the scratch worktree,
  unless another task owns it, another plan merge is live or a newer failure may own an unmarked scratch
  (`plan_merge.discard_skipped`),
  and a move that fails keeps the worktree (`plan_merge.discard_failed`). The move and its leftovers
  report commit in one transaction, and the report is marked after that commit; the abort and the
  removal then run in a second one that retakes the plan-merge lock and re-checks the holders, so a
  teardown that fails or dies cannot take the report back with it.
- **A read of the merge dir that failed is unknown, never "no merge open".** `revParse`
  (`git-merge.ts`; `mergeOpenFor`, `peekOpenMerge`, `abortMerge`, `abortOtherMerge`, `openMerge`,
  `relocateFixerChanges`, `completeMergeHostSide`, the squash, `project-state/branch-revert.ts` and
  `plan/merge-baseline.ts` all read through it) answers the sha for exit 0 of `rev-parse -q --verify`,
  "absent" for exit 1, and throws `git rev-parse <spec> failed in <dir>: ...` for anything else (128, the
  124 of git's own timeout, the -1 of a run with no exit status), MEASURED the same on git 2.43 and 2.54.
  It used to return null for all of them: a MERGE_HEAD read that failed let the resolver set Haive's files
  aside into a tree with a merge open, `abortMerge` report nothing to abort, `openMerge` call a conflicted
  merge "refused", and `branch-revert` fall through to origin's older record. A directory that is not
  there is absent too, decided by the current fs-safe lstat of the directory rather than by the
  git process's ENOENT alone, which a missing `git` gives as well. This lstat remains lenient, so an
  unreadable directory can also take the absent branch; that remaining read limit is tracked in T495: a cross-branch merge reads the base worktree before it creates it, and a cancel records a
  merge left open after it removed the DAG worktree, which a throw would leave without `task.cancel_finished`.
  Exit 1 also covers a ref git cannot read (a junk or unreadable ref file, a dangling ref asked as
  `^{commit}`): no exit code tells those apart, so they stay "absent". Reads that decide a write come before
  it, so a failed read leaves nothing half done: `openMerge`, as root, reads HEAD, its second parent, the
  ref's commit and their ancestry ahead of `git merge`, for the hand-back (an unresolvable ref is still
  `refused`, git's own answer), and
  the resolver's `setAside` reads HEAD ahead of the set-aside, so a failed read throws before any file is
  set aside and, in a later round, puts the first round's files back through its own catch. A throw out of
  the resolver ends the step as failed with git's text and keeps the claim (a failed task's claim stays
  live until its Retry, above); a section that runs after files were set aside, the abort of a merge the
  pass just opened included, puts them back first (`mergeSection`). Four readers report the unknown in their own type, because their
  caller has a branch for it: `halt` (the recorder of last resort, which must not reject on a git read; an
  unreadable feature ref keeps the claim, as null did), `prePushSync` (warns and pushes the pinned local
  base), `captureFixBaseline` (`{unavailable}` carrying git's text) and the check after `merge --abort`
  (`{ok: false}`, so `abortMerge` still hands back what the abort rewrote). The hand-back must read
  its pre-move HEAD and changed-path list: a failed read is reported rather than accepted as no
  files to return. Projection conflict readers likewise distinguish a missing tree entry from a
  failed tree/blob read, so an unreadable side cannot silently become a deletion.
  A sha under `MERGE_HEAD` is not a merge on its own: a branch or tag of that name answers the spec with
  no merge open (MEASURED on git 2.43 and 2.56). It counts only when the merge's state file exists in the
  git dir (`mergeStateHeld`, which takes a state it cannot read as the merge), and the resolver's halt
  applies the same test to its own read. Without it `abortOtherMerge` refused before every merge and
  `openMerge` called a refused merge a conflict.

Every host merge or pull starts with `--no-autostash`, `-c pull.twohead=ort` and, on a branch,
`-c branch.<name>.mergeoptions=`. The shared Git planner reads the receiving branch from HEAD
and uses the equivalent `--config-env` for names containing `=`; it adds only the two `-c`
overrides (to `merge --abort` too, without them if the branch cannot be read), so a new merge or
pull site passes `--no-autostash` itself. MEASURED on Git 2.43 and on the worker image's 2.56.1,
`-c merge.autoStash=false` loses to `branch.<name>.mergeOptions=--autostash`. Git can advance
HEAD and exit zero even when reapplying the stash leaves conflicts. The explicit flag makes Git
refuse the overlapping edit first. Clearing the branch options also prevents a squash that leaves
HEAD in place, an unfinished merge or unexpected signing. Pinning the strategy keeps `ours`
from recording the incoming commit as merged while dropping its changes.

Haive's own files merge before any fixer or person sees a conflict. Right after the merge opens, and
again when a Retry reopens it, the resolver runs `resolveHaiveProjectionConflicts` (the plan merge's
three-way merge of `.haive-data/plan.{json,md}` and of the `.haive-data/state/` record) in the merge
dir. A merge left with nothing else unmerged is committed host-side and finishes as a clean one does,
with no fixer and no form; otherwise the list the fixer and the clarification form get omits the
paths already resolved. A side it fell back on is logged and added to the step's warning. The fixer
prompts (the three merge steps' and `01-plan-merge`'s) say to leave exactly the files the resolver
merges alone — `.haive-data/plan.json`, `plan.md` and `.haive-data/state/` (`HAIVE_OWN_FILES_LINE`);
any other Haive path that conflicts stays the fixer's to resolve, or the merge could never close. The DAG level merge does not do this yet, so its prompt omits the line. A conflicted path that is not a regular file (a gitlink or a symlink) is never handed to a fixer: the plan merge, the resolver and the DAG level merge each stop before dispatch and say how to redo the merge by hand.

Before 12's feature merge opens, in its pending and reopen passes, the branch's own changes to those
files are put back to where it forked (`putBackBeforeMerge`, see
[Onboarding template versioning](onboarding-upgrades.md)), so a task branch never carries an agent's
edit of the record or the plan into the base. A base-sync round and a pass that finds the feature's
merge open skip it.

The DAG level merge does the same for each issue branch (`putBackIssueProjections`,
`dag-executor.ts`): before the first merge of an issue into the integration branch, and again
before a retry (after aborting the stale merge it left open), the issue branch's own changes to the
record and the plan are put back to where it forked, so the integration branch keeps its own plan and
record. A note it could not settle goes to the step's warning; an ordinary code conflict keeps its
fixer path.

A DAG level merge records which files conflicted. The merge pass reads `unmergedPaths` while the
merge it opened is still open, since the abort that follows clears them and nothing else keeps the
list, and after the abort writes one `dag_issue.merge_conflict` task event in the transaction that
sets `merge_status = 'conflict'`: `{issueKey, level, paths, pathCount}`, `paths` capped at 20, both
`null` when git could not list them. A pass that halts on a refused abort, or dies before that
write, records neither, so the retry that re-enters the issue records the conflict once. Nothing
reads it. It is what a change to how the sprint planner orders issues has to be
measured against. MEASURED on the dev install (13 DAG plans, Jul-Aug 2026): 30 of 63 merged issues
needed a merge-fix and all 30 were resolved, at 3.7 min each, while a DAG issue's median wall time
is 32.3 min. So a same-level conflict is left to the merge-fix rather than prevented by ordering:
moving an issue a level, or adding a contract-first level, costs several times the conflict it
avoids. A warning on the DAG gate would inform nothing, since auto-continue submits that gate with
its defaults (all 13 plans), and listing shared lists such as `.gitignore` in `estimated_files`
would let `overlapRefinedEstimate` anchor the effort estimate on unrelated tasks. The visible
colliders were list files (`.gitignore` in 5 plans, docs, `.ddev` ini files) and one shared PHP
file; `docs/plans/blastloop-lessons.md` says what the event's data would reopen.

The resolver checks for a committed merge before its budget halt, so a merge finished by hand after
a halt finishes the step on a Retry.

Until the feature lands, step 12 takes the branches and checkout from fresh detection and the squash choice from the retried form, preserving a recorded squash skip and refusing to change targets during an open merge.
The latest submit decides whether to push until a push succeeds, and a Retry of an earlier step starts a fresh merge only if the feature has commits outside the previous landing. When the squash commit is still in the base and the landed feature tip is still on the feature branch (outside a base sync), that fresh merge takes the landed tip as its merge base through a graft file given to that one `git merge` (`openResolverMerge`, `merge-landing.ts`), with git's deprecation hint turned off so a refusal still shows git's reason; otherwise it is a plain merge, and a squash whose original merge commit can no longer be read refuses it. MEASURED on git 2.43.0 and 2.56.1: without the graft, a rerun that edits lines the first landing added conflicts; with it, the merge is clean and the new commit records the real parents. Git calls graft files deprecated: a release that drops them brings back those conflicts.
Step 12 reports the outcome of a requested push in its output and appends a step warning if the push was skipped.

A worktree that holds uncommitted work is never removed without an explicit choice. Merging takes
only what was committed, and removal deletes the rest, so `12-worktree-cleanup` reads `git status
--porcelain=v1 -z` (`readUncommittedChanges`, `repo/worktree-changes.ts`): when the tree is dirty,
or git cannot read it, its form lists the paths, defaults to Keep, and removes only when "Delete the
N uncommitted changes" is ticked; apply reads the status again right before removing. A directory
already gone counts as clean, since removal reads absence as success. The read passes
`--ignore-submodules=none` and sets `core.trustctime`, `core.checkStat` and `core.fileMode` back to
git's defaults (every host git call already runs with `core.fsmonitor=false`), so a repository's
config cannot hide a same-size rewrite that kept its mtime or a changed executable bit, and a tree
whose index marks any file assume-unchanged (one `update-index --assume-unchanged`, or a
repository's `core.ignoreStat`, which marks every file a checkout writes) or skip-worktree (a sparse
checkout among them), in its own index or in a checked-out submodule's, counts as unreadable, since
status never sees an edit to such a file. `13-pr-wait`'s finalize, which has no such choice, keeps a
dirty or unreadable worktree and finishes only once the task owes no restore. The completion of a custom type
without either cleanup step (step 12 or `12-no-change-cleanup`) reaps its worktree only
while clean. Ignored files are not counted. `run_app`'s
Finish and Cancel still remove the worktree: Cancel is the discard action, and `run_app` has no step
that could ask.
If a worktree still exists but lacks its own `.git` file or directory, the check returns `null` because Git could otherwise report the parent checkout's changes.

A named DDEV restore protects the entire worktree, including ignored
`.ddev/db_snapshots/` files. An unnamed restore can follow a failed listing. A speculative
probe can refer to a legacy snapshot. For either, a bounded, anchored listing that finds
no task backup allows cleanup unless workflow cleanup, no-change cleanup or PR finalization would end the task
that owes the restore. An unreadable directory keeps the tree.
Workflow cleanup, PR finalization and task worktree removal read the latest restore event
immediately before removal, and setup reads it before moving an unregistered worktree aside. No-change cleanup checks before
staging and before deleting the staged tree, including on Cancel. A refusal records
`worktree.removal_refused` with the restore event ID, obligation ID and snapshot.
Cancel retains the tree and writes `task.cancel_finished`. A later confirmed rename
discard on an ended task queues the refused cleanup on the existing task queue.
The sharing, dirty-tree and submodule checks still apply.

## Empty issue branches under partial DAG completion

An opt-in `record-and-continue` DAG leaves an accepted issue with no host-created
nonempty issue commit unmerged, with the host `DAG_HOST_NO_CHANGE` marker in
`concerns`. Neither `merge_status` nor `merged_at` claims a merge. Both the host
commit iteration and the level merge's own filter exclude that structural outcome,
so replay before checkpoint cannot retry the empty issue or call it a clean merge.
Successful siblings still merge; cleanup/checkpoint happens only after those merges
settle. A dependent of the unmerged empty issue is unconfirmed and blocked,
transitively, before its worktree or invocation exists. With the default policy an
empty accepted branch still fails the step. Merge refusal, abort failure, conflict
exhaustion and a provider-refused merge fixer halt under either policy.

## No-change cleanup

`12-no-change-cleanup` removes only the recorded task worktree and branch when all
branch commits are contained in the current local base. It requires a worktree and
clean tree, never a commit token; `12-worktree-cleanup` keeps its commit requirement.
It never merges, commits or pushes. Dirty/unreadable trees, hidden index entries,
open Git operations, locked/different/shared checkouts and uncontained commits
refuse removal. Ignored files are not counted as changes and are removed too; the
step description states this. An advanced base may contain the branch without the
step doing any merge. Composition only makes the step available; no guarded-span
runtime or built-in run-list change is enabled.

The clean-tree check runs after journaling and again through the staged gitfile;
a failed staged check restores the tree and refuses. Staged verification checks
each initialized submodule (nested ones included) at its relocated path using
command-local `--work-tree`, because its administrative `core.worktree` still names
the original location. Cached diffs check gitlinks; working-tree diffs ignore their
contents only while separate recursive checks verify each submodule's HEAD, index,
tracked and untracked files and hidden index flags. Persistent config is never
rewritten. Their relative gitfiles continue to resolve because the staging layout
`.haive/no-change-cleanup/<uuid>` and `.haive/worktrees/<name>` have equal depth;
worktree names must remain one segment.

Before staging, again after journaling, and during staged verification, every
initialized submodule (recursively) must retain all commits reachable from its
local refs, the top stash entry and HEAD in its remote-tracking refs. A submodule
without a configured remote refuses: a base gitlink records a commit id, not its
objects, and the only copy of that commit can be the worktree's own submodule object
store, which pruning deletes. A submodule pinned to a commit
that only a remote tag reaches is refused too, since tags are not remote-tracking
refs; the refusal is permanent but loses nothing. Reflog-only commits (older stash
entries, dropped stashes) are not covered. After walking the index, cleanup checks
the remaining repositories under the worktree's administrative `modules/` directory,
including deinitialized submodules and those removed from the index, and the same under
the `.git/modules/` of every child repository that keeps its own `.git` directory.
Unreadable history or an unretained commit refuses before removal (and restores an
already staged tree). This matters because pruning
removes the worktree's entire administrative directory, including submodule refs,
stashes and objects. The check uses local remote-tracking evidence and performs no
fetch or push; it does not prove the remote still retains those commits. As with
the clean-tree check, a writer can change refs after the last check.

The same check (`unretainedSubmoduleHistory`, `worker/src/repo/submodule-history.ts`) guards the
three removals at a task's end: `12-worktree-cleanup`, the `13-pr-wait` finalize and cancel's
`removeTaskWorktree`. Each keeps the worktree, and cancel also keeps the branch, when a submodule
commit is not proven to survive; step 12 keeps it even with "discard uncommitted changes" ticked,
since that option covers uncommitted work only. There tags count as evidence too
(`--not --remotes --tags`): a submodule pinned to a release tag that no branch reaches would
otherwise keep every task's worktree in that repository. The cost is that a tag created by hand
inside the worktree's submodule and never pushed counts as retained. No-change cleanup keeps
its stricter rule. DAG issue worktrees get the same task-end check at level cleanup too.
Even when the gitfile or directory is gone, Git's registration identifies the submodule
repositories that pruning would delete. Unretained or unreadable history keeps the checkout
and locks the prunable registration ([Worker restarts](worker-restarts.md)).
The merge resolvers' temporary worktrees are removed without the check: agents cannot run git,
and no step commits inside a submodule there.

Inode-bound staging, durable
removal authorization and owned recovery cuts are described in
[Worker restarts](worker-restarts.md#no-change-cleanup-recovery). Git's prune command
cannot select a worktree: the registration sweep has the same repository-wide scope
as setup and ordinary worktree removal. It removes no neighboring worktree directory.
