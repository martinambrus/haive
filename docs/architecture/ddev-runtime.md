# DDEV runtime

**Stop and Retry abort a cold DDEV startup, including its debug/database wiring.**
The step's abort signal used to reach only runtime admission. Task `987e2eb2` stopped
`01c-ddev-env`, retried `98-choose-view` from VNC to direct access, and spent five minutes
with a pending step while the superseded startup still built images. `withDdevBootCancellation`
owns the immutable container ID returned by `docker run` until bring-up and wiring finish.
Aborting removes that runner and its anonymous Docker volume even during a restore. Killing the host's `docker exec`
client alone cannot stop the nested process. Creation that finishes after the abort is removed
too. `DdevBoots` keeps the old boot held until teardown settles, then a surviving caller boots
with the current settings. Only a caller for the same subpath joins a boot: one for another
subpath (a Retry of `01-worktree-setup` moved the worktree mid-boot) waits it out, stoppable on
its own signal, and then boots its own, where the boot-subpath label check recreates the runner.
Only a boot that succeeded or was stopped releases it: any other failure, a teardown that could
not remove the half-made runner among them, is that caller's failure too, as it is a joiner's.
The app runner coalesces the same way. Every coalesced caller's signal reaches the shared boot,
including a step that joins a signal-less runtime-ensure job. The shared signal also cancels runner-image
inspection/build and stale-image pruning before a container exists. A completed runtime is
no longer owned by that startup, so an
ordinary Stop keeps its imported database as before.

**The status line of a start.** Haive's own phase lines (saving, recreating) lead the line
and DDEV's output follows them. The Browser tab's ensure job publishes that line as BullMQ job
progress, read by `GET /tasks/:id/runtime-progress`, since no step owns it. A caller that joins a
boot another one started publishes only an elapsed-time heartbeat.

**The access panels are told when no URL can come.** `POST /tasks/:id/access-urls` answers
`unavailable: 'not-published'` without an ensure job for a task whose `direct_access` is false
(in-app browser, or no browsable runtime): its runner publishes no port, and the pull-request
card renders the panel for every task, so a boot could only answer an empty list. An ensure that
finds mode `none` or `host` answers `unavailable: 'no-app'`. A boot that threw is a finished
answer, not a slow one: BullMQ hands the api a failed job and an expired wait only as message
strings, so the worker completes the job with `bootFailure` (as the rebuild does with
`rebuildFailure`) and `access-urls`, `db-access` and `open-mailpit` answer
`unavailable: 'boot-failed'` with a short reason, one line with no absolute path or credential: a `bootSummary` the thrower chose
(DDEV's project-relative file and parser cause or last line, followed by any warm-start advice, or a pre-flight guard's cause and short fix, reserving room for the hint within 123 UTF-8 bytes for VNC or 200 for HTTP-only jobs), else an exec error's
stderr, never its command line, else the message. An
error that says "not now" (a checkout that is not ready, the config store or Redis being down, a
`retryable` runner probe, a DDEV lock an earlier operation still holds, a database error, a Stop)
still fails the job, which answers `pending`. Any other empty answer means try again. Both panels share one wait (`useTaskAccess`): they give up after 8 retries with no
progress line, and keep waiting while there is one, starting no new request after 15 minutes. The
line is read when the retry is due, so a failed job's line has cleared by then. Open Mailpit has no
wait: the browser panel keeps its reason under the mail catcher line until the next click or a new
connection.

**Only a VNC ensure starts the desktop.** The bridge requests it on `ensure-<taskId>`.
The URL and database panels join a waiting or active VNC job. Otherwise they share
`ensure-access-<taskId>` and skip the desktop, as does rebuild recovery.
The progress route checks both panel job IDs and prefers live DDEV output or app-runner
install and launch updates over a joiner's heartbeat. A desktop failure still leaves the links available and answers `ok: false`.

**A changed browser choice must reconcile the runner's immutable published ports.**
An existing VNC runner cannot gain direct browser ports by changing `tasks.direct_access`.
Every DDEV ensure compares that choice (including the global switch, read past the config cache)
with the published-port labels. A mismatch first snapshots the live database, then replaces the runner.
Access snapshots alternate between `haive-access-<task>-0` and `-1`: clean the inactive
slot before creation, retain the latest backup until the replacement runner has restored
the new snapshot successfully, then prune
the superseded backup. Legacy timestamped access snapshots are pruned too. After **Keep the
live database**, rotation uses only the new pair of slots. Earlier backups stay in place.
Within each pair, mode changes retain one backup, with at most two during replacement.
A completed or cancelled task retains the newest access slot of the latest committed Keep; the slot still goes
with its worktree when that is removed, so it outlives the task only for an in-place task or a kept worktree.
It deletes all other access snapshots, including provisional ones, once Docker confirms its runners are removed
(`pruneTaskAccessSnapshots`); a failed listing or removal keeps them. A failed task keeps them for
recovery. An app reopened on an ended task restores the newest retained access, import or migration snapshot
from the current set if available, or starts empty. An ensure for an ended task writes
no snapshot and leaves as it is a
runner it would have replaced. Port inspection failures fail reconciliation; they never
mean that direct ports were absent. Projects whose effective merged DDEV configuration
explicitly omits the DB container (including SQLite projects) can recreate without a DB
snapshot and skip restoration. Later cold recovery checks the effective configuration too,
so old snapshots retained after conversion to SQLite cannot target an omitted database.
An unreachable or empty configured database cannot waive preservation.
Snapshot failure leaves the existing runner intact. Cold recovery
restores that access snapshot and refuses a failed restore rather than serving an empty database.
When the selected MySQL or MariaDB snapshot names a different series from the merged configuration,
the fresh runner pins startup and restore to the file's series only if the engine and series match
the previous runner's database. It removes the pin after restore. The newest applied 07c stamp
identifies the previous database. If no stamp exists, the runner checks the baseline from the newest
01c row. Both record the effective database from `ddev describe -j` after startup,
including defaults and overrides. The pin uses that series when present and falls back
to the authored baseline for rows without it. The authored fields still drive drift
detection. An unknown or mismatched series leaves the restore unpinned.
DDEV's refusal of a mismatched label then leaves the restore owed. Rename backups never get the pin.
Failed bring-up removes the newly created runner before releasing the boot, so Retry must
attempt the cold restore again instead of reusing an empty or partly restored database.
A later import or migration snapshot takes precedence by modification time, retaining the
winning name even when both ordinary snapshots exist. Empty files are ignored.
DDEV restores the first file by name. After publishing a verified file, Haive moves
older series outside the restore prefix, retaining one `superseded-<name>-<series>.<ext>`
copy per series with its compression extension. To recover one by hand, use a separate
DDEV project with the matching database engine and series and a disposable database.
For an older `.bak` copy, use `file` to identify the compression first and use `.gz`
for gzip or `.zst` for Zstandard in the destination filename.
Copy the file into that project's `.ddev/db_snapshots/` as `manual-<series>.<ext>`,
making sure no other file starts with `manual-`. For example, copy a MariaDB 10.11
backup as `manual-mariadb_10.11.zst` and run `ddev snapshot restore manual` there.
This replaces the disposable database. Leave the original backup in place.
Before restore the boot turn repairs interrupted moves by keeping the newest nonempty file.
An owed restore blocks 06a migrations and publication of import and migration snapshots. A known snapshot that fails to restore
does not fall back to an older database. Subsequent cold recovery cannot undo database work
done after the access change or a later re-import. Snapshot paths use the same
anchored filesystem primitives as other DDEV inputs. Snapshot listings iterate the held
directory with a 1,024-entry cap and stat candidates sequentially. Exceeding the cap fails
recovery instead of choosing from a partial listing or allocating work for every entry.

**The `99-run-app-ready` form prints no app address.** A parked step never re-detects, so its stored
form outlives the runner, while a browser-access change replaces the runner on other ports, or none.
The direct panel reads the live links through `/access-urls`.

**The app runner applies a changed browser choice too.** Every ensure compares the choice with the
ports docker was asked to publish (`HostConfig.PortBindings`): any port while access is off, or not
the app port while it is on, replaces the runner, and unreadable bindings are a retryable probe
error that changes nothing. A replaced runner has no dev server, so a caller that expects a running
app relaunches it (`relaunchAppIfDown`: `ensureAppServing` and the gate 2 panel). The relaunch
treats any HTTP status as an answer for those callers, so a smoke can still report an error page.
If the port stays silent, the ensure throws before returning a URL. The panels get `bootFailure`
and Gate 2 marks the browser unavailable. A Stop still takes precedence.
The relaunch first runs the install command 01a recorded, unless that runner already ran it (a marker in the
runner's own filesystem), since an install outside the repository volume goes with its container.
An app runner takes one operation at a time (`withAppRunnerTurn`), so no replacement lands between
an install and its launch. Neither the wait for a turn nor the install takes the Stop signal, so
01a and the relaunch read it when the turn starts and again before the launch. The access worker's
relaunch has no Stop signal, so it reads the task again before the launch (`launchStillWanted`).

**Switching browser access off also takes down running runners.** A runner nothing is using would
otherwise publish its ports until its next ensure. A save that switches access off queues a check on
the `haive-runtime-access` queue, and the runtime reaper makes the same check each pass, so a runner
that was busy, or a save whose job was lost, is taken later. The worker queues one job per task
(`access-<task>`) for each running runner that publishes browser ports (`queues/runtime-access-queue.ts`).

The job leaves a runner while a step is `running` or `waiting_cli` (only `running` for a held task,
none for a dead one), a CLI run is live, an exec is attached, or someone is connected to it: an
established connection to the browser desktop (5900), Chrome's DevTools (9223), the Node inspector
(9229) or Xdebug (9003), read from the runner's `/proc/net/tcp`, since the api pipes VNC straight to
the runner and records nothing. Right before the removal it looks again, behind the runner fence, and
also counts a step that ran, or a CLI run that started or ended, meanwhile: a runner something took up
is kept. A failed or kept runner is not queued again for ten minutes.

What happens next depends on whether the runner will be used again. A task between two steps
(`running` or `queued`, not held) gets a replacement: the app runner is recreated from its own image
and workspace and the recorded app booted again, or the DDEV ensure runs. Once removal starts,
new runner commands wait for the replacement runner and its database restore. During either the removal check or the replacement, ddev-control asks the caller to retry in a few minutes. A failed boot or
restore, or an hour waiting at the fence, fails the waiting command without running it.
If the wait fails before a CLI invocation starts, the worker records the failure on the first
attempt and resumes the step. A refused run gets no free retry. DAG level coders and reviewers
can retry within their infrastructure budgets.

CLI pickup skips the runtime check only for step summaries and completed or cancelled tasks.
A CLI with `toolProfile: 'none'` can still reach the app through its shell.
If a restore is owed and no DDEV runner is running, the agent can repair the configuration and its
first ensure restores the database. Pickup never starts a runner. If the task no longer uses DDEV
or the runner belongs to another workspace, Haive cannot address that database. Pickup
logs a warning and admits the run, leaving the restore owed. Otherwise, pickup restores only
into a database with no tables, behind the replacement fence. If an unnamed restore is owed
and a successful listing finds no snapshot for the task, recovery logs a warning and clears the
obligation. This also applies to **Rebuild DDEV**.
Pickup checks the merged configuration before counting tables. When it explicitly omits the
database, pickup admits the CLI and leaves the restore owed. If the database is still
running despite that setting, pickup refuses and asks the owner to check the configuration.
Re-enable the database before restoring, or explicitly discard a rename restore.

Stop, Retry and Cancel can interrupt the wait for the boot turn and the probes. Once the snapshot
command starts, pickup waits for its result and records it before honouring cancellation and
skipping the CLI. If a probe or wait fails, retry the step first. If tables prevent a safe restore
or the snapshot command fails, pickup refuses the run. The owner can choose **Restore**
once the database is empty or confirm **Rebuild DDEV** to replace later changes. For an
ordinary restore the owner can import a database or, if tables exist, confirm **Keep the
live database** even when a previous attempt has no recorded result.
A rename instead offers **Discard rename restore**.

The DDEV runner of a task
parked at a form or a pull request is replaced too while its database save is undecided, because
`11g-save-database` exports from the running runner and never boots one; while the save form itself
is open, the runner is left as it is, ports and all. Any other task (failed, paused, budget-parked,
dead, or parked with no save left to make) loses the runner and nothing is booted, so an idle app
takes no RAM; its next use creates one. An app runner's removal takes its turn and is left to a later
pass while something else holds it; a replacement waits for the turn. A DDEV runner saves its
database first either way (a stopped project is started for that; one whose nested engine is down has
nothing left to save), and the next cold boot restores the save. One whose database is still owed a
restore is kept, ports and all, while it has tables. An unreadable count also keeps it unless the
merged configuration explicitly omits the database, in which case the sweep clears the restore
obligation left by an interrupted boot. A rename remains owed even then.
While the runner is kept, the sweep leaves its ports alone,
and an ensure does not replace it for a changed browser choice (for outdated mounts it fails, naming
**Rebuild DDEV**). While the task can continue, only that rebuild discards it.

Before the removal, the worker records what boots each replacement (the Redis hash
`haive:runtime-access:owed`). A DDEV replacement is unfinished while its database is owed a restore.
The worker keeps the record until the replacement finishes or the task no longer
wants it. A run cut off by a restart, or one whose boot, restore or app relaunch failed, is taken up
again from it, by the sweep if nothing else and at most every ten minutes, whether the old runner is
gone, stopped or still there. It waits, like a first replacement, while anything uses the task's
runners. A runner that exists is booted by its own labels, the record being for one that is gone, and
the recorded app is launched again. The job restores no database: the ensure does. A cold boot
restores into its new database; a warm start, or a serving runner still owed a restore, only into one
with no tables (see [Project database persistence](database-persistence.md)). A task that no longer
wants the runner gets nothing until its next ensure. The DDEV database port belongs to the database
access switch and stays. Switching access on queues nothing: the next ensure publishes again.

**A runner created with other repository mounts is replaced like a changed browser choice.** Each
DDEV runner is stamped with the mounts it was created with (`haive.runner.mounts`, see
[Secret and git-data masking](sandbox-masking.md)). Every ensure compares the label: a mismatch
saves the database through the same access-snapshot slots, replaces the runner and restores it (a
project without a DB container skips the snapshot). A project that is down is first started in the
old runner, so that its database can be saved. A failed snapshot keeps the old runner and points to
**Rebuild DDEV**, an unreadable label is a retryable probe error, and `ddev_restart` on such a
runner goes through the ensure instead of restarting in place.

**A worker reload cannot rely on its in-memory boot map to serialize DDEV.** On task
`70b9dc50`, repeated source reloads re-drove `01c` while the old `docker exec`'s
`ddev start` still ran inside the surviving runner. Two compose operations then collided
on `ddev-elmont-novy-codex-web`, and warm recovery discarded the runner's image cache.
Both buffered and streaming `start`/`restart` and snapshot/restore/cleanup commands hold the same runner-local
`flock` outside the repository. The lock survives loss of the worker/client and is
released when the nested command exits. Lock acquisition allows 900 seconds for an
orphaned cold boot, then a runner-local `timeout` gives the new command its full execution
budget (300 seconds for warm startup, 900 for cold startup/restart), plus ten seconds
before KILL. The host exec timeout includes both budgets and that grace, so a late lock
acquisition cannot launch a command with only seconds remaining before its client dies.
A `utility migrate-database` takes the same lock without waiting. A second attempt exits
75 and 07c asks for Retry after the active operation finishes. Waiting would let it run
on a stale live version check. On a surviving runner 07c itself first waits up to 900
seconds for the lock, reads the registry while holding it, and reads the live
version only after that wait, so an orphaned migration that ends within it needs no Retry. The migration gets 1,800 seconds inside the runner,
ten more before KILL and a 1,815-second host deadline.
The 07c version probe takes the same nonblocking lock. After exit 0, 07c verifies the target
version and at least the original table count, then records success in task_events (`ddev.database.migration`).
`ddev describe -j` supplies status and URLs. For the live version 07c asks
`ddev mysql -N -B` for `SELECT VERSION(), @@version_comment`. At the target, 07c checks the latest
record for this task and target first. An unverified import stops the step. Even after runner
replacement, 07c names a backup only if it was recorded after the person last accepted the
database: a Skip, a skipped or completed 07c, or an Accept at its fix-loop gate. That boundary is
looser than the one for reuse below, so a later fix round can still name the backup from before the
first attempt. If 07c cannot confirm the rollback backup is readable, it reports the problem in
place of restore instructions. If a separate latest backup is on record, 07c checks it too before
saying it holds later writes. If that check fails, the advice reports the problem and warns that
restoring the readable original discards later writes. If the original fails its check and a
later backup is readable, the refusal names the later one and says it can hold a partly imported
database.
A marker also requires a matching verified record. After a migration history ends, 07c records
`ddev.database.backup` before publishing a new marker. If the table count then fails before
dispatch, that record lets 07c name the backup without treating it as a migration receipt.
For an older marker with neither a backup nor a migration record, the millisecond timestamp
in its name must be later than the last acceptance, if any. This dates advice only and never permits reuse.
With neither a record nor a marker, restart alone suffices. An unreadable or
ambiguous answer or a version outside both the known baseline and target stops the step.
The runner marker names the current backup. While a migration remains unverified, each new
attempt to migrate the same source series to the same target carries forward a readable original backup
name for rollback advice until the database is accepted, even if the marker is lost or replaced. A changed target starts a new
original, because the unverified record is looked up by target when the marker is gone. A lock refusal preserves an earlier rollback name
but does not make the refused attempt's own backup the original.
A warm recovery whose lock wait expires fails without rebuilding or deleting the existing
runner: the earlier operation may still be restoring its live database. Snapshot locking
also prevents a re-driven access change from reusing a slot while an orphaned snapshot writes it.
An `exec` in the web container carries its own deadline there (`withWebContainerDeadline`,
ten seconds under the host's, then KILL five later), because killing the runner's ddev client
leaves the command running there. An exec naming another service (`-s db`, an add-on) passes
through unwrapped, since its image need not carry GNU `timeout`. A non-raw exec runs as `ddev exec <flags> --raw -- timeout … bash -c '<line>'`, where Haive builds `<line>` exactly as ddev's own `quoteArgs` would (`cmd/ddev/cmd/exec.go`: one word passes as is; from two up, a word holding `" \t\r\n#` is double-quoted with `"` escaped). A wrapper in front of the words instead breaks them, because ddev then quotes each one (MEASURED on v1.25.2: `timeout 50s 'php -v'` ran a command named `php -v`, exit 127). The exec is read as bash words and pflag's rules (`ddevExecHead`), and only a plain word list is wrapped: a command holding anything the runner's shell must resolve first (a pipe, `&&`, a redirection, a comment, a newline, an expansion, a glob) runs unwrapped as it always did, since capturing those words in the runner changed what ran (a `| tee` captured nothing and the migration it hid was recorded as done).
Selection, stale cleanup, creation and promotion run in one non-root runner process under
that lock. A provisional `haive-access-pending-<task>` snapshot is promoted to the selected
slot only after creation succeeds; interrupted partial copies never count as recovery points.
The replacement restores that exact committed slot, without re-selecting by file times.

Recovery rebuilds a
runner (`docker rm -f -v`, which drops the nested `/var/lib/docker` and its databases, then a
restore from the last snapshot) only on a definite answer: the runner is absent or stopped, it
mounts another workspace, or a working exec found no `dockerd` process (`DDEV_DOCKERD_PROBE`,
`pgrep` exit 1). A project that describes as running skips the dockerd probe. While a
restore is owed, reuse requires a free lifecycle lock. A step retries a busy lock every
five seconds for up to an hour or until Stop. A project that does not describe as running
(describe failed, unparseable, or stopped) is warm-started in place when dockerd is up,
unless 07c finds that the registered name differs from the effective name in
`ddev describe -j` (`raw.name`) and must reconcile the old registration first.
A probe that gave no answer (timeout, signal, a failed exec, an unknown reply) raises
`RunnerProbeError` and changes nothing. A failed warm start keeps the runner and its database too,
and its error carries the DDEV output, as a cold boot's does, so the fix loop still classifies it;
the message names the container and points to **Rebuild DDEV** in the task action menu.
That action confirms removal, restoration from the last snapshot if one exists, and the loss
of every later database change. Failed steps stay failed: Retry them after recovery.
`POST /tasks/:id/ddev/rebuild` requires ownership and refuses running steps or live CLI
invocations. Its dedicated, coalesced job reserves the same `ddevBoots` entry as ensure,
fences new execs, refuses busy runners (including surviving attached Docker execs), requires
a definite presence answer and matching install ownership and workspace labels. It then writes
a `ddev.rebuild.requested` task event naming the user (a record of the request, written first so
no removal goes unrecorded; it does not prove the removal happened), rechecks that the runner is
idle, and removes the immutable container ID with `docker rm -f -v`. An unknown probe or foreign
runner is kept. An absent runner needs no removal.
The request waits at most 30 s (`DDEV_REBUILD_WAIT_MS`) for the job. A refusal answers 409 with
a typed `reason` and `retryable`, and the worker logs it at info. `checkout-unavailable` is the
refusal of a checkout that is not `ready` (preparing, in error or gone) or whose interactive
sessions are suspended. The job's admission and the rebuild's own first reads (task context and
runtime classification) raise it before the runner is touched, and the worker completes it as a
typed result instead of failing the job,
because BullMQ hands the api a
failed job or an expired wait as a message string and never an error class, and the api never keys
on message text. The dialog shows the refusal's `error`. A finished failure answers 500, a checkout
refusal once the removal path has started included, since a removal may have happened.
Success answers 202 with `removed`, false when the runner was already absent. When the wait runs
out or the outcome is unknown it answers 202 `pending`: the job keeps running, a repeat click
joins it, and the task's Activity tab shows the request event.
Recovery is the ordinary ENSURE job, with its existing admission and newest snapshot restore;
a fresh recovery job ID for each rebuild avoids joining an older ensure that already resolved
its handle.

On warm, resumed and cold starts, Gate 2 treats Docker's “port is already allocated”
bind failure on 127.0.0.1 at port 32768 or higher as infrastructure. The Linux kernel
default starts at 32768 and Haive's published ports start at 49152. Lower ports stay
with the project. A project that publishes its own loopback port at 32768 or higher
is also charged to infrastructure.

**The ddev-control tools answer what happened.** The api waits up to 240 seconds for a restart,
leaving time for the MCP fetch to receive an answer. A failed restart job answers HTTP 500
with its reason even after BullMQ removes the job. Only a wait timeout prompts a state check.
An active restart answers HTTP 202 `{pending: true, output}` saying it is still running, a
waiting or delayed one says it is queued. Any other state or a failed lookup answers HTTP 200
with `ok: false`, an unknown outcome and a request to check `ddev_status` before retrying.
The worker keeps its full lock and execution budgets.
The dependency-free shim sets its restart deadline to 300 seconds, the headers budget of
built-in fetch. Each control worker admits at most two restarts across all tasks. It refuses
an excess restart immediately so status and logs can use the third slot.
The api logs task and job IDs for restart failures, with the error class and available code when the job throws.
The api relay answers HTTP 200 `{ok, output, error?}` for a finished command, so the MCP shim (`sandbox/ddev-mcp-server.ts`) reads `ok`: an explicit
`ok: false` is an error result whose text is `error` (else the fixed line `ddev_<action> failed`)
followed by any output, never an empty success; `ok: true` and a body without `ok` are unchanged.
That mapping is `relayResult`, kept as source text (`DDEV_RELAY_RESULT_JS`) that the script embeds and
its unit test evaluates, so both run one definition and only the transport needs a real child.
`ddev_restart` runs `ddev restart` in place. After a non-zero exit and the checkout re-check it
asks `probeDdevRecovery`, the probe `ensureDdevStarted` itself decides on (container presence,
workspace label, the project's structured status and the nested dockerd, never ddev's wording),
and acts on the answer. `reuse` (the project is serving despite the exit) recovers nothing and
answers `ok: false` with `ddev restart failed (exit N); the project is still serving, so nothing
was recovered.` and the last 8000 characters of ddev's output. `warm-start` (runner and nested
dockerd alive, project down) and `cold-boot` (runner gone, stopped or labelled for another
workspace, or dockerd down) run `ensureDdevStarted`, with its snapshot restore, and answer
`ok: true` with the restart output and a closing note that names what the first probe saw and
the outcome, never the action: `ensureDdevStarted` probes again and can rebuild the runner for
a changed browser choice (`reconcileDdevAccess`), so "started in place" could be false. The
note is `[ddev restart failed (exit N); the project was down; the runtime recovery brought it
back]` for `warm-start` and `[...; the runner or its dockerd was not usable; the runtime
recovery brought it back]` for `cold-boot`. A probe with no answer, or a throw from
`ensureDdevStarted`, answers `ok: false` with its own error.
Repository and workspace lookup errors also return `ok: false`.
The runner redacts credentials before selecting the last 8,000 characters of command output.
For streamed commands, stdout and stderr each assemble and redact their own lines before
progress callbacks or logs see them. On close or child error, the reader flushes each
unfinished line once, clears both buffers and ignores later chunks.
Buffered commands also redact each pipe on its own, then
join stdout before stderr. The container-log reader splits on its own markers and redacts each
container independently before budgeting the tails in capture order. Both boot diagnostics
and 08a use at most 3,000 characters of container logs, headings included.
`redactRunnerPipes` preserves raw cross-line hits on each pipe (a hit right after a withheld line
counts as carried, so a report there is withheld whole) and tracks maps, continued commands
and private keys across decoded records. It masks isolated hits and named credentials of any type
by field and keeps END labels for the pipe join. Scanning serialized text again
can turn a URL and an email on separate lines into a credential URL and hide a stack trace
from the browser health check.
If stdout ends inside a private key, the runner withholds stderr through the matching
END when that marker remains visible after stderr's independent scan.
One-shot `runnerExec` and `appRunnerExec` use the same redaction on success and failure.
They check the join both with and without a space for split credentials, withhold the rest
of a line that ends stdout with a hidden value and join ordinary output without a separator.
Callers get the full redacted result and choose their own diagnostic tails. The curl smoke
is an exception. Both runners read the status and check the full response for fatal errors
before redaction or truncation. A fatal error and a credential can share one line, and DDEV
can append the status to that same line. Only the verdict and a redacted excerpt leave the
runner. A streamed line longer than
`DDEV_STREAM_BUFFER_LIMIT` characters is not held: a notice replaces it, and the rest of that pipe
is withheld, since parts of a line cannot be judged apart; the notice stays in the returned tail and the worker logs it. The runner checks for a `COMPOSER_AUTH` map both
with NULs removed and with NULs separating records. The tail merges the lines in completion
order. Progress withholds a continued Composer command as soon as it names an auth key.
When the batch scan sees the full command, the tail can show it if it uses only placeholders.
After a private-key header, progress resumes after the matching end marker or after
`KEY_PROGRESS_LINES` lines. The tail keeps the key hidden across buffer cuts through the
matching end marker on the same pipe, or through EOF if the key is unfinished.
If redaction hides the whole describe record, it keeps the project status and URLs separately.
Desktop startup errors also remove paths before taking the last 1,000 characters.

**An HTTP 4xx from the mandatory runtime smoke is UNSURE, not PASS.** The unauthenticated
probe cannot distinguish a login/access wall from a broken route. `08-phase-5-verify`
records `runtimeSmoke.passed: null` for a 4xx without a runtime-error signature; an explicit
fatal/DB error still records `false`, as do 5xx and no-response failures. Gate 2 renders an
amber UNSURE row with the HTTP code and response excerpt, and does not pre-select Approve
unless a completed, verified MCP/interactive browser test passed. Manual, skipped or
incomplete browser results cannot override it. Runtime smoke never drives an automatic fix
round. `runtimeSmokeVerdict` also reclassifies legacy 4xx `passed:true` payloads at form
render time, so a gate already parked with a saved 403 pass shows the warning without
re-running detect. Migration `0174` repairs the rendered forms already stored on
unsubmitted, genuinely waiting gates, preserving their evidence and all human decisions.

**An import that exits 0 is not an import that happened.** `ddev import-db` returns 0 for a dump that created nothing — wrong engine, truncated stream, an archive whose restore wrote no statements — so `01c1-restore-database` counts the tables afterwards (`ddevCountTables`, via `ddev psql` / `ddev mysql` so DDEV owns the credentials). MEASURED on task ef954a3d: the step recorded `"imported": true, "DDEV started; database dump imported"` against a database with ZERO tables; every request answered `relation "semaphore" does not exist`, and the run only found out ~20 hours and 5 fix rounds later at gate 2, where no code change could repair it because the failure was never in the code. Only a CONFIDENT zero blocks — a probe that could not be read returns null and warns, since refusing an import on a probe that failed to run would block projects whose database is fine.

**`06a-db-migrate` detects a framework by files it SHIPS, not by composer.json.** A `drupal/core` regex reports `unknown` for every Drupal 7 site (7.90 ships no composer.json at all), which left `migrationCommand` empty, silently skipped `drush updatedb`, and — because the D7 bootstrap pre-flight below it is gated on `framework === 'drupal'` — made the check that exists to catch an unusable database dead code on exactly the sites it was written for. Markers must be TRACKED files: the workspace is a git worktree, which materialises tracked files only, so `wp-config.php` (credentials + salts, universally gitignored) is the wrong way to find WordPress and `wp-includes/version.php` is the right one — the same failure class as a test fixture missing from a worktree. Root `includes/bootstrap.inc` is D7-only (D8+ puts it under `core/`) so it is checked first; both resolve to `drupal` because the command and the pre-flight are identical.

**Custom migration approvals survive recovery.** `06a-db-migrate` writes a durable
`task_steps.apply_receipt` with a unique run identity immediately before execution,
after DDEV startup and the Drupal connection probe, and records the command's outcome before the optional durability snapshot. A replay reuses a known
result only when the recorded snapshot file still exists and is nonempty in the current
set. A completed legacy receipt without a filename requires a nonempty file under that
migration name. Replay then takes the non-fatal migrated-database snapshot again. A successful
command without that file and receipt cannot prove its changes survived a cold
restore; the step fails before any command or snapshot, including on a warm replay
or an older receipt without the marker. Existing custom receipts bypass the Drupal
pre-flight skip so an older restored database cannot hide an unconfirmed execution.
A missing result likewise means the command may have run: the step fails with a clear
sentence asking the user to inspect the database before choosing Retry or Skip. Retry
and Retry with AI preserve a completed receipt and its approved inputs when the file
check fails, so Retry checks again. A definite miss invalidates the completion marker.
For an unknown outcome or a missing file, Retry authorizes a fresh run. Retry with AI keeps
the save-decision generation and approved form values. Edited commands, including commands
for a detected framework, use this rule. Exact built-in defaults retain their existing
ledger/version-backed replay: Drupal updatedb, Laravel migrate, Doctrine migrations,
Django migrate, Rails db:migrate, WordPress core update-db and Prisma migrate deploy.

**A `ddev restart` RECREATES the web container, so nothing installed inside it survives one.**
Only `/mnt/ddev-global-cache` (a named volume) and the bind-mounted project outlive it;
`/home/ddev/.cache` is in the container's writable layer and is not a symlink into that cache.
That made two things wrong at once. `07c-ddev-reconcile` compared the on-disk `.ddev/` hash
against a baseline read from `01c-ddev-env`'s ROUND-0 output that nothing ever rewrote, so once
the implementation touched anything under `.ddev/` the hashes differed permanently and every
later fix round restarted DDEV again — MEASURED on task 681f0f99, rounds 1/2/3 all
`action: restart` with php unchanged 8.3 -> 8.3. A successful restart/migrate now stamps
`appliedBaseline` (the state it applied) and later rounds diff against that; the field is
OPTIONAL, so a payload written before it existed falls back to the boot baseline and behaves
exactly as it did. `loadAppliedBaseline` deliberately does not use `loadPreviousStepOutput`:
that returns the highest-round row, which during this step's own run is THIS row with a null
output, so the prior round's answer would never be seen — filtering on a written output also
makes a retry correct for free, since the reset nulls that column. It returns the newest row
whose output CARRIES a stamp: a no-drift round or a declined migration writes an output without
one, and reading only the newest output let such a round hide the stamp before it, so the next
round fell back to the boot baseline and restarted again. No drift needs no runner, so 07c's
`shouldRun` decides it too and the step skips before runtime admission; `apply` keeps its own
no-drift branch for a `.ddev/` that changes in between.

**Playwright's runtime is provisioned per task, and the two halves have different lifetimes.**
The DDEV web image ships neither the browser binaries nor the libraries they link against —
MEASURED on `ddev/ddev-webserver`: `ms-playwright` absent and 13 of the 15 libraries chromium
needs missing — and nothing in the sandbox can add them, since the CLI is given
`ddev_status`/`logs`/`restart` and no `ddev exec`. `ensureDdevPlaywrightBrowsers`
(`sandbox/ddev-playwright.ts`, called from 08b before a ddev playwright run, idempotent) puts
the BINARIES on the `ddev-global-cache` volume behind a symlink at the path Playwright already
looks in — so no `PLAYWRIGHT_BROWSERS_PATH` has to be threaded through the run command and a
human running `ddev exec npx playwright test` gets the same browsers — while the apt packages,
which cannot leave the container layer, are re-installed per container behind a `/tmp` marker,
the lifetime that matches. MEASURED: ~70s to re-provision after a restart, with no re-download.

`playwright install-deps` CANNOT be used, and that is measured rather than assumed: on Debian
trixie Playwright falls back to its ubuntu20.04 package set and asks apt for
`ttf-ubuntu-font-family`, which Debian does not have, and one unavailable name aborts the whole
`apt-get install` — so the command exits 0 having installed NOTHING. The package list therefore
comes from Playwright itself (`install-deps --dry-run`) and each name is filtered by `apt-get
install -s`, the authoritative resolver. That filter is load-bearing, not defensive:
`libasound2`, `libatk1.0-0` and `libfontconfig` are all `Candidate: (none)` in trixie and all
three are libraries chromium needs, so filtering on `apt-cache policy` instead would have
silently dropped three real dependencies and produced the broken browser this exists to
prevent; the simulator resolves them through their t64 providers and rejects only the package
Debian genuinely lacks. Reading that list is the one volatile dependency, so it FAILS LOUD with
its own exit code rather than installing an empty set and marking the container done. The
script ships base64-encoded because `ddevExec` interpolates its argument into a `bash -lc`
running in the RUNNER, where `$HOME` and `$(…)` would evaluate against the wrong container.
Chromium only — `playwright install` cannot be told what a config needs, and naming no browser
downloads all three — so a suite driving firefox or webkit reports the gap through 08b's
`degradedNote` instead. `CONFIG_KEYS.TEST_BROWSER_PROVISION_ENABLED` is the kill-switch.

Anything else that reaches that `bash -lc` from a repository or an agent goes through ONE quoting
helper (`sandbox/shell-quote.ts`): the playwright root, 07c's database target, and 08b's selective
test command. Quoting covers only the runner's shell: a non-raw `ddev exec` runs its joined words in
the web container's `bash -c` (MEASURED: `tests/$(id)Test.php` ran `id` there after runner-side
quoting). So for a DDEV run 08b drops a reported test path holding any character outside
`[A-Za-z0-9._/@+-]`; on every run it drops absolute paths, `..`, control characters and a segment
starting with `-` (an option to the runner), and notes how many written tests did not run. 07c
accepts a target only as `mysql|mariadb:<digits and dots>`, read the way YAML reads the value. 07c
compares and guards on those YAML values on BOTH sides, so a quote- or comment-only restatement of
the same version plans no migration and `'postgres'` keeps its PostgreSQL guard; a `.ddev/` tree
whose hash is unchanged is no drift at all, whatever an older parser stored for the baseline. A `.ddev/` listing git gave no answer for (`gitGaveNoAnswer`) is not a changed input either: `hashDdevInputs` throws, 01c records no baseline (so 07c skips), and 07c keeps the project as booted rather than planning a restart. Every
reader of `.ddev/config.yaml` (07c, 01c, 01c1, 11g, onboarding's env detection and env-replicate)
goes through `_ddev-config.ts`, which parses with `yaml` on the failsafe schema, so a value is its
source text (`8.10` stays `8.10`) and quotes, comments, a comment after `database:`, the flow form,
CRLF, aliases and `<<` merge keys read as YAML (and DDEV's yaml.v3) reads them, an alias by looking
its anchor up, never by expanding it. Only the first document of a stream is read, as yaml.v3's
`Unmarshal` does; a first document `yaml` refuses falls back to the old line readers over that
document's text alone. A
quoted value holding ` #` is handed on whole and refused rather than read as the text before it.
`ddevConfigUnreadable` names what the reader does not model: a first document `yaml` refuses or that is not a map, a key tagged other than `!` or `!!str` (a `!!binary` key decodes to another name in yaml.v3), and a tag other than `!!str`, `!!null` or `!` on `php_version`, `database.type` or `database.version`. When the `.ddev/` hash changed and it gives a reason, 07c plans `unsupported` with that reason instead of a restart.

07c treats a project as renamed when the name in `~/.ddev/project_list.yaml` for the approot differs from
the effective name `ddev describe -j` reports (`raw.name`, after every `config.*.yaml` is merged). `ddev list` and
`ddev describe` report the configured name, so only the registry shows the old one. A name set by an override
file is therefore not a rename. When `describe` fails or gives no name, 07c does not rename and the ordinary warm
start runs. The check runs inside the ensure's boot turn, before any `ddev start`, since a plain start under the new
name fails with DDEV's "already contains a project named" error. A rename together with a database version change is
refused; change one and Retry.
07c waits for an earlier ensure to finish and runs its own check even if that ensure failed on the name collision.
Before counting tables for the backup, 07c starts the old project under the name override so DDEV checks
the merged database settings against the old volume. On running and stopped projects, DDEV 1.25.3 refused
a version change in `config.*.yaml` (exit 1) and kept the data on a name-only change (exit 0).

The backup is taken with the OLD name in effect. MEASURED on DDEV 1.25.3: once `config.yaml` names the new project,
`ddev snapshot --name=<n>` tries to start the new project and fails on the registration, and `ddev snapshot <old>
--name=<n>` fails as well ("the <old> project has an invalid hostname"). Writing
`.ddev/config.zz-haive-rename.local.yaml` with `name: <old>` makes the snapshot run against the running old
project. DDEV's own `.ddev/.gitignore` ignores that file name (`/config.*.local.y*ml`). The worker confirms the
effective name is the old one before snapshotting, since a later user `config.*.yaml` would win the merge. It removes
the file before `ddev stop --unlist <old>`, and every ensure removes a leftover inside its boot turn. Unless the merged config
explicitly omits the database, 07c refuses to rename an empty database when a durability snapshot exists,
since the warm-start guard would have restored it. After a successful rename the old name's Traefik certificate, key and
router file are removed when their first line is `#ddev-generated`, since DDEV's `.gitignore` lists only the new name's.

After a failed `ddev stop --unlist`, 07c refuses the rename and leaves the restore owed
if the stop timed out, the client was killed or the registry read failed. After an ordinary
nonzero exit, 07c settles the receipt only if the registry confirms the old name is still
registered, and then refuses the rename.
The stop runs under the lifecycle lock with a runner deadline, and Retry waits for that lock before reporting that the old project is still registered.

Before 07c renames a project it verifies a fresh, uniquely named backup in
`.ddev/db_snapshots/` unless the project explicitly omits the database. Starting the new
project creates an empty database. A failed restore fails the step, names the retained
snapshot and leaves the restore owed. A later rename takes its own backup.
While that rename restore is owed, the old project's volume keeps the runner protected even
when the new project has no tables or its configuration omits the database.
A snapshot restore failure during ensure or rename stays out of the 07c implementation fix
loop even when its diagnostic quotes a failed hook. Restore diagnostics hide credentials and paths.
The worker verifies the exact `haive-pre-rename-<task>-<uuid>` snapshot before settlement.
Unless the original count was zero, a zero or unreadable result keeps the restore owed.
After settlement, the worker checks that no restore remains owed.
Only a positive count at least as large as the known pre-rename count permits cleanup
of that exact backup. An unreadable count keeps the file. Cleanup failure logs a warning.

While a rename is owed, 07c cannot be skipped, even if the configuration disappears or drift
clears. **Resolve database restore** appears beside **Rebuild DDEV** and at the current
failed step or unanswered form. Failed tasks can resume. They offer **Restore** and, where
eligible, **Keep the live database** or **Discard rename restore**. When an anchored read proves the workspace gone, the page and API allow only rename discard; cleanup offers Cancel or rename discard then Retry. An unreadable path does not prove absence. Only cancelled and
completed tasks are ended. They offer only **Discard rename restore** for a rename. Each choice requires fresh
confirmation. The dialog follows the obligation ID through new attempt receipts so a poll
during the command leaves the form open to show any error. A probe hides its guessed name.
The authenticated owner posts the action, confirmation and expected event ID to
`POST /tasks/:id/ddev/resolve-restore`. The API derives the owner and the worker reads
the snapshot from the event. The sandbox control token has no such action.
The API waits 30 seconds, then answers 202 if the result is still unknown. Before
finishing the job, the worker records the action and outcome or refusal code in
`ddev.database.restore_resolution`. If this history write fails, the worker logs
the IDs, any refusal code, the error class and any database error code at error level.
It omits messages, queries and bound values and still returns the known result.
Activity shows recorded results. The task banner
shows the latest refusal for the pending obligation across attempt receipts,
using fixed guidance for its code. A stopped runner reports `runner_stopped`
so the banner tells the owner to resume DDEV. A refusal leaves the restore owed.

**Restore** retries the owed snapshot before any newer durability snapshot. The worker takes
the exclusive boot turn, fences runner commands, checks the checkout and the idle runner's
immutable ID, installation and workspace, then repeats the checks before dispatch. It
requires a zero table count before dispatch and checks again under the lifecycle lock.
If the surviving runner proves the exact attempt succeeded and the database has tables,
the worker settles that attempt without dispatching another restore. A command waiting
on this fence does not count as running. Refusing the request releases those waiters.
Unknown counts refuse recovery. Replacing existing tables requires the separate destructive
**Rebuild DDEV** confirmation. A pending job or queued rebuild leaves Skip blocked until settlement.

**Keep the live database** ends an ordinary restore obligation on a failed or waiting task.
The owner confirms which backup Haive will stop restoring and accepts the current tables
even if incomplete. If Haive could not name the backup, nothing is restored or deleted.
Keep excludes speculative probes. If an attempt started without a recorded result, the
confirmation warns that the restore may not have finished. The worker checks
the current runner as for Restore and requires an enabled database with a verified positive
table count. It creates a fresh access snapshot under the lifecycle lock, verifies the
promoted entry in the mounted workspace and rechecks the runner before settlement.
Failure leaves the obligation in place.

Under the step and task locks, the worker checks the same target and event ID again.
The `keep_live` receipt records the owner, prior event ID, original snapshot, runner ID,
table count and new `durabilityKey`, with `restored: false`. Only this commit makes the new
snapshot eligible. Cold recovery, access rotation and subsequent imports and migrations
use `<task>-live-<uuid>` from the latest Keep in place of the task ID in snapshot names.
No modification time or legacy probe can select the rejected backup. A missing set on a
resumable task fails recovery. CLI pickup and saving can proceed once the decision commits.

**Discard rename restore** accepts the current project even if the database is empty,
partial, omitted or absent. Its event records the actor, prior event ID, snapshot and
observed runner state with `outcome: discard_rename` and `restored: false`. It leaves the
backup in place until worktree cleanup. A missing, stopped or outdated runner cannot
prevent discard. Docker must confirm that no attached command is running, including
one that survived a worker restart. A busy runner or an unanswered Docker probe
causes a retryable refusal. A command queued behind the fence can wait.
The worker reports an unverified observation when
it cannot safely inspect the database. None of the recovery choices advances the task.
After discard a failed step still needs Retry or Skip. A waiting form still needs
its answer. Only an ended task warns that cleanup removes the worktree and backup.
Before opening a feature merge, `12-worktree-cleanup` checks this task's restore.
If it would prevent removal, the step stops with recovery guidance while the
runner is still available. Cleanup checks again before removal. If this task still
owes a restore, step 12 and PR finalization fail with recovery guidance even
when no merge landed or another check keeps the worktree. Retry keeps the merge
record, so the same check applies if the owner switches to keeping the worktree,
opening a pull request or removing only the worktree. This preserves the runner,
worktree and branch. Retry after recovery resumes cleanup without merging again.
When another task records the same worktree path and owes a restore, cleanup finishes
and keeps the directory if it contains that task's backup or the snapshot listing fails.
The sharer's **Discard** skips deferred cleanup while another row records the path,
so the retained directory stays until someone removes it by hand.

Before 07c migrates a database it needs a backup it can name. `ddev snapshot` exiting 0 is not
proof: MEASURED on DDEV 1.25.3 with MariaDB 10.11 running and `.ddev/config.yaml` already naming
MySQL 8.0, the snapshot printed "Failed to snapshot" and exited 0 with no file written, so 07c
also asks for the file (`ddevSnapshotWritten`) and refuses to migrate without it. A version change
within MariaDB (10.11 to 11.4) could snapshot and migrate with the new config in place, but DDEV
refused the 11.4-labelled backup after rollback to 10.11, so 07c pins the live version in
`.ddev/config.zz-haive-backup.local.yaml`, checks the merged database with `ddev describe -j`
and removes the override after the backup and before migration. The measured
type change (MariaDB 10.11 to MySQL 8.0) could not: DDEV's own `utility migrate-database` takes the same snapshot first, fails it, and stops
with exit 1 and the data untouched. 07c records the backup's name in a runner marker once the
snapshot is written. Retry reuses the backup only if its filename matches the live database
type and series and the latest migration event for that backup belongs to the same step row
and belongs to the current migration history. Any `step.*` event for another row on the task
ends that history, whether identified by `taskStepId` or the payload's `stepId`; a CLI choice
(`step.cli_provider_preference_changed`, `step.cli_role_provider_changed`) runs nothing and does not.
So does closing this row by skip, completion, abort, revision, Retry with AI (an agent runs before the
next apply), starting a fix round or resolving its fix-loop gate.
Gate decisions such as `fix_loop.accepted` identify the row by `taskStepId` alone. A plain Retry
after a failed migration on this row can reuse the backup. After a boundary, Retry takes a
fresh backup and leaves earlier files intact even when the row ID survives. If a separate
original is missing, 07c warns, drops it from this pass's rollback advice and continues. The
receipt keeps naming it, so a later Retry probes it again and never promotes a later backup to
"before the first attempt". An unreadable
backup needed for reuse or rollback, a blocked listing or a failed check stops the migration.
The receipt's `skipId` identifies the latest such boundary on this task. A legacy receipt
without `skipId` qualifies only if it is newer than that event or there is no such event.
A legacy receipt without a `taskStepId` or attempt follows the same time rule.
A lock refusal (exit 75) disqualifies
the backup before 07c clears the matching marker. An attempt with no recorded outcome also
requires a fresh backup. If the check finds no matching backup, 07c keeps the old file and takes a new backup
under the override. If the check cannot run, 07c stops for Retry and leaves the marker in place.
07c therefore refuses a change between MariaDB and MySQL in either direction before offering
a migration. Skip leaves the configuration naming a database the volume does not hold.
Snapshots for browser access changes, outdated runner mounts, **Keep the live database**, imports
and completed migrations use the same pin when the live MySQL or MariaDB type or series differs
from the merged configuration. The version probe waits for the lifecycle lock as long as the
snapshot does (900 seconds, zero for Keep). A busy lock refuses the snapshot. Other failed or
ambiguous probes let the snapshot proceed without a pin.

The DDEV project's Mailpit is surfaced at every step that already shows the running app (08a, Gate 2, `99-run-app-ready`), and the URL is always what `ddev describe -j` REPORTS (`parseDdevMailpitUrls`), never one we compose. That is what makes a single string right in both viewing modes: the headed browser runs INSIDE the runner and dials the same `*.ddev.site` name the host does, so the VNC half needs nothing published — MEASURED, `curl http://<project>.ddev.site:8025` from inside a runner answers 200. The host half publishes slots 3/4 at runner create (the DB-port argument: `01c` boots before the browser choice is known) and pins `ddev config global --mailpit-{http,https}-port` to the same numbers, in the exec that already sets `--router-*-port`; global config is per-runner, so no repo file is touched and nothing lands in review scope. NOTHING gets a `localhost` twin: the runner's whole traefik config carries one rule, `HostRegexp(^<project>\.ddev\.site$)`, with no catch-all, so `Host: localhost` is answered 404 on every entrypoint while `Host: <project>.ddev.site:9999` answers 200 — the router strips the port and matches the NAME (all MEASURED), and nothing here registers `additional_hostnames`. The app had carried such an entry since `83897d67` without it ever routing; it was removed rather than fixed, since the two `*.ddev.site` URLs already cover the case. `kind: 'localhost'` stays correct for `appRunnerAccessUrls`, whose port is published straight off the container with no router in front. Routing itself survives a port mismatch (the router strips the port before matching, MEASURED at 200 on a deliberately wrong one); the pin exists so the printed URL is right, and `decideMailpitHostUrls` drops a host link whose reported port disagrees with the published one, since a project's own `.ddev/config.yaml` OVERRIDES the global pin. The in-app "Open Mailpit" button is its own `runtime-ensure` job name, NOT a field on ENSURE — BullMQ coalesces requests with the same job ID, dropping a second payload silently — and it carries no URL, which the worker resolves itself so the route cannot aim that browser anywhere else. It navigates to the http URL: the runner's Chromium keeps a trust store separate from the system one curl uses, and an interstitial would land the user on a warning page instead of their mailbox.

## Separate database restoration

`01c-ddev-env` configures and starts DDEV and records its configuration baseline. Database imports
run in `01c1-restore-database` immediately afterwards, before migrations, for both workflow and
run-app tasks. When a saved checkpoint exists, the restore step always shows a manual choice,
even in automatic mode. An uploaded dump overrides it; without either source the step skips.
Checkpoints are discovered at restoration time, including those saved after task creation. The final `11g-save-database` form always requires the user to choose save,
finish without saving, or save and overwrite when another task advanced the project snapshot.
See [Project database persistence](database-persistence.md) for revision fencing and cleanup.

## Scalars in generated DDEV configuration

`renderDdevConfig` checks only scalars it interpolates. Raw PHP versions, project type and
webserver type use the shared version-token policy; docroot paths check each slash-separated
component, and project names still use the DNS slug. Node versions are trimmed, then checked
by `isDdevNodejsVersion` before token validation and interpolation. Padded numeric versions
such as `22` render as `"22"`; constraints, blank values and names nvm cannot install
(`20 || ^22`, `^22`, `>=18`, `lts/hydrogen`) omit `nodejs_version` as before. Database types
outside `DDEV_DB_TYPES` omit the entire database block, and database versions are token-checked
only inside an emitted database block. A quote/newline database-version payload for a supported
database is refused before any config is returned for review or writing. A supported database
with a blank version is refused too, since DDEV will not start one ("unsupported database
type/version: 'mysql:'") and a Retry would boot the same file: `renderDdevConfig` throws naming the
type, and 01-declare-deps refuses the blank version at submit when containerTool is ddev and the
repository has no `.ddev/config.yaml` of its own (a plain Retry of that step re-opens its form).
Haive never guesses a version. Valid version inputs
render the same bytes. Already-authored editable config text remains the owner's configuration;
this guard applies to generated scalar interpolation.

Repository scans drop non-token runtime/database versions before form defaults while retaining
the language and database kind, except that Node constraints with a numeric leading dotted
component retain that major, which a generated DDEV config now writes as `nodejs_version`. The onboarding merge trims first and ignores blank values,
then applies token checks. Reused non-token runtime versions are blanked for form validation.
A stale database pin takes the detected version before validation. Declaration still checks submitted database
and browser pins, including both raw browser picker fields, before any template write. Stored
unsafe interpolated scalars stop DDEV rendering with the field and a bounded JSON-quoted preview;
Unicode controls and invisible/bidi characters are escaped as `\uXXXX`. Correct the declared
dependencies and retry. Undo is a code revert, with no schema or data rollback.

## Repository checkout replacement

The repository lifecycle barrier drains complete DDEV ensures, including coalesced callers'
`onReady` wiring, and app-runner boots before stopping mounts. A drain has a 30-second deadline;
Docker/transport deferrals have a 30-minute total bound and structural repair codes.
The runtime-ensure queue requires ready and repeats admission after startup.
**Discard rename restore** can proceed without a ready checkout. In that case the
worker skips the workspace lookup and records the runner state as unverified. Stamped inode
changes detect old checkouts; legacy unstamped runners and device-only remounts are kept.
Ordinary recovery for another workspace or a dead nested dockerd still recreates the runner
during a running step, as before. No running-task identity hold overrides recovery.
Both checkout-stop and stale runner removal use `-v`: the anonymous nested `/var/lib/docker`
is recreated fresh, while named repository/CA/registry-cache volumes survive. A new DDEV runner
restores the ordinary saved snapshot and loses newer unsnapshotted database changes. See
[Repository refresh](repository-refresh.md) for bounded suspension and deployment.

## Protecting an owed restore during removal

When an access or mount change replaces a runner whose configuration omits the database,
the worker checks the lifecycle lock and verifies that no database is reachable. If a
rename is owed, it checks the event ID and records the first volume name in
`detachedVolume` before detaching it. The log and task banner identify that volume.
A runner mounting that volume stays protected even after an interrupted removal.
On a different volume, a zero table count permits removal. For both replacements
and ordinary restores awaiting dispatch, the lifecycle lock must be free before
the count and again before removal or settlement. An unknown count protects
the replacement unless the merged configuration explicitly omits the database.
A positive count always protects the replacement. The backup remains owed.

Cold boot checks the current container by ID, including on a name conflict. If a restore
is owed, a stopped runner cannot prove its database empty. Haive keeps it and points to
**Rebuild DDEV**. Docker's `created` state with a zero `StartedAt` proves that the container
never ran, so a failed port allocation can still be cleaned up. A settled restore leaves
no obligation. The guard covers existing runners. A failed or aborted ensure removes
the immutable ID it just created, even if a snapshot is owed or the nested daemon
timed out. The restore remains owed for the next cold boot if it never finished.

On `docker start`, the runner entrypoint removes stale `/run/docker.pid` and
`/run/docker/containerd/containerd.pid` before starting dockerd, keeping a file only while
`/proc/<pid>/comm` names that daemon. MEASURED on the runner image with the old entrypoint: the
restarted dockerd got PID 8 again, read 8 from the stale file and refused to start. The name
check also removes a stale PID that some other process holds at cleanup time.

Ensure takes runtime admission before resuming an exited runner owed a restore. It checks
the full task and install ownership, checkout identity, mounts version, workspace label
and the actual repository volume, target and subpath. It starts only that immutable ID.
The anonymous Docker volume survives the restart. The same bounded nested `docker info`
poll as for a new runner precedes ordinary reuse or warm start and empty-database recovery.
A failed check, cancellation or readiness timeout keeps the runner. Only newly created
containers belong to startup teardown. An exited runner without an obligation still
follows cold recovery.

Checkout identity repair and checkout replacement check the database before stopping the
container, while it can still answer. A refusal keeps the mount in place and blocks the
checkout move. Interactive replacement checks every candidate before stopping any
container. It reports `ddev_restore_owed` and releases the preparation in `error` so
the user can repair the checkout and retry. Automatic retries would leave it `cloning`
for up to 30 minutes. Neither state admits **Rebuild DDEV**, which requires a ready
checkout. Cancel remains available if the user chooses to discard the task's database.
Retirement also checks the actual runner ID, even when its workspace or
nested daemon prevented a snapshot.

The runtime reaper checks DDEV runners inside the activity fence, including exited
containers. A refusal or a failed check logs a warning. Preemption tries the next eligible
runner and reports no capacity if none can be taken. Agent preemption targets only CLI
invocations. The CLI sweep excludes DDEV on the listing that selects its victims.

Completing or cancelling the task and deleting its repository each count as explicit
discard. Task cleanup, repository cleanup and the reaper can then remove the runner and
its anonymous volume even with an outstanding restore. Cancel includes DDEV in its first
removal pass. A failed task can still retry, so its database stays protected. PR wait keeps
the runner only while a restore is owed and the database is not provably empty, and logs
that it kept it; otherwise it removes the runner and its volume as before. A refused
cleanup keeps the runner's access snapshots.

Warm-start recovery, restore settlement and removal checks count tables across all
visible MySQL and MariaDB databases except `information_schema`, `mysql`,
`performance_schema` and `sys`. An import with `ddev import-db --database=<name>` can
leave the default database empty. Only that default database counts when
`01c1-restore-database` verifies an import or `11g-save-database` checks for an empty
database before export. On PostgreSQL both checks and recovery include every
non-system schema in the connected database.

A warm start checks for a snapshot only after it finds zero tables. A populated database
incurs no new restore obligation. If the worker dies between startup and that check,
reuse can miss an empty database with no prior obligation (T986 item 29).
A warm start that succeeds after repairing `ddev_version_constraint` runs the same
table count as the first attempt. If the database is empty, recovery restores the snapshot
and requires a positive table count for a known ordinary snapshot before returning the
runner. On reuse, CLI pickup and owner **Restore**, a witnessed exit 0 settles an ordinary
restore even if the snapshot contains no tables. Warm recovery and rename retry an
unreadable count once before recording failure. A rename verifies the exact
snapshot. The restore event identifies the dump even when the ordinary cold-boot
listing excludes it. A retained rename dump alone cannot trigger a new restore.

## Recovery after a worker dies during snapshot restore

The existing `ddev.database.restore` task event names the snapshot and records
`started: true` just before dispatch. An obligation written before project startup lacks
that flag. A known failure after dispatch leaves the snapshot owed without the flag.
A lock refusal before a retry preserves the prior receipt, including its flag.
If apt pin repair succeeds but the retry cannot count tables under
the lock, the error names the missing version, repair and unreadable count. The restore
stays owed. A failed first-boot probe of a speculative name creates no obligation.
Stop can prevent dispatch. Once the command runs, its result answers the matching
event even if Stop or Retry superseded the pass while Docker ran. Clearing an obligation for
an omitted database or absent snapshot still requires a live pass.

CLI pickup, warm start, reuse and the access check probe the runner's lifecycle lock with
`flock -n` before counting tables and again before acting on a readable count. Only the
configured conflict exit (75) reports a busy lock. A stopped or missing runner, a Docker
error or a failed fence makes the count unknown and protects the database. A busy lock
or unknown count leaves the attempt pending. After exit 0 the runner atomically records
the started event ID and snapshot name outside the checkout before releasing the lock.
Recovery requires that exact result and a positive count on the same runner to settle
the event. With zero tables, warm start, reuse and CLI pickup replay the snapshot even
when the result matches. The replay gets a new event ID. If replay fails on a serving runner,
the restore stays owed. After access reconciliation, an app caller gets a `restore_failed`
refusal while the runner still owes a restore, including after a warm start or a positive
or unreadable table count. This check exempts an explicitly omitted database.
Once the lifecycle lock is free, a dump import can repair the database, 06a and 07c run
their own restore checks, and the access job can defer replacement. Sharing their boot
does not exempt an app caller. The access panels, Open Mailpit and VNC receive the refusal
as a finished boot failure.
A positive count cannot distinguish a completed restore
from partial data, startup hooks or later writes. Without a recorded result, ordinary
and rename restores stay owed. The access check protects the runner and backup.
Before resuming an exited runner with `docker start`, Haive
records the restore as owed without `started`, dropping a speculative name. Zero tables
allow a replay. Any tables keep the restore owed because the runner may have stopped
mid-restore.
Automatic removal by ID alone never infers success.
