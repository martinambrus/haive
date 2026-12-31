# Sandbox

`packages/worker/src/sandbox/clawker-client.ts` wraps the clawker binary. The worker container mounts `/var/run/docker.sock` and uses Docker-in-Docker to spawn per-task containers. The cloned repository and the run-owned files described below are mounted into the per-task container. The worker filesystem and the user home directory are never exposed. CLI authentication files are copied into a named volume per task at startup and the volume is destroyed at task end. At worker boot `reapOrphanedAuthVolumes` removes a task's copy whose task ended, and an isolated provider's or a user's auth volumes once that row is gone, so a deleted provider or user leaves no CLI credential on the host. A login session still holding such a volume is removed with it, since its row went with the owner's and nothing else would. The owner is read back from the volume's name (`cliAuthVolumeOwner`, beside the builders).

Gemini, claude-binary (claude-code, zai, ollama, muse, openrouter) and antigravity sandboxes do not
get the task auth volume writable, because the task's next run loaded whatever one run's agent wrote
to the CLI home. Gemini loads hooks, MCP servers, extensions and `.env` (which can redirect the API
endpoint) from `~/.gemini` and `~/.config/gemini`, and runs the RTK hook script stored there
(MEASURED on 0.73.0); the claude binary loads settings, agents, skills and plugins from `~/.claude`;
agy keeps settings, plugins, skills and an executable shim in `~/.gemini/antigravity-cli`.
`runInSandbox` mounts each volume read-only at `/haive/private-copy/<n>` and copies it into an
executable tmpfs at the usual path before the CLI starts. A writer such as 01b's plugin install can
move a file mid-copy, so a failed copy is made once more into the emptied home and a second failure
stops the run (exit 97). The copy counts against the container's memory cap.

Everything the agent writes to the home is discarded with the container, so these CLIs keep no
memory across runs (claude `projects/*/memory` and transcripts, gemini memory, agy conversations),
and a token one refreshes in a run is not synced back to the login volume:

- claude family: Haive runs authenticate by env (`CLAUDE_CODE_OAUTH_TOKEN` or an API key), so there
  is no refresh to lose. A login held only in `.credentials.json` (a manual `/login`) would lose an
  in-run refresh; Haive's login (`claude setup-token`) writes none.
- antigravity: Google does not rotate refresh tokens (documented, not measured against agy), so a
  discarded refresh only means the next run refreshes again. A provider that started rotating them
  would strand an OAuth login.

The image entrypoint (`restore-claude.sh`) runs before the copy, so a `_haive_saved.json` in the
volume is no longer restored to `~/.claude.json`.

Haive's helpers (populate, RTK seed, Grok MCP registration, Gemini cleanup, settings preparation) still write the volume, and so
does step 01b, whose plugin installs must reach later runs: its container mounts the volume writable
while it runs third-party plugin code against the repo, so that path can still leave state for the
task's lifetime. Grok and amp still mount the task volume writable.

**Gemini agent runs.** Gemini CLI 0.74.1 preferred the user's server definition over a
same-name system definition even with an allowlist. Haive clears only reserved names and
names recorded in `.haive-mcp-managed` from the shared home. Each run removes conflicting
names in its private copy and puts its servers in the root-owned file selected by
`GEMINI_CLI_SYSTEM_SETTINGS_PATH`. The user's other servers keep loading, even with a
`none` tool profile or an empty run inventory, unless the provider restricts them.
Only step summaries clear the entire private server map. Haive adds
`--allowed-mcp-server-names __haive_no_mcp__` only for those summaries because Gemini
treats an empty list as unrestricted.

**Codex agents: a private home around a shared login (T907 PR B).** codex rotates its refresh token at
every refresh and refuses a reused one, so a plain per-run copy would hand the next run a spent token
and lose the login. A codex agent run therefore mounts the task volume read-only as the source of a
private tmpfs copy of `~/.codex` that leaves out `.haive-cred/`, and mounts the volume's `.haive-cred/`
subdirectory writable at `/haive/codex-cred`; the private home's `auth.json` and `auth.lock` are links
into it. A planted `config.toml`, `AGENTS.md`, memory, rule, skill or plugin goes with the container.
(`sandbox/codex-credentials.ts`, the `codexSharedCredentials` mount in `task-auth-volume.ts`.)

- **Seed and reseed.** Every dispatch runs ensure first: it creates `.haive-cred/`, removes a link,
  directory or FIFO an agent left at `.haive-cred/auth.json` or `auth.lock`, seeds the shared `auth.json`
  from the root one when it is absent, and replaces it atomically whenever the root one is strictly
  newer (a new login, or a rollback that ran the old code). It follows no link the agent planted.
- **Refresh before start (T984)**. One login is the permanent user volume selected by
  `cliAuthScope`, across tasks and provider rows that share it. Isolated providers and separate
  API-key volumes have their own scopes. The worker checks the source and destination labels
  before copying credentials between volumes. Agents still see only their task copy.
  Lock order is the login's advisory lock, the permanent volume's flock, then the task volume's
  flock. Ensure and the harvest mirror can take the task flock alone or under the advisory lock.
  Per-login exclusion during rotation relies on a single worker process, with the boot
  reaper killing the previous worker's helpers.
  No path takes a login lock while holding a task flock. Before admission the helper reconciles the permanent login and
  task root, reseeds the shared file and reads the access token's JWT `exp`. With five minutes
  or less left the job delays until 60 seconds remain, then takes the locks and checks again.
  A due or expired login gets `codex mcp list` in a private home linked to the shared file.
  The helper verifies the rotation and mirrors it to the task root, and a core helper then
  takes both flocks to publish it to the permanent login before launch. A failed
  refresh stops the start. The next task picks up the new token even on an existing copy.
  The mock server probe (`codex-refresh-trigger-docker.test.ts`) measured an exit of 0 in about
  1.1 s for `mcp list` on codex 0.180.0, with no model or API call. Both `mcp list` and `mcp add`
  refreshed a due token. The trigger was `exp` (60 s before and after expiry, never with 600 s,
  2 hours or 10 days left). Even epoch zero for `last_refresh` did nothing. Neither `login status`
  nor `mcp remove` refreshed. An exclusive flock on `auth.lock` or `auth.json.lock` delayed only
  the file write. Codex still sent the request. When the token expires before a run's hard
  timeout plus two minutes (launch overhead and the 60 s refresh window), that run waits for
  any other Codex agent using that login to finish, including agents of other tasks. Near
  expiry this costs parallelism. A shorter run that can finish before renewal may start
  alongside another agent without waiting to refresh. A busy lock or login delays the job
  for 30 seconds. Neither delay holds a slot, lease or lock.
  If the login is still busy after 20 minutes of accumulated login wait, the run fails.
  Other gates pause the count, and passing the login gate resets it.
  Admission records an invocation marker on the permanent volume under the same locks.
  Sequential steps and synthesis share one claim covering their combined budgets. Release
  waits up to a minute to publish a rotation; a task copy with no login (a signed-out
  subscription) has nothing to publish, so release succeeds
  without one. The claim records the task that owes publication
  until the mirror succeeds. The next pickup, harvest or release retries before admission.
  It clears the marker only on a verdict about the copy: a missing task copy (with a warning),
  a refused provider row, history or login file, or a destination-coverage mismatch (with an
  error log). A Docker, disk or database fault keeps the marker and holds the run. The run
  fails once the 20-minute limit passes. Redelivery first settles its previous claim.
  The drain discards a refused task login file, including one over 256 KiB or nested more
  than 64 levels deep, unless a newer rotation has replaced it.
  Harvest and teardown enforce the same byte and depth limits before parsing either credential
  and again on the snapshot about to replace the permanent login (T994.27).
  Ended or superseded runs and lost containers no longer count. The worker covers the gaps
  before create and between steps. A marker expires after the run budget plus one minute
  per launch even when Docker cannot confirm removal.
- **Codex MCP servers, per run (T957 U4).** Nothing writes Codex MCP servers into the task root any
  more: an entry written there, or by the terminal into the permanent login home, reached every later
  run, including snapshot runs Haive never wires `git` for. Each run instead gets its own inventory
  (`/haive/codex-mcp.json`, built by the resolver, or `[]` when no server applies: profile `none`, a run
  with nothing to wire, and every step summary, whose inventory `exec-core.ts` builds), and a
  prelude in the run's container applies it to the private home before codex starts
  (`sandbox/codex-mcp.ts`). It removes Haive's reserved names (`managedMcpServerNames()`, every name a
  Haive surface can register; a test pins it to `HAIVE_MCP_SERVER_NAMES` minus `postgres`, which Haive
  never writes) and the names in `.haive-mcp-managed`, and keeps every other entry, so a server the
  user configured stays. MEASURED: `codex mcp list` and `add` refresh an expiring token and `remove`
  never does, so the prelude runs list and add only for a run the per-login admission above admitted,
  or one on an API key, which holds no refresh token; an unadmitted run removes the names and appends
  worker-rendered TOML instead. A failed remove of a reserved name fails the run on both paths, so an
  inherited `git` never survives; so does any failed remove on the admitted path. A failed add, and on
  the unadmitted path a failed remove of a name only the marker or the inventory holds, skips that
  server; a required one (custom tools, integrations) fails the run with its own cause. The prelude
  runs the run's resolved command (a configured executable path or wrapper), as credential refresh
  does, within 60 s overall and 15 s per command (`CODEX_MCP_PREPARATION_MS`,
  `CODEX_MCP_COMMAND_TIMEOUT_MS`). A failed copy exits 97 and a failed prelude 98, and neither falls
  back from the app server to `codex exec`.
- **Mirror.** At the end of every codex run, and before sync-back and the reaper's retention check read
  the root, a newer shared `auth.json` is copied into the root: snapshot without dereferencing, regular
  file only, under the same lock ensure takes, temp file and rename, mtime kept. A failed mirror
  keeps the task volume and asks sync-back to retry, so a rotated login is never dropped. A shared file
  that is not a regular file carries nothing (warned), and the root login is read as before. Every move
  goes through the login-destination checks above.
  A helper killed before its exit trap can leave a `.auth-mirror-*` file beside the permanent
  login. The next helper holding the login flock sweeps that directory as well (T994.21).
  Before either publication path renames its snapshot, it compares the nonempty string
  `tokens.account_id` with the permanent login's. A change, including an ID on only one side,
  leaves the login untouched and logs `codex_account_changed` without IDs or tokens (T994.5).
  It also decodes, without verifying, the `chatgpt_account_id` claim (under
  `https://api.openai.com/auth`) of `tokens.access_token` and `tokens.id_token` on both sides. Every
  claim present must match, a claim on only one side refuses, and a malformed JWT refuses; a
  malformed permanent token asks for a new login. Two missing IDs with no claims anywhere still
  match. This local comparison cannot authenticate the token, and an opaque `refresh_token` swapped
  on its own is not seen.
- **Measured** on codex 0.180.0 against a mock token server on an internal network
  (`packages/worker/test/codex-private-home-docker.test.ts`, run with `CODEX_PRIVATE_HOME_DOCKER_TEST=1`):
  a refresh writes through the link and leaves it a link, the next container uses the new token, and
  the mirror updates the root. Haive serializes runs that could both reach renewal on the same
  login as described in **Refresh before start (T984)**.
- **Rollback.** Pause dispatch and let codex runs drain, run the mirror over every codex task volume so
  each root `auth.json` holds the newest token, then revert and restart the worker. Release:
  `docker exec haive-worker node /app/packages/worker/dist/sandbox/mirror-codex-task-credentials.js`;
  dev: `packages/worker/scripts/mirror-codex-task-credentials.ts` through tsx in the worker container. A
  failed volume listing fails the command. Rolling forward again needs no step: the reseed takes a root
  token newer than the shared one.

A task terminal (T913) and a repository terminal (T947) take the same private copy for those CLIs, of
the permanent login volume itself: `ensureShellContainer` mounts it read-only, fills the tmpfs as root
right after the container starts (a login volume can hold root-owned files) and removes the container
if the copy fails. A reconnect reuses the running container and copies nothing again. A script run
there can still read the copy, but nothing typed or written there reaches the stored login: a
`/login`, a session transcript, a setting or a plugin goes with the container, which is removed 120 s
after the last disconnect, at a worker restart (so a shell started before this change does not survive
the deploy) and, for a task shell, at task end. The providers page is the place to log in. The terminal
container has no memory cap, so the copy costs host memory, as big as the CLI home, while the
container lives. Codex, Grok and amp terminals, task and repository, get an empty home in place
of every login volume, whatever the row's auth mode. Owner decision 174 (2026-12-31): Codex
0.180.0 revokes the stored grant at `codex logout` and at the start of
`codex login --device-auth`. Grok rotates a single-use refresh token under a lock kept per home,
so a shell refreshing it beside an agent or the background refresher could strand the login, and
amp's credential is unmeasured (owner decision 2026-12-28, T994.32). Nothing run there reaches the
stored login, and the shell cannot run codex, grok or amp as the logged-in user: a login typed
there ends with the container. A shell opened before this, still holding the volume, is recreated on
the next open (grok and amp agents still mount the task volume writable).
A Codex task shell takes no invocation claim (T994.6). Haive does not publish token rotations
when the shell closes. Nothing typed in a terminal changes the shared login; a new login is made
only on the providers page. For task agents,
Haive checks the login before admission. It publishes rotations from the agent's writable credential
directory after the run.

A gemini task volume without the `haive.auth-home=private-copy` label was writable by agents and is
rebuilt from the login volume, unless a running container still holds it, or it holds a login the
rebuild could not put back: an `oauth_creds.json` or `gemini-credentials.json` the login volume does
not have, because it is gone or a sign-out left it empty. A copy made from no login volume never
holds one, and a probe that cannot run keeps the copy. An agent that planted such a file before the
upgrade therefore keeps that copy as it was. Only gemini volumes are rebuilt: a claude or
antigravity one prepared before the change keeps what agents wrote until its task ends, because a
rebuild would drop the plugins 01b installed into a running task.

To undo, revert and restart the worker with no CLI run in flight (the reload reaps live runs). There
is no data step: the volumes are unchanged and older code ignores the label.

Boot auth-volume reaping starts in the background after the task and CLI queues start,
so a login's auth lock or Docker helpers cannot delay queue consumption. Before reaping an
existing completed, failed or cancelled task's copies, the reaper calls
`syncRefreshedAuthToUserVolumes` once for that task. It resolves provider rows from the invocation
ledger and uses the same credential-only parse/mtime/auth-lock guards as task-end and summary
sync. A task with a live invocation (started, neither ended nor superseded) is skipped
before sync and checked again before removal. Boot tries each auth lock once; a busy lock or a helper/lookup failure keeps the task's
copies for the next boot. Ordinary task-end and summary sync still wait up to 30 seconds;
both honor `retainTaskCopy`, keeping the copies and preparation state on retryable failures
or unverifiable sources, including a thrown ledger lookup. Unrelated teardown continues.
No auth lock is awaited while holding a task row.
Removal and preparation invalidation recheck settlement under the bounded task-row fence used
by terminal-summary cleanup (see [Worker restarts](worker-restarts.md)). A Retry that won during
sync keeps the copies. A task whose row is gone has no ledger to sync; its copies are removed.
Ambiguous task-id slugs are retained rather than choosing one task's credentials.

**A file login goes only where it was made for.** codex, amp, antigravity and grok keep a
subscription login in their auth volume, and the CLI sends it wherever the row's variables point. A
login volume therefore carries a Docker-owned `haive.login-destinations` label: where the row it was
made through connects, plus the vendor that issued it, except for amp, which signs in at `AMP_URL` so
that its login reaches that server only (`loginDestinations`, `sandbox/login-destinations.ts`). A volume
with no label, made before this, counts as the vendor's only, so a row with a custom address logs in
once more. A row connecting anywhere else may not use it: a run, a provider Test and a terminal that mounts it refuse
and ask for a new login. An `api_key` row is not refused: a volume holding a login made for elsewhere
is left out of its run, Test and terminal, which get an empty directory in its place and run on the
row's key alone (`withholdsLogin`). A volume holding only settings is still mounted, except in a codex, grok
or amp terminal, which mounts none. A provider Test
and a terminal that mounts the login may wait for an image after that check, so once their container exists, and so holds the
volume, they read the label again and start nothing with a volume replaced meanwhile (`watchLogin`). A codex, grok or amp terminal skips both checks.
Logging in through a subscription row whose addresses differ from the label first removes the volume
and makes a labelled one, and is refused while something still mounts it. A task copy of a login carries
its source's label, in `api_key` mode too, so a token the CLI rotates can go back. It is recreated
for a row it does not cover, never reused while Docker holds it (`cli_auth_busy`), and never synced back
into a volume whose label reaches further than its own. Before it is recreated its login is synced back
to the volume it came from, so a token the CLI rotated is not lost: `cli_auth_busy` while that volume is
locked, and on any other failure a bounded number of retries (`cli_auth_probe_unknown`) before the run
fails with the copy kept. A Grok copy is kept as the scope's recovery copy instead. Every row of one CLI
shares a task's copy, and a run mounts it only after preparation, so a run handed a copy holds it: a row
connecting elsewhere waits (`cli_auth_busy`) until that run ends. A copy is made under the login
volume's auth lock, from the source as it is once the lock is held, so no login replaces the source
between the label read and the copy; while a login or sign-out holds it, preparation waits 30 s and
then is retried (`cli_auth_busy`). To undo, revert and restart the worker; older code ignores the
label.

Every newly prepared task auth volume has a Docker-owned `haive.auth-source` label recording
version 1, its source user-volume name, auth mode and isolation; a copy with no source records
`none`. The sandbox cannot alter that label. Every sync-back path, including mid-task harvest,
re-reads the ledger's current provider rows after acquiring the auth lock. A moved row or a source
label whose parsed structural fields do not match refuses sync before any credential write.
Key order and extra label fields are ignored. The original unversioned label is the known v0
shape; explicit unknown versions are refused, retained unsynced and logged once per copy/reason
in this worker process. The `none` sentinel ordinarily means nothing to sync and emits no refusal warning.
For Grok, a `none` copy that has since gained credential bytes is retained unsynced too,
including after its ledger provider was deleted; only an empty no-source copy permits disposal.
A labeled copy can name its source
among multiple ledger rows of the same CLI with different scopes. Harvest considers each distinct
target volume and lets this locked label check choose the source.

A null or deleted invocation-provider reference also triggers inspection of all existing task
auth copies, even when no provider row remains in the ledger. Copies with unresolvable sources
are retained read-only (labeled, unlabeled and unknown-version alike), with one structured
`unresolved_auth_source` warning per copy in this worker process. A provider deleted while
sync waits for its auth lock follows the same rule. A surviving sibling on the shared user volume
does not establish the deleted row's source. Only an empty Grok copy, another CLI's `none` label or a provably absent/empty
registered credential permits disposal. Unparseable bytes, non-regular paths and credential files
over the 256 KiB read limit remain unknown.
An inspection failure retains the copies with `unresolved_auth_source_lookup_failed`.

For a copy from before labels, task-end, summary and non-terminal mid-task harvest use a guarded
transition. After acquiring the auth lock, require the task's creation time and owner, complete
invocation-ledger ownership (no null or deleted provider), provider rows created no later than the
task, and one same-CLI source identity. `LEGACY_AUTH_AUDIT_FLOOR` is 2026-11-10 16:04:55 UTC,
the timestamp of commit `1f1064268` (#1058), which introduced provider-update and sign-out audits.
Tasks created before that floor refuse with `legacy_audit_history_unavailable`: absent audit rows
cannot prove the source unchanged during the earlier unobservable window.
Refuse a `cli_provider.update` audit at or after task
creation whose structured `metadata.fields` array includes `authMode` or `isolateAuth`, including
a change away and back; malformed field lists refuse too. PATCH is the only updater of those
fields. It computes actual changes against the locked row and writes that audit, with
`clock_timestamp()`, in the same transaction as the change. Create and clone supply immutable
row creation times; deletes lose the invocation's provider FK and refuse even when the deleted
row's CLI can no longer be known. Login-set changes that move the volume occur only through
these creates, deletes and audited auth-setting saves.

Sign-out's committed launch audit also refuses this fallback when its target or structured
`setIds` names a ledger member, or its clicked row currently resolves to the same volume. An
unknown/deleted clicked row conservatively refuses rather than guessing the old scope. This
also covers a volume recreated after sign-out; the original missing-volume guard remains.
Volume logins and generation-only writes do not change volume resolution, and newer user
credentials still win by mtime. `auth_generation` has no baseline on an unlabeled copy.
General `updated_at` changes never decide source identity: unrelated settings saves, manual
rebuilds, probe health, image build bookkeeping, boot image reconcile and learned model limits
must all preserve the credential carry. Ollama provisioning and Claude token/grant writers do
not move a tracked credential-file volume either.

Boot reaping never syncs unlabeled copies and now retains them unsynced. Every unlabeled refusal
(including the audit floor, ambiguous ledger or changed scope) retains the copy at task end and
summary cleanup too, since refusal cannot justify losing a possibly newer token. A structured
warning includes `taskVol`, task/provider ids, the reason and `retained`; it is emitted once per
unlabeled copy in this worker process, including across harvest ticks and provider rows. No label
is backfilled. Known labeled source mismatches still permit cleanup except for Grok, whose
admission refuses and retains a copy from another scope as described below. Sunset: remove this
unlabeled fallback once all pre-label non-terminal task copies have settled or been recreated
with source labels, after verifying no resumable task still depends on one.

Manual recovery for retained unlabeled copies: use the warning's task and volume ids to identify
the original login scope from independent operator records; the current provider row and absent
audits alone are insufficient, especially before the floor. Preserve the volume until that review
is complete. With all task invocations stopped and the original scope verified, an operator can
recover the credential to that scope under its auth lock using the same credential-only parse,
mtime and atomic-copy guards; never dump credential bytes into logs or attach them to a report.
After a Grok login, admission can preserve a copy with a regular `auth.json` of at most 256 KiB in a retired
user-owned volume before preparing a new task copy (below). Other CLIs still require explicit
operator recovery or retirement. Do not relabel a legacy copy to bypass verification.
Unknown-version copies stay available for compatible-reader recovery; restarting alone does
not establish their lineage.

Background Grok credential refresh holds only while a nonterminal task or a started,
not-ended, not-superseded invocation can still rotate a task copy. Retained terminal recovery
copies never hold refresh, including unlabeled and unknown-version copies; this decision
neither syncs nor removes them. A missing task has no invocation ledger left and does not hold.
For live copies, the Docker-owned source label scopes the hold to its original user-volume
name, so another user's or isolated provider's copy does not block this credential. The known
v0 and v1 shapes are read structurally; `none` holds nothing. Unknown/malformed/absent labels
conservatively hold that CLI while its task/invocation is live. Slug collisions hold if any
matching task can rotate. Failed task/invocation lookups also hold, scoped by the label where
known. No hold result is cached: every usage tick re-reads status and source, so a transient
lookup failure ends on the next successful read showing settlement, or after the copy is
removed. A persistent lookup outage continues to hold until repaired; no age timeout rotates
against work whose state cannot be established. The refresher still locks each credential
scope and rotates each distinct user volume once.

Grok copy admission (`ensureTaskAuthVolumes`, reached by `resolveAuthMounts`) waits up to
30 seconds for that same `cliAuthScope` session lock. Refresh lists task copies and rechecks
live task/invocation state only after taking it. An invocation records `started_at` before
resolving mounts, so after admission releases the lock the live-copy hold protects it through
CLI execution. Retry can change task state during rotation, but cannot adopt its copy until
rotation releases the lock. Preparation coalesces by task/CLI/source scope and serializes
different source scopes for one task/CLI through the existing in-process preparation tail.
Lock order is preparation tail, then auth session lock; no task/step/run row or transaction
is held while waiting. Sync-back takes the auth lock, then the permanent login flock for Codex publication. Refresh's rejected-grant status
transaction still takes `lockLoginSet` in provider-id order after the auth lock; neither path
acquires task rows. Image ensure happens before the auth lock. Other users, isolated providers
and CLIs retain independent scopes.

Under that lock, admission re-reads the provider scope and the Docker-owned source label.
The existing `.haive-source` credential fingerprint supplies a three-way comparison: if the
source changed and the copy still equals its baseline, Retry recopies from the source. If both
changed differently, or lineage cannot be verified, admission refuses with stable code
`grok_login_required`, as a `CliLoginRequiredError`. Missing source credentials and a possibly
consumed source grant use that same error. Admission marks the provider `auth_status = unknown`;
the existing CLI handler writes the inline login hint, and DAG classification halts for user
action (`environment`) instead of sending the problem to a code advisor.

A completed interactive volume login supersedes the scope's old task copies. New Grok source
labels record `volumeLoginId`, the latest `cli_provider.login` audit id with `source: volume`
for the current login set, or `none`. Refresh, harvest, health checks and unrelated secret writes
cannot advance that baseline. `auth_generation` alone is insufficient: it also changes on secret
writes. A legacy, unlabeled or unknown-version copy has no baseline; a volume-login audit after
the task's creation supplies its upgrade bridge. Without that evidence it still asks for login.
A changed `authMode` or `isolateAuth` also selects a new scope. Before adopting that scope or the
new login, admission copies the entire old volume to the scope-owned recovery volume described below
and requires both `cp -a` and `diff -qr` to succeed. Only then may it remove the original and
populate from the current source. The exception is a refused copy, which admission removes
without an archive. Before preserving anything,
admission requires that no already-admitted Grok invocation can still write this task copy,
including one whose Docker container is not created yet. Invocation ids are passed by the
ordinary, native and sequential exec paths. Pending preparation cohorts are excluded because
the shared task/CLI tail prevents their writes; each cohort becomes admitted before that tail
is released. A strict container listing also refuses a still-mounted ended/superseded run.
Stopped helpers are removed first through the existing stopped-only cleanup, so a helper left
Created by a worker death cannot pin recovery forever. Unknown lookups retain the original and
retry; a busy writer creates no archive. A failed preservation keeps the original. Subscription
mode requires a nonempty source credential. A nonempty `auth.json` the parser cannot read
(unknown shape, unparseable JSON, no refreshable OIDC entry) is admitted, at admission and
before a superseded copy is retired, whenever no refresh fence is set: nothing exists to
compare it with, so refusing would only block the login. The run proceeds and the worker logs
a warning whose structured `reason` is `grok_refresh_untracked` (key on the code, never the
message), at most once per task copy and process; a created or recreated copy forgets that, so
it can log again after a recopy. Haive's own refresh does not track that credential, and
sync-back is unchanged. When a fence is set the copy cannot be shown unspent, so it stays
unknown and retryable (`cli_auth_probe_unknown`, same cap), never a login refusal. The fence
file keeps the old token's fingerprint after a refresh that rotates the refresh token (only a
same-token success or an unfenced 4xx writes `none`), so "no fence" holds for volumes Haive
never rotated; an unreadable file on a rotated volume still refuses. When a moved source is
unreadable and the task copy is readable, the copy is first kept as the scope's recovery copy
(same writer drain and one-archive rule as any retirement, reason `unreadable_source_replaced`)
before the recopy replaces it; an unreadable copy is never archived, so the archive keeps the
last readable credential. API-key mode prepares its separate empty auth volume and uses the injected key. No original source
label is relabeled.

Retired volumes carry `haive.auth-retired` with the original task volume, source label and reason.
There is at most one per current login scope/path index, named `<resolved-user-auth-volume>_retired_copy`.
After writers drain, a new retirement removes the previous archive (including UUID-named copies
in that scope) before copying and verifying the new one. A removal refusal retains the original
and retries admission. A failed archive attempts to remove its partial copy; a worker death or
failed cleanup leaves that same fixed name for the next attempt, never another UUID volume.
Sign-out lists and removes that login scope's retired copies even when its primary volume is
already absent, under its existing auth lock and newer-login guard. Task settlement leaves the
single recovery copy; the existing owner reaper removes it when its user or isolated provider
is deleted. No age reaper or new cleanup queue is added.

A newer in-copy login whose source is unchanged continues to be used. A labeled half-built copy
with no ready marker and credential equal to its source/baseline (or absent) is safe to recreate;
it never reached a CLI. A missing baseline on a ready copy still requires recovery. A stale copy
that Docker holds never falls back to continued use: admission releases the auth lock and returns
`CliAuthRetryableError` with stable code `cli_auth_busy` immediately, without polling under the
lock. A scope lock still busy after 30 seconds returns the same code. Probe timeouts and exits
outside 0/1/2/3, and other unverifiable helper failures, use `cli_auth_probe_unknown`. These are
transient in DAG classification and free in the step, mining and DAG crash-loop budgets.
Before any of those dispatch paths re-enters, the shared step runner enforces the existing
30-second delay from the last admission failure. Busy stays uncapped. Unknown failures have a
separate fixed cap, `MAX_AUTH_PROBE_UNKNOWNS = 20` (injectable through advance parameters),
counted in waves: distinct 30-second buckets of `created_at` among the step's ended invocation
rows with the unknown code, including superseded rows, from the task's newest user press:
`step.retry` (Retry), `task.retried` (the task-level Retry at its stopped step), `step.resume`
(loop and fan-out arms) or `step.retry_ai`, each naming a step, or a
`step.cli_provider_preference_changed` (a CLI switch) naming this step; with none, from its first
row. Retry, the task-level Retry and a Resume of a degraded fan-out step re-run every row below
the step they name in place, and those rows carry no event of their own, so the four presses bound
every row of the task, not only the row they name. A CLI switch's event bounds only the row it
names; the rows it also resets, which the task leaves active elsewhere, keep counting. An event
with no step id (a CLI pick for an upcoming step, the START retry of a task that never reached a
step) re-runs no row and opens no allowance. A row at the cap that a press leaves alone stays
failed, and only a user's press writes these events, so an over-reopen is bounded by presses.
`started_at` is no bound: a runtime-slot or
integration park, a pause re-offer and an orphan requeue clear it and the next claim stamps it, so
a bound on it would let a park reopen the allowance with no one pressing anything. Recovery
writes none of those events (`task.auto_resumed`, `task.revived`) and keeps counting, as does a
worker-side in-place reset (insight continuation, a learning self-revise, a recheck into rows that
exist). One wide fan-out that fails admission together counts once, since the delay above keeps two
waves at least a bucket apart. Successful siblings and busy waits cannot erase that attempt's count.
At the cap the step fails for user action with `cli_auth_probe_exhausted`; its text names Retry
and, where the step offers it, Resume, and nothing decides on that text. No further automatic
dispatch or code fix loop occurs. Each of those presses writes its event, naming the step row it
re-runs, in the transaction that reopens the step (a switch that re-runs nothing writes it alone),
so each starts a fresh allowance of invocation-row failures and its first dispatch is not paced by
earlier rows. No new table, queue or fence is used.
The direct plugin-install apply has no invocation ledger row: its existing deferred catch
keeps just its unknown count and retry timestamp in temporary step output, replaced on success
and cleared only where the step's output is (Retry), not by Resume, Retry with AI or a CLI switch. It uses the same cap and delay, parking `waiting_cli` with the idle marker
between attempts. A missing login keeps its existing inline login hint on both paths.
Image ensure stays outside the lock. The lock covers only scope/source verification and copy IO,
never a task-row transaction, an image build or a wait for a sibling's mounted copy.

Controlled Docker measurements on 2026-11-27 used only new throwaway auth volumes, random
fixture credentials and `node:26-bookworm-slim` for the exact helper scripts. With the scope
lock and vendor modeled, measured holds were 1,425.72 ms for first admission, 1,637.10 ms
for refresh, 1,831.60 ms for admission recopy and 1,375.43 ms for reuse. The login fixture's
credential-write container held its lock for 407.35 ms; a separate fake-clock control held a
modeled interactive login for 120,000 ms of user time. That is not an actual provider login:
the real dialog retains its whole-session lock, subject to the session limits documented below. A real-Postgres/fake-Docker
contention control separately measured refresh at 84.30 ms and the waiting scope's admission
at 25.39 ms (independent scope: 19.54 ms). These are controlled measurements, not production
latency guarantees. The busy-timeout control proves free retries when a login outlasts
admission's 30-second wait. All throwaway Docker volumes were removed after measurement.

Before making a Grok grant, refresh atomically writes `.haive-grok-refresh` in the source
volume with only the SHA-256 of the refresh token it is about to use. Failure to write it
makes no vendor request. This uncertainty marker survives worker death, a lost response and
a failed credential write. Admission refuses when the source still holds that token; a new
login or a successfully persisted rotated token has a different fingerprint. When the vendor
keeps the same refresh token, refresh clears the marker only after persisting success.
Sync-back never promotes the marked token from a copy. The marker contains no credential
bytes and is never logged. A received HTTP 4xx other than a rejected grant clears the fence
only if it was not already set at this attempt's entry; a previous ambiguous grant stays fenced.
Refresh checks that clearing its own fence succeeds. Network loss, timeouts, malformed success and 5xx remain
possibly consumed and retain the fence. A failed same-token success clear is logged and its
fenced token is retried on the next usage tick even when the new access token is not due for
refresh. Only a possibly consumed grant therefore asks for re-login on immediate admission;
a later successful background refresh can also resolve that hold.

Rollback of fix 9 restores uncapped retries and UUID archive retention. Removed older/partial
archives cannot be restored by reverting code. No schema rollback is needed; keep fix 7's
serialization/fence and fix 8's login halt. Pre-fix-9 UUID archives outside a scope that is
retired again or signed out retain their existing owner-reaper lifecycle.

Rollback of fix 10 is code only, with no schema, data or label change: it restores counting
from `started_at` alone (a Resume after the cap fails again after one paid run) and the
refusal of an unreadable Grok `auth.json` even when no fence is set. The
`grok_refresh_untracked` warning is a log field and nothing persisted depends on it. A recovery
copy kept for an unreadable moved source (reason `unreadable_source_replaced`) stays until
recovery, sign-out or removal, like any retired copy; reverting code does not remove it.

Rollback of the admission window and exhaustion text is code only, with no schema, data or event
change: it restores counting from the later of `started_at` and the newest `step.resume` or
`step.retry_ai` event (a park or requeue reopens the allowance again; Retry still does, by
clearing `started_at`) and the Retry-only text. The events it reads are written either way.
Reverting only the task-wide bound restores a per-row bound: the rows a press re-runs by cascade
keep their old waves, and a row already at the cap fails again after its first paid run.

Rollback: revert fix 8 to restore fix 7's refusal behavior; its reader ignores the extra login-id
label field. Retired user-owned volumes remain retained until explicit recovery/removal or user
deletion, including under the older name parser. Reverting fix 7 restores the earlier
admission/refresh race; do not downgrade
while a retained copy or an uncertainty marker still needs recovery. Resolve or explicitly retire
those copies first. Older workers ignore the marker and cannot refuse a consumed token. Reverting
the earlier live-copy hold change restores CLI-wide blockage from retained copies. Neither change
needs a schema migration; credential bytes and removed copies are not restored by code rollback.

Sync's task/user volume probes, credential reads and mtime reads use strict volume existence
checks. Docker inspect's generic failure exit cannot prove absence: strict checks instead use
a successful filtered volume listing and compare the exact name. A failed listing, spawn or
timeout throws, so sync retains the task copy even when Docker recovers before teardown.
Other volume-existence callers keep their best-effort inspect/false contract.
Credential reads and mtime reads distinguish a missing file from a failed or timed-out helper:
transient failures (including Docker exit 125, spawn errors and timeout) retain the copy for a
later cleanup attempt/boot. Task preparation, sync, usage polling and Grok refresh limit credential
reads to 256 KiB. If the Grok fence is oversized or non-regular, the worker skips refresh for that volume until the file is repaired.
Task preparation refuses oversized source credentials, and Grok checks the copy before retirement.
Sync checks both files and rechecks the replacement before rename. Grok admission rebuilds copies with oversized or non-regular `auth.json` without archiving them.
Sync allows cleanup for an oversized task credential and retains the copy for an oversized permanent credential. Warnings identify the
volume without its contents. Before reading, the helper checks file type: a directory, FIFO or
symlink (including a dangling link) returns the dedicated non-regular exit code, never credential
bytes. Sync reports `non_regular_credential_file` once per copy in this worker process, naming
the offending volume and path with `retained: false`; this is a structural refusal, so terminal
cleanup disposes of the leftover rather than retrying it on every boot forever. The user volume
is never modified on that refusal. A genuinely missing or unparseable task credential is an
ordinary no-copy result. Other poller readers retain their best-effort null-on-helper-failure
contract, including a non-regular file. No schema or data migration is needed.

`clearTaskAuthPreparationState` forgets applied identities for the selected provider or the
whole task. It never drops a live preparation lock; `withScopeLock` removes its own tail when
it settles. All preparation writers, including CLI MCP merges, use the same generic
`applyAuthPreparationOnce` helper for coalescing, serialization and applied-state tracking.
CLI MCP failures travel only in the coalesced result to each caller's
`CliMcpMergeDiagnostics`; the resolver reads that call's failed names. A later surface or
cache clear cannot replace them. There is no legacy last-merge failure map or reader.

Each sync-back helper writes a UUID-suffixed sibling temporary credential and installs an
exit trap to remove only that file, on success or shell failure. The atomic rename, sandbox
ownership, 0600 mode and in-helper mtime check remain unchanged. A SIGKILL can bypass the
trap. When a credential is about to be copied, the existing copy helper also removes regular
files matching that credential's `<basename>.haive-tmp-*` prefix in its parent directory only
when older than ten minutes. This adds no helper per harvest tick. Recent temps, other prefixes
and links are left alone; leftovers are never read as credentials. A failed sweep logs a warning
and continues the credential carry. If no copy is needed, temps wait for a later copy.
Rollback to the pre-label worker means reverting the T543 code series; that worker ignores
labels. Reverting only the versioned-label change to the earlier exact-string reader makes
it refuse version-1 copies: retain a compatible reader until those copies have settled or
been recreated before that partial rollback. No schema/data rollback is needed. Credentials
already synced remain in user volumes, and removed task copies cannot be restored by
reverting code. Before downgrading past the retention changes, recover or explicitly retire
retained unlabeled and unknown-version copies as described above; an older reaper can discard
them unsynced. The same applies to copies retained after their provider was deleted: recover or
explicitly retire them before downgrading past that guard. Structural leftovers already disposed
of cannot be recovered by a code rollback.

**Committed mining views are immutable mounts.** `repo/committed-snapshot.ts` owns the bounded
resolver. `resolveInvocationRepoMount` chooses a snapshot before repository-less scratch,
read-only host-folder and integration-worktree branches and reports `workspaceKind: 'snapshot'`.
Only its target tree is mounted at `/haive/workdir`; an optional base tree is mounted separately
at `/haive/diff-base`. Both are read-only and hold regular files only: a symlink or submodule of the
commit is omitted and listed ([Fan-out dispatch](fan-out-dispatch.md)). Neither the scratch parent,
inventory body nor object repository is mounted. Every object is independently hashed; Git receives a held `.git` descriptor
through `runTool` as the unprivileged extraction uid, without ambient credentials or lazy fetch.

Materializers retain `withTaskScratchWorkspace` through their entire use. Dispatch retains
workerRoot and the verified tracked inventory in memory, taking the lock only while reading
persona bodies; MCP/global-KB/app-reach queries and codex probes run outside that section.
Exec acquisition happens after the durable invocation exists; that live row protects the mount
from scratch reaping after acquisition returns. A snapshot has no `.git` and bypasses writable-tree
repair, git-data preparation, `.haive-data`/worktrees overlays, uploads nesting and agent-directory
stub creation. Agent isolation is disabled for these views. Template personas read the same target
and its verified tracked inventory. House-rule file scopes conservatively cover the target/base
inventory union, never a live index. Snapshot runs clamp to `rag_only` (preserving `none`),
excluding live DDEV, browser, repository-defined, custom and integration MCP servers. Their
MCP configuration includes neither git nor LSP tools on plain or sub-agent execution paths.
RAG search answers from the live index, not the pinned snapshot; ground its hits against the
mounted bytes before using them as snapshot evidence. App reach explicitly
says the runtime serves the task's live tree, so it cannot validate the snapshot's contents.

The real read-only mount control runs in CI `compose-boot` inside the built worker image,
with a shared host-visible temporary path and a bounded wait for `haive-cli-sandbox:latest`.
It adds no GATED row: `scripts/test/ci-gated-list.test.mjs` exempts it by name. Local controls and static workflow pins do not
prove the Actions environment: only a PR run proves this wiring works, and it must pass before merge.

**A run sees only its own files.** `runInSandbox` writes a run's wrapper script and extra files (MCP
configs, the `haive-custom` and `haive-integrations` token files) into the shared wrappers volume under
the run's own directory and mounts each one by subpath at its sandbox path, read-only. The volume's
root is never mounted: a whole-volume mount let any sandbox list the volume and read the token file of
another live run, of any task or user. A plan-chat run also sees its own versioned snapshot at
`/haive/plan-chat-snapshot.json`: one read-only file subpath from a random directory under
`plan-chat-snapshots/` in that same volume, outside the checkout and `.haive-data`. The worker
checks its user, repository, task and invocation against the owned run before mounting. Its
pretty-printed JSON carries all nodes with bodies and read versions, plus edges and owner/schema
fields; the prompt explains searching by node id. Snapshot removal is awaited last in `finally`;
a failure logs at error and preserves both the run result and every other cleanup. Boot reaping
tries entries independently after CLI-container reaping, treats a missing directory as empty and
logs failures at error without stopping boot. See [Secret and git-data masking](sandbox-masking.md).

**The shared npm cache is read-only in a sandbox; each run seeds a private copy.** The `npm_cache`
volume keeps what `npx` fetched, so an MCP server such as chrome-devtools-mcp does not repeat a cold
fetch (MEASURED 111-146 s) in every `--rm` run. It used to be mounted read-write into every sandbox,
so one task's agent could plant cache content that another task's `npx` then used. `npmCacheMount()`
(`sandbox/npm-cache.ts`) now mounts it read-only at `NPM_CACHE_BASE_DIR`, and `NPM_CACHE_SEED_PRELUDE`
copies it into `NPM_CACHE_DIR` under `/tmp` before the command execs, with `npm_config_cache` pointing
there. The private copy lives in the container's writable layer and dies with the `--rm` container, so
it has no volume and no reap path. It is per invocation, not per task: what an agent itself fetches no
longer outlives its run (a per-task copy would need a second volume with its own create and teardown),
and the platform MCP servers are warmed into the base on every invocation instead. The seed costs
about 0.36 s at 47 MB and grows with the base. The prelude has no `set -e`: a failed seed writes a
warning to stderr and the command runs on a private cache that may be empty or partial, never on the
shared one. Both spawn sites carry it (`createSandboxSpawner` in `queues/cli-exec/exec-core.ts`,
`runStepCommandInSandbox` in `sandbox/step-command.ts`); a new site mounts `npmCacheMount()` only with
the prelude, and never read-write. Only the worker's warm, purge and align containers write the
volume, mounting it at `NPM_CACHE_DIR` so a tree is read back from the path it was installed at. npm's
hash check compares a blob with the index entry beside it, so it does not stop a writer of both: the
base is read-only rather than verified. The first align after the upgrade empties a volume written
while it was still read-write (`.haive-cache-ro-migrated`, written after the wipe so an interrupted
wipe runs again at the next boot), and the warm path refills it.

**The base image builds itself, and that is why there is no manual first-boot step.**
`haive-cli-sandbox:latest` is built from `packages/worker/sandbox-image/` and pushed to no
registry, so `docker image prune` — and a fresh checkout — leave docker resolving a
Docker Hub repository that does not exist, which is what "pull access denied" means here
and not an auth problem. `ensureSandboxCoreImage` (`sandbox/sandbox-core-image.ts`) is the
one builder: fire-and-forget at boot beside `ensureDdevCa` so a pruned host heals BEFORE
the first task, and again at every site that needs the image — the two build entry points
(`handleBuildSandboxImageJob`, and `resolveBaseImageId`, which a composition ensures only when
its Dockerfile names the core image) plus the three that `docker run` the base DIRECTLY
(`runInSandbox`'s no-derived-image fallback, `ensureTaskAuthVolumes`, `ensureIdeVolumes`).
Deliberately NOT the three sites that swallow their own failure
(`usage-window/token-source.ts`, `npm-cache.ts`, the login chown helper) — a throwing call
inside a deliberately-silent path changes its contract, and they inherit the healed image
anyway. The in-flight promise is load-bearing rather than a boolean flag: cli-exec runs at
concurrency 5-7 and a flag set only on success lets every one of them start the same
multi-minute build.

**It also rebuilds itself when its definition changes.** The ensure used to build only a
MISSING image, so an install that had the base kept it through every release that changed it,
and an rtk bump reached fresh installs only. `sandboxCoreIdentity` hashes core build-context files (excluding the optional
Serena assets described below) and the rtk build args an operator pinned (`RTK_RELEASE_VERSION`,
`RTK_X86_64_MUSL_SHA256`, which compose hands the worker as well as the `cli-sandbox` build, or
the worker would rebuild a pinned image under the defaults); the build stamps it on the image
(`haive.core-identity`), and the ensure rebuilds an image carrying any other value, none
included: a hand-run `pnpm docker sandbox-build` and an image from before the label carry none,
so the worker rebuilds them once. Every per-CLI Dockerfile carries the same identity
(`LABEL haive.base-identity`, `image-cache.ts`), because its tag is a hash of its own text and
names the base as `:latest`: without it a per-CLI image built on the old base kept its tag and
went on being served. Its next use builds it on the new base. A failed rebuild throws, as a
failed build of a missing image does, so no per-CLI image is built on a base that is out of date
and then tagged as current. The base a rebuild replaces stays while a container or a per-CLI image
built on it still uses it; the boot sweep `reapSupersededSandboxCores`
(`sandbox-image-reaper.ts`) removes it, without `--force`, once neither does, and only when it also
carries this install's `haive.install` label: on a daemon shared by two installs, a dangling image
has lost the repository name that would say whose it is. One built before either label carries
none, so the sweep cannot prove its owner, and it stays (about one base image per install).

**The git MCP server is baked into every sandbox image, never fetched.** It ran as `uvx mcp-server-git`,
and the core image has no Python, so each run downloaded a CPython (about 34 MiB, GitHub) and 32 wheels
(PyPI): MEASURED 10 to 131 s cold, longer than the CLI waits for an MCP server, and
`queues/cli-exec/invocation-kernel.ts` discards a run whose declared server failed to start
(`MCP server failed to start: git`). `sandbox-image/install-git-mcp.sh`
now installs, at image build time and as root, the release pinned in `sandbox-image/git-mcp-requirements.txt`
into `/opt/haive-git-mcp-<version>/`: a uv-managed CPython 3.13 in `python/` and a venv in `venv/`, apart from
any python the image or a repository uses and on nobody's PATH. The server is declared as
`/opt/haive-git-mcp-<version>/venv/bin/python -I -m mcp_server_git --repository <path>` (`GIT_MCP_PYTHON`,
`mcp-config.ts`) and starts in about 0.6 s under `--network none`, MEASURED in the real core image (before: 107 s
with network, a timeout without). `-I` keeps `PYTHON*` variables, the user site and the working directory off
the import path: with the repository as working directory, a repository's own `click.py` or `mcp/` at its root
broke both the console script and plain `python -m` (MEASURED).

The pin is the lock. `git-mcp-requirements.txt` is `uv pip compile --universal --generate-hashes` output: every
dependency exact and every wheel hash listed, so x86_64 and aarch64, glibc and musl all install from it, with
`--require-hashes --only-binary :all:`. The script pins its own toolchain (`uv_version`, `python_version`) and
downloads that uv instead of trusting the image's: Alpine's packaged uv (0.7.22) cannot find the pinned CPython. It
takes uv's release tarball for the build's architecture and libc and checks it against a sha256 pinned in the script,
never astral's installer script, which nothing would check; uv then checks the CPython it downloads against the hashes
built into it, so every download in the chain is verified.
3.13, not 3.12: `mcp-server-git` requires `>=3.10` and every locked wheel installs on 3.13 (checked for both
architectures and both libcs with `uv pip install --dry-run --python-platform`). The version in the path is the
lock's pin: the script refuses a lock without `mcp-server-git==`, and `git-mcp-baked.test.ts` fails when the
lock, `GIT_MCP_SERVER_VERSION` (`git-mcp-pin.ts`), the core Dockerfile stanza or the composer layer disagree.

An image advertises its tree with `LABEL haive.git-mcp="<version>"` (the core Dockerfile and the composer layer both
set it), and `resolveMcpExtraFiles` declares the server only for an image whose label equals the pinned version
(`imageCarriesGitMcp`). Any other image runs without the git server and logs a warning, because a declared server that
cannot start makes the invocation kernel discard the run. Two images are such: a verified composed
image, which keeps its tag by design (see "A verified launch stays pinned") and so predates the layer,
and an operator-pinned `SANDBOX_IMAGE`
without the tree. For the first the layer is an ordinary recipe change: besides the git server, the environment's LSP
readiness lapses (`readyComposedLspImage` recomposes the body, and the new body hashes to a tag that was never built)
until the environment is verified again. A null image, an image that does not exist yet and a failed inspect count as
carrying the tree, since nothing can be told and the server is then declared as designed; an image that exists but
reports no such label does not, and neither does one whose config cannot be parsed. A new terminal shell container
(`ensureShellContainer`) applies the same check to the MCP config it writes. A container that is reused keeps the
config it was created with.

Bump it on purpose; Dependabot does not read these files. Pick a release at least 7 days old (the repository sets
no minimum release age, so this is the floor used), then run from the repository root
`echo 'mcp-server-git==<V>' | uv pip compile - --universal --generate-hashes --python-version 3.13 --exclude-newer <UTC time 7 days ago> -o packages/worker/sandbox-image/git-mcp-requirements.txt`
(the cut-off puts the same floor under every dependency), set `GIT_MCP_SERVER_VERSION` and the core Dockerfile's
`LABEL haive.git-mcp` to `<V>`, and run
`git-mcp-baked.test.ts` and the composed-image tests. Moving `uv_version` (with its four tarball hashes, from the `.sha256` files beside each release asset) or
`python_version` in the script is a bump of the same kind. The tree's `install.sha256` is the hash of the lock and the script together: a base that
already holds that exact pair skips the install (a composed layer on the core image costs nothing), and a change to
either file reinstalls over an older tree.

Every core file of `sandbox-image/` (excluding `serena-*` and `install-serena-mcp.sh`) is hashed
into `sandboxCoreIdentity`, so a core change rebuilds `haive-cli-sandbox:latest`
at its next use and moves every per-CLI tag, which carries that identity. A composed body carries the two files'
digest as `# haive-git-mcp-context: sha256:...`, so a composed tag moves with them too, and both composed build
sites copy the files beside the Dockerfile through `writeGitMcpContext` (`composed-image-cache.ts`, and
`scripts/check-cli-arch.ts` for the arm64 CI check): a new COPY source in the layer must be added there. The layer
adds about 160 MB per image (CPython 106 MB, venv 47 MB, MEASURED), and the first build after a change needs the
network for CPython and the wheels. The install needs `curl` (the runtime-tools layer installs it) and fails the build
with a named message on a base that has none, since the label must not claim a tree that is absent. Its import check
sets `GIT_PYTHON_REFRESH=quiet`: GitPython refuses to import without a git executable, which the server itself still
needs at run time, as it did under uvx.

**Restricted egress no longer drops git.** The server makes no network call of its own (its tools are local `git`
operations; `git_remote` only lists remotes) and starting it fetches nothing, so the gate that removed it under a
per-task egress of `none` or an allowlist (`networkPolicyReachesPackageRegistries`, with `resolveMcpExtraFiles`'s
`networkPolicy` parameter) is gone. Those runs now get the same git tools as any repository-root run; the worktree
and rag-only gates of `emittedDefaultServerNames` remain the policy. No egress is widened.

**rtk seeds a task's auth volume only with hooks the task's own image can run.**
`seedRtkInTaskVolume` runs `rtk init -g` from the base image, but a task can run another rtk: an
env-template image installs the repository's pin. A 1.0 seed writes codex a PreToolUse hook on
`rtk hook codex`, which 0.x rejects with exit 2 and a usage error on stderr, and codex takes that
as the hook blocking the tool call, so every shell command of a codex task pinned to 0.x would be
refused. `resolveAuthMounts` therefore takes the image the CLI runs in, and the seed first asks
that image (`imageRunsRtkHook`: `rtk hook <agent> --help`, by exit code, once per image id, so a
tag and the id it names are one probe). A probe with no exit status (a timeout, a spawn failure)
is logged, prepares the volume as for an image without the hook, and records nothing, so the next
dispatch asks again. A CLI
whose image runs its hook is seeded. If `rtk init` reports `settings.json: NOT patched` for Gemini,
the worker warns and retries on the next dispatch even if init exited zero.
A CLI whose image cannot run the hook has rtk taken back out
(`rtk init -g … --uninstall`, which removes only what its init wrote), since a seed for an
earlier image of the same task may have written the hook. The seed is recorded per image, the
slot's last-applied identity, because the image can change mid-task: a repository's rtk pin can
move, and the next invocation then composes another image. A failed removal is not recorded, so
the next invocation tries again.

Two consequences worth keeping. The ensure is a no-op whenever `SANDBOX_IMAGE` names
something other than the core tag, because building ours over an operator's pinned image
would silently replace it — the "missing image" failure is then correctly theirs to fix.
And `packages/worker/Dockerfile`'s production stage must keep copying `sandbox-image/` and
`docker/`: it otherwise ships only `dist`, which leaves both this self-heal and
`ensureDdevRunnerImage` with no build context on a deployed host.

**Builds of one image tag run once at a time.** Providers that resolve to one tag (the claude
family at one CLI version) each queued a `docker build` of it, and the builds ran side by side in
the light lane; each then removed the image the tag had named, which could be the one the other
had just built. `handleBuildSandboxImageJob` keeps the builds in flight by tag (`inFlightBuilds`):
a second provider joins the running build and does only its own bookkeeping, and the builder alone
removes the previous image. In-process is enough, since the queued jobs and the inline dispatch
build both run in the one worker compose pins, and a joiner holds its slot exactly as long as its
own build would have. Marking a shared tag ready skips every sibling still `building`
(`markProvidersReady`): that row has a build of its own queued or running, forced or not, and
reports its own result. A sibling's cache hit during a forced rebuild used to mark the rebuilding
provider ready and re-enable its Rebuild button while the build still ran. Joining the build in
flight could not close that, since the api sets `building` the moment Rebuild is clicked, before
any job exists to join.

**A provider's row names its image only once that image exists.** A build used to write its new tag
before building, so one that failed left the row naming an image that was never made, nothing named
the old one any more, and a later success removed the failed tag as "previous" while the old image
stayed for good. A build now writes only its status when it starts. On success one locked write
(`markProvidersReady`, its rows locked in id order) moves the provider, and on a shared tag every
sibling not still building, to the tag, each only while its config asks for that tag. It keys on
config, never on the tag a row names: a failed build leaves its row on the image it had, so a
sibling on this tag whose config has moved on keeps showing its own failure rather than being
marked ready on an image it no longer wants. It hands back the tags those rows named before, and
each goes through the removal check below. The claim is made in the
tag's turn (`withImageTagLock`) and only while the image stands, and every removal first waits out a
build of its tag running here: with the row no longer naming a tag while it is built, a provider
moving off that tag otherwise found it unnamed and removed it just before the build claimed it. A
build of a config the provider has since left moves nothing and records no failure on the row,
since the build of its new config owns it; its image goes unless a row names it, and its caller, an
inline dispatch included, hears the build as failed for that reason rather than running an image the
provider no longer asks for. Every write a build makes to its own row lands only while the
provider's config still asks for its tag (`writeWhileWanted`), its first included, so a build
already left when it starts builds nothing: an older build's `building` landing after a newer build
marked the row ready used to leave it `building` for good. A provider that stops needing an image has the one it named removed the
same way.

Deleting a provider removes the image it named. The api never touches Docker, so its DELETE queues
`REMOVE_SANDBOX_IMAGE` with the row's tag, and the worker removes the image through the same check a
rebuild's old image goes through (`removeOrphanedPreviousImage`): kept while any other provider
names the tag, and only once a build of that tag running here has ended, whatever it ended in, since
it may have been this provider's own. A build whose provider is gone once it ends, whatever it ended
in, removes both the tag it built and the one its provider named before, under the same check: a
provider deleted before its build registered left the removal nothing to wait for, and only the
build knew the tag it was replacing. That check and the removal take their
turn per tag with a build's cache hit (`withImageTagLock`): a removal that read no provider naming
the tag otherwise deleted the image a cache hit had just marked a provider ready on, and a rebuild
removing its old tag raced a sibling switching to that tag the same way. A removal that could not
be queued leaves the image, as every delete did before, and never fails the delete that already
happened.

A build and a removal of one tag never interleave: the builder runs `docker build` and makes its claim
inside one `withImageTagLock` turn, so a removal cannot fall between a cached build finishing and its
claim. At boot `reapOrphanedSandboxImages` (`sandbox/sandbox-image-reaper.ts`) removes the per-provider
images (`<repo>:<name>-<16 hex>`, never `:latest` or a composed image) that no provider names, through
the same check and turn and without `--force`, so docker refuses one a container uses and the refusal is only logged.

`cli_providers.sandbox_image_build_status` is reconciled against the real images on every
boot (`clearPrunedSandboxImageState`, `data-migrations.ts`). Not cosmetic: a stale `ready`
misreports an image that is gone (the exec path and the login both inspect the image before
they read the row), and a stuck `building` — which nothing else anywhere resets — DISABLES the
Rebuild button that is the only way out of it. Resetting `building` is safe there and only there, because
`runDataMigrations` runs before any queue starts and compose pins the worker to one
instance.

**The CLI providers list shows the build and refuses the two actions that cannot wait.** A row
reads `sandbox_image_build_status` alone (`cliImageBuild`, `web/src/lib/cli-image-build.ts`; the
error column is display copy, so a `ready` row holding old error text shows nothing): `building`
shows a "Rebuilding sandbox image" badge, `failed` shows the stored error with a Rebuild image
button, and while any row is `building` the page re-reads `GET /cli-providers` every
`IMAGE_BUILD_POLL_MS` (paused in a hidden tab, stopped when none is; a reload an action starts
supersedes a read issued before it, so a late answer cannot undo it). Upgrade and Upgrade All
announce a rebuild only when the PATCH answer reports `building` (the api forces that status into
the answer when the change starts a build), and a read that finds none building clears the notice. Test and Log in are disabled
with `IMAGE_BUILDING_REASON` or `IMAGE_FAILED_REASON` as their title, the constants the edit form
uses too; the edit page's Log in follows the form's live build state, not its dirty state, because
a login reads no unsaved configuration. Only those two need a gate. The probe passes no wait
budget to `ensureProviderSandboxImage`, so a build running for a tag docker does not hold yet (a
new CLI version) is refused at once, while a forced rebuild of a tag docker already holds still
answers from the old image; the list gates on the status either way, as the edit form does.
Task steps, sub-agents and
terminals resolve their image through `resolveSandboxImageTag`, whose plain path waits up to
`IN_FLIGHT_BUILD_WAIT_MS` (5 minutes) for a build in flight and builds a missing image inline (a
task with a composed image takes the composition path first), so their CLI pickers stay open; Sign
out removes volumes and never needs the image.

**Log in builds a missing image the way Test does.** The image on the host, not the row's status,
lets a login start. `handleLoginCreateJob` calls `ensureProviderSandboxImage`, the call Test makes
with no wait budget, before it touches the auth volume. An image on the host is used whatever the
row says (an `idle` row stays `idle`). A missing one is built inline through the same single-flight
(`handleBuildSandboxImageJob`: `inFlightBuilds`, the tag turn, the row claim), so a Log in beside a
Test, an Upgrade or a login of a provider sharing the tag starts no second build; a row already
`building` whose image is still missing is refused at once; a failed build leaves the row `failed`
with its error. The tag is the one the configuration resolves to, not the row's: a `ready` row whose
configuration now names a tag the host does not hold (CLI version bumped, rebuild not yet done)
builds that tag inline instead of logging in on the old image. `createSandboxLoginContainer` runs in
the tag it is handed (`imageTag`) and reads no row state. A refusal that comes from the image state
carries `CliLoginCreateResult.code` (`CLI_LOGIN_REFUSAL_CODES`: `sandbox_image_building`,
`sandbox_image_failed`), chosen from `SandboxImageUnavailableError.reason`, never from the message;
the api forwards it on the websocket `error` frame, and the modal words it with
`IMAGE_BUILDING_REASON` or `IMAGE_FAILED_REASON` (`loginRefusalReason`). Every Log in entry (the
list, the edit page, the usage chips, a task's login hint) ends in that modal, so the entries that
hold no provider row show the list's wording instead of the worker's text; a refusal without a code
still shows its message. While a login dialog is open the list re-reads on the build interval for as
long as it stays open, and once more when it closes, so the build a login starts shows.

The api's login startup limit (`PRE_CONTAINER_TIMEOUT_MS`, 2 minutes) is held back while the row's
build runs (`startStartupGuard` in `cli-login-banner.ts`). The api reads the row's
`sandbox_image_build_status` every 5 seconds and again when the limit falls due; while it is
`building` the limit moves to the login's start plus 2 minutes plus `IMAGE_BUILD_LIMIT_MS` (20
minutes, a copy of the worker's build limit, since the api cannot import the worker), never further.
The dialog shows one line from the `status` frame ("The sandbox image is building...") and drops it
on `status-cleared`. When the row leaves `building` a fresh 2-minute window starts for the
container, and a failed build ends with the job's `sandbox_image_failed` refusal; a status read that
fails leaves the normal limit. Past the cap the attempt ends with "Login took too long to start",
the build goes on in the worker, and a retry is refused as `building` until it ends. The edit page
re-reads the row every 15 seconds while it is not building (every 2.5 while it is), so a build a
login or another starter began shows there and holds its Test card. The job checks the attempt's lease
(`loginLeaseHeld`, the key the login container reaper reads) before the image call and again after
it. A login whose api session has ended starts no build, a redelivery after a worker crash included,
and one that outlived its session finishes the build and stops before it touches the auth volume or
creates a container. A lease read that fails counts as held; the reaper still removes what such a
job creates.

**Repository editors open the checkout directly.** The Repositories Actions menu links to
`/repos/<id>/editor` for ready, writable repositories, alongside Terminal. The page uses the
same `EditorTab` and code-server launcher as a task, but `POST /repos/:id/ensure-ide` sends a
repository payload to the worker and `/ide/repos/:id/` proxies its HTTP and WebSocket traffic.
Both transports require repository ownership; the worker checks ownership, readiness and writable
storage again before mounting exactly `<userId>/<repositoryId>` from the repos volume at
`/workspace`. A repository editor never resolves a task's worktree and never creates a task.
Read-only host imports remain unavailable; writable local imports copied into the volume work.

The shared `EditorTab` has a Maximize/Minimize control for both task and repository editors.
It requests browser fullscreen, with a viewport overlay when fullscreen is unavailable, and
keeps the same iframe mounted while resizing so the live session and unsaved buffers survive.

`repoIdeSessionId` gives repository editors a separate `repo-<uuid>` session namespace. Their
containers and user-data volumes use the full repository id, separate from task editor state;
extensions and global settings are still shared per user. The existing IDE refcount and 30-minute
idle reaper keep a connected editor alive and preserve unsaved buffers across reopening. Repository
deletion waits out a boot in progress, stops its editor, and removes its user-data volume and Redis
session through the worker's repository resource cleanup job. Repository editors keep the same
read-only git-data boundary as task editors (`repoGitDataBoundary`), since code-server extensions
and workspace tasks execute repository code; the repository Terminal remains the surface for git
commits and pushes.

**Runner names.** DDEV, app and task editor names keep only the first 8 characters of the task id.
The worker checks the full `haive.task.id` label and acts by container ID. The api fails closed
when two task rows share that prefix. Both tasks lose VNC and editor access while both rows exist,
even across users and even if one task has ended.

Terminal shell names shorten the task or repository, provider and user ids. When looking up a shell
by name for reuse, removal or a Git token refresh, the worker checks all three full ids against the
container labels and acts by the container ID from that same inspection. A mismatch leaves the
shell untouched.

**Task editor volumes.** New user-data volumes use the full task id. Older names kept only 12 hex
digits, so two tasks could share settings and hot-exit backups containing unsaved file contents.
To preserve that work on upgrade, the editor reuses a legacy volume only when the full name is
absent and ownership is proven. Its `haive.task.id` label must match, or, if the label is absent,
this task must be the only row with that prefix across all users and states. Teardown checks the
legacy name even if the full name exists and removes it under the same ownership rule. If ownership
is uncertain, the worker keeps the volume and logs a warning. PR wait stops and removes the editor
containers but keeps both named volumes so reopening can restore unsaved edits.

Repository deletion tears down each captured task editor, including those kept after failure.
The task rows survive with a null repository id, so the same prefix check still applies. If the
task row itself is gone, an unlabelled legacy volume stays. An unreadable editor listing keeps
the session and repository cleanup row and refunds the sweep attempt for retry.

**Editor lifecycle.** Every editor carries `haive.ide.spec`, its image plus the code-server flags
from one list (`IDE_SERVER_ARGS`, `sandbox/ide-runner.ts`). An ensure that finds a running editor
launched with another spec, or with none, keeps it while the session registry shows it in use and
replaces it once it is not. In use is `ideSessionHeld` (`sandbox/ide-session.ts`), the idle reaper's
own check: a socket attached (refcount above 0) or `lastSeenAt` within `IDE_IDLE_GRACE_MS` (30 min).
A registry that cannot be read counts as in use, and a spec that cannot be read is not stale, so a
stale editor keeps its launch while attached and for one grace after, and a replacement takes nothing
the reaper would not. Before replacing it the ensure makes sure `CODE_SERVER_IMAGE` is on the host
(inspect, else a pull bounded to 120 s) and keeps the old editor with a warning when it cannot be
had; the removal itself waits until the volumes and mounts are ready, right before `docker run`. An
editor holding another workspace is still recreated at once, whatever its use or image. A workspace
label that cannot be read (the `docker inspect` failed, `runnerSubpathVerdict` `'absent'`) is not
another workspace: the editor is kept, as the app runner is (both reuse on anything but `'other'`, a
different or empty label), and the next ensure whose inspect succeeds decides. Whether an app runner, an editor or the DDEV registry mirror exists, and runs, is read by
`probeRunner` (`runner-probe.ts`): one `docker ps -a --no-trunc --filter name=^/<name>$ --format
{{.State}}`, where exit 0 with no output is absent, one known state is present, and anything else
(a non-zero exit, a timeout, an unknown state, more than one line) is unknown. No Docker error text
is read, so a reworded message cannot turn a failure into "absent" (MEASURED on Docker 29.9.2 and
29.9.3: an exact name prints its state, a missing or partial name prints nothing, all exit 0). An
unknown answer leaves the runner, browser surcharge and editor session in place, as does an
unreadable editor ownership label; a repository editor's user-data volume is kept as well. If listing task editors fails, teardown still tries to remove
owned task volumes unless PR wait is keeping them. Docker refuses removal while a container
holds a volume. Task completion and cancellation log the error without retrying. Repository
cleanup keeps its row and refunds the attempt for retry. `lastSeenAt`
is written by the api on attach and detach and by the worker on every ensure (task and repository)
and before every launch, so a task editor no socket ever reached is reaped as well. The reaper's sweep also lists this
install's running editors (`listIdeRunnerSessions`: `label=haive.ide`, the session id read off the
`haive.task.id` or `haive.repo.id` label, kept only where `ideRunnerName(session)` is the container's
own name, since the name keeps 8 characters of a task id and an editor from before the install label
has none) and
writes `lastSeenAt` = now (`HSETNX`) for each without one: an editor with no entry is held one grace
and then reaped by the same `ideSessionHeld` rule, never read as idle for lacking an entry. One
launched before the spec label is stale, so it keeps its launch for that grace too. On boot the api
zeroes every refcount, gives a session that was held `lastSeenAt` = now (its tab is about to
reconnect) and leaves an idle one's age; the terminal-shell registry is reset the same way. A
docker-level launch option added later must join the spec: `IDE_SERVER_ARGS` covers only what follows
the image. The debug setup after boot (PHP debugger install, forwards) is best-effort, its task
lookup included: a lookup that fails is logged and skips it, and the ensure still succeeds.

**The editor runs on its own origin with its own session.** code-server runs repository code, so
nothing it serves may act with the app's authority. The editor origin is `HAIVE_EDITOR_ORIGIN`, else the
api's public origin (`editorOrigin`, `api/src/lib/request-origin.ts`); both the api and the web read it,
so compose passes it to both (the web needs it for its `frame-src`). A configured origin on the app's
hostname is refused at boot unless it equals the default, because a browser sends a hostname's cookies to
every port. The web never relays `/ide`: `apiProxyTarget` refuses a first path segment that decodes to
`ide`, as Hono decodes it, so `/api/haive/%69de/...` is refused too. Opening an editor:

1. `EditorTab` polls `POST /tasks/:id/ensure-ide` (or `/repos/:id/ensure-ide`) until ready.
2. It asks for one grant per iframe load, `POST /tasks/:id/editor-handshake` (`lib/editor-grants.ts`):
   a 32-byte secret stored in Redis for 60 s (`editor-grant:<sha256>`), answered as
   `<editor origin>/ide/_handshake#<secret>`. A 409 is final; a 503 or a network failure offers Retry.
3. The iframe loads that URL. `GET /ide/_handshake` is a static page with one hashed inline script that
   reads the fragment, clears it, and POSTs it. `POST /ide/_handshake` takes the grant with `GETDEL`
   (single use), re-checks the user as `requireAuth` does and the target's ownership, and sets the editor
   session: a JWT signed with a key derived from the JWT secret (the HMAC-SHA256 of
   `haive-editor-session-v1` under that secret, so neither verifier accepts the other's token), bound to the target, its
   runtime session and the editor origin, valid 8 h, in cookie `haive_editor_<task|repo>_<id>` with
   `Path=/ide/<target>/`, HttpOnly, host-only; `Secure; SameSite=None; Partitioned` on https,
   `SameSite=Lax` on http. It then redirects to `/ide/<target>/`.
4. Every `/ide` route except the two `_handshake` routes sits behind one router-level gate that accepts only
   that cookie for exactly that target and runtime; the app session opens nothing there. A bare
   `/ide/<target>` is redirected (308) to the slash form before any credential is read, since the cookie's
   Path does not cover it. The WebSocket uses the same session (`authenticateEditorUpgrade`,
   `lib/editor-auth.ts`) and the revocation fence the other sockets use.

Over plain http the Lax cookie survives only when the editor and the app are one site (scheme plus
registrable domain, ports ignored): the default `localhost:3000` and `:3001` are, while `app.localhost` and
`api.localhost`, two single-label hosts, or an http editor under an https app are not. There the tab shows
an operator message instead of a broken frame; serve the editor over https or under the app's registrable
domain. The site check (`lib/editor-origin.ts`, `tldts`) loads only for an http grant whose hostname or
scheme differs from the page's.

The app side is closed in three layers. The api trusts the editor origin as an `Origin` only under `/ide`
(`trustedOrigins`). `editorIsolation` (`middleware/editor-isolation.ts`) refuses a request off `/ide` that
carries `Sec-Fetch-Site: same-origin`, which is how the editor's own fetches to the api look when the app is
not served from the api origin. And the editor holds only its own cookie. Residuals: a browser without Fetch
Metadata can still make same-origin reads of the api from the editor in the default single-host install,
and an install that serves the app from the api origin needs a dedicated editor hostname for isolation (the
api warns at boot). All editors share one editor origin, so script in one editor can request another
runtime's `/ide/<target>/` while the browser holds that runtime's cookie (8 h); a per-runtime hostname
would close it. An open editor WebSocket is not closed when its 8 h session expires, only on revocation, as
with the app's sockets.

**The editor proxy never forwards the Haive session.** code-server runs `--auth none` and executes
repository code, so `routes/ide.ts` removes `haive_access`, `haive_refresh` and every `haive_editor_*` cookie
(every occurrence, by trimmed name, `withoutSessionCookies` in `auth/cookies.ts`), `Authorization` and `Proxy-Authorization` from the
HTTP request and from the WebSocket replay before anything is forwarded; a Cookie header left with no pairs is
dropped. The filter cuts the header into `;` groups by the quote rules, drops a group that still holds a `;`
inside quotes, and forwards every other non-session pair byte for byte, so a quoted value cannot smuggle or hide
a session pair. The request also loses its hop-by-hop headers (`connection` and every name it nominates,
`keep-alive`, `te`, `trailer`, `transfer-encoding`, `upgrade` off the upgrade path, `proxy-*`), `expect`, and
the client's `forwarded` and `x-forwarded-*`; names are matched against the request's own header list, so a
malformed `Connection` token is ignored rather than thrown, and the WebSocket connect handler tears down only
its own session on any error. The replay head is written as latin1 so non-ASCII header bytes arrive unchanged.
code-server's port proxy is off twice: the api answers 403 to `/proxy/<port>` and `/absproxy/<port>` (first
segment, any case, of the raw remainder or its dot-segment-normalised form, since the socket bridge
forwards the raw path) on both transports before anything reaches the container, and editors launch with
`--disable-proxy`; one started before that flag is replaced once idle, by the editor lifecycle rule above.
`IDE_ENABLED=false` refuses the HTTP proxy as it does the ensure. The response direction drops the
same hop-by-hop headers and an upstream `Set-Cookie` for `haive_access`, `haive_refresh` or a
`haive_editor_*` cookie (`isSessionSetCookie`), on HTTP responses and on the WebSocket upgrade response head, so the container cannot
plant or clear the session; its other cookies, `forwarded` and `x-forwarded-*` still reach the browser. This
removes the credentials from the container's reach; the editor's own authority is the scoped session above.

## Egress gateway

A task sandbox with network policy `allowlist`, or `none` with CLI egress domains, reaches the internet only through a per-run squid
gateway (`sandbox/egress-gateway.ts`, config text from `sandbox/squid-config.ts`). `full` builds none. The sandbox gets
`HTTP(S)_PROXY` pointing at it; `mergeProxyEnv` lists in `NO_PROXY` the hosts it reaches directly (the api, the thinking and
openrouter proxies, in-stack Ollama, the task's runtime host), which squid never sees. The policy is the provider's, replaced by
the task's own `metadata.egress` when it has one (`resolveTaskEgressOverride`, `queues/cli-exec/resolvers.ts`); every
spawner applies that override, the native and sequential sub-agent spawners in `sub-agent.ts` included (T869).

Resources. Per run: an `--internal` network `<install>-egress-<uuid>` and a container `<install>-squid-<uuid>`, created from the
image pinned by digest in `DEFAULT_SQUID_IMAGE` (squid 6.13). To bump it, pull the new tag, read `docker image inspect <image>
--format '{{json .RepoDigests}}'` and paste the digest. `SANDBOX_SQUID_IMAGE` overrides it (read per call) and the image must
contain `bash`, which the readiness probe runs. A host that holds only another build of `ubuntu/squid:latest` pulls the pinned digest on
the first gateway (docker create pulls a missing image), so an offline host sets the override. The container also joins one shared upstream network, `<install>-egress-upstream`
(non-internal, created on first use, never removed per run and never reaped); `SANDBOX_SQUID_UPSTREAM_NETWORK` names another
network verbatim and it is not checked. A network of the default name is used only when it is not internal, carries
`haive.egress=upstream` and an install label this install owns; anything else throws rather than being modified. The upstream used
to be the default `bridge`, which also holds unrelated containers.

Labels. Per-run network `haive.egress=net`, container `haive.egress=gateway`, upstream `haive.egress=upstream`, each with
`haive.install=<id>`. No `haive.task.id` or `haive.invocation.id`: no task-scoped reaper selects a gateway. The optional `labels`
argument of `createEgressGateway` adds labels to the per-run network and container only (caller keys win), never to the upstream.

Readiness is the exit code of `docker exec <gateway> bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128'` after `inspect` says the container
runs; log text is never matched, only quoted in the error. MEASURED: refused before squid listens, accepted about a second later.

Cleanup runs `docker rm -f -v` on the container and `network rm` on the per-run network, and logs every non-zero exit. The image
declares VOLUMEs `/var/log/squid` and `/var/spool/squid`. MEASURED: `docker rm -f` leaves both anonymous volumes behind, `rm -f -v`
removes both; they carry no labels, so nothing could find them later. Every removal path uses `-v`.

Boot reaper. `reapOrphanedEgress` runs right after `reapAllCliSandboxes('worker boot')`, before any queue worker starts (single
worker assumption, like that reaper). It removes this install's `haive.egress=gateway` containers, then each this-install
`haive.egress=net` network that holds no container. Never the upstream, an unlabelled network, another install's or a benchmark's
(`ownsLabelValue`). Idle means `docker ps -a -q --filter network=<NAME>` prints nothing, by name (by id it matches nothing). Never
use `docker network inspect '{{len .Containers}}'`: MEASURED, it is 0 for a network holding only a created, never started container,
and `network rm` then succeeds. A listing or probe that fails is skipped, never read as empty. Resources leaked before this change
carry no label and are left alone.

Squid rules, in order: `deny !Safe_ports` (80, 443, 8080, 8443), `deny CONNECT !SSL_ports`, `allow allowed_ips`, `deny private_dst`,
`allow allowed_public_ips`, `allow allowed_domains`, `allow allowed_domain_regex`, `deny all`.

- `-n` is the first option on every `dstdomain` and `dstdom_regex` line. Without it squid reverse-resolves an IP-literal request and
  matches the PTR name, so `CONNECT <ip>:443` was allowed whenever the PTR fell under an allowed domain (MEASURED on Docker's
  embedded DNS, which answers `<container>.<network>`; the same holds for `dstdom_regex`). It must precede the patterns: a
  trailing `-n` parses and is ignored (MEASURED, the probe answered 503 instead of 403).
- `private_dst` is `PRIVATE_DESTINATIONS` in `squid-config.ts`: 0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12,
  192.168/16, ::/128, ::1/128, fc00::/7, fe80::/10. 100.64/10 is CGNAT and some clouds' metadata range. It is not
  `egress-guard.ts` BLOCKED_V4, which also holds the TEST-NET ranges the docker row uses as public targets. `dst` matches when ANY
  resolved address is in the list.
- An operator IP or CIDR (`policy.ips`) that overlaps a private range (checked with `net.BlockList`, never a regex) is in
  `allowed_ips`, before the deny, so it wins, a broad one included. Every other entry, and one that does not parse, is in
  `allowed_public_ips`, after it. A domain token that is a strict IPv4 literal (`net.isIPv4`) is split the same way; looser forms
  stay domains, because a malformed `dst` value is FATAL in squid. An IPv4-mapped IPv6 entry (`::ffff:10.0.0.1`) is
  matched against the IPv4 ranges, as its IPv4 form is.
- Consequence, deliberate: a hostname that resolves to a private address (split-horizon DNS, `host.docker.internal`, a sinkhole,
  a VPN overlay) is now 403 unless its address is listed in `ips` or typed as an IPv4-literal egress domain. In `none` mode the
  literal is the only handle. Built-in egress domains are all public hosts.
- A name answering a listed public IP plus a private address is 403: the public entry sits after the deny (T869). Not closed: a
  name answering a listed private IP or range plus another private address still passes, and DNS rebinding between the ACL check
  and the connect is not fixable with ACLs.

Rollback: revert the commits. `SANDBOX_SQUID_IMAGE` and `SANDBOX_SQUID_UPSTREAM_NETWORK` are the escape hatches (the old values
were `ubuntu/squid:latest` and `bridge`).

The benchmark egress scope reuses `renderSquidConfig` with the opt-in `accessLog` option (a file under `/var/log/squid`
owned by the squid account, read through `docker exec`; `/dev/stdout` is fatal for that user). `dns_v4_first` is
obsolete in squid 6.13 and is not rendered. The production gateway is unchanged.

## In-stack model access

An Ollama-backed CLI joins the internal `haive-models` network, where `ollama` and
`${HAIVE_INSTALL_ID:-haive}-ollama` resolve to `ollama-gate:11434`, not the daemon.
The daemon is only on `haive-network`; the api and worker retain direct access there
for embeddings, model listing and policy-controlled provisioning. The gate dials the
daemon by the daemon's alias `ollama-daemon`, never `ollama`: on `haive-models` that name
is the gate itself, so a dual-homed gate dialling `ollama` would depend on which of its
networks Docker's resolver answers from (on the version measured it was the daemon's). The gate joins both
networks and streams requests and responses without buffering, including SSE.

The gate permits `POST` inference at `/v1/messages`, `/v1/messages/count_tokens`,
`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/api/chat`, `/api/generate`,
`/api/embed` and `/api/embeddings`, plus read-only `POST /api/show`. `GET` and `HEAD`
are permitted only for `/`, `/api/version`, `/api/tags`, `/api/ps`, `/api/hello`,
`/v1/models` and `/v1/models/<name>` (one literal segment). The measured Claude Code
2.1.323 traffic was `POST /v1/messages?beta=true` and `HEAD /api/hello`.

Everything else receives 403 before the upstream is contacted: pull, push, create,
delete, copy, blobs and future endpoints stay unavailable to sandboxed code. Matching
uses the exact method and raw pathname, without decoding or normalization; queries
are forwarded unchanged. Traversal, encoded path, trailing-slash and case variants
are refused, and method-override headers are removed. This closes direct mutation of
shared models by sandboxed agents while keeping provider URLs unchanged.

On the dev stack, a published port bypasses all of this. A sandbox under the `full` policy
(every provider's default) is on Docker's default bridge and reaches any published port: through the
bridge gateway when it binds all interfaces, and on Docker Desktop through `host.docker.internal`
even when it binds 127.0.0.1 (MEASURED, Docker Desktop 29.9.2: a 127.0.0.1-bound port refused
`172.17.0.1` and answered `host.docker.internal`). `docker-compose.dev.yml` therefore publishes
no Redis, Ollama or Mailpit SMTP port, and only Postgres and the Mailpit UI on the loopback, for
host tools. Both require credentials the sandbox does not hold: `scripts/dev.sh` generates
per-install Postgres and Mailpit UI passwords in `.env`, replaces the former public database
password on existing volumes through the local socket, and reconciles credential consumers
before completing a start. Mailpit UI/API login is `haive` with `MAILPIT_UI_PASSWORD`; SMTP
remains internal and unauthenticated. A failed database password sync stops dependants and
is retried on the next start. See README's source-build setup for host database client
settings and the credential-only rollback (the reverted script has no automatic sync).

Only installs whose compose bundle carries the gate have it. A release manifest with `bundle`
now makes `haive upgrade` verify and replace the compose files as well as the images, preserving
the installed GPU or Vulkan overlay. Fresh installers verify the fetched files and write
`.haive-bundle.json`; older installs without a record are recognised through the target's known
hashes. A modified or unknown bundle refuses until the operator accepts
`--replace-modified-bundle`, which backs up the old files before replacement. A target without
`bundle` still upgrades images only, so it cannot add the gate. The host helper and updater need
Docker Compose 2.24 or later. Required keys generated in `.env` stay after rollback so it cannot
reopen missing auth. See [Cutting a release](release.md) for verification, backups and recovery.

KNOWN SECURITY GAP, accepted for local single-user use (owner decision 2026-11-13): per-task ports
the worker publishes are reachable from other tasks' sandboxes. They bind 127.0.0.1, which
`host.docker.internal` reaches on Docker Desktop (MEASURED: ephemeral `127.0.0.1::port` and fixed
`127.0.0.1:port:port` both answered another container). Each is opt-in per task:

- The DDEV database port is reserved on every runner while the global `config:sandbox:dbDirectAccess`
  switch is on (default), but its socat hop listens only when a task also sets `exposeDbPort`
  (`maybeExposeDdevDbPort`). The hop accepts DDEV's fixed `db`/`db` login (`ddevDbAccess`), so
  any `full`-policy sandbox, another task's included, can then read and write that task's
  database. Turning the global switch off prevents new exposure; runners already exposed must
  also be stopped or recreated to close their database hops.
- The DDEV router, app and Mailpit ports are published only in the per-task external access mode
  with `BROWSER_DIRECT_ACCESS`, and nothing authenticates in front of them. Switching access off
  replaces or removes a runner still publishing them once nothing uses it, except a DDEV one whose
  unrestored database may hold work (see [DDEV runtime](ddev-runtime.md)).

This MUST be closed before Haive is reachable over the web or shared by several users. Options
recorded then:

- a per-exposure random database role, which also requires refusing `db`/`db` through the hop
  without breaking DDEV's own app connection (unproven);
- an auth layer in front of the router and app ports;
- the root fix: stop sandboxes from reaching the host gateway at all, which on Docker Desktop needs
  egress filtering rather than a DNS override, since the gateway address stays reachable directly.

## Container attachment startup

The container WebSocket routes (`api/src/routes/terminal.ts` and `cli-login-banner.ts`) own
an acquired Docker attach stream through startup. They install its error listener before
asynchronous setup and close the stream through one cleanup path if that setup fails.
Terminal output listeners follow the count/session setup so buffered output still follows the
connected frame. The login banner finishes EOF token capture before deciding whether an active
probe defers cleanup.

The login banner sends the sign-in link only once `extractWrappedUrl` (`@haive/shared`) sees the
URL end: more text after it on its line, a blank line, or a line of prose, since a hard-wrapped
URL continues on whitespace-free lines. Output arrives in chunks that can stop anywhere inside the
URL, and a head sent as the link is never corrected. A URL still open gets `AUTH_URL_SETTLE_MS`
(1 s), counted once from its first sight, after which the end of the output is taken as its end;
the stream's end sends it first, ahead of the EOF token capture and the `exit` frame. Nothing is
sent once the sign-in has succeeded (`authSuccessSent`), because the modal resets its phase on an
`auth-url` frame. For codex, whose device code follows the URL after a blank line, the frame also waits
for the code to end (`extractDeviceCode`, the same terminator rule), within the same deadline; at
the deadline or the stream's end the end of the output is taken as the end of the code too. grok
and amp device carry the code in the URL and send at once. `stripAnsi` strips a charset designation
(`ESC ( B`, what ncurses' `sgr0` emits) whole, and `INCOMPLETE_ANSI_ESCAPE` holds a cut one back, so
neither a URL nor a captured token gains a stray `B`. `cleanupSession` clears every timer the session
armed, the two antigravity PTY resize timers and the 150 ms Enter after a token paste
(`oneShotTimers`) included, and a chunk that arrives after cleanup starts no antigravity URL step or
menu-advance timer.

The terminal route increments `containers.attached_ws_count` only after acquiring the stream,
and cleanup decrements only when that increment completed. Both updates are atomic
`greatest(attached_ws_count + delta, 0)` operations; a failed increment must not decrement
another attachment, and repeated cleanup must not release twice. This persisted count has no
operational reader and is not reconciled after an API process crash, so it does not prove that
a socket is still connected. Its longer-term purpose and the dormant worker count helpers are
tracked separately in T436.

## A step's project commands run in the sandbox

`08-phase-5-verify` and `08b-test-management` do not start a project's tests, lint or typecheck in the
worker process, which runs as root over the repository. `runStepCommandInSandbox`
(`sandbox/step-command.ts`) runs the argv in the task's sandbox image instead (the image and network
policy of `ctx.cliProviderId`: the task's own CLI, else the default provider, see
[Step summaries](step-summaries.md)), with the worktree
mounted at `SANDBOX_WORKDIR` (read-write; read-only only for a local-path repository with no worktree),
the git-data boundary and the secret masks. No auth volume and no provider env are passed: the
project's own code runs there and has no use for the CLI's credentials. `cwdRel` is relative to the
worktree root and must not leave it. The run holds an agent lease for its length (see
[Runtime and agent capacity](runtime-capacity.md)).

A command is reported as **not run**, never as a failing check, when there is no CLI provider to take
the image from (the task names none and the user has no enabled provider), the provider row is gone, no agent slot frees in time, or the binary is not on the image's
PATH. The last is read from a Haive-owned exit status (`BINARY_MISSING_EXIT`, 199) of a preamble that
checks `command -v`, so a project's own exit 127 stays the project's. A path the command writes
back to the worktree is read by the worker from the worktree afterwards: the phpcs report goes under
`.haive/verify` at the sandbox path, in a directory made writable for the sandbox user first. A DDEV
project's checks still run in the DDEV runner (`kind: 'ddev'`).

When the task's app runs in an app-runner container, the URL Haive records is
`http://localhost:<port>`, and inside a sandbox `localhost` is the sandbox. So both a step command
and an agent run start a node forwarder (`sandbox/loopback-forward.ts`) ahead of the command,
listening on `127.0.0.1` AND `::1` at that port and relaying to the runner by name. It must bind both,
because `localhost` resolves to `::1` first, and an IPv4-only forwarder failed `curl -6` (MEASURED).
It starts only when the app-runner reach probe succeeded (`loopbackForward` on the reach result).
DDEV projects already reach their `*.ddev.site` name through `--add-host`. Node rather than socat or
iptables: node is on every sandbox image, the others on none, and iptables would need a capability
the sandbox does not have. With no node the command still runs and one line says so. The trade-off:
a command that starts its own server on the app's port gets `EADDRINUSE`. Playwright's
`reuseExistingServer` reuses the forwarded app instead. No base-URL env var is set, since one could
override a value a project chose on purpose.

**Interpreter facts are advisory and belong to an immutable image.** For PHP projects, dispatch
peeks at each enabled provider's effective image (composed task image, provider image, then base
fallback) without ensuring or building anything. The peek and build share the composition calculation.
Peeks are memoized per task/provider configuration for ten seconds in a bounded cache, and one batch
inspects the core image once. The global KB and advisory lookup share a dispatch's task facets;
house-rule selection still reads fresh facets on every dispatch.

A shared promise cache keys `php` probes by inspected image ID, never by tag: `command -v` returning
Haive's reserved missing-tool status proves absence; shell/Docker failures and timeouts prove nothing.
A found PHP reports its version only when the output is a bounded version string. Unknown results
remain unknown in the cache for 60 seconds, with one pino warning per attempt containing only the
image ID, exit code and timeout flag. At most two probes run concurrently and the cache holds at most
128 entries. The dispatch batch waits at most 2.5 seconds. There is no global peek admission cap.

The probe runs as `node` with the image's PATH, no mounts or provider environment, no network, a
read-only filesystem, `--pull never`, `--cap-drop ALL` and `no-new-privileges`. With resource limits
enabled it has 64 MiB / 0.25 CPU / 16 PID caps; disabling the sandbox resource governor omits these
cgroup flags. Captured stdout and stderr share a 1 KiB limit; exceeding it removes the probe and
leaves the fact unknown. The host run timeout is 1.5 seconds and Docker cleanup awaits removal of
the named container. Inside the container, `timeout` or a shell watchdog kills a blocking probe after
one second even if the worker dies. The fallback kills the probe child and lets the waiting PID 1 shell exit. Boot and shutdown reaping include this install's labelled probes
in every Docker state, including Created and Exited.

Provider wrappers or PATH/shell-startup overrides omit the fact. A short per-provider prompt block
reaches ordinary prompts; an unknown fact adds no bytes. Queue stamps carry only the advisory block,
immutable image ID and its zero-based Unicode character offset in the stored prompt. An argv-size
fallback drops it before house and provider rules. If a leading block cannot be located, dispatch
rebuilds without the fact and never emits a blockless stamp. Execution inspects the chosen image
again and pins the launch to its immutable ID. A changed or unreadable image, or an environment
override introduced at execution, removes the owned advisory and its trailing blank line at the
stamped character offset. JSON user-message inputs are decoded before checking that position.
Full advisory quotes in agent rules, house rules and task text remain intact. The same rule applies
to Codex app-server turns and their exec fallback. Execution verifies the separator at that offset;
a mismatched positional payload is refused before any audit write or CLI send, without stripping
a different copy; the invocation fails once, and a Retry dispatches again with a freshly measured
stamp. Before execution, the stored invocation prompt loses the separator only
when the text at the stamped offset still equals it; a redelivery with the same stamp then changes
nothing. A failed audit update prevents sending the changed prompt. Older stamps without offsets
retain their first-match or counted-ordinal removal and audit behavior, and older full-prompt stamps remain readable.

Native and sequential sub-agent inputs have no production builder today. Their exec-time stamps
carry copy counts and, when needed, match ordinals to preserve quotes between independently adapted
prompts. Wiring these kinds requires deriving ordinals from the assembled text, since joins can
complete quoted separators, and a separate audit rule for their stored invocation prompts.
Project-local tools and the project's runtime may differ from the image; these facts do not install
PHP or replace deterministic checks. The probe uses non-login `sh`, so PATH changes in login startup
files remain outside the observation.

## Provider eligibility for interactive shells

A task or repository shell uses the provider named in its WebSocket URL; it need not be the
task's configured CLI. The task page initially selects that CLI only when enabled, otherwise
the server's enabled default, and offers enabled providers only. Opening a shell checks
provider ownership before eligibility. A disabled provider is refused with
`TERMINAL_CLOSE_CODES.PROVIDER_DISABLED` (4425), mapped by both terminal clients to
"The CLI provider is disabled. Enable it before opening a terminal." The worker also checks
the current provider before image resolution and before reusing or creating a container, so
a direct worker request cannot bypass the gate.

After a provider disable PATCH or DELETE commits, the api publishes an owner/provider-scoped
`close-provider` request on the existing `terminal:request` channel. The worker removes every
matching task and repository attachment from input routing and closes its PTY. It publishes a
`provider_disabled` exit reason through the existing output channel and retained exit key; the api
closes the WebSocket with 4425 and the same disabled-provider sentence, even when it subscribes
after the close. Other users and providers remain attached. Re-enabling publishes no open request;
a later connection reads eligibility again. Login containers use a separate lifecycle.

A disable that lands while a shell is still opening (its container ensure can build an image)
finds no session to close. The worker therefore reads the provider again once the session is
registered, after the container's reaper registry entry is written, so a refused container is
still removed by the idle reaper after the grace. It refuses the open if the provider is
disabled, and fails it if any close already removed the session; it never subscribes a removed
session's channels. Only the provider-disabled refusal carries `closeCode` 4425, so the api
closes that socket as it closes a live revocation; every other failed open closes with 1011.

This detaches the clients, preserving the normal two-minute tmux/container grace. A publication
failure is logged after commit and does not fail the PATCH or DELETE; existing sessions can then
remain open, while the connect gate still refuses new attachments to a disabled or deleted row.

## Terminal MCP servers

A new shell gets Haive's `filesystem` server, and the `git` server where the repository root has a
`.git` directory, in the form its CLI reads without a flag (`writeMcpConfigInto`). A claude-binary
CLI (claude-code, zai, ollama, muse, openrouter) gets them merged into `~/.claude.json`, its
user-scope config. The Claude first-run and trust updates and the Claude and Gemini terminal
MCP merges take the settings lock per container and file, then publish by sibling temp and rename.
Only a missing file starts empty. A malformed file stays untouched and the shell opens with a
warning in the worker log. The agent sandbox's route does not work in a terminal: nothing passes
`--mcp-config` to a CLI a person types, and `/haive` is root-owned in the image, so the earlier write
to `/haive/mcp.json` failed without a word. The file is in the container's own home, outside every
login mount. Claude also backs it up under `~/.claude/backups`, so where a shell mounts a login
volume there, the backup carries the entries into it.

Codex task and repository shells merge the rendered TOML into `$CODEX_HOME/config.toml`
(default `~/.codex/config.toml`) as the shell user, by sibling temp and rename (T994.19).
Registration never launches Codex, since even a configuration command can renew OAuth.
It replaces incoming server names and clears `haive-*` and `ddev-control` even with no incoming
servers (T994.20). Other servers, plugins and settings stay. The home is the shell's empty tmpfs
(decision 174), so no stored config is touched.
Grok shells run `grok mcp remove` for the known `haive-*` names and `ddev-control` before
`grok mcp add`. Grok's refresh behaviour is unmeasured. Gemini merges the servers into
its settings file, antigravity gets its own `mcp_config.json`, and amp takes none. A write that fails
is logged and the shell still opens. The list carries no token: the servers that hold one (RAG, DDEV)
and the custom-tool and integration servers are wired into agent runs only.

## The task's current worktree

`tasks.worktree_branch` and `worktree_path` are written once, by 01-worktree-setup, and kept as an
audit record (the cancel and Finish reapers, the branch claims and the backfill script read them as
history). They are not where a task works now: a run_app Retry followed by a Skip of 01 leaves them
pointing at the abandoned worktree, and 12-worktree-cleanup or a cancel removes the directory without
touching them. Every reader that needs the current workspace asks one decision instead:
`decideTaskWorktree` (`@haive/shared`) reads the columns, falls back to 01's output for a task written
before the columns, and answers the repository root when the latest round of 01 is skipped. The worker
wraps it in `resolveTaskWorktree` (`repo/task-worktree.ts`), which checks the directory under the
repository's own root (`storagePath ?? localPath`) and refuses a removed worktree
(`WorktreeRemovedError`) rather than falling back to the root, since that would put a read-write agent
on the main checkout. The invocation mount, the Terminal, the prompt boundary and the api's file routes
(409) refuse; the runtime readers (`_task-meta`, `_spec-artifact`, `_external-drift`) use the decision
alone, because a runner teardown after 12 must not throw. An explicit `worktreeRel` (DAG issue, merge
fix) names its own tree and skips all of this.

The task Terminal attaches to one long-lived tmux session per container, and a tmux session keeps the
directory it was created in. So when the decision moves (a Retry then Skip of 01), a shell that was
already open still sits in the abandoned worktree. The worker reads the session's `session_path` at
every open, and again whenever the open page asks (`probe_workdir`, every 15 seconds while the tab is
visible; the answer travels on `terminal:workdir:<sid>`, apart from the PTY bytes). When the path
differs from the current decision, the page shows both paths and offers "Restart shell here". That
kills the tmux session (`restart_shell`), and every attached tab reconnects into a new session at the
current workspace. A restart and an attach are ordered by one per-container counter, so a shell that
attached after the kill is never told its later exit was the restart.

## Values in runner shell commands

`runnerExec` and `appRunnerExec` run their command through a shell, so every value spliced into one
goes through `shellQuote` (`sandbox/shell-quote.ts`), the one helper. That includes an app URL:
`ddevUrlFromConfigText` builds it from the raw `.ddev/config.yaml` before DDEV has read the file, and
ddev v1.25.2 writes a `project_tld` of `e'; id; '` into its config, refusing it only at a later
`ddev describe`. `probe-url-quoting.test.ts` pins the 12 `browser-probe-connect` command lines.

## What a sandbox shows the api

An agent's MCP servers reach the api with a bearer token the worker mints per task (`signTaskToken`,
`@haive/shared/task-token`): `v1.<payload>.<mac>`, the payload `{aud, taskId, exp}` with a 24-hour
expiry, and the MAC keyed per audience from `CONFIG_ENCRYPTION_KEY`, so a token verifies only for the
audience it names. `haive-rag` gets a `rag` token for `/rag/search` and `ddev-control` a `ddev` token
for `/ddev/*`; neither opens the other's routes, and neither takes the older audience-less two-part
token any more (its last ones expired a day after the change). Both refuse a body over 64 KiB with
413 before the token is read (`sandboxBodyLimit`), with a handler of its own so the 413 is a JSON
error naming the limit; Hono's default throws an `HTTPException` that `errorHandler` answers with its
own status, as plain text. The git credential helper's token (`signRepoGitCredToken`, `shared/src/git/token.ts`)
has the same `v1.<payload>.<mac>` shape, the payload `{repositoryId, userId, exp}` with a 12-hour
expiry and a MAC key derived for that one purpose, so no task token opens `/internal/git-credential`
and this token opens nothing else. The worker writes it into the repo shell as a file,
`~/.haive-git-credential-token` (mode 0600, replaced by a rename so a push never reads half of it),
not into the env, and writes a fresh one each time the shell is opened again and, from the terminal
reaper, once half its expiry has passed, so a shell kept open for days still pushes. The helper
reads only that file, and the route takes only this token: the env fallback and the older two-part
token keyed with the raw secret went once the last of them had expired.

RAG execution uses the existing signed step/invocation claims too. The worker puts
that bearer in `/haive/haive-rag.token`, one run-private read-only extra file beside
the MCP script, using the same delivery as custom and integration tokens. It keeps
the default 24-hour lifetime, including when sequential sub-steps each receive a full
timeout; server-side liveness checks bound attribution. All MCP configuration
delivery modes still carry only the shared task bearer in their env. The RAG proxy
prefers its own token file. A concurrent agent cannot replace that mounted file or
name an invocation for which it holds no token. The token file protects against
body-supplied ids and file replacement, not against a writer of shared task-volume
configuration, which picks the command the CLI launches in the other run's container
and so can read that run's token or change its env fallback. The token grants only
the task authority that writer already holds. A run without a step keeps a task-only token and logs unknown attribution.
Legacy env-only proxies remain query-compatible and unknown. On a 401 from the
file token, the proxy retries once with the env task token, preserving retrieval
with unknown attribution. A missing file uses the env token directly; other read
failures also emit one stderr diagnostic. No new token type, audience or tool
argument is used.

**A worker-only provider secret never enters a container environment.** `resolveProviderSecrets`
(`worker/src/secrets/provider-secrets.ts`) is the resolver every env builder uses: the run
(`handleCliExecJob`), the provider probe with its image and auth checks, and the terminal shell
env. It skips every name in `WORKER_ONLY_SECRET_NAMES` before decrypting. Today that is
`CLAUDE_USAGE_OAUTH`, the usage-connection grant: it is requested with `org:create_api_key` in its
scope unless the admin's usage-scope switch is on ([CLI adapter system](cli-adapters.md)), and only
the usage poller uses it.
Code inside the worker that needs a secret by name calls `readProviderSecret`, which includes
worker-only names; its result is never merged into an env. A new worker-only secret goes into the
set, and any new env builder resolves secrets through `resolveProviderSecrets`, never by reading
`cli_provider_secrets` itself. Two pins hold this (`worker-only-secret-pins.test.ts`,
`decrypt-site-ratchet.test.ts`): the secret name of every `oauthRefresh` entry in the usage fetcher
table (`usage-window/fetchers/index.ts`) must be in the set, and the decrypt primitives
(`envelopeDecrypt`, `decryptDek`, `decrypt`, `tryDecrypt`, `createDecipheriv`) are named only in
pinned worker source files, with exact per-file counts: `secrets/provider-secrets.ts`,
`usage-window/usage-grant-set.ts` (the usage poller's read of the grant, never merged into an env)
and `repo/credentials.ts` (repository credential rows, another table). A new decrypt site fails
until it is pinned with the reason it cannot reach an env.

The grant is not secret-like by name (`SECRET_LIKE_ENV_NAME`), so a hand-typed `provider.envVars`
entry of that name would stay plaintext: the legacy env-secret move leaves it alone and the
resolver never sees it. Every builder of a container env from `provider.envVars` therefore passes
it through `omitWorkerOnlyEnv` (same file as the set), which returns a copy without the worker-only
names: the run (`BaseCliAdapter.mergedEnv`), the shell (`buildShellEnv` and the no-adapter branch of
`resolveProviderShellEnv`), `buildAuthProbeCommand`, `buildSetupTokenCommand` (the login container's
env and the `containers` row it persists), the plugin install and the provider image's `--version`
probe. A stored row that has the entry keeps loading and running: nothing validates or rewrites
`envVars`, the builders copy, and the entry only never reaches a container. The other readers of
`envVars` (in-worker HTTP probes, toolchain matching) are not builders. A new builder of a container
env from `provider.envVars` calls `omitWorkerOnlyEnv`; `worker-only-env-strip.test.ts` runs every
registered adapter, so an adapter that builds its env without `mergedEnv` and `buildShellEnv` fails
it. A shell container created before this rule keeps its create-time env until it is recreated.
Connecting usage stores a new grant on every row of the login set (below); that the vendor then
retires the old one is unverified.

**A secret-named provider env var needs a value.** A create or a settings save whose `envVars`
holds a name that `SECRET_LIKE_ENV_NAME` matches, with a value that is empty after trimming, is refused with a 400
that names the key, before any row, audit event, lock or job (`createCliProviderRequestSchema`,
which the settings schema inherits through `.partial()`; it classifies with `splitSecretLikeEnv`,
the split that sends those names to the encrypted store). In a settings save a secret-named key
that is present sets the secret and one that is absent leaves it alone; the save never deletes a
secret, the secret route's DELETE does. Naming the login token without a value is no exception: the
save is refused, so it neither blanks the stored token nor advances the generation.
`POST /cli-providers/:providerId/secrets` refuses a blank value too, every login-token writer refuses one before it
spreads across the login set, and the web form trims and never sends one. A non-blank value is stored as sent,
whitespace included. A non-secret variable with an empty value is kept and reaches the container as `NAME=`.
`resolveProviderSecrets` also skips a stored value that is blank after decrypting, which a row written before this rule, or moved from a legacy
plaintext `envVars` entry, can still hold: the merge puts a secret over a same-named adapter
default or plain value, so injecting it would blank, for example, the ollama adapter's
placeholder token. An exact-empty row is found without decrypting it: its `encrypted_value` is `<iv>:<tag>:` with an empty
third part (`isEmptyEnvelope`, pinned against the real encryption). The secrets list, the provider clone and the
login-token seed use that check and never decrypt, so they skip exact-empty rows only; a whitespace-only legacy row
stays listed and is copied by a clone (inert, since the worker skips it at run time and no writer can create one).
The seed takes the first configured candidate. An exact-empty row is hidden from the list and so cannot be deleted
from the form; the worker's legacy move (`copyKeys`) can still write one (T748 item 2).

Captured Claude OAuth credentials are verified before promotion. The login API envelope-encrypts
its candidate with purpose, user and provider bindings before putting it on `cli-probe`; the
worker decrypts it for that probe only. It resolves no active provider secrets, mounts no shared
auth volume, removes competing legacy credentials from provider env, and overlays the candidate
`CLAUDE_CODE_OAUTH_TOKEN`. The configured executable/wrapper and ordinary provider settings still
apply. Candidate output is reduced to fixed diagnostics before returning through the queue, and
candidate probes never write active provider health.

Only an explicitly successful authenticated result can promote the candidate. The API checks
that the login socket is still open before promotion and across the transaction's awaited writes;
a close observed before the final check rolls back the credential, health and audit together.
Failure, an unknown/missing result, a thrown probe, session revocation or timeout preserves the
previous credential and profile. For each token recipient in the login's set (below), promotion
stores the encrypted token, cleans up legacy env, updates auth health and records the audit event.
The transaction advances the whole set's generation. After commit the API requests the usage tick.

For a captured Claude token, wire `auth-success` is sent only after promotion commits, immediately
before `saved`. The browser uses that event as proof the credential is durable when recovering a
lost result through an ordinary active-token probe. Before promotion it stays in the pending
phase, shows queue progress, and offers a fresh login if the socket closes. The internal capture
guard still suppresses duplicate captures and `probePending` keeps stream EOF from ending the
session. Volume-based logins retain their existing earlier success event because their credential
is already stored.

**A Claude login belongs to its row set.** The rows that share a login are those of one user, CLI and
auth mode with `isolate_auth` off; a row with it on is a set of one (`cliAuthSetWhere`, beside
`cliAuthScope` in `@haive/shared/cli-auth-state`: the set is the namespace the auth lock is keyed on).
A run reads its own row's token. Log in writes the token to the clicked row and to siblings that
send it only to Anthropic or to destinations the clicked row uses. Inside the promotion transaction `lockLoginSet` (`@haive/shared`) locks the
set's rows in id order, before any of their secrets. Only recipients get the strict
`cli_provider.secret.set` audit, the secret upsert, legacy-env cleanup, status `ok` and a later
check stamp. All members get the same new `auth_generation`. A login through any row
therefore supersedes a sign-out queued from any row of the set. When no volume failed, the sign-out job
deletes the login token, the usage token and the usage snapshot of every row of the set and resets their
status, in one transaction that reads the set once, so a row that joined while the volumes were being
removed is deleted and reset with the rest; a volume that could not be removed leaves all of them as
they were, and a retry finishes. Its
supersede check reads the
clicked row's generation alone, which is enough because the API advances the whole set's generation
even when only some rows receive the token. A joining row copies its token source's generation (the boot copy of legacy environment
values writes the row it finds and advances no other). A manual login-secret POST, a settings
save that types the token and a create that types it do so in one transaction under the set's lock (`writeLoginTokenToSet`, `api/src/lib/cli-login-secret.ts`):
the transaction's first lock on any provider row is `lockLoginSet` over every row it will touch, the clicked
row included, in id order: no row lock, row update or secret write for a member may come before it (a new
secret row takes a share lock on its provider row). The image job (`markProvidersReady`) locks provider rows
in id order without the auth lock, so a writer that held one row while it waited for a lower id could
deadlock with it; a create inserts its own row first, which is invisible to other transactions until commit.
A task insert that names two different providers takes both key-share locks in id order just before the insert,
since its two foreign-key checks would take them in constraint order.
The clicked or created row keeps the write and audit event it always had. A sibling gets the token only
if the row where it was entered uses all of that sibling's destinations. Each recipient gets its
own strict `cli_provider.secret.set` event (`source` `manual` or `environment`, `viaProviderId`, `setSize`),
and every member of the set gets the same new `auth_generation`. A write on a sibling between the click and the run
therefore supersedes the sign-out, and the new token survives on each recipient. A settings save locks and writes
the set the row has after its own update plus the clicked row, so a row that stops being isolated is locked
with its new set. The manual DELETE of the token removes it from every row of the set
that holds it (404 only when none does), records `cli_provider.secret.delete` on each row it removed it
from, and advances no generation or status, so it cannot supersede a sign-out. The usage token is
written and deleted the same way (see the usage connection below); every other secret stays per row.
Unlike a login, the paste, typed-token and delete writers leave `auth_status`,
`auth_message` and the check stamp alone, and none of them strips a plaintext copy of the token from a
sibling's `envVars` (a secret overrides the environment at run time).
`credentialRepairedAt` skips claude-code rows, since a login's `ok` is not a repair of the usage
connection. A row already in a set that nobody has logged in or signed out through since this rule began keeps its own token
and status; the first login, pasted or typed token, sign-out or manual delete through any row of its set
overwrites the stored login only on recipients (login, paste, typed token) or deletes it across the set (sign-out, delete). Switching to another account goes through Sign out
first: a login alone does not change what a usage connection meters (it cannot tell which account it
belongs to), and only a sign-out removes the usage grants of the set.

**A row that joins a set takes the set's login.** A row enters a claude-code subscription set that is
not isolated by a create, by a clone of a row of that set, or by a settings save that turns isolation
off or sets the auth mode to subscription. When the same create or save types the token, that is the
set-wide write above and nothing is seeded. Each join takes `lockLoginSet` as its first lock on any
provider row, over the set and the joining row, in id order (a create or a clone inserts its row first,
which is invisible until commit), under the set's auth lock: a create and a clone wait for it at most
`CLI_AUTH_JOIN_WAIT_MS` before the 409 `cli_auth_busy`, and a settings save holds both of its scopes as
before and refuses, before it writes or seeds, a row whose scope moved between its read and the lock.
`seedJoinerFromSet` (`api/src/lib/cli-login-secret.ts`) considers only other token holders that send
to every destination the joining row uses. From the one with the newest secret `updated_at` (tie: smallest id)
it copies the token ciphertext, `auth_status`,
`auth_message`, check stamp (read through text, so its microseconds survive) and `auth_generation`, and
records one strict `cli_provider.secret.set` event on the joining row (`source` `join`, `viaProviderId`
the row it copied from, `setSize`) in the same transaction. The set's login replaces a token
the joining row had; a set where no other row holds a token seeds nothing, and the joining row keeps its own. A clone
of a claude-code subscription row leaves the login token and the usage token out of its secret copy (and
the login token out of the copy of legacy environment values), so an isolated clone starts without
either and a joining clone gets the set's; every other secret is copied as before, and a clone of an
API-key row leaves the usage token out too. The create, the clone and the
settings save answer with the joining row as the seed left it, so the response carries the copied
status, message and check stamp; a join that seeds nothing answers as before.

**A login set has one usage connection.** The usage grant (`CLAUDE_USAGE_OAUTH`) is stored on every
row like the login token. The vendor is understood to retire a refresh token once any copy of it
refreshes (unverified, as above), and the dev install matched that: 41 copies, one live and 40
reconnect prompts. A set therefore holds identical copies of ONE grant, so copies cannot retire each
other by refreshing separately. The identity of a copy is its
`encrypted_value` (a copy copies the ciphertext columns); `fingerprint` (first 8 and last 4 characters)
is the same for every grant and `updated_at` is only an ordering. The usage poller
(`queues/usage-poll-queue.ts`, `usage-window/usage-grant-set.ts`) works per set: a tick polls one enabled
row per `cliAuthScope`, and the backoff, minimum interval, dead-refresh-token, dead-fetch-token and
auth-strike gates of a Claude row are keyed by that scope (every other CLI keeps its provider id). The
holder is the member holding a grant whose usage snapshot is `ok` with the newest `fetched_at`, else one
whose snapshot is `error`, else one with no snapshot, else one that needs a reconnect (so a transient error
on the live copy never hands the set to a dead copy stamped newer); within a tier, the newest grant
`updated_at`, then the smallest id. A copy that does not decode into a grant with an access token is
passed over for the next member in that order, and a live fetch then overwrites it. A holder whose
grant is known dead skips the set, with no fallback to another member. A refresh runs under the set's
auth lock (try once;
busy skips the tick) with the vendor call outside any transaction, and writes the rotated grant in one
transaction to every member that held the holder's pre-refresh ciphertext, with one encryption and one
`updated_at`.

Convergence: only a fetch that returned `ok` proves the holder's grant live. In the same snapshot write,
under the lock and only while the holder still holds the ciphertext the fetch used, every member whose
grant differs (disabled rows and copies stamped newer than the holder's included) is overwritten with the
holder's ciphertext, data key, fingerprint and `updated_at`, with one strict `cli_provider.secret.set`
audit per overwritten row in the same transaction (actor the set's user; metadata `source`
`usage-poll`, `actorKind` `system`, `secretName`, `viaProviderId` the holder, `setSize`). Nothing is
overwritten before a fetch, after a failed, refused or denied one, or from a holder whose grant changed
meanwhile, and a member that holds no grant is never given one. The snapshot of every member holding the
holder's copy is written with one `fetched_at`; a refused refresh token or three denials in a row mark
the whole set as needing a reconnect.

The api writers treat the grant like the login token. Connect (`usage-auth/complete`) and the manual
POST write it to every row of the set under the auth lock and `lockLoginSet`, with one encryption, one
`updated_at`, one new `auth_generation` and a strict `cli_provider.secret.set` audit per row
(`viaProviderId` and `setSize` on the rows other than the clicked one); Connect also requests a usage
tick, and the manual POST refuses a value that is not a grant. Disconnect (`DELETE usage-auth`), the
manual DELETE and the sign-out job delete the grant and the usage snapshot of every row of the set (the
first two record `cli_provider.secret.delete` per row that held a grant and advance no generation or
status). A row that joins a subscription set is seeded with the grant of the member holding the newest
grant `updated_at`, in the transaction of its login seed (`source` `join`), and a usage tick follows
the commit. A row's usage connection is that of its current login set. A settings save that changes its
scope (isolation on or off, another auth mode) keeps the row's own grant and usage snapshot only when no
other row stays in the scope it leaves (two scopes holding one grant would retire each other), no other row
of the scope it joins holds a grant, and the row did not take that set's login (a grant meters the account
it was authorized for). A kept grant is not copied to rows already in the joined set, and one kept on a
row that switched to API-key authentication is inert (`hasUsageWindow`) until it switches back. Otherwise
the save first deletes them (`source` `leave`) and then seeds the row as above when it joins a
subscription set that holds a grant, so a row that loses them and joins no such set connects again if it
should meter. API-key sets are not seeded on
join. Disconnect refuses a row that is not Claude Code. The readers stay per row:
`credentialRepairedAt` and GET `usage-auth` (one row for the edit page, or every claude-code row of the
caller in one request for the providers list) read the row's own grant. Where a transaction writes more
than one provider's rows, the order is the set's advisory auth lock, then `lockLoginSet` over the set's
provider rows in id order as the first row lock, then the secret and snapshot writes: the image job
locks provider rows in id order without the auth lock. The grok credential refresh writes the re-login
status of the rows `lockLoginSet` returned, the rows sharing the volume at that moment, the same way.

## CLI sign-out and newer logins

A sign-out (POST `/cli-providers/:id/sign-out`) queues a job on the shared cli-exec queue that can
wait minutes, so a login completed in between must survive it. Two pieces do that:

- **Generation.** `cli_providers.auth_generation` (uuid) changes only when a user-driven credential
  write is durable: a volume login after the CLI's success signal (`runProbeAndSave`, after the
  `cli_provider.login` audit), the Claude OAuth save (`saveCliLoginSecret`, same transaction as the
  secret), a manual secret POST or a PATCH that moves a login secret, the usage reconnect, and the
  boot copy of secret-like env. A shared-volume login advances every row sharing that volume
  (`advanceVolumeLoginGeneration`, `@haive/shared/cli-auth-state`, which locks the set with `lockLoginSet`
  first, in one transaction with its update); the Claude OAuth save and every
  other writer of the login token (a manual POST, a settings save or a create that types it) advance
  every row they write with one new value, as do Connect and the manual POST of the usage token, while
  the boot copy advances its own row only and a row that joins a set takes the generation of the row it
  copies.
  An abandoned attempt, a usage refresh or convergence, a grok refresh, a task's sync-back and
  the delete of a login or usage token never advance it. The sign-out job carries the
  value read at request time and, when the row's value differs, removes nothing and returns
  `{ ok: true, superseded: true }`; the poll route reports it as `done` and the page says the user
  signed in again. A job queued without the field (older release) deletes as before. The result lists the
  removed volumes and, as `tokensDeleted`, whether saved login or usage token rows went, so a sign-out that
  removed no volume (a token-only Claude row, or a retry after a partial removal) does not read as "Already
  signed out.".
- **Lock.** Every credential writer and the sign-out job serialise on a session advisory lock keyed
  by the auth volume's name (`cliAuthScope`, path index 0, so shared and isolated rows resolve as a
  task mounts them). `tryCliAuthLock` (`@haive/database`) takes it with `pg_try_advisory_lock` on a
  dedicated one-connection postgres.js client (`fetch_types: false`, its own `shared` state), never
  a pooled connection or an open transaction; closing that client releases it, and the server
  releases it when the process dies. Nothing waits on it while holding a row lock. Each holder re-reads
  the row under the lock and refuses when its scope moved meanwhile (the job retries under the new scope,
  an api writer answers 409). A PATCH that changes `authMode` or `isolateAuth` holds the old and the new
  scope, sorted; a save that sends them unchanged takes no lock. A login dialog
  holds it from the WebSocket upgrade until its session is torn down (at most the 10-minute session
  timeout once the container exists). A login upgrade that finds it held, or finds the scope moved
  under it, or whose provider has no login, is accepted and closed at once with
  `CLI_LOGIN_CLOSE_CODES` (4409 busy, 4410 settings changed, 4411 login unsupported;
  `@haive/shared/constants`), since a browser cannot read a refused upgrade's status; the
  origin, auth and ownership checks still refuse before any accept, and the modal keys its sentence
  on the code. Api writers, and the deletes of a login secret (DELETE `usage-auth` and
  `secrets/:name`), answer 409 `cli_auth_busy` when it is held; a delete never advances the
  generation, so it cannot supersede a pending sign-out. A create of a
  claude-code row that is not isolated, when it types the login token or is a subscription row, and a clone of
  such a subscription row wait for the lock at most `CLI_AUTH_JOIN_WAIT_MS` (10 s,
  `api/src/lib/cli-auth-write.ts`; a usage snapshot write holds it for the length of a few queries, a
  token refresh up to its 15 s request deadline, a sign-out up to 31 s per volume it removes, a login
  dialog for minutes) before the same 409, and any other create or clone takes no lock. The sign-out job defers itself (`deferJob`,
  2 s doubling to 15 s) and fails after `CLI_SIGN_OUT_AUTH_WAIT_MS` (30 minutes, counted from
  enqueue) with a sentence saying nothing was removed. That deadline covers only a job that never
  started: before its first removal the job records `signOutStarted` and the scope it removes
  (`signOutScope`), so a job redelivered after a worker death resumes its cleanup past the deadline,
  and stops with a sentence saying some credentials may be gone if the scope changed meanwhile; the page polls a sign-out for that cap plus
  2 minutes (other jobs 10), labels a wait by the job's structural wait reason (an auth-lock wait,
  or a pause/outage gate) rather than its message, and reads a finished job whose result has
  expired as finished with an unknown outcome. A scope that keeps moving under the sign-out fails it
  after five retries, saying nothing was removed, or, for a job that had already started removing,
  that some credentials may be gone. A Codex subscription sign-out that finishes while its marker's scope lock is
  busy is delayed once more (every 2 s, within the same 30 minutes) only to retire its marker, and the page shows it
  waiting until the delayed delivery reports the saved outcome (see "Codex terminal login ownership (dormant)"). The login's own jobs never take the lock,
  since the api session already holds it: a volume probe publishes health only by compare-and-set
  on the generation, auth mode, isolation and the exact `auth_last_checked_at` it read, which a
  sign-out advances, so a probe that read before a sign-out cannot write over it; and a sign-out
  retries a volume still in use by a login helper (six attempts, 31 s of backoff). The usage poll takes a set's lock to refresh,
  re-reading the holder's token under it, and again for the snapshot write of the set, so a
  Disconnect between its fetch and its write leaves no stale snapshot. Each holder keeps the lock on its own connection, at
  most 32 per process (`MAX_CLI_AUTH_LOCK_CONNECTIONS`; beyond it a writer answers busy). A holder
  checks the lock is still its own (`assertHeld`, the backend pid it was taken on; a check unanswered within 5 s counts as lost) before a
  credential write; after a PostgreSQL restart or a terminated backend it stops, and a login
  session closes with "Authentication changed. Retry the login." A login holds the lock at most 2
  minutes before its container exists. Its teardown waits at most 30 s for `docker remove`, then
  releases the lock and stops waiting (the remove may still finish later). Every login attempt
  holds its own Redis lease (`cli-login-lease:<id>`, `@haive/shared/cli-login-lease`), written
  with a fresh token before the container is queued, renewed every 20 s with a 60 s TTL and
  compare-and-deleted when the lock is released. A renewal never recreates an expired key, and a
  failed renewal call ends the login only once the owner's own deadline passes, which comes no
  later than the key's expiry. The worker's login reaper (`sandbox/login-container-reaper.ts`, at
  boot and every 30 s) removes a login container whose lease is absent; when Redis cannot be read,
  or does not answer within 5 s, it removes nothing that pass. It never touches the auth lock, so a reaped scope starts a fresh
  login at once. A container from before the lease, found through its stored Docker id with no
  lease label, is kept for 13 minutes from its creation (2 minutes to start, a 10-minute session,
  30 s of teardown, and margin) and then reaped. Until the next pass a later login or sign-out
  may run beside an abandoned container. The provider secret migration's destructive drop phase also waits up
  to 30 s for it; its copy phase, which reruns at every worker boot, tries once and leaves a busy
  provider for the next boot. A task's sync-back waits up to 30 s for it; still held,
  it warns and retains the task copy for a later summary/boot cleanup attempt, so a rotated
  token is not discarded solely because the login dialog remained open.

Undo: revert the change; the column is ignored by the older release
(`ALTER TABLE cli_providers DROP COLUMN IF EXISTS auth_generation` removes it).

## Codex terminal login ownership (dormant)

The private terminal copy will not be built (owner decision 174, 2026-12-31). The claim table,
readers and helpers stay dormant until a later removal.

Decisions 164-165 (2026-12-28): a Codex task or repository terminal will own its login for the shell's life, so
agents on that login wait, and its copy is published back when the shell closes or after a crash. PR 1 added the
durable record and the guards that honour it; PR 2a keeps every competing credential writer visible until it has
really finished; PR 2b-1 moves the credential copy checks and the private-home copy and link script into
`codex-copy-verification.ts` and `private-home-preparation.ts`, unchanged, for the terminal storage to reuse. No
production code creates a claim yet (PR 2b-2 to 2d add storage, the producer, recovery and the admin discard action,
PR 3 turns it on; board T994 item 32), so with no claim row every path reaches the outcome it reached before.

- **Record.** `codex_terminal_auth` (migration 0268) holds at most one unreleased row per `cliAuthScope` (partial
  unique index on `scope` where `state <> 'released'`). It names the terminal, its owner, the source and credential
  volumes, the container and the login generation it copied, never credential bytes, and has no foreign keys, so it
  outlives the deletion of the task, terminal or provider row it describes.
- **States.** `draining`, `preparing`, `active`, `stopping`, `publishing`, `released` and `blocked`
  (`terminalTransitionAllowed`, `worker/src/sandbox/codex-terminal-auth.ts`). Any live state may go to `blocked`, which
  records a `reason_code`; `blocked` goes back to `stopping` with a new `generation`. `released` needs a proof:
  `published` from `publishing`, `never_exposed` from `draining`, `discarded_after_writer_removal` from `blocked` (the
  admin "Discard terminal copy and log in again" action, PR 2d). `transitionCodexTerminalClaim` compares id, generation
  and state in one update, so a late callback of an earlier pass changes nothing and is told apart as `busy`, `stale`
  or `invalid`.
- **Readers.** `codexTerminalScopeAllows` (`@haive/shared/cli-auth-state`) allows when there is no claim or it is
  released, and lets an agent's task copy publish only while the claim is `draining` and only for a recorded agent
  obligation. Any other or unknown state refuses, and a failed read refuses too. Readers: agent admission and pickup
  (`queues/cli-exec/handlers.ts`, `resolvers.ts`), which defer with `CodexLoginBusyError` and never write
  `auth_status`; a redelivered started row takes only this ownership check, deferring through the catch path's park
  timing; task copy prepare, publication and teardown (`task-auth-volume.ts`): an owed publication drains before an
  ownership refusal, and teardown keeps a copy only while its publication is owed; the auth volume reaper, which reads
  owners first, then claims; the api's login dialog and credential writes (`cli-login-banner.ts`, `cli-auth-write.ts`).
- **Locks.** Short credential effects run inside `withCodexAuthEffect` (`worker/src/sandbox/codex-auth-effect.ts`):
  the scope advisory lock, then the claim read, then the effect (login volume preparation, the chown helper, the login
  container create). A login job may instead verify by backend pid that the api still holds that lock
  (`assertCliAuthLockOwner`). No lock spans an image build, a CLI run or a network call: a terminal open and a provider
  Test read the claim without the lock, before reusing a running shell and again at container create or start
  (`startRefusal`, `guardCreate`), and a refused or failed guard removes the container it created
  (`docker-runner.ts`). So a Codex subscription Test always creates, then starts, its probe container.
- **Effect tracking.** Each effect, and each provider Test probe, is also tracked per scope in the worker from its
  start until it ends or its cleanup is confirmed (`trackCodexAuthEffect`, `pendingCodexAuthEffects`); a caller that
  times out or is cancelled does not drop it, and `createCodexTerminalClaim` refuses while one is pending. A Codex
  subscription Test takes no scope lock, so both sides register before they check: the probe tracks itself before it
  reads the claim, and the claim checks again after its row is committed and settles it (`never_exposed`) if a probe
  slipped in. A container
  whose removal Docker cannot confirm (`forceRemove` answers `unknown`) keeps its effect pending
  (`CodexAuthEffectUnconfirmedError`, which carries the original error's safe text, so the login dialog still shows the
  real cause); a definite daemon refusal (a 4xx other than 408) means nothing was created and settles it. Nothing
  confirms a retained effect yet, so it holds its scope until the worker restarts (PR 2c adds the inventory). The api
  treats releasing its lock as the end of its own hold only, never as proof the worker effect ended, and logs teardown
  failures that land after its 30 s bound. Login containers and their chown helpers carry `haive.auth.scope` (helpers
  also `haive.auth.effect=login-chown`), and Test probe containers `haive.probe.id` and `haive.auth.scope`, so a later
  inventory can find them; no task or invocation id is invented.
- **Sign-out marker.** `cli_providers.auth_sign_out_scope` (migration 0269) is set while a sign-out job runs, so a
  worker crash cannot let a terminal claim overtake an unfinished sign-out: `createCodexTerminalClaim` refuses while
  it is set. Only the job that wrote it retires it, under that scope's lock, matching provider, user, scope and login
  generation: the delivery that set it or a redelivery of the same job (`signOutStarted`, `signOutScope` in the job
  data), also after a final failure before its run starts. When that lock is busy, on either path, the job is delayed (every 2 s, up to
  `CLI_SIGN_OUT_AUTH_WAIT_MS` from enqueue, never polling inside the job), and the delayed delivery only retires the
  marker and reports the outcome the first delivery saved (`signOutRetirement`), repeating no removal. A superseded,
  expired or contending delivery leaves another job's marker alone; a new login (`advanceVolumeLoginGeneration`)
  still clears it.
- **Undo.** Revert the commit. Both migrations are additive: an empty table and a null column change nothing, and
  rollback is roll-forward (see [Database migrations](migrations.md)).
- **Undo of PR 2a.** Revert its squash commit while no claim row exists; no migration or stored data.
- **Undo of PR 2b-1.** Revert its squash commit; it moves code without changing behaviour.

## Version and package tokens in generated Dockerfiles

`isVersionToken` / `assertVersionToken` (`@haive/shared`, `tooling/version-token.ts`) own the
policy for pins and simple names interpolated into generated shell or Dockerfile text: 1–64
ASCII characters, a leading letter or digit, then letters, digits, `.`, `_`, `+` or `-`.
This permits dist-tags, prereleases and semver build metadata while excluding shell syntax,
Dockerfile line breaks, option prefixes, whitespace, NUL and Unicode. It checks the whole raw
value, including a final newline; it never trims or sanitizes one into another version.
This is token validation, not a promise that a registry publishes the version.

The environment dependency writer checks repository LSP/chrome-devtools pins before copying,
and typed runtime/browser pins before resolution. The generator checks both stored dependencies
and fresh render inputs, including runtime versions (Python's comment too), browser/DevTools
pins, extra package names, dependency language/manager names and the database-kind comment. FROM references keep their Docker
separators (`/`, `:`, `@`); each name/tag/digest component passes the token check. Safe runtime
version resolution (Go filename shaping, PHP's floor, numeric majors) remains after that check.
Package constraints or multiarch selectors are not simple package names; use the editable
Dockerfile for those. Empty/null pins retain their unpinned behavior.
Detected non-token runtime and database versions (from manifests, DDEV/Compose or the onboarding
mirror) are dropped before form defaults are built, so those fields offer their established
fallbacks; language/database detection is retained. Node constraints whose first dotted component
is numeric retain that major (`>=18.17.0 <21` and `^18.12.0 || ^20.0.0` become `18`), as the
previous Dockerfile renderer did; a generated DDEV config is then pinned to that major too. Simple manifest constraints that previously normalized to a token, such
as PHP `^8.1.10`, keep that behavior. Onboarding values are trimmed before token checking, and
blank values do not detect a language. Reused non-token runtime/database answers are blanked
before form validation so current defaults apply; valid prior choices remain. Apply checks database
versions, and the DDEV renderer checks them only when emitting a supported database service; the
Dockerfile guard does not check database versions because it never interpolates them. Other
unsafe submitted or stored operands still refuse. Refusals name the field and show a JSON-quoted
value truncated to 80 input characters. After JSON quoting, DEL/C1 controls and invisible/bidi
characters in U+007F–U+009F, U+200B–U+200F, U+2028–U+202E, U+2060–U+2069 and U+FEFF are escaped
as `\uXXXX`, keeping the preview safe to display.

The composed runtime-tools layer checks its RTK pin before building its URL or echo text. CLI
install codegen checks pins for npm, piggyback and curl installers; provider writes, clones and
cached-latest selection check them too. Registry, browser and Ruby catalogs drop unsafe version entries before caching, and an unsafe npm
or PyPI latest fails that source's refresh through its existing diagnostic path. Image callers
pass raw stored pins to codegen rather than trimming them first. The readable CLI tag segment
maps `+` to `_` because Docker tags cannot contain `+`; its content hash and install text keep
the original pin, so `1.0.0+build.5` and `1.0.0_build.5` remain distinct images. Shared-image
readiness logs and skips a provider whose stored configuration cannot resolve, without blocking
other matching providers in the transaction. A queued build of a refused pin records `failed` and
the escaped refusal under the provider row lock, only while name, CLI version and Dockerfile
extras still equal the refused configuration. Provider edits win. A locked refused configuration
wants no buildable tag; it is distinct from `null`, which means no image, so an older build
cannot write status or clear the previous image on behalf of a newly refused configuration. Chrome DevTools checks the pin
at the shared MCP surface (before cache warming) and at config rendering. Ollama provisioning
uses JSON fields and argv, not generated Dockerfile/shell interpolation of the model name.
Owner-authored Dockerfile extras and saved editable Dockerfile bodies remain free Dockerfile text.

A refused import keeps this install's setting and the old base and reports the setting through
the existing rejected-setting warning. A refused saved pin stops generation/image resolution
with a message pointing to Tooling, the CLI provider settings, or declared dependencies; correct
or clear that pin there; re-run dependency declaration before generation, or Retry the image build. No stored data is rewritten.
Undo: revert the code change. No schema or data rollback is needed. The output fixture in
`worker/test/fixtures/version-token-baseline.json` records origin/main's renderer bytes for
representative valid pins, so unchanged versions keep their Dockerfile bodies and image hashes.

### Stored tooling pin audit (T562)

The earlier unchecked-pin finding is superseded by commit `7164a86ca` (#1246).
Controls on main (`8749f9e46`) bypass the Tooling PATCH by seeding repository,
environment-dependency and cached-feed rows directly. Shell substitutions, Dockerfile
newlines, extra arguments, `file:`, `git+https:`, URL and npm-alias specs do not reach
the Chrome MCP config, dependency copy/reuse, RTK composition or pinnable LSP recipes.
Chrome's shared MCP surface refuses before npm-cache warming; config rendering checks
again. RTK composition checks repository pins, cache-head/latest fallbacks and retained
composition inputs at the runtime-tools renderer. The upgrade route checks both cached
head and cached latest before writing; a candidate without a numeric version prefix is
skipped by `isNewer` first. Its pinnable siblings are Intelephense (both keys), vtsls,
Pyright, gopls and Solargraph; rust-analyzer and jdtls install no stored version pin.

These controls require no Docker or live stores. No executable bypass reproduced, so
T562 changes tests and documentation only: it does not narrow the documented safe-token
policy to exact semver, replace a refused explicit pin with a default, or rewrite data.
Token acceptance still does not prove that the named release exists. Repository pin
columns default to NULL; boot does not seed them. The core Dockerfile's RTK ARG comes
from the shipped default/operator build environment, never a repository pin.

## Optional Serena MCP server (codex, gemini, antigravity)

The image layer installs the assets; `resolveMcpExtraFiles` declares the server for a task's
worktree runs (below), and only a declared run's prompt names it. `serena-mcp-pin.ts` adds the layer
to a composed image when its provider is catalogued, MCP-capable and lacks native/plugin LSP
support (today codex, gemini and antigravity), the task owner's provider of that name is enabled,
and the repository's current `lspServers` selection holds PHP (`intelephense`). The environment
image is a separate matter: `01-declare-deps` installs no language server for a task CLI without a
Claude LSP plugin, and says so in the step's warning when the repository selected some.
`resolveSandboxImageComposition` reads ownership, enabled state and repository selection for both
ensure and peek. The CLIs with a Claude LSP plugin (claude-code, zai, ollama, muse, grok,
openrouter) and Amp carry no Serena bytes. The existing contract-2 Claude provider restriction
remains in force; Serena does not make Codex eligible for contract 2. Legacy environment-owned
server installation stays as it was. With no linked ready environment, composition still falls
back as before; P1 adds nothing to core/provider images.

**PHP only.** A selection without PHP, TypeScript alone included, gets no layer. In the memory gate
of 2026-12-24 a TypeScript server on the Haive repository peaked at 4,934 MiB, and under the
4,472 MiB per-container cap of that 24 GB host it died at the cap (the cap is 4,096 MiB on a 16 GB
host). The other accepted choices: the repository's Tooling `lspServers` selection is the opt-in;
the server reaches only worktree steps whose image holds a working layer; `supportsLsp` is not split
into `lspBridge` (P3 dropped); five tools instead of ten.

The layer carries `LABEL haive.serena-mcp="2.1.0"` and `haive.serena-mcp.libc="glibc"`.
The labels name the requested recipe and its libc requirement, not proof of installation.
On a base where `getconf GNU_LIBC_VERSION` fails (Alpine/musl included), or reports a glibc older
than 2.28, the installer logs `Serena MCP SKIPPED: <reason>`, writes the same reason to
`/opt/haive-serena-2.1.0/install.skipped` (the only file there) and exits successfully before any
download. 2.28 is the floor of the lock: the highest minimum among its wheels' manylinux tags
(tiktoken 0.12.0, both architectures; uv's aarch64 glibc build needs it too). Below it uv would try
to compile from source and fail the whole task image. NodeSource's Node 22 needs 2.28 as well, so
the guard is reached there only by a base that already holds Node 20 or newer. On a non-glibc base
the PHP fallback is skipped too; below 2.28 it is still installed, which is harmless. The shared Node
prerequisite may still run because the provider needs it. A real Alpine 3.23 amd64 attempt found
that locked psutil 7.0.0 falls back to compilation without a musllinux wheel and fails for missing
`cc`. A label alone cannot certify this optional installation, so a run starts the server once
before it declares it (below). The layer's ordered context digest covers
the installer, both Python locks, the launcher and five JSON configuration files, so any of them
changes the composed tag.
The composed build copies these application-owned assets through `writeSerenaMcpContext`; the two
path-based filesystem calls read trusted image assets and copy them into the worker's own
temporary build directory, never a repository. `fs-ratchet.json` records those two calls. The core
identity excludes root-level `serena-*` assets and `install-serena-mcp.sh`: additions and bumps
change only eligible composed images. A core file must therefore never be named like that:
`sandbox-core-image.test.ts` fails when the core Dockerfile copies a file the identity skips. The
worker Dockerfile still copies the whole context, so these files remain available for runtime
composition. Core files and pinned build args still change the core identity and per-provider tags.

Pins and fixed image paths:

- Serena **v2.1.0**, source commit **5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc**,
  lives under `/opt/haive-serena-2.1.0/`. Its isolated interpreter is `venv/bin/python`,
  with uv-managed **CPython 3.13.15** under `python/`. The installer verifies **uv 0.12.5**
  against the same four architecture/libc hashes as git MCP. uv verifies its Python download.
- `serena-mcp-requirements.txt` hashes the PyPI wheel and every dependency, constrained to
  P0 round two's measured versions. It also pins the source-build tools.
  `serena-mcp-build-requirements.txt` bootstraps their hashed wheels before the full lock is
  installed with `--require-hashes --no-build-isolation`. proxy-tools needs a source
  build; no isolated build is allowed to resolve an unpinned backend.
- PHP uses `/usr/local/bin/intelephense`, sharing the environment/plugin path's binary and its
  selected version. Only a missing executable gets the measured **intelephense 1.18.5** fallback;
  the layer never replaces an existing binary. Its fallback uses `--ignore-scripts` and a temporary
  cache removed in that same RUN. The live checks use 1.18.5. Other preexisting versions retain
  their owner's selection and require their own bridge acceptance before P2.
- `config/serena-config.json` and `config/serena-project.json` hold `language_servers: [php]`,
  `read_only: true`, an empty initial prompt, dashboard/GUI/browser off, no trusted projects and
  the exclusions that leave five tools: `get_symbols_overview`, `find_symbol`,
  `find_referencing_symbols`, `find_declaration` and `get_diagnostics_for_file`. `read_file`,
  `list_dir`, `find_file` and `search_for_pattern` duplicate the CLI's own tools, and the
  intelephense adapter declares no support for `find_implementations`. The PHP settings are
  `ls_path`, `file_filter` (`.inc`, `.module`, `.install`, `.theme`, `.profile`; without it the
  symbol tools do not see a Drupal module) and `maxMemory: 1536`, intelephense's Node old-space cap
  in MiB.
  `config/serena-context.json`, `config/serena-mode.json` and `config/serena-system-prompt.json`
  have empty prompts, including both instruction-template overrides. JSON is accepted as YAML.
  The image sets `SERENA_USAGE_REPORTING=false`. Files are root-owned and readable, without
  group/other write permission. `notices/LICENSE` and `notices/SOURCE` carry the GPL notice,
  repository URL, exact commit and archive pointer; the installed distribution retains its other
  upstream license files too.

**Launcher.** `bin/haive-serena <project-dir>` (`sandbox-image/serena-launch.sh`) starts a server.
It refuses a repository root (a directory holding `.haive/worktrees`), whose index would take in
every task's worktree. Each run gets a private `mktemp -d` home under `/tmp` (never an inherited
`TMPDIR`) as `SERENA_HOME` and `TMPDIR`, holding the config copied with
`project_serena_folder_location` pointed into the home, the project template and the empty
system-prompt override; usage reporting is off. intelephense keeps its index state under the
user's `~/.config/intelephense`. The external project folder exists BEFORE the server starts
because Serena falls back to the repository's own `.serena` when the configured folder is missing;
without it the server writes `.serena/.gitignore` and `.serena/cache` into the project. So a
committed `.serena/project.yml` is ignored and nothing is created in the project. The server is the
isolated interpreter (`python -I -c`) on stdio with the dashboard and GUI off. Before it starts
Serena it replaces `SolidLanguageServer.request_full_symbol_tree`, the only whole-project symbol
walk, so a symbol call with no file or with a directory answers a tool error that says to search the
text for the file first; a renamed method stops the start. The launcher also refuses to start when
`/haive/serena-off` exists. **A task repository is never trusted:** `trusted_project_path_patterns`
is `[]` and no task path goes into the layer.

**What it does not answer.** A symbol call must name a file. Under `vendor/` and gitignored paths an
explicit path is an error and references into them are dropped. An empty answer is therefore not
proof of absence.

**Declaring it.** `resolveMcpExtraFiles` asks `resolveSerenaNavigation`
(`sandbox/serena-navigation.ts`), which declares `haive-serena` only when the CLI is codex, gemini or
antigravity, the run is a worktree run that is not `rag_only`, `none` or a snapshot, the
repository's `lsp_servers` holds PHP (a selection Haive cannot read counts as not selected) and the
run's image passes a probe. The terminal and the benchmarks never pass `includeSerena`. The probe
wants the image label, then starts the launcher on a one-file project in a throwaway container
(`--network none`, at most 45 s, removed) and asks for exactly the five tools and one answer. A
success or a definite failure (exit 3, 126 or 127) is kept per image id; a timeout or a docker error
is asked again on the next run, and every miss fails closed. A task on a repository that selects PHP
gets one `navigation.skipped` event per provider and reason (`no_environment_image`, `no_layer`,
`probe_failed`).

A declared run also gets the tool names added to its retrieval block at launch (see
[Retrieval protocol](retrieval-protocol.md)), and its `haive-rag` server is told that LSP is
available (`HAIVE_LSP_AVAILABLE=1`), so that server's tool text says `LSP + grep`.

A server declared earlier leaves the CLI's task volume on the next run that resolves MCP and fails
the gate, through the same reconcile as every Haive server. Codex and Gemini omit it from the
run's inventory. A `step_summary` run skips reconciliation. Codex and Gemini receive empty
inventories. Gemini publishes settings by same-directory rename during legacy cleanup.
Gemini task cleanup, terminal MCP merges, RTK preparation
and summaries accept line and block comments in user settings. Rewrites may drop comments.
Malformed settings stay untouched. The helper signals malformed user settings with exit 65,
so the worker can name the file without logging stderr. RTK preparation refuses dispatch
and asks for the user settings to be repaired. A summary clears the entire
`mcpServers` map after copying settings into the run's private home, leaving the task volume
untouched. Antigravity reads its servers from `~/.gemini/config/mcp_config.json`, which only a
resolved run binds in, so a summary gets none. All three still mount an empty
`/haive/serena-off`, which the launcher refuses on.

A server that fails to start during a run. A Claude-family run is discarded and re-dispatched (see
the git MCP server above); every other run keeps its result, and Haive only says what it can read
(measured 2026-12-25 with codex-cli 0.180.0, gemini-cli 0.74.1 and agy 1.6.4, each against a server
that is missing, exits at once or never answers):

- codex app-server reports `mcpServer/startupStatus/updated`. A `failed` `haive-serena` writes one
  `navigation.start_failed` task event; any other failed server adds a step warning naming it. A
  server that never answers is reported only after about 60 s, so a shorter turn sees `starting`
  and nothing else.
- gemini prints `MCP issues detected. Run /mcp list for status.` on stderr, once per process, for
  any MCP error or warning and with no server name. It adds a step warning that says only that. A
  server that never answers blocks the run and prints nothing.
- `codex exec --json` and agy report a failed server nowhere Haive reads, so theirs stay unshown.
  agy logs `still connecting` while a server that never answers blocks the turn.

**Memory** (2026-12-24, one run per row, `--network none`, 6 GiB limit, container `memory.peak`;
the last two columns are the two processes' peak RSS, all in MiB):

| tree                            | `maxMemory` | calls                          | peak  | intelephense | Serena |
| ------------------------------- | ----------- | ------------------------------ | ----- | ------------ | ------ |
| Drupal core 11.5.1, 11.6k files | 1536        | with a path-less `find_symbol` | 1,729 | 674          | 1,024  |
| Drupal core 11.5.1              | none        | with a path-less `find_symbol` | 2,249 | 1,171        | 1,025  |
| Magento 2.4.9, 26.5k files      | 1536        | with a path-less `find_symbol` | 3,313 | 966          | 2,063  |
| Magento 2.4.9                   | none        | with a path-less `find_symbol` | 3,762 | 1,416        | 2,063  |
| Drupal core 11.5.1              | 1536        | path-scoped only               | 556   | 464          | 134    |
| Magento 2.4.9                   | 1536        | path-scoped only               | 1,103 | 900          | 200    |

- `maxMemory: 1536` stays. With and without it the answers had the same size on both trees, and
  it saved 520 and 449 MiB. With 64 MiB the calls that read the index fail with a Node heap error
  and none hangs, so a tree that outgrows the cap loses tool calls, not the agent run. But
  `get_diagnostics_for_file` then answers `{}`, as for a clean file.
- The cap bounds intelephense only. A path-less `find_symbol` asks for every file's symbols and
  Serena keeps them, so its process grew to 1 and 2 GiB and the first call took 40 to 68 s. The
  launcher refuses it, and no CLI timeout, container limit or `AGENT_WEIGHT_MB` changed (codex's
  tool timeout defaults to 300 s in the 0.179.0 source; its public docs say 60).
- The heaviest call left is `find_referencing_symbols` on a widely used symbol: on the Magento tree
  `__` (about 3,600 referencing files, 12,923 references) peaked at 1,656 MiB in 39 s and answered
  that the result was too long. Beside an agent that peaks at 1,736 MiB that is 3,392 MiB, under a
  4,096 MiB container cap and above the 2,048 MiB agent planning weight. These are sums, not measured
  combined peaks. See [Runtime and agent capacity](runtime-capacity.md).

The arm64 architecture job (`scripts/check-cli-arch.ts`) composes each eligible provider with PHP,
imports the isolated package offline as node and runs `scripts/check-serena-launcher.ts` on one of
those images: `tools/list` is exactly the five tools beside a hostile committed
`.serena/project.yml`, a Drupal symbol is found in its file, a call with no file or a directory is
refused, `find_declaration` reaches another file, the run's own probe says `ok`, a run with
`/haive/serena-off` and a repository root are refused and nothing changes in the project. No arm64
run was made locally.

Acceptance (2026-12-24, amd64) built the composed codex image with a PHP selection on the existing
local core and ran it as node with no network. Beyond the checks above it answered symbol
overviews and searches for `.php`, `.module`, `.install`, `.inc`, `.theme` and `.profile` files,
cross-file references, `find_declaration` and diagnostics for a syntax error; a hostile prompt in
the committed `.serena/` never appeared. The same checks fail with a launcher that does not create
the external project folder, and with a config without `file_filter`. Dropping the TypeScript tree
makes the Serena tree 248,476 KiB (273,300 before) and the composed image 28.8 MiB smaller. Scripts
and raw results are under `.claude/tmp/codex-run/PAR-1223/serena/pr1/` in the main checkout,
untracked and machine-local; probe containers and images were removed and the core image ID stayed
unchanged.

To bump: choose and record an upstream commit/release, read its trust/path contract again,
update `SERENA_MCP_VERSION`, both locks, script toolchain pins/checks and configuration paths.
Prefer a hashed PyPI wheel after comparing every runtime source file with the selected commit.
For 2.1.0 all 242 runtime/resource files match commit 5e4f5cd (only `src/README.md` is absent
from the wheel); PyPI's wheel SHA-256 is
`cc6ae542c39b4de5d98cdf35a4ceb0b551f316c5f22e9d0f0b0c5f35d6b95d87`.
The installer requires a wheel for Serena. Keep the lock header equal to its package metadata.
Re-check the installer's glibc floor against the new lock: the highest minimum manylinux tag of
its wheels, for both architectures.
If a future version needs a GitHub archive, record that GitHub may regenerate its bytes:
a hash mismatch fails the build closed and requires a reviewed artifact/hash update.
The regeneration inputs are committed beside the locks: `serena-mcp-requirements.in`
(the upstream dependencies and build tools), `serena-mcp-constraints.txt` (reviewed complete
pins), and `serena-mcp-build-requirements.in` (bootstrap tools). From `packages/worker/sandbox-image/`,
using uv 0.12.5 and a managed CPython 3.13.15, regenerate the dependency section with:

```sh
uv pip compile --python 3.13.15 --generate-hashes \
  --constraint serena-mcp-constraints.txt serena-mcp-requirements.in \
  --output-file /tmp/serena-dependencies.txt
uv pip compile --python 3.13.15 --generate-hashes \
  --constraint /tmp/serena-dependencies.txt serena-mcp-build-requirements.in \
  --output-file serena-mcp-build-requirements.txt
```

Replace the full lock's dependency section with `/tmp/serena-dependencies.txt`, preserving the
four-line version header and the trailing source-commit comment and source-verified wheel pin/hash.
Normalize generated annotation paths to the committed input filenames. Update the reviewed
constraints when intentionally changing a transitive pin; leaving them unchanged reproduces
package versions and registry hashes. These `.in`/constraints files are regeneration inputs,
not installed assets, and their `serena-` prefix also keeps them outside the core identity.
Record the resulting toolchain pins;
never add a build-time resolver outside these locks. Run the Serena controls and existing composer
controls, then build the generated Dockerfile on a throwaway tag, run
`scripts/check-serena-launcher.ts` on it and probe it as node with no egress: the exact five tools,
definitions and cross-file references, zero installer and network attempts, an unchanged project
tree and the memory figures above; remove probe resources.
`test/fixtures/pre-serena-outputs.json` stores SHA-256 outputs for the fixed Claude
selections, captured from the reviewed origin/main fixtures. Intentional changes to runtime tools,
provider codegen or Claude recipes must regenerate and review these expected outputs; never
refresh them merely to silence a Serena regression. The structural no-Serena equality check stays.
Rollback is code-only: stop passing `includeSerena` to stop declaring the server, and remove the
optional layer gate before removing assets. Existing images keep their files. A task volume that
holds a `haive-serena` entry loses it on its next run; there is no database state to undo (the task
events stay). Never alter a retained verified reference.

## Optional composed LSP recipes

`ComposeInput.lspInstallContractVersion` selects the installation owner. Absent/1 ignores
`lspServers` and `lspServerVersions` for Claude recipes. Eligible non-LSP MCP providers
may independently add the selected Serena layer described above. Its base is the environment image when
one is usable, else the pasted body (see Composed LSP verification and retained images). Contract 2
selects the composed recipes only for a catalogued Claude-binary provider with the existing LSP
bridge; other CLIs (including grok), unknown names and unknown contracts refuse by name even with
no selected servers. `lsp-layer.ts` canonicalizes language/server aliases, deduplicates and sorts selection, and
reconciles pins. For pinnable servers, raw values pass shared `assertVersionToken` without
trimming; empty/null means unpinned. Unsupported server keys throw explicitly. In the composer
normalizer, rust-analyzer/jdtls pins are ignored before validation and hashing, matching legacy
installation and the UI's non-pinnable choices; ignored text is never rendered. Existing API/import
pin-validation boundaries still apply before values reach the composer.

Go and Solargraph accept legacy's safe-token domain, including partial versions and tags; there
is no new exact-semver requirement or API restriction. Bare/v-prefixed Go releases canonicalize
once. Token validity is not proof that a registry publishes it: legacy 02 adds `v` to a nonempty
Go pin, and passes a gem pin directly. Those install-time resolution failures remain failures.
Selection metadata and recipe bytes enter the hash with provider, RTK, extras and core-image
identity. Contract 2 includes a constant installation-owner marker even for an empty selection;
legacy absence/1 adds no Claude recipe bytes; an eligible provider with a repository selection
also hashes its optional Serena layer. Without that layer its tag differs only through its base (see
Composed LSP verification and retained images). The structural fixture freezes
both pre-feature assembly and `buildHaiveRuntimeToolsLayer`; shared RTK constants and provider
codegen stay live. Intentional runtime-tools edits must update that fixture too.

Node-based recipes install Intelephense, vtsls and Pyright with npm under `/usr/local` and check
the plugin executable name. Pyright uses npm's `pyright-langserver` instead of the legacy pip
wrapper, avoiding a second Node download at first use on this optional path. Missing/old
Node/npm is supplied through apk or NodeSource on apt, followed by Node >=20 and npm engine
checks. The composer uses fixed `setup_22.x`, as provider codegen does; environment step 02 uses
`setup_${nodeMajor}.x` from its resolved Node major. Other package managers fail explicitly.

Native recipes have these runtime contracts:

- **gopls:** compatible base Go >=1.21; `GOTOOLCHAIN=local` prevents implicit build-toolchain
  replacement and `GOBIN=/usr/local/bin` exposes the binary. The upstream support policy says
  current gopls runs with the two latest Go lines; that is an upstream-only claim, not measured
  compatibility of this composed image. Older Go may need an older gopls pin.
- **rust-analyzer:** isolated stable toolchain, analyzer and rust-src under `/opt/haive-lsp/rust`.
  The wrapper puts the real toolchain binaries on its own PATH and executes the analyzer directly.
  It exports none of CARGO_HOME, RUSTUP_HOME or RUSTUP_TOOLCHAIN: no rustup proxy is needed on
  this path, and Cargo retains its user's writable cache or a caller-supplied CARGO_HOME. Private
  homes are used only for installation/discovery. Project-wide compiler PATH is unchanged.
  Real Cargo metadata/dependency fetching and sysroot discovery remain a pre-cutover build gate.
- **Solargraph:** base Ruby >=3.0, RubyGems, matching development headers, make and a C compiler.
  The 3.0 floor follows 02's MEASURED Ruby 3.0.7 -> Solargraph 0.58.3 dependency backoff, not
  the upstream current gemspec's >=3.1 (an upstream-only current-package claim). Below 3.0 skips,
  as legacy does. Isolated gems under `/opt` and a public wrapper avoid root's gem directory.
  Safe pin tokens are passed to RubyGems. Solargraph has no supported CLI bridge here.
- **jdtls:** base Java >=25, Python >=3.9, curl and tar. Java resolution follows JAVA_HOME then
  PATH. The Java 25 README floor and Python launcher's Java 21 check are upstream-only facts,
  not successful image startup evidence. The recipe uses the stricter floor and a public wrapper
  over a readable snapshot under `/opt/haive-lsp/jdtls`. Pins are ignored, as in legacy.

Before native checks, the layer reuses provider codegen's idempotent ENSURE_NODE_USER_LINE;
02-generated Ubuntu bases need not already contain node. Each native launcher check runs as node
via su, with the image PATH passed as a positional argument and restored inside the child shell.
A composed-body stub control executes the RUNs in order and proves `id -u node` succeeds before
first su; another simulates su resetting PATH. This is shell-control evidence, not a real Ubuntu
image build. Native runtime checks verify Go/Ruby versions, the direct Rust analyzer, or jdtls
help; none proves LSP protocol activation.

Missing/incompatible native prerequisites emit `# <server> SKIPPED: <reason>` to the build log
and finish that recipe RUN without installation. This includes missing su, Go below 1.21, Ruby
below 3.0/missing headers and incompatible Java/Python. A skip is never installed evidence.
Before each skip-capable native recipe the layer removes its recipe-owned
`/usr/local/bin/<server>` launcher, and the probe opens that exact path, so an old
launcher inherited from the saved base cannot turn a skip into success. Other PATH candidates
cannot satisfy the probe. Once installation starts, registry
resolution/download/build and post-install launcher failures still fail the image; legacy's
unguarded go/gem/rustup/curl RUNs also fail in those cases. Node/npm supply still fails when its
shared provider/runtime requirement cannot be met. Such failures prevent a replacement task
image from being published; production wiring remains deferred.

Moving inputs include gopls `@latest`, unpinned npm packages (including TypeScript) and gem
resolution, Rust stable and the jdtls latest snapshot. The NodeSource script, rustup installer
script and jdtls tarball have no recipe-level checksum verification, as in legacy. RTK separately
verifies its release's checksums.txt. At one recipe hash, an uncached rebuild can therefore differ;
immutable version/toolchain resolution remains an activation decision. Unit/stub checks and
upstream documentation do not establish successful native downloads/builds or protocol behavior.

Primary upstream references (requirements/documentation only):
[gopls support](https://go.dev/gopls/#supported-go-versions),
[rust-analyzer installation](https://rust-analyzer.github.io/book/installation.html),
[Cargo home](https://doc.rust-lang.org/cargo/guide/cargo-home.html),
[Solargraph gemspec](https://github.com/castwide/solargraph/blob/master/solargraph.gemspec),
[jdtls README](https://github.com/eclipse-jdtls/eclipse.jdt.ls#requirements) and
[Python launcher](https://github.com/eclipse-jdtls/eclipse.jdt.ls/blob/main/org.eclipse.jdt.ls.product/scripts/jdtls.py).

The shared cache calculation now reads the saved template's `declaredDeps` contract, selection
and pins. Ensure and read-only peek use that same calculation, saved body, referenced core ID,
provider/version/extras and repository RTK pin (or the existing RTK cache/default). A missing task,
link or template, or an ordinary non-ready/empty-body template, explicitly yields no composed
environment decision and keeps provider/base resolution. A linked row's contract/CLI is validated
before a non-ready or empty body can fall through. A missing requested composed image makes peek
answer unknown, never a provider fallback; peek never ensures/builds the core or composed image.

Composed ensure now holds the same per-tag lock used by provider builds/removals across inspect
and build; concurrent ensures reuse the first successful build. A failed build is not shared:
each queued caller then runs its own build in turn, so a failing step costs its duration once
per waiter (accepted while composed builds are rare; the provider path's in-flight join is the
model if it matters). The existing provider export and
lock semantics remain. Composed boot reaping takes that lock, compares the current immutable image
ID with its age snapshot, lists stopped as well as running containers, and removes without force,
so Docker refuses an image still used by any container. Legacy replacement builds still throw
without removing a previous cached image. Contract 2 now adds verification and task-owned
publication, described below.

## Composed LSP verification and retained images

Contract 2 has a writer (see Composed LSP adoption below), readers and verification. Existing
absent/1 rows retain their checks, reports, readiness rules and layers above the base. Generation
renders no "Language servers" installer block for 2, keeps every runtime addition, and refuses a
contract that is not absent, 1 or 2, saved-body reuse included. 02 apply re-reads the row's
contract and refuses a body generated under a different owner, so a stale parked form cannot save
one. No manifest bump or SQL migration is included.

**A contract-2 composed image is built on the environment image, never on the pasted body.** The
composed build's context holds only its Dockerfile, so an environment body that copies project
files (the generated `COPY composer.json composer.lock ./` when dependencies are preinstalled)
cannot run there and failed with "not found" (MEASURED on a live PHP environment). Contract 2
therefore starts the composed Dockerfile with `FROM <environment image tag>` and a comment line
holding that image's id, then layers the runtime tools, the selected servers, the provider CLI
install and the provider extras on top; the saved body is not run again. The id is part of the
Dockerfile text, so the composed tag changes whenever the environment image does. MEASURED on
Docker 29.9.2 with the containerd image store: `FROM sha256:<id>` and a bare hex id are refused,
`FROM <repo>@sha256:<id>` works only on that store, and `FROM <local tag>` works with an empty
context. The tag form is therefore used and the id is checked instead of pinned in `FROM`.
`resolveEnvironmentImage` accepts a template whose tag names an existing image with an id equal
to the stored built image id (when one is stored); a missing image, a tag that names another
image or a template without a tag refuses with `ComposedImageNotVerifiedError` before the core
image could be built; the identity read reports no identity for the same cases. The tag turn
inspects the environment image again right before `docker build`, and a composition of contract
2 without an environment image is never built. A retained reference names its image itself, so
launch and peek never resolve the environment image: a verified launch keeps working while the
environment is rebuilt or removed, and readiness (the identity holds `environmentImageId`) is
what withdraws. MEASURED with the containerd image store: forcibly removing a parent image by id
succeeds and leaves the image built on it in place, so step 03 removing a superseded environment
image does not break a composed image. A daemon that records parent links between images may
refuse that removal (not measured); step 03 only logs a failed removal.

**A legacy (absent/1) composed image is built on the environment image when one is usable.** Its
Dockerfile starts with the same `FROM <environment image tag>` and id comment line as contract
2's, so a body that copies project files from the build context no longer fails at the composed
build (MEASURED on Docker 29.9.2 with the containerd image store: the launch entry composed a
legacy row whose body copies a project file, and the composed image held that file; the same call
on the previous code failed with `"/<file>": not found`). The base is the only difference: legacy
adds no LSP layer and no contract marker, and contract 2's readiness, retained-reference and
verification rules stay contract 2's. Every launch and peek path reaches this through
`resolveSandboxImageComposition` (CLI invocations, 01b and 00b, sub-agents, step commands, the
task terminal and the dispatch toolchain peek). A legacy call resolves the environment image with
one inspect (a peek stays inspect-only), and the tag turn re-inspects it before and after the
build as for contract 2, with a message that says to retry the step.

Without a usable image (no tag, image gone, or a tag that now names another image) a legacy
composition pastes the saved body as before. Contract 2 refuses there because its readiness names
the environment image; a refusal for legacy would stop a row that composes today (a body without
a project-file COPY and an image since pruned) from composing. A body that copies project files
still fails at the composed build in that case; Retry 03 restores the image.

A legacy composition follows the environment image, so a saved body must not outlive the build
it names, and one task's edit must not change the image another task composes on. Step 02
saving a body whose hash differs from the row's saved one (the stored hash, or the hash of the
saved text when 01 cleared it) acts by who links the row. With no other live task on it, the
row goes back to `pending` (as 01 does when it re-declares) and keeps `builtImageId` and
`imageTag`, so 03 builds the new body and removes the image it supersedes. With other live
tasks on it (02's relink puts tasks onto one another's rows), 02 forks instead, as 01 does for
a changed definition: one transaction inserts a `pending` row for the saving task and links
only that task. The fork is named for the task and carries the body, its hash, the base image
and the row's declared deps (the contract key included); it holds no image, and 03 builds it.
The shared row stays as it was for its other tasks: body, hash, status, image id and tag. The
same body forks nothing and leaves the row ready, and 03 reuses its image; a hash stored before
the hash covered the declared deps never matches, so such a row counts as changed once. Until
03 has built, the saving task's row is not ready for any reader: a legacy launch uses the
provider image, and contract 2's verification and readiness wait for 03 and 04. The insert
precedes the task row write and no task lock is taken (see Composed LSP adoption). Undo: revert
the change; a row it forked is an ordinary row of its task, like those step 01 forks.

A legacy composition built on its environment image gets a new tag on its next launch after
this change, and another whenever step 03 replaces the environment image; a row on the pasted
body keeps its old tag. The core image id enters the hash only when the Dockerfile text names
the core image, so a legacy body that did no longer follows core rebuilds while its environment
image stands. Nothing retains a previous legacy tag (retained references are contract 2's), so
only the boot reaper removes it, once it is older than its age limit and no container uses it.
Undo: revert the change; legacy tags return to the body-based ones and rebuild once more unless
the old image is still there. No schema, data or image rollback is needed.

A legacy launch and a contract-2 verification build ensure the core image under that same rule,
`composedImageReferencesSandboxBase` (`sandbox/image-composer.ts`), the one function the hash
reads too. A composition on its environment image, or on a pasted body that does not name the
core image, ensures nothing, so such a launch neither waits on nor rebuilds a core image it does
not build on. A provider extra that names the core image brings it back under the rule, for the
hash and the ensure alike. The core image is still inspected, without being built, for the id a
retained reference records, and the pinned launch still reads its id from that reference. Every
tag is unchanged. A body that names the core image in another spelling than
`haive-cli-sandbox:latest` is outside the rule for the hash and the ensure alike. Undo: revert
the change; no schema, data, tag or image rollback is needed.

Verification separates runtime/client checks (the inspected environment image) from selected LSP
servers (the exact inspected composed image ID). Bootstrap 04 and the final step below run the
same checks. The LSP runs use node, the image PATH without provider
or host overrides, no repository/auth mounts and no network. Each selected launcher must yield
installed/server and toolchain versions and a JSON-RPC initialize response with capabilities.
A launcher exit or command-v alone cannot pass. These are image/server checks; they do not claim
that a logged-in CLI has activated its plugin. Missing, skipped and omitted checks fail readiness.
No real image build or logged-in CLI acceptance was performed for this slice; native downloads,
real protocol compatibility and the moving-input release decisions above remain activation gates.

Legacy `output.reports` stays unchanged. Contract-2 `output.environmentReports` carries runtime
checks and `output.composedLsp` carries schemaVersion 1 and a complete provider-identified entries
array, rewritten per run without merging an earlier output. It records exact saved-body and recipe
hashes, template and contract, canonical selection/pins, current provider configuration identity,
01b result and PHP plugin-file hashes, composition hash/tag, immutable environment/composed IDs,
versions, bounded per-server reports and an explicit image-verification outcome. Only one provider
is verified per run, with at most seven selected-server reports and 2,000 captured characters per
output stream. A later provider needs its own matching final evidence.

01b records provider configuration and local PHP plugin-file hashes only for contract 2. A
contract-2 apply refuses changed detect-time provider/selection inputs, and refuses provider or
file changes during installation. Missing/omitted plugin results, unbound older results, PATH or
shell overrides, wrappers, altered PHP files, partial reports and Ruby-only selections never
advertise a callable bridge. The recorded plugin language set must cover every currently
selected bridged server. Legacy dispatch evaluates readiness once, independent of provider
count; only contract 2 fans out per provider. Dispatch and execution compare the complete current
identity with the final verification and the retained effective reference; execution uses the
inspected immutable image ID. Snapshot workspaces still exclude LSP. A task without a matching
completed final row is unready.

**A verified launch stays pinned.** The reference records the resolved RTK version, the core
image ID and the repository's explicit RTK pin separately, plus a hash of the exact saved body,
canonical selection/pins and provider image settings. Launch and peek resolve against those
recorded inputs. An RTK cache refresh, a core rebuild or an ordinary recipe change cannot move
the launch to another tag or make it fail. A template rebuild with the same saved body also keeps
the pinned launch, while readiness still requires a ready template. A changed saved body,
selection/pins, explicit RTK pin or provider name/CLI version/Dockerfile extras refuses launch
until the requested replacement is
verified; it never silently uses the old image as those new inputs. The tag is still inspected
and must name the verified immutable ID. Readiness uses the recorded RTK/core inputs too, while
continuing to compare current recipes and the provider/plugin result with the final
verification: a worker recipe change may withdraw tools without changing the pinned launch image.

The provider configuration hash uses an explicit allow-list. Name, CLI version and Dockerfile
extras configure the installer/image; wrapper body, environment, CLI arguments and executable/
wrapper paths determine which plugin command runs; auth mode and isolation choose its plugin
storage namespace. Provider id/ownership/enabled are checked separately. Learned model limits,
provisioning status/errors, rules text, auth generation/health and timestamps do not change this
hash, since they change neither the image nor the plugin installation. The exported
allow-list and explicit ignore list must cover every provider schema column exactly once; a
coverage test fails when a new column has not been classified.

**Image ownership survives Retry.** Existing `tasks.metadata.composedLspImageRefs` is versioned,
provider-keyed and bounded to 16 provider entries, each with effective, prior and verifying refs.
The worker updates only that key from a freshly locked task row, preserving unrelated metadata.
It reserves the candidate before checking it and publishes only after every environment/server
check passes, in the build's existing per-tag turn. Step generation and task epoch fence Retry;
provider and environment row locks fence edits during the final identity comparison/publication.
A failed requested replacement keeps effective/prior references and reports failure, and is
never served as the old image under the requested pins. Pending verification ownership also
survives a crash. Final output remains disposable readiness evidence: a reset clears it and
therefore readiness, while the task-owned references remain. A pending/reset final row is read
before completed rows, including a completed higher round, so a Retry cannot reuse another round's
old evidence.
The composed reaper reads live tasks' references, including prior/verifying IDs, before selection
and again in the tag turn. A refused ownership
read keeps images. Container checks and non-force Docker removal remain the final backstop.
Publication bounds retained history. Completed and cancelled tasks release durable reaper
protection; their metadata remains audit history. Failed tasks are revivable through Retry and
allowance auto-resume, so they continue protecting effective, prior and verifying references,
without an age bound, as do paused, queued, running and parked tasks. The status filter shares
`TERMINAL_TASK_STATUSES` with step ownership. Existing task shells, including stopped containers,
remain protected by the container check. The terminal launcher can read a reference after task
end, but that does not reserve an image forever: a cold shell opened after a completed or
cancelled task's age-based eviction fails closed if the retained image is gone. There is no
post-completion workflow consumer requiring indefinite image retention. The reaper uses a bound
`jsonb_exists` key test combined with the non-terminal-task status filter.

**Final verification follows durable plugin installation.** Bootstrap 04 stays before worktree setup:
it publishes the retained image that 01b launches in. The deterministic, provider-sensitive step
`01b1-verify-composed-lsp` (index 1.21) runs after 01b and before browser, app and discovery work
on every built-in workflow path that has 01b. It is 04's implementation in a final phase: every
detected check, no form, no model call, a fence of its own row id, rerun generation and task epoch.
It never rewrites 04's output and never advances the engine itself. A template whose contract is
absent or 1 skips it with no Docker probe.

Contract-2 readiness reads only this step's current row: done, ended, its `verification` bound to
the row id and rerun generation, and one entry matching the current provider, plugin and image
identity and the retained effective reference. 04 evidence is never a fallback. Missing, pending,
failed, skipped, reset, malformed or unsupported final evidence is unready. An unready plugin
result, such as a skipped or missing PHP plugin, still completes the checks with `bridgeReady`
false and guidance to install or repair the selected language-server plugins, upgrade any missing
local plugin files and Retry 01b; this guidance applies to every language, and nothing retries automatically.

`composedLspRunListEligible` (`@haive/shared/run-list`) accepts a run list only when 04, worktree
setup, 01b and the final step each occur once, in that order. `taskSupportsComposedLspFinal`
applies it to the task's effective list, dynamic or frozen static or derived, and the final
step's detect refuses a task that fails it. Such a list is ineligible for contract 2 and is never
rewritten. Standalone env_replicate keeps bootstrap 04 only, and run_app stays legacy.

Recovery uses the existing reset order. Retry 04 or Retry 01b resets the final row, so readiness is
false until it completes again; retained references survive every reset. Retry of the final step
alone keeps the completed 01b result and restores readiness by rechecking the current identity,
without reinstalling plugins. A failed replacement keeps the prior references. A missing
environment image needs Retry 03; a missing composed image is rebuilt by 04 or the final check. A
reference published before a lost done write cannot certify readiness: worker death, a lost handoff
or a concurrent reset leaves no done final row, and recovery repeats the checks under the same
ownership, epoch and generation fences.

Nothing here strips installers from a saved Dockerfile or changes an onboarding artifact version.
Rollback: stop adding the step to new definitions but keep its registered implementation while any
resumable pinned task names it, since removing it under those pins creates dead tasks. Once none
remain, revert this support before the earlier composed readers and cache contract; no schema,
metadata or image rollback is needed. The writer is stopped first (see Composed LSP adoption);
restore retained legacy template links and images before removing readers (a replaced task's
link comes back from its `env_template.replaced` event, see Composed LSP adoption), and never
downgrade metadata on a body without its legacy installers.

Deploying the environment-image build changes no schema, metadata or reference. A task verified
before it keeps its pinned launch image, but its readiness is withdrawn until the final
verification runs again, because the composed tag now derives from the environment image and
readiness compares it with the retained reference's tag. Reverting returns contract-2 builds to
the pasted body and withdraws readiness of tasks verified under it the same way.

## Composed LSP adoption

Step `01-declare-deps` writes `declaredDeps.lspInstallContractVersion = 2` only for a new
environment: no template is linked to the task when apply runs. The decision is made once. A
template that exists keeps what it stores (absent stays absent, 1 stays 1, 2 stays 2) whatever the
task's form says, and a stored value that is not absent, 1 or 2 is refused before any write.
Replacing an absent/1 template with 2 is a separate, explicit action that only a person's tick on
step 01's form performs (see Replacing a legacy template below).

The switch is on. It was off for a while because the composed build once re-ran the environment
body in a context holding only its Dockerfile, and a body that copies project files (the
generated `COPY composer.json composer.lock ./` when dependencies are preinstalled) failed there
with "not found" (MEASURED on a live PHP environment). Contract 2 now builds on the environment
image instead (see the composed image section).

A new environment gets 2 when every condition holds. They are checked cheapest first, and a failed
one reads nothing further:

- `COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION` in `lsp/composed-adoption.ts` is true.
- The task's CLI supports LSP, and the effective server selection is not empty and holds only
  `intelephense` and `intelephense-extended`, the one recipe with a verified composed layer. A
  repository's saved selection wins over the form, an empty one included. Any other server or
  alias keeps the task legacy.
- The task's form did not tick `keepLegacyLspInstall`. It is read as `=== true`, because a parked
  form is frozen and may lack the field.
- The task's run list passes `composedLspRunListEligible`. run_app and a pinned definition without
  the final step do not.
- The providers the task can use for CLI work reduce to one enabled Claude Code provider: the
  resolved task default, the per-step choices in `task_step_cli_choices`, the summary CLI and, unless
  the task ignores saved preferences, the user's explicit saved step preferences for steps in the
  run list. The set is a superset of what resolution can pick, so a doubtful case stays legacy.

The form shows `keepLegacyLspInstall` ("Install language servers in the environment image") only
when detect finds the task's run list and providers adoptable and either there is no repository
selection override or that override supports adoption. Without an override the editable picker can
make any suggestion adoptable, so mixed and empty suggestions must offer the opt-out too. The copy
explains that separate installation applies only to supported PHP-only selections; apply still
decides eligibility from the submitted selection. A fixed incompatible or empty repository override
keeps the opt-out hidden, since picker edits cannot enable adoption. Reused prior-task form values drop the field
(`reconcileStaleDeps`), so each task derives its own default and an opt-out is never inherited;
Auto-continue therefore adopts. An environment that is not adopted writes no contract key, so its
template hash and image tag are those of the legacy path. Once the cheap checks pass, step 01 logs
the decision with a closed reason: `run_list`, `providers`, or none when adopted. The decision is
repeated inside the transaction that inserts and links the row, under the task row lock (see Provider
lock), from the task row's CLI read under it. A task with no own CLI uses the oldest enabled provider
among the provider rows that decision reads (`composedLspAdoptable`), never the CLI resolved when
the step started: provider rows are written without the task lock, so that value can be stale. A
choice, default CLI or provider change that landed in between demotes the new row to the legacy
variant, stored without the key. `appendStepWarning` also records the demotion on the step, so the task page shows why the environment uses legacy installation. Apply also refreshes LSP capability
(`cliSupportsLsp`) from the task row and provider rows it reads at apply time (a null own CLI
resolves to the oldest enabled provider, as at detect), rather than trusting the flag detect
computed, so a default or provider change after detect is honoured. Replacement re-evaluates
capability the same way under the task lock.

Replacing a legacy template. A task linked to a stored absent/1 template (it ticked the opt-out,
or it was created while adoption was off) can move to 2 from step 01's visible form. The checkbox
`replaceLegacyLspInstall`, unticked by default, is shown only when detect finds the linked template
absent/1 and the adoption conditions above hold for the default selection
(`decideLegacyLspReplacement`: the same rollout constant and predicates, and the provider lock is
mandatory because a contract-2 link restricts dispatch at once). A plain Retry of 01 stops at the
form; no route or page offers the action. Only a person ticks it: 01 lists the field in
`humanOnlyFormFields`, and the runner drops listed keys from the task's pre-answers for the step and
from reused prior-task values before they are overlaid or auto-submitted, and from job-carried values on redelivery. Saved answers are durable owner decisions: a running or CLI-wait redrive keeps them intact, and a redelivered job cannot replace them. The stalled-sweep control seeds a pass interrupted after submission, redrives the unchanged running row and proves the saved tick still commits replacement. Thus a task-type preset,
prior-task reuse and auto-continue never replace a template. Apply re-decides from the submitted
form and never trusts detect. A refusal throws `ComposedLspReplacementRefusedError` (code
`composed_lsp_replacement_refused`, closed `reason`: `rollout_off`, `cli_unsupported`, `selection`,
`run_list`, `providers`) before any write, and again inside the transaction below, where it rolls
the inserted row back. The `selection` reason instead raises `ReopenStepFormError` with a notice: changing the dependency selection and ticking replacement together re-parks the form for review rather than failing the step. It opts into `reuseFormValues`: the runner uses the existing reuse reconciliation hook and form-default overlay to preserve the refused dependency, version, container and database edits as defaults. Human-only fields reset, and the notice explains that the replacement tick must be chosen again. Saved answers are cleared for the new decision, which requires a fresh submit.

On acceptance one transaction inserts a NEW template row, locks the owned step (status and rerun generation), then takes the task row lock (see Provider
lock), checks owner, epoch, live/nondead status, current step and round, and decides again from the task's current CLI (the oldest enabled provider when it has none)
and choices, links only the acting task to the
row and writes a `task_events` row `env_template.replaced` with `sourceTemplateId` and
`candidateTemplateId`. The row holds the form's deps plus contract 2 and no Dockerfile, so 02
renders it: the generator emits the installer block only when the contract is not 2, so no stored
body is ever stripped or edited, and an edit made to the old body is not carried over. The old
row, hash, image and other links are not written; the key is part of the hash, so the new row
never equals the old one. The default image tag of a contract-2 row ends in the first 8 characters
of its id: template names are not unique (every row a task creates is named `task-<id8>`), so a
same-named row would otherwise re-point the old image's tag, and a forced removal by tag would
delete the wrong image. A legacy row keeps the name-only tag unless another row already holds it
or an older row has the same name (step 03 detect looks): a fork is named for its task, so one
forked from the row created for that task has that row's name, and a build under the name-only
tag would move the source row's tag onto the fork's image; its default then ends in its id too.
Age decides, not the saved tag, because the source row may hold none (not built yet, or
re-declared by step 01) while its own build form, shown before the fork, offers the name-only
tag. A contract-2 row built before
this rule keeps its stored tag until step 03 rebuilds it, which moves the tag and removes the
superseded image by id.
Retrying dependency declaration sets the existing template to `pending` and clears its hash and tag even when the dependency values and saved Dockerfile are unchanged. Step 02 restores the same hash and step 03 builds because the row is no longer ready; the old image id stays available for cleanup. Both contracts take this path. A control drives 01 → 02 → 03 with a fake Docker runner and pins that the contract-2 default tag is identical before and after, while 03 calls the build and records its new image id. This rebuild is not caused by the id-suffix tag rule, so that rule and the existing invalidation behavior remain unchanged. The reported legacy reuse was not reproduced on the same-row path; step 02 can separately relink onto an already-ready hash match, which has its own reuse controls. No real image build is needed for this control.

The task picks the replacement up on that Retry: it resets 01 and every later step, so 02, 03, 04,
01b and 01b1 build and verify the new row. Other tasks keep what they link, and a task that is
not retried stays on the old row. The old row can end up unlinked, so repository delete also
tears down a repository's templates that no task links.

Provider lock. A task whose template is contract 2 can launch only a provider that holds a
retained effective composed image. A switch is refused with 409 `composed_lsp_provider_locked` on
the step-CLI choice route and the summary CLI route, and a fix-round choice is refused with
`FixRoundCliLocked`, whose message the escalation gate shows; the gate offers only providers the
lock accepts. `fixRoundOptionProviders` remains an advisory read: it holds no lock across a human decision. The transactional writer re-reads under the task lock and refuses a choice that became incompatible. The task detail exposes `cliProviderRestrictions`, per-provider `{ code, message }` refusals from `composedLspProviderRestrictions`, the same pure decision the locked writer uses. Both derive the retained-image set from `composedLspAllowedSet`, as dispatch does; an effective image anchors the provider row instead of a conflicting task default, while before the first image the task default still anchors the one-row rule. Web gates on the reason code, even when its display message is empty. The task page disables and annotates those options in summary, default, role and seat pickers; the server remains authoritative. `@haive/shared/composed-lsp-provider-lock` allows exactly one enabled
`claude-code` provider. The dispatcher refuses the rest of the way: `composedLspProviderIds` holds
the providers with an effective reference, a preferred provider outside it returns a skip plan
with a named reason (the user's saved pick is the one exception, below), and with no preference the
choice floats only inside the set, so no capability gap falls through to another CLI. A prior or
verifying reference does not count. Before the first
build makes any reference effective, the set is the lock's verified providers, so the environment
steps that build the image, and their AI repair, can run; LSP readiness stays false until then. A launch follows the same rule: until some provider holds an effective reference the task's CLI launch uses the provider sandbox image, as a legacy task does before its environment is built. A skipped 04 keeps this fallback for later work: Skip is the user's explicit choice and LSP readiness stays false, since only a matching completed 01b1 establishes it; refusing every later launch would turn Skip into a dead end. Once an effective reference exists, a changed input, a vanished image, an unverified provider or a changed provider is refused. Work is refused, never moved to another CLI (a saved pick, below, is skipped and said so), and LSP is never dropped silently.

A saved pick is skipped, not refused. The one preferred provider the dispatcher does not refuse is
the user's saved user-wide choice (`user_step_cli_preferences` and `user_step_cli_role_preferences`,
`explicit = true`: the "Also for my later tasks" rows). A locked task meets one only because it was
saved on another task after this task locked: adoption refuses a task whose saved picks name a CLI
the lock does not allow, and the lock refuses a switch here, which is where a pick is remembered.
`resolvePreferredCli` returns `savedPreference` (`{ taskProviderId }`, the
task's own CLI) on those two saved returns only. A task that sets `ignore_saved_step_clis` honours
no saved row, so none carries it. A task choice
(`task_step_cli_choices`), a fix-round choice, a round provider and the task's own CLI never carry
it, so they stay refused, never moved. Every dispatching caller passes it on as
`DispatchRequest.savedPreference`; a request that does not say where its pick came from keeps the
refusal, so a caller that forgets fails closed. For a saved pick outside the set `resolveDispatch`
drops the preference: it prefers the task's own CLI when the set holds it, otherwise the choice
floats inside the set as with no preference. The skip comes before the pick's own state is read: a
switched-off saved pick the lock skips is neither refused nor held on, while a switched-off task
CLI that replaces it is refused as disabled and the step hold parks on it. A pick that is not saved
keeps the disabled check first. The skipped pick's effort level is dropped with it:
levels are per-CLI scales, so the substitute runs at its provider's configured level, else its
scale's maximum, as a step with none saved does, and the enqueue payload carries no effort either.
The plan carries `skippedSavedPreference` (provider id and label); after the enqueue the caller
appends one sentence naming the skipped and the running CLI to `task_steps.warning_message`
(`noteSavedCliSkip`; `appendStepWarning` is one UPDATE that adds the text once, so a retry warning
written beside it is never overwritten). The sentence is display copy and nothing may key on it. The
step recap forwards the source so it runs on the substitute and writes no sentence: its step's own
dispatch already did. `resolvePreferredProvider` (`@haive/shared/cli-preferred-provider`) is the decision alone: the
provider the dispatch goes on with and the pick it skipped, the disabled provider it refuses, or the
lock's refusal. `resolveDispatch` and `providerHoldFor` (`task-queue.ts`) both call it, so the hold
parks on the provider the dispatcher would refuse, never on a saved pick it skips. The hold reads
the lock's set (`lspDispatchState`) only when `savedPreference` is set, since only a saved pick can
be skipped. The persona pin check (`personaProviderNameFor`, `task-queue.ts`) asks the same
function, so on a composed task it names the substitute that will run, for an enabled and a disabled
saved pick alike. The api readers parse the retained image references with the shared parser
(`@haive/shared` `composed-image-references`); a task whose `composedLspImageRefs` pin is malformed
is logged by id only and left on its pre-lock view in the listing, the task detail, the step cards and the disable preview, so it can still be opened and stopped. The task detail separately keeps coded picker restrictions for the known contract-2 task, using the writer's conservative pre-image rule; this does not change those read-only fallback views. Dispatch stays strict and refuses
it.

A composed task whose lock set has members but none enabled, with no saved or own CLI to hold on,
fails rather than parks (owner decision 2026-11-26). Its reason names the disabled members by display
label, at most five plus "and N more", and says to re-enable one in CLI providers and Retry; a set
whose members are all deleted keeps the generic reason, since nothing is left to name. A disabled
own or saved CLI still parks on its hold, as above.

The rule and what it guards change in different transactions, so one lock orders them: the task row,
taken `FOR NO KEY UPDATE` by `lockTaskForComposedLsp` (`@haive/shared/composed-lsp-provider-lock`).
Every writer of a provider choice takes it, reads the task's CLI and its template's contract again
inside it, and only then checks and writes: the step-CLI choice write (the step card and the CLIs
tab), the summary CLI route, the model-health default rewrite that the step-CLI route makes with its
choice, the fix-round choice, and onboarding skill verification's repair/regeneration pick. The API, skill gate and fix-round gate use `writeLockedStepCliChoice`; the fix-round gate retains its capability checks and typed refusal. So do both writers that give a task a contract-2 link, step 01's
replacement and its new-environment adoption. Whoever takes the lock second sees the first one's
committed write: a switch is refused 409 `composed_lsp_provider_locked`, a replacement is refused
`providers` and its inserted row rolls back, an adoption stores its row without the key. Step 02's
merge of a candidate onto a row with the same dockerfile hash relinks a task to the same contract
(the key is part of the hash), so it takes no lock; neither does its fork of a row other tasks
link, which inserts the row and then links the task in one transaction and carries the row's
declared deps. The lock is NO KEY UPDATE, not UPDATE, so the foreign-key checks of inserts
(events, choices, invocations) are not blocked.

Lock order, outermost first: the repository (its task key, then its row), the task's step rows in
one id-ordered batch, the task row, then leaf rows (provider rows and step rows through foreign keys,
saved preference rows, the template row, task events). Step 01 inserts its template row before it
takes the task row: the insert takes a share lock on the repository row, and a repository delete
holds that row and then asks for task rows. The writers of provider rows (`lockLoginSet`, the grok
credential refresh status write, `markProvidersReady`) never take a task or step row. A task insert naming two providers takes both of their key-share locks in id
order before the insert, so it matches those writers. One inversion remains: deleting a provider
holds its row and then needs the task rows its SET NULL rewrites, while a holder of the task row
needs that provider's share lock (the choice inserts through their foreign key, the summary
route's update); Postgres aborts one of them (`40P01`) and the state stays consistent. A top-level choice/summary transaction retries that SQLSTATE once, re-reading its inputs on the new transaction. A supplied transaction handle reports busy after its first failed savepoint: rolling back a savepoint cannot release the outer task lock. Only the caller can retry that outer transaction. The retry logs the original deadlock as its cause, and an exhausted busy error retains the cause too. A second deadlock, or a selected provider lost before the retried write, returns `composed_lsp_write_busy` with retry guidance. The API maps this to 503 `composed_lsp_write_busy`; a raw deletion-side `40P01` answers 503 `transaction_retry_required`. Both carry `Retry-After: 1` and `retryable: true`. A persistently disabled provider instead raises `cli_provider_disabled` (API 400); onboarding skill verification catches that code and re-parks its decision form with a notice instead of failing with a concurrency 503. Other SQLSTATEs and prose never trigger a retry. Real-Postgres controls cover contention and both deadlock victims, including rollback of the aborted side. Saved
preferences are user-wide, so a remembered pick made on another task is not ordered against this
task's decision.

Rollback. Set `COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION` to false: new environments stop adopting,
while templates already at 2 keep being carried, generated and read, so running tasks are
unaffected. Keep the readers, the lock and verification until no task links a contract-2 template.
Never set absent or 1 on a body whose installers were skipped.

Undoing one replacement needs no migration. It keys on the task's CURRENT link, never on the
candidate the event names: step 02 can merge the candidate onto an existing row with the same
dockerfile hash and delete it (`02-generate-dockerfile`, the dedupe relink), and that merge writes no
event, so the candidate's id may no longer be what the task links. The old row is the event's
`sourceTemplateId`:
`SELECT payload FROM task_events WHERE task_id = <task> AND event_type = 'env_template.replaced'
ORDER BY created_at DESC LIMIT 1`. One statement then reads the task's current link, confirms it is
contract 2 and moves it, so nothing can change the link between the read and the write:

```sql
UPDATE tasks t SET env_template_id = <sourceTemplateId>, updated_at = now()
  FROM env_templates cur
  WHERE t.id = <task> AND cur.id = t.env_template_id
    AND cur.declared_deps ->> 'lspInstallContractVersion' = '2'
  RETURNING t.id, cur.id AS replaced_link;
```

Go on only when exactly one row came back. Zero rows means the task links a legacy row or none (an
earlier undo ran, or the replacement never reached the link): stop. A second run therefore changes
nothing, merged or not. Then Retry step 02, not 01: 01 re-declares the linked row from the form and
may rewrite it in place, while 02 keeps the saved body and 03 reuses the ready image. After a merge
no abandoned row exists: the row the task linked belongs to every task that links it and is not to be
deleted. An unmerged candidate, once built, stays unlinked with its image until its repository is
deleted; delete a template by hand only when `SELECT count(*) FROM tasks WHERE env_template_id =
<that id>` is 0. Never set a row's key to absent or 1.
Switching `COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION` off also stops the replacement offer and its
acceptance; tasks already replaced keep contract 2 and its readers.

## PHP database drivers in generated environments

For non-DDEV environments that install PHP, `02-generate-dockerfile` installs the
version-matched database extension beside `php<v>-cli`: `sqlite` selects
`php<v>-sqlite3`, `postgres` selects `php<v>-pgsql`, and `mysql` or `mariadb`
selects `php<v>-mysql`. These use the same normalized/floored PHP version and apt
source as the interpreter, including the Ubuntu ondrej PPA path.

`01-declare-deps` already reads root `composer.json.require`. That reader also
maps `ext-pdo_sqlite`/`ext-sqlite3`, `ext-pdo_pgsql`/`ext-pgsql`, and
`ext-pdo_mysql`/`ext-mysqli` to the three fixed package suffixes. It persists a
sorted, deduplicated `phpDatabaseExtensions` only for selected non-DDEV PHP
runtimes with such requirements. Requirements may add drivers beyond the declared
database. `require-dev` is outside this detector's scope. No extra manifest read
or general extension detector is added. DDEV still owns its PHP and database;
its Dockerfile and declared-dependency identity are unchanged.

Deployment does not rewrite saved Dockerfiles, mark existing PHP templates stale,
or force a rebuild. `envTemplateHash` hashes saved Dockerfile text plus canonical
declared deps, rather than generator source. Rendering the corrected Dockerfile
changes that hash, but a saved Dockerfile and matching prior-task form text remain
reusable when their declared deps match. Rebuilding an old saved body alone will
still build the old body. To update one, submit the corrected Dockerfile and
rebuild it. A new Composer-driver key discovered on dependency declaration takes
the existing changed-deps path: invalidate the old body/image, or fork the row
when other live tasks share it, then regenerate and build. There is no schema or
generator-version migration.

Onboarding has no environment-image build step. `01-env-detect` and
`02-detection-confirmation` discover/confirm the stack, while
`04-tooling-infrastructure` configures tooling. The built-in workflow includes
`01-declare-deps`, `02-generate-dockerfile`, `03-build-image`, and
`04-verify-environment` as its unfiltered environment prelude. Declaration and
Dockerfile review need form answers unless auto-continue can reuse a completed
task's answers (or explicit pre-answers exist); build and verify opt into default submission
under auto-continue and reuses an existing ready, present image unless forced.
Non-DDEV run-app tasks also use generation/build; DDEV run-app tasks instead use
`01c-ddev-env`. The composed sandbox reads the ready template's saved Dockerfile.

Undo: revert the code commit. No schema/data rollback is needed. Already-built
images keep their installed modules; remove the package from the editable body
and rebuild only if removing it is desired. The optional declared-deps key is
ignored by the older generator.

## Checkout replacement and interactive sessions

A checkout rebuild suspends interactive mounts before the host directory is renamed; see
[Repository refresh](repository-refresh.md#interactive-mounts-at-replacement).
This stop path is distinct from repository/task deletion: it never removes `/udata`, extensions
or provider authentication volumes. It gives code-server ten seconds to flush hot-exit state,
removes the container and verifies absence. A Docker failure defers replacement. Hot-exit state is
retained for review, not permission to save old buffers into rebuilt files automatically.

A changed stamped inode requires identity repair. Legacy unstamped mounts and device-only
remount differences are kept. No replacement history is recorded. Identity repair uses ordinary
runner recovery, including during a running step; a stale stamped Editor is removed even if held.
An unreadable Docker identity label keeps app/Editor runners; DDEV raises the retryable
`RunnerProbeError`. An unreadable filesystem identity still refuses admission without removal. Existing workspace/spec rules remain.
Removal uses `-v` for anonymous volumes; named Editor hot-exit, extensions and auth volumes
survive. See the repository topic for bounded defer codes and deployment.

## Owned invocation cleanup

`DockerRunOpts.supervision` selects the opt-in `owned-container.ts` branch of the shared runner.
It requires an explicit valid nondefault install id, places that exact `haive.install` label on
the container, rejects a conflicting label, and uses that install's CLI name family. Production
omits this option and keeps the original run/create, timeout and cleanup paths. A supplied
Docker deadline without owned supervision is refused before create; it cannot fall through
to the legacy lifecycle, whose setup phases have independent timeouts. The actual
production boot/shutdown reaper is pinned to exclude a labelled nondefault benchmark install;
its default-install legacy-unlabelled behavior is unchanged.

The owned branch creates once, records the complete container ID, connects requested networks,
and starts the selected process once. It forwards raw buffers before the shared StringDecoder,
plus successful stdin-write/finish and attached-client close events. One supplied monotonic
deadline bounds create/connect/start, including all preparation time already spent by the kernel.
Pre-create cancellation sends nothing; cancellation after create cleans that resource without
starting it. A failed or unacknowledged create is never silently retried.

Cleanup positively matches the recorded ID/name AND install label from successful `docker ps -a
--no-trunc` listings. It refuses unowned/replaced/renamed resources. Docker failure, malformed
records, unknown states or unverified client death are unknown, never absence. It sends SIGTERM,
awaits bounded force removal, escalates failed removal with SIGKILL and another bounded removal,
then verifies absence by both exact ID and exact name listings. Attached Docker clients use their
own process groups under supervision, escalate SIGTERM to SIGKILL, and await close with a bound;
a missed close is explicitly unverified. Every command has an injectable cleanup bound plus
process-death grace, and the number of cleanup commands is finite. Cleanup evidence accompanies
success and failure; it cannot replace the model's exit, answer, usage or error.

This owns the invocation container and attached client only. It does not make production's
wrappers, cache, auth, gateway or volumes observation-private; a production `createSandboxSpawner`
with its ordinary mounts is not an isolated benchmark runtime. The opt-in `resources` option of
`runInSandbox` (see [Benchmarks](benchmarks.md#s3-d1-observation-runtime-resources)) supplies one
observation's own wrapper volume and path, cache volume, network, caps, labels, sized tmpfs and
`--pull never`, refuses every other volume, bind, socket and network, and awaits the
wrapper/extra-file/capture cleanup. Without it the wrapper/capture/gateway cleanup stays
fire-and-forget. No volumes are removed by this new container cleanup.

`test/owned-invocation-docker.test.ts` is a manual offline acceptance, skipped by default and
explicitly exempted from the database/Redis GATED list. Run with
`OWNED_INVOCATION_DOCKER_TEST=1 pnpm --filter @haive/worker test test/owned-invocation-docker.test.ts --maxWorkers=2`.
It first inspects locally present `node:26-bookworm-slim`, skips if unavailable, never pulls or
builds, and uses only random test-install-labelled containers with no volumes or dev-stack
interaction. The recorder verifies UTF-8 stdin delivery, removal and survival of a separate
same-test-install decoy. Fake-Docker controls additionally prove foreign-label refusal. The
real local child death control needs neither Docker nor a model.

Deployment/rollback: no schema or data changes. Existing production invocations retain their
policy. Settle any opted-in callers before removing their supervisor support; retain observations
and recovery metadata. This code alone does not enable benchmark execution.
