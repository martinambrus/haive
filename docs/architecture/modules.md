# Modules

A module is a package named `@haive/module-<id>` (a workspace folder under `modules/<id>/` or
`external-modules/<id>/`) or
`@haive-module/<id>` (published to the registry; `modulePackageId` in `@haive/shared/modularity` is
the one rule: `gen-modules` refuses a package that exports `./manifest` under any other name, and both
loaders refuse at boot a manifest whose id does not match its name), whose
`package.json` exports `./manifest` (which may also declare integration providers and categories, see
[Integrations](integrations.md)) and optionally `./execution-predicates` (api and worker, schema-only),
`./routes` and `./integrations` (api, the executors of
those providers), `./steps`, `./ensure-schema`,
`./jobs` and `./teardown` (worker), `./web` and `./dashboard` (web). `scripts/gen-modules.mjs` turns the installed
ones into five gitignored registries (`packages/api/src/modules.generated.ts`,
`packages/worker/src/modules.generated.ts`, `packages/web/src/generated/module-pages.ts`,
`module-dashboard.ts` and `module-task-tabs.ts`) plus `packages/web/src/generated/modules.json`, the web parts it compiled in (id,
package, source, version, parts), which the web production image ships at `/app/packages/web/modules.generated.json`
so a build can read back what an image carries; and the `dev`, `build` and `typecheck` scripts of the api, worker and web run
it first, as do the `test` scripts of the api, worker and web.
Because Tailwind skips ignored clones under a glob, `globals.css` imports the generated
`packages/web/src/generated/module-sources.css` with one concrete `@source` directory per
selected external module that exports `./web` or `./dashboard`. That directory is
`external-modules/<id>/src`, so a module's web sources must live there; classes elsewhere are not
scanned.
The web's `dev` script then runs `scripts/web-dev-cache.mjs`, which drops Turbopack's dev cache
(`.next/dev/cache/turbopack`, kept in the `haive_web_next` volume) whenever the generated files
changed since the cache was written. Turbopack keeps a failed resolve: a pull that made
`globals.css` import `module-sources.css` reached the running server before gen-modules wrote the
file, and every CSS page answered 500 across restarts until `.next` was wiped (T1001, measured). A
restart now recovers; a restart with unchanged generated files stays warm.

Compiled module pages receive the host's `MarkdownView` component through `ModulePageProps`
from `@haive/web-kit/host`, alongside `api`, `moduleId` and `path`. Pass this component to
module prose views rather than importing the host application or adding another Markdown
renderer. The statistics report uses it for its coverage note.

The integration settings and admin cards identify a provider's contributing module and live
provider state separately from its configured switch; see [Integrations](integrations.md). A
provider enabled by configuration can still be unavailable because its module is deactivated.

Admin activation and ordinary deactivation write their audit row in the same transaction as
the module change, and log after commit. Urgent deactivation records `module.deactivate`
with mode `urgent` in the transaction that stamps the module, before stopping dependents;
the subsequent Stop rows remain best-effort. Teardown commits its `module.teardown` row before
it enqueues the job, with no transaction open during the enqueue: an audit refusal queues nothing,
and a rejected or id-less enqueue deletes that one row by id (a failed delete is logged). A Redis
reply lost after the job was added also deletes the row, so that rare teardown runs without one.
An enqueue deadline instead keeps the audit and answers 503 `queue_outcome_unknown`, saying the
action may still complete and is safe to retry. The
partial-purge row after an irreversible database drop remains best-effort.

## Task-page tabs

A module can declare optional `taskTabs` in its manifest. Each descriptor has exactly
`{id, label, component, taskTypes}`. `id` and `component` are local keys of 1–64
characters: a lowercase letter followed by lowercase letters, digits, underscores or
hyphens; prototype names are refused. The label is nonblank, on one line and at most
80 characters. Tab ids are unique within the manifest. `taskTypes` is a nonempty,
duplicate-free list of this manifest's own local task-type seed slugs, never stored
namespaced slugs. Multiple tabs may select the same seed. For example:

```ts
taskTabs: [{ id: 'results', label: 'Results', component: 'results', taskTypes: ['analyze'] }],
```

The module's existing `./web` entry keeps its default page map and may add a named
`taskTabs` map. `component` is a key into that map, never an import path. A tab-only
module exports an empty default page map. `ModuleWebExports` from
`@haive/web-kit/host` describes both exports. Each tab component receives
`ModuleTaskTabProps`: `{moduleId, taskId, api, MarkdownView}`. Use the host's `api`
client so requests share its session refresh, and its `MarkdownView` for prose.
Keep browser exports and their imports safe during server rendering; first renders
must be deterministic, with browser operations and requests in effects or handlers.

`GET /modules` expands selectors through `moduleTaskTypeSlug` and returns declarations
only when `compiledWeb` is true for that viewer. Deactivated and missing modules are
omitted as above. The task page also requires a compiled loader, the current route's
loaded task, an exact stored `task.type` match and ownership from
`moduleIdOfTaskTypeSlug`. Including a module step in a builtin or admin run list does
not grant its tabs. Completed and failed tasks retain eligible tabs without a worktree.
Old modules and older API responses without `taskTabs` add nothing to the tab strip.

The generated `module-task-tabs.ts` registry holds lazy `() => import('<pkg>/web')`
loaders only. Tabs use the existing `web` image part and channel rebuild policy; page
and dashboard registries keep their existing bodies. Only the selected tab mounts,
keyed by task, module and tab. A host error boundary and Suspense contain missing
exports, import rejection and render errors; Retry creates a fresh lazy loader and
boundary. Async request and event-handler failures remain the module's responsibility.
This boundary isolates rendering failures, not trusted module code's authority.

Selection stays in page state and defaults to Steps. An ineligible selection falls
back to Steps immediately, including while a route change still holds the previous
task. The module list uses the existing fetch-on-mount hook, with no periodic or
focus refresh. Already-open pages may retain a stale tab after deactivation; the
module's routes still refuse it. Reload reads current visibility.

After editing web-kit or module browser sources, run `pnpm docker libs` to rebuild
web-kit and module exports, then regenerate through the host's normal scripts. These
exports point at compiled output, so editing source alone is insufficient. The web dev server
regenerates its registries only when it starts (`gen-modules.mjs` runs from the web `dev`, `build`, `typecheck` and `test`
scripts), so a dev stack that pulls a change adding a registry, or installs a module with a new `./web` export, needs
`pnpm docker restart web`. A module's
tab declaration is part of its compiled manifest, which the api reads once when it starts, so a changed declaration
needs `pnpm docker libs` and then an api restart (`pnpm docker restart api` unless its log shows the watcher reloaded); an open
task page shows it after a reload. Published
compiled web changes need a web image build. Deploy host support before modules that
consume the new props; no database migration is needed. An older host strips the
optional manifest field and shows no tab, so reverting the slot or its declaration
leaves historical tasks and module data intact.

## The four states

Two things move independently: whether the code is **installed** (a rebuild moves it) and whether the
module is **active** (`modules.deactivated_at`, a live flag that needs no rebuild). The worker's boot
records every module it loads in `modules` and is the only writer of `missing_at` (`syncModuleIntent`,
`worker/src/modules/intent.ts`): it stamps it on every recorded row it did not load and clears it when
the module loads again.

- **Installed, active.** `pnpm module add <id>` and a rebuild. Everything runs: the module's api
  routes at `/m/<id>`, nav and pages, settings, dashboard widget, worker steps, jobs and database.
  A module whose manifest sets `apiRequiresAdmin` is listed for a non-admin with
  `compiledWeb: false`: its compiled pages answer not-found and its compiled dashboard widgets do not
  render for that user, while its declared pages without data endpoints still do. An admin's save of
  its settings (`PUT /modules/<id>/settings/<kind>`) records `module.settings` with the names of the
  fields that changed, never their values, since a module's setting can hold an API key; the
  instance's own switches (`PUT /admin/config/*`) record `config.<name>` with the values before and
  after. Saves of one switch, or of one module's settings kind, run one at a time under a
  transaction-scoped advisory lock (`admin-config:<route>`, `module-settings:<id>:<kind>`), so each
  row's `from` is what the save before it left; a save that waits longer than 30 s answers 503. The
  read and the audit row share that one transaction's connection, but the values live in Redis, which
  no rollback reaches, so the row goes first: it is written inside a savepoint before the first value,
  and a row that cannot be written fails the save with nothing changed. A save that fails after writing
  some fields rolls the full row back, records the fields it wrote with `partial: true`, and then
  fails. A commit that fails after a value was written still leaves that change without its row.
  Audit rows are stamped with `clock_timestamp()`, the moment they are written, not when their
  transaction began.
- **Installed, deactivated.** The Active column on `/admin/modules`, or `PATCH /modules/:id` with
  `{"active": false}` (admin; audited as `module.deactivate`). It is refused with 409
  `module_tasks_open` while a live task's run list names one of the module's steps or its type is one
  the module seeded; the answer lists up to `MODULE_DEPENDENTS_CAP` (200) of them, each with the step
  it is on, and says `capped` when more exist. The page shows that list and offers **Turn off now**,
  which sends `{"active": false, "mode": "urgent"}`. Urgent mode stamps `deactivated_at` under the
  module row's lock, then stops every task that is in one of the module's steps, listed or not, with at most
  `URGENT_STOP_CONCURRENCY` (4, injectable; the ten-connection API pool keeps six
  connections for unrelated requests even when Stops wait on step rows) independent Stops in flight: each
  stop commits on its own (the Stop button's `supersedeLiveRuns`, failing the task as stopped by an
  administrator), then the task's sandboxes are killed, then a `task.stopped` event (reason
  `module_deactivated`) and a `task.admin_stop` audit row are written. A step waiting on a form has
  nothing to stop, so that task is left, as is every task elsewhere in its run list: those fail when
  they next run one of the module's steps. The answer reports `stopped` (with `killError` when,
  after the stop committed, the task's sandboxes could not be listed or a created, running, restarting or paused sandbox was still listed 3 s after
  a failed removal, and `eventError` when the event or audit write failed), `left` and `failed` (only
  a stop transaction that threw); the page shows the counts and names each
  task it could not stop or whose kill or record failed. Results retain dependent-list order.
  Settlement enqueues begin together after every Stop attempt has finished, outside transactions;
  their existing two-second queue deadlines overlap, so a Redis outage adds one wait rather
  than two seconds per dependent. Durable stop-settle requests retain sweep recovery for
  unknown or refused enqueues. A failed task Stop does not prevent other dependents being tried. The code stays loaded: its api routes and
  settings answer 404 (a non-administrator asking for admin settings, or for the api routes of a module whose manifest sets
  `apiRequiresAdmin`, gets 403 first, whatever the module, before the activation read), `GET /modules` leaves it out (nav, pages, dashboard widget; compiled module
  pages and widgets render only for modules that list names) and the composer palette drops its steps.
  The worker neither ensures the schema of nor starts any job of a module that is deactivated when it
  boots (so a restart after Tear down leaves the dropped schema dropped; it reads the deactivated set
  at the schema step and again right before starting jobs, and holds back the union), and a reconcile
  every 15 s
  (`MODULE_JOBS_RECONCILE_MS`, `modules/loader.ts`) stops the jobs of one deactivated since. A stop
  still running after `MODULE_JOB_STOP_WAIT_MS` (10 s) is logged once and left running: the pass goes
  on with the other modules, a later pass or the shutdown waits on that same stop instead of calling it
  again, and the module counts as running until it ends. Once the module is active again, the next
  pass ensures its schema and then starts its jobs, once. A reactivation still running after
  `MODULE_JOB_START_WAIT_MS` (10 s) is logged once and left running: the pass goes on, no later pass
  starts the module again meanwhile, and a late success counts as started (until the deadline of a
  job start, below), so a pass that sees the module deactivated by then stops it. A failed
  ensure or start is tried again on the next passes, at most `MODULE_REACTIVATION_ATTEMPTS` (3) per
  reactivation; after the last one the worker logs an error and its report marks the module failed
  (below), until a Retry or the next deactivation and activation. A pass sees an activation by the
  module row's `updated_at` too, which every activate, deactivate and Retry moves: when the stamp differs from the previous pass's (the first pass only records
  it), the module counts as activated again, so its attempts start afresh, a start still running from
  before is not counted if it fails, and a module that is not running its jobs is tried again. A
  deactivation and activation that both fall between two passes are seen this way; any other write
  to the row does the same to an idle module. Activating a module also runs a pass at once: the api
  publishes its id on `MODULE_ACTIVATED_CHANNEL` when the activation has committed (never awaited, so
  a Redis outage cannot fail the request), the worker's `startModuleActivationWatch` hears it and its
  `ModulePassScheduler` (`modules/pass-scheduler.ts`) starts the pass without waiting for the
  interval. A request that arrives while a pass runs makes exactly one more pass run right after it,
  since the activation may have committed after that pass read the rows, and the 15 s interval stays
  as the fallback for a message that never arrives. The worker's report in Redis
  (`MODULES_LOADED_WORKER_KEY`, read by `GET /modules/loaded`) carries a `runtime` for each loaded
  module that has jobs or an ensure and is not deactivated: `state` (`ready`, `pending`, or `failed`
  once `MODULE_REACTIVATION_ATTEMPTS` are spent), `schema`, `jobs`, `attempts` and the last failure's
  `reason` (through `scrubErrorPaths`, at most `MODULE_RUNTIME_REASON_MAX` = 500 characters). Boot
  writes the report; after that the worker rewrites it, never awaited, when an attempt starts or ends
  and at the end of each pass, only when some runtime changed, and a failed write is tried again at the
  next change; `at` is the last write. A module held back at boot has no `runtime` until the first
  pass. The Active column shows a configured-active module whose `runtime.state` is `failed` as
  **Failed** with the reason and a **Retry**, and one that is `pending` as **Starting** with no Retry;
  it keys on the state, never on the reason, and the page reloads every 5 s while a row that is not
  deactivated is not ready. Retry is `POST /modules/:id/retry` (admin; foreign origin refused): under
  the module row's lock (5 s `lock_timeout`, 503 `module-busy`) it writes a `module.retry` audit row (logged after the commit, as are the `module.drain_cancel` and
  graceful `module.deactivate` rows the loader PATCH writes through `setModuleActive`)
  and moves only `updated_at` in one transaction (404 unknown, 409 `module_inactive` when
  deactivated, a drain left as it is), then publishes on `MODULE_ACTIVATED_CHANNEL`; the changed stamp
  makes the worker's next pass start the module afresh with its attempts reset. The api's loader
  writes each module's settings defaults with `setIfAbsent` (SET NX) at boot and retries only that
  write, per call, while the configuration store is unavailable, so a blip does not end the boot and
  no route is mounted twice (`installModules` runs once). The worker writes its module report only
  after bootstrap, so `GET /modules/loaded` lacks the worker half while the store is down. Boot waits the same `MODULE_JOB_START_WAIT_MS` on each
  module's schema ensure and job start: one still running then is named in a warn and boot goes on to
  `haive-worker ready` without it (a failure within the wait still stops boot); a late ensure is held
  back like a deactivated module, so the first pass ensures it again and then starts its jobs. Until an
  ensure of such a module has succeeded (the late one or a pass's), a step of it that is about to
  start parks instead of failing. The flag is in `modules/schema-ready.ts` and `moduleSchemaWaitMessage`
  (`modules/activation.ts`) reads it after the deactivation gate, so a step of a deactivated module
  still fails its row with that module's own message. The row goes `pending` with the park marker
  (`waiting_started_at`) and a line saying the module's schema is being set up, or naming its
  teardown hook while one runs, or saying the setup failed and is no longer retried once the
  attempts below are spent; a delayed advance every `MODULE_SCHEMA_POLL_MS` (5 s) looks again, so the
  step starts by itself once an ensure has succeeded, and no row fails and nothing needs a Retry. It
  is the pause park (`handleAdvanceStep`, see [Worker restarts](worker-restarts.md)), and a pause wins
  over it. The task's badge reads `waiting: module setup` (told apart by the module step id, never by
  the line), and a park whose tick was lost is re-driven by the stalled sweep. A step already past its start (a form answer, a finished CLI run, a fan-out continuation)
  keeps its row as it is, and only its advance is put off by the same delayed job; a START hands its
  first step to the advance path so the park is written there. The park has no time bound, but
  it ends when the setup is spent (the flag reads `failed`, attempts used up): the next poll, or a
  step reaching the gate, fails the row with the setup-failed words (`moduleSchemaFailedMessage`,
  through the deactivation failure path of `advanceStep`), so the task fails and Retry works once
  the module is reactivated; a reactivation resets the flag first, so it never fails a row. The
  runner is the last gate and reads the flag itself, after every await of the admission block
  (`moduleSchemaNotReady`), rather than taking admission's or START's word: a module step whose
  schema is not ready returns `deferred`, writes nothing and is advanced again after
  `MODULE_SCHEMA_POLL_MS` under the same epoch from both callers, so a reset that lands between
  two reads never runs the step on an unready schema. A boot that skips the ensure of a deactivated
  module marks it the same way, so after Activate its steps wait for a pass's ensure too. A schema
  ensure has a deadline, `MODULE_SCHEMA_ENSURE_TIMEOUT_MS` (10 minutes), over the whole
  setup, the open of the module database included, and a setup that runs out of it counts as
  failed. The database it opened is closed first (which drains for up to 5 s) and only then does the
  setup reject; a database that opens after the deadline is closed and the ensure never runs on it;
  a setup that settles late is ignored and never marks the schema ready. What it leaves behind:
  the module stays marked not ready, so its steps keep waiting; the boot's hold (`bootEnsuresRunning`)
  or the pass's claim (`jobsStarted`, `starting`) is released, so a teardown is no longer refused for
  it; the attempt counts toward `MODULE_REACTIVATION_ATTEMPTS`, so the next active pass ensures
  again, at most three times per reactivation, and after the third the flag reads failed (the worker
  error log, the waiting steps' line and the module's **Failed** state on the Modules tab say so)
  until a Retry, or a deactivation and an activation, tries again. On the server a statement the ensure had already sent ends about half a second after the pool
  closes and its transaction rolls back, since no COMMIT arrives: closing the pool alone cancels
  nothing (measured: a `pg_sleep` backend was still running 3 s after `close()`), so
  `openModuleDatabase` opens every connection of the pool with `client_connection_check_interval`
  = 500 ms as a startup parameter (it needs PostgreSQL 14 or later on Linux, which the stack runs;
  pinned by the gated `module-db-abandoned-waiter.test.ts`). That covers a waiter on the schema
  lock, a statement inside `withSchemaLock`, and whatever a module sends through `ctx.sql` or a
  teardown hook's handle. Haive's internal RAG and global-KB pools (`rag/connection.ts`,
  `global-kb/connection.ts`) open with the same parameter; an external store does not get it, since a
  pooler can refuse a startup parameter ([Global knowledge base](global-kb.md)). Whatever the ensure
  committed on its own stays, so an ensure must be idempotent. A job start has the same deadline: `jobs` that has not
  returned by then counts as failed, with its claim released and its attempt counted as an
  ensure's are. The jobs it starts after the deadline are stopped at once and never count as
  started, though the module counts as running, and a teardown of it is refused, until that stop
  succeeds; a stop that fails is called again by each later pass and at shutdown. Nothing can cancel the abandoned call, so the next attempt can run beside it: `jobs` must
  tolerate a second call while an earlier one is still running (`startJobsWithinDeadline`,
  `modules/loader.ts`). At
  shutdown one deadline, `MODULE_SHUTDOWN_WAIT_MS` (5 s), covers the reconcile pass in flight and every
  module stop together, and the terminal manager's stop runs beside it under its own 5 s bound (it
  refuses a terminal open from the moment it begins, and tears down the session of an open that was
  already in flight and answers it refused; any open that fails after adding its session tears that
  session down), so the queue closes and the sandbox reap still
  run inside Docker's ~10 s grace, and the shared Redis connections get 1 s to quit before they are
  dropped;
  a start that succeeds after the stops began stops itself, and a second signal waits on the shutdown
  already running (a third exits at once). A task type that uses the module, as its source or
  through any step, is
  listed unavailable with the reason `module-deactivated`, and creating a task of it is refused with
  409 `module-deactivated`; the create reads the module rows `FOR KEY SHARE`, so a deactivation running
  at the same moment waits and then counts the new task. A task that reaches one of its steps later, after a Retry or a revive,
  fails that step's own row with a message naming the module, without asking the step's `shouldRun`
  or taking a runtime slot; Retry runs it once the module is active again. All data is kept.
- **Uninstalled, data kept (`Missing`).** `pnpm module remove <id>` and a rebuild. Nothing runs: the
  api and worker do not load it and the web build does not import it. Kept: the `modules` row
  (`missing_at` set), the database `haive_module_<id>` (`-` as `_`) and the Redis settings
  `config:module:<id>:*`. A task type that uses the module, as its source or through any step, is
  listed unavailable with the reason `module-missing` naming the module (by its recorded name, or its
  id once no row is left), and creating a task of it is refused with 409 `module-missing`; this
  reason is checked before `module-deactivated` and before `missing-step`.
- **Purged.** "Purge data..." on `/admin/modules`, offered for a `Missing` module only and confirmed
  by typing its id after the admin-only, read-only `GET /modules/:id/purge-preview` has loaded its
  current integration counts. Loading, failed, incomplete or wrong-target previews cannot enable
  Purge; retry reads again, and closing or changing the target discards old replies. The preview
  counts provider configurations, connected accounts, user write settings, saved account preferences
  (installation defaults included), task overrides and task/repository grants. It is a snapshot;
  the purge returns and audits actual deletion counts, never client-supplied counts.
  It is refused while the api or the worker loads the module, before the worker has reported what
  it loaded, and while a live task (a dead one included) uses it, including a direct integration
  choice or grant that would be deleted. It drops the module database without FORCE (a connection
  still on it refuses the purge), deletes the `config:module:<id>:*` settings, deletes owned
  integration configuration and bindings ([Integrations](integrations.md#module-data-purge)),
  deletes the module's task types no task uses (the others are kept and listed) and deletes the
  `modules` row. The main-store changes and required `module.purge` audit insert share one
  transaction: a refused audit or a module that came back rolls those changes back. The latter
  still gets the existing best-effort partial-purge audit with zero integration deletions.
  Type rows lock before the module row. Brief `SHARE ROW EXCLUSIVE NOWAIT` locks on the six
  integration configuration/binding tables prevent an intervening binding or account write.
  They admit `ROW SHARE`, so owned connection rows are then taken `FOR UPDATE NOWAIT`, with
  the same ownership predicate as deletion: a disconnect that selected an account before its
  DELETE refuses cleanup immediately, rather than deadlocking on the later table upgrade.
  An unrelated account's row-only lock does not refuse this fence. Next,
  affected task rows take `FOR NO KEY UPDATE NOWAIT` to stabilize their status, then live direct
  bindings are checked again. A concurrent writer refuses this cleanup immediately rather than
  waiting with the type locks held. Database drop and Redis deletion are outside that transaction:
  a purge that failed after the drop answers 502 `module_purge_incomplete`, and the next one
  finishes it. Every cleanup is safe to repeat. The dialog warns when the module's teardown hook
  never ran, and explains that call/invocation/audit history and Git credentials are retained.

**Graceful drain.** The admin's read-only `GET /modules/:id/dependents` preflights persisted
seeded types, run-list snapshots, known required static module admissions, direct integration choices/grants and live invocation stamps
(`ended_at` and `superseded_at` both NULL). It returns one deduplicated task list and an honest
200-row cap, with no account labels or secrets. A binding Reset can remove the current grant while
an invocation still uses its stamp, so those live stamps are dependency evidence too. An ended mining stamp still linked to a
current step counts while that step has pending/running agent reservations: the last sent agent
may have finished before the next reserved agent was sent. Ended stamps without this current
fan-out evidence are history and do not count.
`PATCH /modules/:id {active: false, mode: "graceful"}` records `draining_at`, the initiating actor
and an uncapped `module_drain_tasks` cohort in one transaction with its required `module.drain`
audit. The module stays active: admitted tasks can answer forms, resume, run its steps and call its
providers; unrelated work continues. New tasks and new module dependencies are refused with
`module-draining`. Guards hold module rows KEY SHARE through admission; a lifecycle action holds
FOR UPDATE. New guards never wait on a row upgrade (`module-busy`, retry), and task revival takes
its integration-choice lock without waiting before discovering dependencies, so a choice cannot
race that discovery and a dispatch cannot deadlock on a revive's step rows.
The worker's existing 15-second module pass rechecks each drain under its row lock, using actual
live dependencies plus the cohort, without a preview cap or task-row locks. A cohort member keeps
blocking even after its binding or invocation ends, until the task ends. The same live/nondead
statuses as ordinary deactivation apply; failed, completed, cancelled and dead tasks do not block.
Only then does the finalizer stamp deactivated_at, clear intent/cohort and insert its required
`module.deactivate` audit together; the normal module job pass stops that module's jobs. SQL waits
on lifecycle actions are bounded to five seconds. Intent survives worker restart and failed passes
are retried; no instance-wide maintenance flag is changed. `DELETE /modules/:id/drain` explicitly
cancels and audits the drain, idempotently. Activate and urgent deactivation also cancel it under
the same row lock, so an older finalizer cannot overwrite a newer admin decision. A failed audit
rolls the new intent, cancellation or finalization back. Urgent stop/kill reporting stays as above.

**Teardown.** "Tear down" on `/admin/modules` (`POST /modules/:id/teardown`, admin, audited as
`module.teardown`) runs a deactivated module's `./teardown` hook in the worker, which drops the module's
own data; it answers 409 `module_active` or `module_missing` for a module in any other state. The
worker refuses it by name while this worker does not load the module, while the module's jobs or its
schema setup still run (jobs normally stop within one reconcile pass of the deactivation, and a stop
that outlives its wait keeps the refusal until it ends; a boot schema ensure that outlived its wait
keeps it until it ends or its deadline runs out, and a job start that does not return keeps it
until the same deadline runs out; the refusal says so), and while an earlier
teardown hook of the module still runs. A teardown with a hook marks the module unready, so after
Activate its steps park while the hook runs (past its timeout it holds the module) and their line
names the hook. A module that has a schema ensure stays unready after the hook until a pass has
ensured the schema again; one with none has no setup to wait for and is released when the hook ends.
The hook has 10 minutes (`TEARDOWN_HOOK_TIMEOUT_MS`); past
that the job fails, the hook may go on, and until it ends the module is held: no schema ensure, no job
start and no second teardown, with one warning per hold in the worker log, and the hook can no longer
open the module database. Only a worker restart frees a hook that never ends. A finished teardown
stamps `torn_down_at`, unless the module was activated again meanwhile (409 `module_active`, nothing
recorded). Activating clears the stamp, and the next active pass ensures the schema again even when
no pass saw the module deactivated. The route waits up to 2 minutes and answers 202 while the hook
still runs.

Purge is an action of the admin page only. `pnpm module` never deactivates or purges anything and never touches
the database or Redis: it moves a module between the first and third states, and nothing it does
loses data. A task whose data names a step of a module this install no longer registers is marked
dead, not failed (`UnresolvedStepError`, `step-engine/registry.ts`). A module this install never
loaded has no row, so removing it leaves nothing for `/admin/modules` to show.

## What the build requires

A module is **installed** when the effective `@haive/api` manifest depends on it (`"@haive/module-<id>": "workspace:*"`
for a folder, `"@haive-module/<id>": "<exact version>"` for a registry module). Each generated entry
records its source (`local` or `registry`) and the worker writes it to the `modules` row at boot. The
same id from a folder and a registry dependency is refused (`gen-modules` exits 1 naming both; keep
one), and a registry dependency whose package is not on disk yet is left out with a notice until
`pnpm install` has run; the worker must depend on it even then. Every installed package in the
`@haive-module` scope must export `./manifest`: `gen-modules` refuses one that does not, rather than
leave out a dependency the api and worker hold. A folder may already carry its registry name
`@haive-module/<id>`; the hosts then depend on it as `"workspace:*"`, because pnpm links a folder only
through the `workspace:` protocol and installs any other spec from the registry, and `gen-modules`
refuses such a folder pinned to a version.
`@haive/worker` must depend on exactly the same modules, and `@haive/web` on exactly the installed
ones that export `./web` or `./dashboard`, so the api and the worker always load the same set. Any
other combination is a half-installed state: `gen-modules` exits 1, naming the side and the
`package.json` to change. It also exits 1 when a registry module's version is a range, or differs
between the `package.json` files that depend on it: pnpm would install a copy per version while the
generated imports follow the api's. And it exits 1 when the installed copy
(`packages/api/node_modules/<name>`) is another version than the declared one, build metadata aside,
since the generated lists would come from that old copy: run `pnpm install` (`pnpm docker rebuild` on
the dev stack). `pnpm module add|remove` skip that one check (`HAIVE_INSTALL_MAY_LAG=1`), because their
lockfile-only install leaves `node_modules` behind on purpose.

A folder under `modules/` or `external-modules/` that exports `./manifest` and that nobody depends on is **present, not
installed**. `gen-modules` prints `present, not installed: pnpm module add <id>`, leaves it out of
every registry and exits 0, so a module folder you are not using does not break the build. The images
still copy and build every folder under `modules/` and `external-modules/`; an uninstalled one is dead weight there and is
never loaded.

## Installing and removing from a source checkout

### External development modules

Clone private module repositories into `external-modules/<id>/`, then run `pnpm module add <id>`,
`pnpm install`, and `pnpm build`. Rebuild the dev stack with `pnpm docker rebuild` when ready.
Use this separate tree because `modules/` remains the tracked public first-party tree. External
folders, `.selection.json`, and `.lock/pnpm-lock.yaml` are ignored; only `.gitkeep` is tracked.
`pnpm module remove <id>` removes the local selection and keeps the clone and all application data.
The command still removes a selection if its clone has already been deleted. A selected clone that
is missing fails code generation rather than disappearing from the build. The selection stores the
package name; web parts are derived from the clone's current exports rather than a stored snapshot.

Removing the final selection deletes `.selection.json`; remaining clones keep local mode active.
To return to public mode, run `pnpm module remove <id>` for each selected module, move or delete all
clone directories under `external-modules/`, remove `external-modules/.lock`, and run
`pnpm install --frozen-lockfile`. Delete a legacy empty `.selection.json` too, if present. Local mode
ends when neither a clone nor a selection remains; `.lock` alone does not activate it. If selection
JSON is corrupt, delete `external-modules/.selection.json` and re-add the intended modules.

`.pnpmfile.cjs` shares `scripts/local-modules.cjs` with code generation. Its `readPackage` hook adds
selected workspace dependencies to the effective api and worker manifests, and to web for web parts,
without writing their tracked package files. While clones or local selection state exist, `updateConfig`
uses an ignored local lock seeded from the public lock (importer keys rebased), retains the normal
root dependency store, and permits updating that local lock even under a frozen dev-image install.
It records the public lock's SHA-256 beside the seed and re-seeds when that hash changes, for example
after pulling a dependency update. With the same hash, local resolutions are retained. db-migrate
returns ownership of the local lock directory to the repository owner when it exists, as it does
for the shared `node_modules` tree.
Installs with no external clone or selection retain the public frozen lock. Public module add/remove while local state
exists resolves a manifest-only public workspace in scratch before refreshing the ignored local lock.

A `pnpm add` or dependency-version edit in local mode updates only the ignored local lock; it does
not update the tracked public lock. Run `pnpm module lock` before committing such manifest edits.
That command resolves the public manifests in a scratch workspace with no external clones or
selection, copies the resulting public lock back, then refreshes the local lock. The hash check
above re-seeds local resolutions when that tracked lock changes.

`scripts/dev.sh` runs `scripts/check-module-pins.mjs` first in `up`, `run`, `libs`, `restart`,
`rebuild` and `reset`, before anything is built, stopped or recreated. Every pin an external module
declares (`dependencies`, `devDependencies` or `peerDependencies`) on a host-shared runtime package
(`HOST_SHARED`: postgres, drizzle-orm, hono, react, react-dom, zod, next) must admit every version of
that package in the tracked root lock; otherwise the command refuses and names the module, package,
range and host versions. A second copy of one of these packages fails the module's build inside
`dev-libs` and leaves api, worker and web down: on 2026-12-13 a module pinned postgres `4.1.1`
exactly against the host's `^4.2.0` (about 10 minutes down). Exact, `^`, `~`, `*` and `workspace:*`
ranges are read; any other form is refused as unsupported rather than guessed.
`HAIVE_SKIP_MODULE_PIN_CHECK=1` skips the check for one run, and a host without `node` skips it with
a notice. The `External modules` workflow (`.github/workflows/external-modules.yml`) runs the same kind of
break through CI: for each configured private module it checks out the module's default branch into
`modules/<id>` next to the host PR head (the merge commit on `pull_request`) and runs
`scripts/module-ci.sh <id> <HEAD>` on a fresh runner per module. The pin check above still guards
local runs; a PR that moves one of these packages need not name modules by hand once the job is
configured.

After each successful build, `dev-libs` records two digests in `dist/.haive-build-inputs`: the
inputs and the `dist` it wrote. The inputs are the package files (not `dist` at its root,
`node_modules`, `.turbo`, `coverage`, `.vitest`, `.next` or `*.tsbuildinfo`), the base TypeScript
config, the root `package.json` and both lockfiles (the root one and
`external-modules/.lock/pnpm-lock.yaml`). Shared also includes the database digest, and every
module includes all three library digests. A missing stamp, changed inputs or a `dist` changed
behind the stamp forces a build, in pnpm's workspace order. When only `dist` changed, the build
first drops `dist/.tsbuildinfo*`, because incremental `tsc` would otherwise re-emit nothing.
Skipping unchanged packages and repairing only mismatched ownership keeps a web restart from
waking the worker's polling watcher, which sees even a same-owner `chown` as a change.

### External modules CI configuration

- Secret `HAIVE_MODULES_READ_TOKEN`: a fine-grained personal access token with Contents read-only on
  the module repositories. It appears only in the module checkout step's `with.token`.
- Repository variable `HAIVE_EXTERNAL_MODULES`: space-separated `<id>=<owner>/<repo>` entries, for
  example `<id>=<owner>/<repo> <id2>=<owner2>/<repo2>`. `scripts/external-modules-matrix.mjs`
  validates it (module-ci id rule, repo `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`, no duplicates, no empty
  entries) and a malformed value fails the run. Do not configure an empty module repository: its
  build fails.
- Either one absent: the run succeeds with a `::notice::` saying the check was skipped. That covers
  forks, runs before the setup, and Dependabot runs. The check is not a required status until both exist.
- Dependabot: its runs get only Dependabot secrets, not Actions secrets (GitHub Docs, "Troubleshooting
  Dependabot on GitHub Actions"), so the token must also be added as a Dependabot secret of the same
  name to check Dependabot PRs. The GitHub docs read for this task do not say whether `vars` reaches
  Dependabot runs; if it does not, those runs skip with the same notice.
- The workflow names no module: the private ids and repositories live only in these settings, since
  `scripts/check-public-modules.mjs` rejects them in tracked workflows and scripts.
- Trust boundary: a same-repository PR runs its own workflow file and scripts with the repository's
  secrets, so anyone who can push a branch to haive can read this token and the module sources it
  checks out. A check inside the workflow cannot stop that, because the PR can delete it. Fork PRs get
  no secrets. Before granting write access to someone who must not see the private modules, move
  `HAIVE_MODULES_READ_TOKEN` into a protected environment with required reviewers (an environment
  secret is released only after approval, which a PR cannot remove), and add `environment:` to both
  jobs: `setup` reads the secret to decide whether anything runs, and an environment secret is visible
  only to jobs that reference the environment, so an `environment:` on `check` alone makes every run
  skip. Each of the two jobs then waits for approval.

Turbo reads on-disk manifests rather than pnpm hooks. Root build/test/typecheck commands therefore
build the external workspace closure first, then exclude those external packages from the Turbo
pass so no second build races the host readers. The root `test` and `typecheck` therefore do not
run an external module's own tests or typecheck; the module's repository runs those. While local state exists, `--force --no-cache` disables
both cache reads and writes: local outputs must never overwrite a public cache entry. The dev
library builder and runtime Dockerfiles also build external folders. Docker copies local selection
and source, seeds its own local lock, and retains external module targets in api/worker runtime images.
A direct image build from a development checkout includes that checkout's external folders, just as
it includes public module folders. Release CI builds from its clean checkout; channel builds use a
release tag's archive plus explicit registry entitlements, never local clones, and print that policy.
Registry installs still use exact-version tracked dependency edits for disposable vendor builds;
the public-reference CI check prevents committing private registry dependencies to haive.

See [Benchmarks](benchmarks.md) for the in-tree benchmark store, pack codec and deployment requirements.

The existing CI Module scripts step runs the public-reference check. `public-modules.json` is the
single declared list of public module ids; adding a public first-party module requires updating it.
The guard rejects every tracked `modules/<id>/` file whose id is absent, so committing a private
module manifest cannot make that module public automatically. It also rejects private package
names in install/runtime wiring, explicit workspace entries and lockfile importers, production source
and tracked generated registries, and all tracked external-module source/state. Folder paths are
checked in manifests, locks, workspace configuration, `.pnpmfile.cjs`, Dockerfiles,
`docker-compose*.yml`, workflow files and tracked `scripts/**/*.{sh,mjs,cjs}`, including `./`, `link:` and `file:` prefixes.
Documentation and synthetic tests are excluded from literal checks; install inputs remain checked
even in test directories, except for the existing three narrow registry-smoke file exemptions.

Re-run the real-pnpm clean exercise on every pnpm version bump: from a clean public-mode checkout,
create a disposable external stub, then run `pnpm module add <id>`,
`pnpm install --offline --frozen-lockfile`, `pnpm module lock`, `pnpm build`,
`node scripts/gen-modules.mjs`, and
`pnpm typecheck --filter=@haive/api --filter=@haive/worker --filter=@haive/web --filter=@haive/updater`.
Run `pnpm module remove <id>`, remove the stub clone and `.lock`, then repeat the public frozen
install and code generation. Check `git status --porcelain` after each stage and assert
`require('./scripts/local-modules.cjs').localMode()` is false after cleanup. The pnpm hook's
`lockfileDir`/`virtualStoreDir` contract is covered by this real install exercise; script unit tests
stub pnpm and cannot prove it.

Next's mode-dependent `next-env.d.ts` is ignored too; stable Next ambient references live in
`packages/web/src/next-types.d.ts`, so switching dev/build does not dirty a tracked generated file.

### CI for an external module repository

Copy `scripts/templates/module-repo-ci.yml` into the module repository's
`.github/workflows/ci.yml`. Replace both `HAIVE_REF` placeholders with the same full Haive
commit SHA (or a tag containing the workflow), and set `MODULE_ID`. `v0.2.0` is too old.
The reusable `.github/workflows/module-ci.yml` takes required `module-id` and `haive-ref`
inputs and optional `node-version` (default 26). Its caller token reads only the caller
module repository; neither checkout persists credentials and no additional secret is needed
for public Haive. Every action is pinned to the same SHA as core CI.

The workflow validates the id and ref before checking out the module into `modules/<id>/`.
`scripts/module-ci.sh` relocates that checkout into ignored `external-modules/<id>/`, because
only that tree selects #1179's development install without tracked manifest edits. It runs
`pnpm module add <id>`, `pnpm install --frozen-lockfile`, builds the module and its workspace
dependency closure, generates registrations, then runs the module's own `typecheck` and
`test` scripts. The package must declare all three scripts and export `./manifest`.
This checks the module against unpublished workspace core packages; it does not build or
typecheck every Haive host application. Git's full porcelain status must be empty before
commands run and on exit, including on command failure. No reset hides a dirty result.

For a local run, use a disposable Haive checkout at the selected tag or full SHA, clone the
module into `modules/<id>/` (or `external-modules/<id>/`), then run
`bash scripts/module-ci.sh <id> <haive-ref>`. Branch refs, a different checkout HEAD, invalid
ids, tracked-folder collisions, missing scripts and refs without the ignored dev-install
hook contract are refused. `--check` validates inputs and host support without installing.
The caller example lives under `scripts/templates/` so it can be copied verbatim without
adding an executable workflow to Haive's own CI.

`scripts/test/module-ci.test.mjs` runs automatically in `pnpm test:scripts`: one temporary
clone, real git, the real dev installer and generator, and stubbed pnpm resolution with real
stub-module build/typecheck/test commands. It proves success and a clean tree, dirty-file and
failed-test rejection, id/ref validation, and old-feature rejection without a full install.
No database/Redis guard or GATED row is needed. A real-pnpm integration run remains useful
when changing this workflow or the dev-install hook.

### Public first-party and registry modules

From the repository root:

```bash
pnpm module add <id>      # or: pnpm module remove <id>
pnpm module add @haive-module/<id>@<version>   # a registry module, exact version
pnpm docker rebuild       # no service name
```

`pnpm module add <id>` needs `modules/<id>/package.json`, named `@haive/module-<id>` and exporting
`./manifest`; otherwise it exits non-zero naming what is wrong and writes nothing. It adds the
dependency to `packages/api` and `packages/worker`, and to `packages/web` only when the module
exports `./web` or `./dashboard`, keeping each list sorted. It then runs
`pnpm install --lockfile-only` (a plain host install aborts without a TTY), runs `gen-modules` to
validate, and prints the next step. On a module that is already a dependency everywhere it says so
and writes nothing. `pnpm module remove <id>` takes the same keys out and runs the same two steps;
it never deletes `modules/<id>/` (it may be your own untracked source) and never touches the
database or Redis. If the lockfile step fails the `package.json` edits are put back; if
`gen-modules` rejects the result (another module in a half-installed state) the edits stay and its
message names the fix.

The registry form reads the package's exports with `pnpm view`. If registry metadata omits them
(as GitHub Packages does), it downloads the exact package with `npm pack --ignore-scripts` and
reads `package/package.json` from the tarball without extracting it or running package scripts.
Registry inspection during `module add` has a 5 minute per-command timeout, refuses packs larger
than 100 MiB before tar (bounding the tar step, not the download), and reads only the first
`package/package.json` member.
It checks the packed name and version, removes the temporary package and npm cache, then adds
the exact version to the same hosts and moves a held dependency of another version in place.

The root `.npmrc` points the `@haive-module` scope at
GitHub Packages (`https://npm.pkg.github.com`) and holds no token: the token never lives in the
repository, not even as a `${NPM_TOKEN}` placeholder (an unset one makes pnpm skip the whole file).
On the host, put the auth line in your user `.npmrc` (`~/.npmrc`).

**The image builds read the token from a BuildKit secret.** The api, worker and web deps stages run
`pnpm install` with `--mount=type=secret,id=npmrc,target=/root/.npmrc`, so the token is in no layer,
history entry, image config or build log, and a build with no secret behaves as before. In dev,
`HAIVE_NPMRC` (unset by default) names an `.npmrc` holding the auth line: `docker-compose.dev.yml`
passes it as the `npmrc` build secret to the dev-libs, api, worker and web builds and mounts it
read-only at `/root/.npmrc` in db-migrate, whose install runs at start. It must name an existing
file: Docker creates a missing bind source as a root-owned directory. Compose builds through
buildx bake, which refuses a build secret file outside the project (the `/dev/null` default
included) unless `BUILDX_BAKE_ENTITLEMENTS_FS=0`; `scripts/dev.sh` and the CI compose jobs set it, so
a hand-run `docker compose build` fails on that secret. BuildKit reuses a cached
install layer after the token is revoked or changed, so only an uncached install notices a
revocation. `.dockerignore` keeps every nested `.npmrc`, `.env` and `.git` out of the build
contexts (the root `.npmrc`, which the Dockerfiles copy, stays).

A dependency change reaches the dev stack only through `pnpm docker rebuild` with no service name
(see Build commands in `AGENTS.md`); a restart or a per-service rebuild is not enough. Recreating
the worker interrupts live CLI terminals and running steps, so look at the active tasks first. Once
the worker has booted, `/admin/modules` reads the module as `Loaded` after an add and as `Missing`
after a remove.

## Packaging a registry module

GitHub Packages requires the npm scope to name an existing GitHub user or organization.
`@haive-module/<id>` packages belong to the `haive-module` organization; publishing needs
permission to create packages there as well as a classic personal access token with
`write:packages`. A token's scopes alone do not grant access to an organization, and a
`repository` URL under another owner does not change the package's owner. See
[GitHub's npm registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry#publishing-a-package).

Publish with `npm publish --registry=https://npm.pkg.github.com --access=restricted`;
for a prerelease version, also select a dist-tag with `--tag <tag>`. Verify the result with
`gh api /orgs/haive-module/packages/npm/<id>`: `owner.login` must be `haive-module` and
`visibility` must be `private`. Keep the token in a private user npmrc outside the checkout,
never in a tracked file. Installing registry modules and building vendor channels need
`read:packages` and read permission on each entitled package. Package cleanup requires `delete:packages`,
`read:packages` and package admin permission. Private git install sources use a token with
read access to their repository; they are independent of npm publication and may use
repositories owned by another account while retaining the module package name. None of
these normal publish, build or install paths needs `delete_repo`. That scope is needed
only to delete a throwaway repository created for a release-path test. See
[GitHub's package permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages#about-scopes-and-permissions-for-package-registries).

A packed module's `workspace:*` dependencies become `0.1.0`, and the core packages are never
published, so the root `package.json` pins `@haive/shared`, `@haive/database` and `@haive/web-kit` to
`workspace:*` in `pnpm.overrides`: without them pnpm looks the core packages up on registry.npmjs.org
(and could install somebody else's). A registry module ships `files: ["dist"]`, takes `@haive/*`,
`hono`, `drizzle-orm` and `zod` (and `react`/`next` for web parts) as peer dependencies, and is named
`@haive-module/<id>` with `<id>` equal to its manifest id. Ship TypeScript declarations for every
exported entry alongside its JavaScript, since the host API and worker builds typecheck those
imports. `gen-modules` checks the name only; the id is checked when the api and worker load
the module, so a mismatch builds and they then refuse to start, naming the package. A missing
registry module declaration reported by TypeScript as `TS7016` also gets a channel-build
error naming the entry and explaining how to publish and expose its `.d.ts` file.
TypeScript's package-export resolution determines whether an entry has usable declarations,
including entries whose exports use a string.

## Step SDK

A module step's `metadata.cliRoles[].id` must fit the 32-character role columns; worker registration rejects a longer id with an error naming the module, step and role id.
A module's `./steps` entry imports `StepDefinition`, its phase contracts, form and metadata
types, and `ChatPlanRead` from `@haive/shared/step`. Define local steps with
`satisfies StepDefinition<Detect, Apply>` and default-export a readonly array; the worker
namespaces their ids and workflow type when it loads them. Local step ids must match
`[a-z0-9][a-z0-9_-]*` so readers can recover the same step from `module.<id>.<local>`.
The full id must fit the 128 characters of `task_steps.step_id`. Both hosts check composable
declarations, and the worker checks every exported step. Import the eleven control-error
constructors from this same entry so the runner receives the canonical class objects.
A module takes `@haive/shared` as a peer and never bundles it, since class identity depends on it (see [Packaging a registry module](#packaging-a-registry-module)).
The contract entry also exports the `ImplementationFileSet`, `ChangedLineNotes`, `FileCoverage`
and `Insight` DTO types. A module step imports prompt containment and scope text from
`@haive/shared/step/prompts`: `REPO_IS_DATA_LINES`, `REPO_IS_DATA_ACTING_LINES`,
`REPO_IS_DATA_AUTHORING_LINES`, `REPO_IS_DATA_ANSWER_LINES`, `fencedAgentBlock`, `balanceFences`,
`SCOPE_BOUNDARY` and `INSIGHTS_INSTRUCTION`. This entry is portable and imports no Node runtime.
For changed-file formatting, coverage, line notes, the empty-change guard and finding identity,
import `changedFilesBlock`, `fileCoverage`, `parseChangedLineRanges`, `assertReviewableChange`,
`findingFingerprint` and `splitLocation` from `@haive/shared/step/review`. `splitLocation` is the
`path:line` split the worker's review-findings writer applies to 07b's `file` and 08d's `location`
before fingerprinting. A module joins 07b's `issues` to their rows with it, under reviewer id
`validator`. 08d's output findings carry no reviewer id, so join them on their `fingerprints` field. The review entry is server-only because
fingerprinting uses `node:crypto`; its default line-range cap remains 20, and the worker collector's
file cap remains 100. These helpers perform no database or git work.

`@haive/shared/step` also exports `classifyDagIssue`, `DagIssueState`, `DagIssueReason`,
`issueNoChange`, `issueBlocked`, `issueDispatchRefused`, `issueFinalFailure`, the four `DAG_*_MARKER` constants and
`PROVIDER_CONTENT_FILTER_HEADLINE`. The classifier reads structural columns only, including
host-owned markers and the host-written refusal prefix; modules and worker outcome counts
use the same per-issue precedence without interpreting agent prose.
A module DAG step opting into `record-and-continue` may supply `refuseBeforeDispatch(ctx, { level, issueKeys })` to durably decline remaining work with a reason before coder dispatch (see [Optional partial DAG completion](fix-loop.md#optional-partial-dag-completion)).

Host plumbing, not part of the module contract, is exported through these same entries:
the prompts entry exposes the banner constants, `UNTRUSTED_OPEN` and `UNTRUSTED_CLOSE`, plus
`fenceSafe` and `LINE_BREAK`; the review entry exposes `isListableName`, the uncapped
`parseDiffHunks` parser and its `DiffHunk`/`DiffFile` types. The worker uses these definitions
for its fence writers, name filters and lint line map. Review imports the portable prompt
guards; all other shared entries remain unable to reach any SDK entry. No extra subpath
is published.

A step's optional `llm.runTitle(args)` returns a plain-text run title or null. The host
calls it for each fresh LLM dispatch after `prepare`, with the same `LlmBuildArgs` as
`buildPrompt` (detection, form values and resolved integration account labels). It stores
the result in `cli_invocations.agent_title`, including pre-form and apply-time dispatches,
continuations, retries and re-rolls. Existing loop role/pass titles take precedence;
mining and step-summary titles keep their separate contracts. A reused invocation keeps
its recorded title. The terminal shows a distinct title once in its existing header span,
separate from the run number and after the persona badges, preserving mining and loop-role
headers. Long titles are truncated with the full text on hover; titles repeating assigned
personas are hidden. A combined `Run N · title` label is needed only where no title is
already shown in the header.

Titles are display metadata: choose plain text, with no secrets or user content beyond
what the step deliberately decides to expose. The host replaces control whitespace and
line/paragraph separators with spaces, strips other control/format characters except
ZWNJ/ZWJ (U+200C/U+200D), collapses whitespace, trims and bounds the result to `MAX_RUN_TITLE_CHARS`
(256 Unicode characters, the column limit). Null leaves the title unset; empty, invalid
or throwing callbacks are ignored with payload-free warnings and cannot fail dispatch.
The hook remains synchronous; a Promise returned by an untyped module is invalid, and
the host observes and discards any rejection.
Steps without the hook keep their existing null title. No migration is required.

A module step may declare `attachmentContext: 'none'` directly on `StepDefinition`, including
a mining-only step with no `llm` phase. Unset or `'notice'` preserves automatic attachment
context. `'none'` skips the dispatch's automatic archive expansion, attachment lookup/list and
notice across LLM passes and step-owned mining dispatches. It does not remove sandbox mounts,
change independent DAG behavior, or strip notices from legacy mining prompts replayed verbatim.
A step that reads or expands attachments explicitly still does so; it owns the content and
bounds of any attachment input it supplies. See [Task attachments](task-attachments.md).

The worker's old paths re-export the contracts, DTOs and helpers for compatibility. Other shared
entries, including the root and browser entries, do not re-export any of the three step SDK
entries. These entries grant no new dispatch service.

Every production context supplies `ctx.host`, typed as optional `StepHostServices` so existing
test doubles remain valid. A module requiring it checks once and fails clearly when it is absent.
The read, snapshot and diff services capture the context's task, user and round, verify task-step ownership, and
the worktree-backed services accept only its resolved worktree, using the canonical latest setup decision (a skipped 01
selects the repository root even with an old worktree column); a mismatch throws `StepHostBindingError`.

`assertStepOwnership(tx)` fences a module's own write to the pass making it. A pass can be taken
over while it runs: a Retry, a Skip, a Stop, a cancel, a reopened form's new attempt or a recovery at
a new epoch. Call it in the transaction that writes, before the first write, then write through the
same `tx`:

```ts
await ctx.db.transaction(async (tx) => {
  await ctx.host!.assertStepOwnership(tx);
  await tx.insert(schema.reviewFindings).values(rows);
});
```

It locks the task's repository FOR KEY SHARE, then the step row FOR NO KEY UPDATE while that is
`running`, `waiting_cli` or `waiting_form` at the pass's round and rerun generation, then the task row
FOR SHARE while the task is the pass's user's, not cancelled, completed, failed or dead, still at the
pass's epoch and pointing at this step and round; otherwise it throws `StepSupersededError` (from
`@haive/shared/step`). A takeover therefore either commits first and is refused, or waits for the
write. Let the error escape: the runner ends the pass without writing, and `llm.retry` never re-rolls
it. The guard refuses a `pending` row, so call it from `detect` onwards, not `shouldRun`.

The order is the one a repository delete and a Retry take (repository, step rows, then the task), so a
write under the guard may use the repository: a foreign key, or `applyPlanPatch` on the same `tx`. Take
an advisory lock the write needs before the call (for a plan patch that moves, deletes or links nodes,
`lockPlanPatch` from `@haive/shared/plan`), and lock no run, step or task row ahead of it. While the
transaction is open, an awaited write through `ctx.db` to this task or step (`ctx.emitProgress`
included) waits on those locks and never returns. It locks the core database only: a write to the
module's own database commits on its own connection, so run it inside the same callback, after the
call. It is a fence, not a once-only latch: a replayed `apply`, an `llm.retry` or a later loop pass
holds the same claim, so keep the writes idempotent.

`loadPreviousStepOutput(stepId)` adapts the core helper with a ceiling of `ctx.round`;
`collectImplementationFiles(worktreePath)` adapts the same collector used by built-in reviews,
including its cap, changed-line notes, nested checkout boundaries and scan errors. Previous-output
lookups still verify task, step and round, but do not require a surviving worktree directory.

`readReviewDiff({worktreePath, maxBytes, includeFileContents?})` returns the explicit `ReviewDiff`
DTO: `ready` carries canonical JSON `content`, UTF-8 `bytes`, SHA-256 `diffHash`, `scope` and a top-level `partial` marker;
`too-large` and `unavailable` carry a reason, scope and `partial: true`. The payload includes the verified fork
point, scope and partial-coverage disclosure, dependency ownership and review dimensions, the
tracked diff, retained untracked text, and per-file content hashes, modes, indexed and checked-out
gitlink targets, and binary/deletion notices.
Its versioned bytes include the contents flag and a digest of omitted git changes; they are hashed exactly.
With `includeFileContents: true`, full post-change text follows the diff within the same byte
budget. Untracked text appears only in untrackedContents, including when the flag is true.
Files are tried in path order; omissions identify each path and its reason. Mandatory
evidence over budget is `too-large`; empty scopes, unreadable fork points and inconsistent
captures are `unavailable`. Secret-policy failure is also unavailable. A link, gitlink, directory,
missing or invalid (absolute or parent-traversing) entry is disclosed by kind and leaves the
payload ready with `coverage.partial` and top-level `partial`; it cannot veto unrelated evidence. Nonregular entries
never enter content hunks. A partial result never establishes complete review coverage.

Each call resolves `taskSecretMaskPolicy` once, compiles the effective allow/extend/carve-out
globs and refuses a missing or failed policy lookup, even when sandbox masking is disabled.
Tracked matches are withheld too: their bytes are never read or hashed, their hunks leave the
diff, and only path/size/mode and a withheld kind remain. Denied dependency metadata is not read;
its paths appear in `dependencyPolicy.withheldPaths` and make coverage partial. Withholding is per denied path: no content open, read, hash or pathspec for that path;
ordinary files retain their contents, hashes and hunks. Only a git-reported deletion of a denied
path withholds the whole capture, since its bytes could have moved to an allowed destination; a
denied name that is merely missing from a reported list is withheld on its own. Every path is
canonicalized once before the policy check, and a reported name that is not already canonical
(a trailing slash, `./`, `..` or a doubled slash) is disclosed as `invalid` and never opened. When
the exact and case-insensitive verdicts disagree, deny wins. A nested repository is disclosed by
kind before any of these checks, and a name longer than the git argument budget is `invalid`.
Both name-status and hunk queries disable rename detection (`--no-renames`). Same-size edits to withheld files cannot
be detected. This follows [Fix loop](fix-loop.md#test-edits-during-a-repair).

Retained file content has a fixed 16 MiB cumulative raw-byte cap (injectable at smaller values
in tests), independent of the caller's maxBytes. Excess content is listed as
`retained-content-limit` and makes coverage partial. The consistency capture hashes and compares
file identities without retaining another full-content copy; omitted git changes still
participate in the fingerprint. This bounds retained content, not total hashing I/O.

Failure reasons and returned scope.scanError pass through safeErrorMessage and scrubErrorPaths; EMFILE/ENFILE propagate
to fail and retry the step, never become unavailable or a missing entry. Missing and refused
bound directories raise StepHostBindingError rather than raw filesystem errors.

Repository reads use held descriptors through `fs-safe`; git uses hardened host helpers
with optional locks disabled for review diff, ls-files and merge-base reads. Worktree-backed host
calls hold the verified worktree descriptor until their operation settles and pass its
`/proc/self/fd/<fd>` as git cwd, as the nested repository reader does: Node resolves cwd before exec.
Repository-root mode uses the trusted repository anchor.
Metadata queries have a fixed 16 MiB internal ceiling independent of maxBytes; overflow
is unavailable, not too-large. Gitlink metadata queries use literal changed paths only,
excluding denied paths. maxBytes bounds the change payload and hunk output.
Services honor the context signal and normalize cancellation through `throwIfCancelled`;
no database transaction spans git or file reads. `PreviousStepOutput`, `ReviewDiffOptions`
and `StepHostServices` are declared in the public contract entry, with no worker type imports.
`loadUnactedInsights({limit?, includePicked?})` adapts the same worker loader used by 08e
and both gates. It verifies the captured task owner, task-step binding and round, honors
cancellation before and after reads, and accepts no task, user or path override. Like previous
output, it requires no surviving worktree. The task-wide inventory includes superseded invocation
history and DAG-withheld findings; invocation references retain invocation id, task-step id,
physical step id, round and superseded flag, and withheld references retain issue id, step id
and original severity. References are attached only by the inventory loader; the parser defaults
to omitting them. New 08e snapshots use loader records with stable occurrence ids, identity
and provenance. Persisted legacy snapshots retain their original positional ids.

No limit means unlimited; picked items are excluded unless `includePicked: true`. A limit must be
a finite, safe, non-negative integer. The host adapter validates synchronously before hostCall
or any identity read; the loader validates before source reads too. Zero returns
nothing and counts every eligible record as omitted. Pick filtering precedes the limit, and
`omitted` counts only eligible records that the limit cut. Full title, location and description
stay in `LoadedInsight`; gate 2 explicitly requests 30; manual 08e and gate 3 page
complete inventories, while automatic
08e loads the inventory without a count limit and enforces its classifier prompt budget. Before persistence, the shared gate
projection keeps only `{id, sourceStep, title, location, description}`, collapses every field
to one line and clips it to 200 characters. The legacy status-row entries keep their original positional
`i-N` ids (from the loader's `legacyId`, before pick filtering) and stay bounded.
Gate-3 choice entries use the same clipped projection with stable occurrence ids,
never raw identities or source-reference arrays. Apply reloads full records by the
selected saved ids and refuses a disappeared id before recording an intent. `insightsRow`
also clips for older parked snapshots. Unlimited inventory is not an unlimited prompt budget; report
consumers must page or stream large results rather than put them in every task poll.
Automatic 08e persists at most `INSIGHTS_AT_GATE` (30) inventory entries, candidates, decisions
and claim entries, with omitted counts in its form and summary. When its stored copy was cut,
it reloads the complete cohort and host policy before classification; it always reloads the
complete inventory before checking outstanding decisions. A bounded output keeps whole-batch
outcome totals (`itemCounts`) beside its item page, so the history line counts every item. Claims and classification/batch journal records stay complete in Postgres;
`GET /tasks/:id/events` pages their insight arrays with omitted counts, and
`?insightOffset=30` reads the next page (optionally combined with `type`). `insight.batch` is
returned only with `?type=`.

`loadFixLoopDiagnosis()` takes no argument and returns `FixLoopRead` or null. It serves only
the step the task's pinned execution contract names as its fix target, and only while that
step's registered definition is a module step declaring the pinned `fixConsumer` version; any
other caller, a task with no pin and a pin without a target throw `StepHostBindingError`. The
result is null unless a `fix_loop.requested` event of the current START is recorded for the row's own round (see
Fix loop), because
`round > 0` is also true after a revise-loop fork. A request recorded with an empty diagnosis
still returns a result with an empty `diagnosis`, so a fix round is never read as an original
pass. `diagnosis`, `humanSourced`, `marked` and `guidance` are the values 07's detect reads;
`prior` and `repeat` are the earlier-rounds block and the same-check repeat 07 renders;
`honored` is the honored-constraints block for the rounds before this one (worded for a
reviewing step), so the current request appears only in `diagnosis`. The service adds no
fencing of its own, because detect output is persisted and replayed: read it in `detect`
(prompt builders are synchronous). `diagnosis` and `repeat.report` arrive cleaned and capped.
A machine-sourced one is unfenced: wrap it in `fencedAgentBlock` when the prompt is built. A
person's own (`humanSourced && marked` for `diagnosis`, `repeat.personMarked` for
`repeat.report`) stays outside any fence and already fences the machine text it embeds:
insert it as it is. `guidance` is Haive's own text: never fence it. `prior` and
`honored` are finished blocks rendered at read time, with agent entries already fenced and
Haive's lines and a person's words outside: insert them as they are and never fence them
again, since a second fence collapses the inner banners and puts those lines inside an
untrusted fence.

`issueHeadSnapshot()` takes no argument: the host resolves the task's repository from its rows (a task with no
repository throws `StepHostBindingError` before any git call), reads the commit at HEAD of the task's bound tree
(the worktree, else the repository root), and issues a committed snapshot of it from the repository's own `.git`
([Fan-out dispatch](fan-out-dispatch.md)). It returns `{ref, tracked, omissions, changed}`: pass `ref` as a seat's
`snapshotRef`; `tracked` is every committed file path, sorted; `omissions` lists each committed symlink and
submodule as `{path, kind}`, which the snapshot leaves out of its tree and of `tracked`. `changed` is
`{files, truncated, scanError}`: the paths in `tracked` that are modified, staged, deleted or renamed away in the bound
tree, which the snapshot (HEAD only) does not hold. It reads `git status` once, right after HEAD and before the copy
is made, with untracked files never listed, and caps the list at 100 after filtering (`truncated`); it reads no fork
point. A failed status gives an empty list with `scanError`, never an empty list alone. A module passes no commit, path or limit, and no host path reaches it. Each call writes a new copy
(about 25 s on Haive's own tree, up to the snapshot byte cap on disk): one step issues once, stores the `ref` (never `tracked`, which can hold
50,000 paths), and every later step and dispatch uses that ref; the copy is removed with the task's scratch workspace once the task is completed or cancelled and settled. On
cancel the call rejects at once while the issue runs on, under the task's scratch lock, until it ends or reaches its
deadline. `readSnapshotFile({ref, path, maxBytes})` reads one file of a snapshot issued for the same task, user and
repository: it checks the inventory against the ref's digest and the ref's commit, tree and owner against the inventory's, looks the path up exactly, and verifies the bytes
against the recorded blob id. It returns `ready` with the bytes, `too-large` (with the size) or `not-tracked`;
`maxBytes` must be a positive integer of at most `SNAPSHOT_LIMITS.maxReadBytes` (16 MiB), checked before any read.
Damaged or missing snapshot data throws `SNAPSHOT_INVALID`.

`InsightLoadOptions`, `InsightLoadResult`, `LoadedInsight` and `InsightSourceRef` are exported
only through `@haive/shared/step`. A loaded record's stable versioned occurrence `id` hashes its
complete case-insensitive title/location pair encoded as a JSON array. Dedupe and pick
matching retain the legacy full `title::location` key, including its delimiter ambiguity. `identity` uses unchanged `findingIdentity`
normalization on full fields, so line-shift aliases share an identity but keep distinct
occurrence ids and legacy selection/count semantics. 08e's existing positional `i-N` selections
continue to resolve against their persisted detect snapshot, not a new loader result.
`picked` preserves selected-in-output semantics for legacy 08e rows; malformed legacy selections
are ignored. For protocol-v1 manual and automatic batches it means an `applied` or `already_handled` agent
report in the durable task-event journal, projected across occurrence aliases by loader
identity. `not_applied` and `unconfirmed` stay selectable even after selection and Retry.
A v1 output selection alone never excludes an item. Neither legacy picks nor new agent reports
prove a verified repair. The acted-insight projection skips unreadable or unknown-version
journal records with a payload-free warning and re-offers those items. Write and replay paths
continue to refuse them. Fix-loop diagnosis remains deferred to the deep-analysis consumer.

A step that repeats agent calls through `llm.completePreForm` bounds its own passes (throwing
fails the step), records each result keyed by the persisted invocation id before returning
`continueRequested`, and rebuilds the next pass from its own store in `prepare`, since Retry clears
`detect_output`.

By default, `ReopenStepFormError` refreshes detection and parks another form. With
`rerunPreForm: true`, a step may request further work covered by its recorded approval. The host
checkpoints the continuation, consumes only the completed invocation supplied to that apply pass,
discards the old form and answer, and re-enters detect and the normal pre-form pipeline before
deciding whether another form is needed. The option requires detect, form, and `llm.preForm`, and
is incompatible with `newAttempt`, `needsRuntime`, a step loop, mining, DAG execution, or merge
resolution. It preserves the physical step, round, generation, accepted results, and spend history. The step must
derive continuation authority and a finite work bound from durable state. New decisions must still
park; this option does not approve future proposals or guarantee a new invocation when refreshed
preparation returns false. Runtime-dependent steps are excluded because runtime admission can
park their row as `pending`, which does not retain this held continuation shape.

The default is false. Ordinary notice-only and `newAttempt` reopens retain their behavior.
The checkpoint records a versioned, generation-bound `step.pre_form_continuation` event in the
same transaction. The hold alone does not opt in: ordinary Retry can produce the same row shape.
An epoch takeover retains this policy; a new Retry generation must opt in again.
An opted-in continuation can finish without a form when preparation returns false and the refreshed
form is null. Synchronous and recovered continuations clear the old-answer hold only in the
owned done write after apply succeeds; manual mode retains the host's generic Continue policy.
A `notice: true` message is stored as plain text (at most 2,000 characters, as on ordinary reopens)
in that checkpoint event and decorates the eventual non-null refreshed form, including after
dispatch or recovery. Only the latest checkpoint in the current generation supplies a notice;
a later checkpoint without one or a Retry cannot resurrect it. A notice never forces a form.
Only one synchronous re-entry is permitted per advance;
a repeated request without an invocation park offers the decision/boundary form.

`llm.allowPreFormDecisionFallback?: true` is default off and requires singleton
pre-form execution with detect, form and `completePreForm`. The runner validates it before
creating or changing a row; loop, mining, DAG, merge resolution and `needsRuntime` are excluded.
When a follow-up `prepare` returns false, the host refreshes detection, calls `completePreForm`
with null output and invocation id, and builds a fresh decision form without dispatching again.
A completed, unconsumed follow-up with output or an invocation id retains the invariant failure;
it is never discarded as a preparation refusal. Null output/id from optional-LLM
degradation or `HAIVE_TEST_BYPASS_LLM` also retains that invariant: only an explicit
`prepare:false` or workspace refusal qualifies for the fallback. Default consumers keep the invariant that a
requested follow-up must dispatch.

Opting in also routes plain `completePreForm` follow-ups through A1's continuation checkpoint.
That transaction clears `detect_output`, provider detection, form, answers and the status message
(including `completePreForm.statusMessage`), keeps the task `running`, and strictly consumes the
exact completed invocation: a lost fence throws `StepSupersededError` instead of silently doing
nothing. Persist partial report results in the module's durable store, not `detect_output`.
A fallback module must return false from `prepare` while its decision form is outstanding,
including submitted-form re-entry before host validation; only validated `apply` may act on the
owner's answer. Apply-time `llm.retry` also honors a committed decision checkpoint: it re-enters
detection and form construction instead of failing with the original apply error.

The canonical payload-free `StepPrepareFormError` from `@haive/shared/step` has this contract:
“From an opted-in pre-form `prepareWorkspace`, refuse this fresh, not-yet-enqueued dispatch and return to deterministic detection/form preparation. The host releases only this pass's inserted invocation under ownership fencing, preserves accounting, and requires an actual decision form.”
It is handled only at that hook before any enqueue attempt. No module supplies an invocation id
to release. The host ends, supersedes and consumes only its local inserted reservation, provided
it is still unstarted, unended, unsuperseded and unconsumed. A lost fence leaves it and any newer
winner untouched. A started run or uncertain enqueue stays with normal recovery.
A non-fence database error rolls the checkpoint back; before propagating that error,
the host attempts a supersede-only release of its exact still-unstarted, unended,
unsuperseded, unconsumed reservation. If that guarded release also fails, normal
orphan recovery remains responsible; no enqueue is attempted.
A module must commit its exact binding and conservative accounting before signaling, rather than
throw inside a savepoint and roll attribution back. All other prepare errors retain their behavior.

Cleanup and the continuation checkpoint share one run → step → task transaction, fenced on
owner, generation, epoch, live/nondead status, step pointer and round. It clears old detection,
form and answers, sets `waiting_cli` with the A1 old-answer hold, and keeps the task `running`.
Its version-1 `step.pre_form_continuation` event adds `decisionForm: true`. The same advance
refreshes detect/admission after cleanup so the refused id is included in accounting, then calls
`completePreForm` with null output/id and parks a real form. A continuation request there or a
null form is a configuration failure; a generic manual Continue cannot substitute for that form.
Pause defers this held fallback; Resume and boot/stalled recovery retain the decision-form marker
and build the form without another prepare or dispatch. A saved unanswered schema under that
same checkpoint and hold is ready even if the park write was lost: pickup parks the saved form
without repeating pre-form work. This also covers plain `rerunPreForm` continuations. The checkpoint's
version and generation remain required, and its atomic clearing binds the saved schema to this continuation.
A follow-up `prepare:false` records the same barrier. Retry advances generation and cannot inherit it.

Rollback first stops new fallback work while retaining a capable worker AND each module's
opt-in until all held decision checkpoints have parked real forms or settled. Drain by letting
current advances finish and boot/stalled recovery re-drive interrupted checkpoints; Resume paused
tasks as appropriate. Inspect current `waiting_cli` steps with `pause_form_on_retry`, null
answers (with or without a saved schema) and a latest same-generation `step.pre_form_continuation` event whose
`decisionForm` is true. None may remain before removing the opt-in: even a capable worker fails
pickup loudly if the flag is removed. Keep compatible module decision handlers for every parked
form until owners settle it; disable importing consumers before reverting host symbols. An older
A1 worker cannot recover a decision checkpoint. Keep every binding, invocation, accepted result
and spend record; no core migration or stored-state conversion is added.

`StepPrepareDeferredError` is the canonical pause-race signal from `prepare` or `prepareWorkspace`
on an opted-in held pre-form continuation. The host rechecks pause and yields without failure or
enqueue while pause admission refuses dispatch (an unreadable pause holds too). Without
that continuation hold this is an ordinary configuration failure. If Resume lands between the
module's pause read and the host recheck, `prepare` is re-invoked once; a repeated signal with no
pause fails as a configuration error. In `prepareWorkspace` the host releases the reservation and
defers for one second to prepare a fresh pass. The `step.pre_form_workspace_resume_deferred`
event binds this allowance to the latest `step.pre_form_continuation` event id in the current
generation. A later checkpoint gets its own allowance; a repeated workspace signal for the same
checkpoint with no pause fails rather than polling forever.
If this pass already inserted a reservation, the host releases only its own unqueued, unstarted
invocation under run → step → task fencing. It preserves spend/history and the continuation
checkpoint. It never converts owner/epoch/Stop/consent failures into a pause. The ordinary
`deferred` outcome polls the same step, with an optional delay; module-schema deferral keeps its
existing default. Finished held invocations may be accepted before the next fresh dispatch defers.

A `llm.prepare` hook may throw `StepPrepareParkError` from `@haive/shared/step`
when its ledger sees an attempt another advance already owns. The host rechecks
for a live singleton invocation of the same physical step (`ended_at` and
`superseded_at` both NULL, excluding `agent_mining` and `dag_parallel`). With one,
the losing pass returns `superseded`, the existing no-handoff result: it writes
no checkpoint or output, inserts no invocation and enqueues nothing. The winner's
row and invocation stay as they are, including a step still `running` before its
park write. This is distinct from returning `false`, which continues to apply
with null output. Only the prepare hook handles this signal; other hooks retain
their existing error behavior. A missing, ended, superseded, other-step or fan-out
invocation cannot justify the refusal: it follows normal failure handling with
an explicit missing-live-invocation diagnostic, so the module cannot park forever.
Modules may subclass the canonical error and must keep the shared peer unbundled.
Throw it only as the last action of `prepare`, and only for an attempt bound to an
invocation already inserted (bind in `prepareWorkspace`, which runs after the
insert): a read is not a lease, so a refusal that races the winner's insert fails
the step rather than parking it. The missing-live-invocation failure is an
ordinary error, so a step with `fixLoopOnError` routes it to its fix loop.

Rollback removes consumers of the new signal before reverting its host support;
otherwise a module that imports the constructor fails to load on a host that
lacks it, which stops the worker from booting. No schema migration or
stored-state conversion is required, and paid invocation history is retained.

### Scan git host reads

The task-bound host methods `listSourceRefs()`, `resolveSourceTip(branch)` and
`isAncestor(ancestorOid, descendantOid, refs)` return `ScanGitRead<T>`: either
`{ok: true, value}` or `{ok: false, reason}`. Identity/ownership failures and cancellation
still throw the host's control errors. A refused listing leaves the form's ref fields
free-text. Modules pass only validated branch/tag names and immutable oids; the host
loads the task's repository and its owner, source and credential from stored rows,
never a module-supplied path, URL or credential.

`repo/scan-git-ancestry.ts` reuses R3's `withScanGitSource` transport preparation and
bounded runner for `ls-remote --heads --tags --refs`, including for stored remotes.
Listings have at most 4096 entries, 1 MiB output and a 30-second command bound.
Tips return the exact oid observed at the source, without fetching or re-reading a name;
two calls can return different values. Tags list their direct object oid, without peeled
duplicates. Ref names use the same R3 validation. The listing value is `{ refs, skipped }`;
`skipped` counts entries rejected by Haive name validation, while accepted entries remain usable.

Ancestry uses R3's fetch/deepen loop with the caller's bounded named refs (at most 32);
these supply missing history without permitting bare-SHA fetches. Both operands must
be commit oids. Exit 0 proves yes. Exit 1 proves no only after every root reachable
from the descendant is shown to be natural by its raw commit's absent parent headers.
A shallow boundary with parents keeps deepening in R3's bounded increments; at the bound
or no progress it refuses "not proven across shallow history" with the depth.
While shallow, failed walks and missing parents remain unproven and deepen too,
including R3's `until.commit` reachability check. At the bound or no progress,
missing objects are refused by oid and depth; complete-history failures refuse immediately. Both oids and the depth
are included in a successful result. All three host calls hold R2's existing per-task
scratch section through the read and all fetches, so concurrent calls cannot interleave
shallow updates. The aggregate clock starts after acquiring that section. Listings and tip reads get
30 seconds; ancestry gets 630 seconds (21 × 30 seconds: the initial fetch plus 20
deepen steps to depth 1001). Timeout refusals include the last depth reached. Cancellation
kills the command but retains the section until child exit.

The same task binding, scratch section and ancestry budget apply to
`resolveMergeBase([a, b], refs)`. Each operand is a branch, a tag or a full lowercase
commit SHA (40 or 64 hex digits). Named operands and optional supporting refs together
supply the bounded history that must prove each SHA reachable. One fetch sequence
returns both tips in request order, the proven base and the depth reached. A named
tip carries its direct `oid` and peeled `commit`. A `kind: 'sha'` tip carries the
input SHA in both fields. For a criss-cross,
use the one best base Git selects with plain `merge-base a b` in that order.
Keep the returned second tip and base together for the diff.

Under the same bounds, `readFirstParent(commit, refs)` first proves the commit
reachable from a named tip. It reads parent headers from the raw commit, marks
merges and deepens until the first parent commit is available for snapshot and diff
reads. Only a natural root returns `parent: null` and `root: true`, signalling an
empty-tree base. A missing parent at the bound refuses with its oid and depth.

With the 30-second tip budget, `resolveSourceRef(ref)` fetches a branch or tag at
depth one. It returns the direct `oid` and the peeled `commit` from that fetch and
refuses tags of trees or blobs. These three target reads use `ScanGitRead<T>` and
are required on current hosts. Before resolving a target on an older worker, check
`typeof ctx.host?.resolveSourceRef === 'function'` and likewise for each method the
target needs. If a method is absent, fail clearly and request a worker upgrade.

### Scratch snapshots and bounded diffs

`issueScanSnapshot(commitOid)` issues a `ScanSnapshot` (`ref`, sorted `tracked`,
`omissions`) for a commit already present in this task's scratch store. Objects reach
scratch through `isAncestor` and the R5b reads `resolveSourceRef`, `resolveMergeBase`
and `readFirstParent`. That read must return before issuance: each call acquires its own non-reentrant
task section, and issuance never runs inside a scan callback. It returns the same
`CommittedSnapshotRef` as HEAD issuance, with the same `SNAPSHOT_INVALID` refusal
classes and inventory/materialization limits (256 MiB, 50,000 entries, 300 s).
There is no checkout or filter execution; commit, tree and blob bytes are hashed,
replace refs and lazy fetch are disabled, names and modes use the existing verifier,
and all materialization writes go through fs-safe. Symlinks and submodules remain
listed omissions. The scratch reader uses hardened host Git as the worker user,
with no ambient configuration, and validates the private scratch store's minimal
config and exact alternate. Object-directory refusals remain generic.

Resolution uses host-written metadata in the snapshot anchor to select the original
reader for a HEAD ref and the retained scan store only for a scratch-issued ref,
including when rebuilding a missing tree for a mining mount. It verifies the recorded inventory
and ownership before returning either mount; `readSnapshotFile` accepts these refs
unchanged. No path, URL, object-store selector or owner is accepted from a module.
The existing scratch reaper owns both artifacts and objects.

`readScanTreeDiff({base, target, maxEntries?, maxBytes?, timeoutMs?})` returns
`ScanGitRead<ScanTreeChange[]>`: complete plain paths with `added`, `modified`,
`deleted` or `type-changed` status. Rename detection is off. Defaults and ceilings
are 50,000 entries, 16 MiB output and 300 s. Any bound refuses the whole list,
naming the bound; a partial list is never returned as complete.

`readScanLineDiff({base, target, paths, maxPaths?, maxFileBytes?, maxTotalBytes?,
timeoutMs?})` returns `ScanGitRead<ScanLineDiff[]>`. Defaults and ceilings are
100 literal paths, 1 MiB per file, 16 MiB total and 300 s. Paths are validated,
commits must already be present, and no transport runs. Patches use `--unified=0
--no-ext-diff --no-textconv --no-renames`, with `GIT_ATTR_SOURCE` pinned to a written
empty tree; unexpected scratch `info/attributes` refuses the read. The live
checkout's attributes and config are never read. Ready files include the raw patch,
binary disclosure, all new-side `hunks` and old-side `removed` ranges, including
zero-count anchors for commit pairs. Both diff reads also accept the repository's
empty-tree oid as the base for a root commit, in which case `removed` is empty.
Both sides use shared `parseDiffHunks`, without its presentation
layer's 20-range cap. A directory on either side returns `{path, status: 'not-a-file'}`;
a path with no tree entry on either side returns `{path, status: 'absent-in-both'}`;
gitlinks return their patches even without stored submodule commits, while missing blobs refuse. Other paths
still return their results. File overflow returns `{path, status: 'too-large',
bound: 'file_bytes', limit}` with no partial patch. Aggregate byte, path and time
bounds refuse the call with a named reason. Oversized file reads count toward the
total budget too. These services use R4's captured task/owner binding and cancellation
controls; identity failures throw, while safe Git/bound refusals return `ok: false`.
Their aggregate clock starts after scratch acquisition.

### DAG issue merge receipts

`readDagIssueMerges()` returns `{issueKey, mergeStatus, mergeCommit}[]` from the
latest-created DAG plan of the captured task (creation time, then id as a tie breaker).
Both plan and issue queries constrain the captured task id. It accepts no task or plan
identifier, requires the usual task-step/owner binding, and needs no surviving worktree.
No plan returns an empty list. Historical and unlanded issues retain null receipts;
null never proves a comment-only repair.

`readDagIssueMergeTreeDiff({issueKey, maxEntries?, maxBytes?, timeoutMs?})` derives
M^1..M from the same task-bound receipt and returns the complete changed-path list
through `readScanTreeDiff`. Rename detection is disabled, with the same entry, byte
and time bounds and whole-read refusals. Use this list to discover every path before
requesting line diffs; findings' named paths alone cannot prove comment-only changes.
Both issue diff services share receipt validation and first-parent derivation.

Receipts cover only DAG issue merges. Fix-round edits through step 07 in DAG mode
and a person's commits have no receipts. Receipts do not describe the whole task's
change, and an empty merge delta never proves a comment-only repair.

`readDagIssueMergeLineDiff({issueKey, paths, ...bounds})` looks up that same task's
receipt, requires `clean` or `resolved` and a two-parent merge commit M, then delegates
the literal named paths to `readScanLineDiff` with base M^1 and target M. All existing
path/file/aggregate/time bounds and per-path statuses remain in force. Missing receipts,
missing objects, invalid commits and oversized commit metadata explicitly refuse;
a refusal or a non-ready file never establishes a successful comment-only assertion.
Commit metadata defaults to a 1 MiB ceiling (`DAG_MERGE_METADATA_MAX_BYTES`, injectable
in the host factory). The caller's `timeoutMs` deadline starts before receipt lookup;
each metadata and diff Git read receives only its remaining time, and exhaustion
refuses the whole read. The entire scan section also has a 300 s deadline.
There is no network fetch: the scan store borrows the managed checkout's objects,
including linked-worktree merges, through its validated alternate. Git's accepted
borrowed-object mtime freshening still applies. Source refs and current worktree bytes
are not used to reconstruct a receipt.

The executor records the nearest merge on integration HEAD's first-parent chain whose
second parent equals the issue branch tip, in the same owned transaction as each
successful merge status. Normal landings record HEAD; Retry after a hand merge, a
second hand merge or a commit on top records the original lower merge and its original
first parent. Two Git reads are used: the branch tip and a first-parent merge listing
of `<tip>..HEAD` (nearest first, at most 1000 merges, 1 MiB output and 5 s per read).
These defaults are exported as `LANDED_ISSUE_LIMITS`; `landedIssueHead` accepts
optional overrides so tests can prove each bound with small inputs.
An unreadable tip/history or absent matching merge fails the write, naming the issue,
branch and recovery action. No partial or unrelated receipt is recorded.
The shared issue failure reset clears the receipt
along with merge status and timestamp. Applied migration 0271 must never be edited or
removed; code rollback leaves the nullable column unused, with a later roll-forward
migration available to drop it.

### Scan Git scratch lifecycle

`repo/scan-git-workspace.ts` provides the worker-internal `withScanGitWorkspace` callback.
It creates/reopens `<scratch>/scan.git`, beside `committed-snapshots`, and holds
`withTaskScratchWorkspace` through the callback and all started Git commands. The handle
expires on return. The callback holds the non-reentrant per-task section: it must not call
ensure, cleanup, the snapshot issuer or another scan callback for the same task.
The normal task cleanup and boot reaper remove it with scratch after a completed/cancelled
task settles; failed tasks retain it. No separate lock or reaper exists.

The bare store is private (0700, owned by the worker user); a pre-existing store with
other ownership or permissions is refused. Haive writes its minimal config, without source
config, hooks, refs or shallow metadata. Source selection is the caller's responsibility:
use the managed checkout for clones and writable imports, the person's clone for read-only
imports. Before every Git run, fs-safe no-follow lookups by name refuse links in the source
`.git/objects` path, non-directory `objects`, `objects/pack` or `objects/info`, and nested
`objects/info/alternates` or `http-alternates`. The alternate names the validated real source
objects path; Git reads those objects by name, without copying. This uses the same threat
model as other hardened host Git: the sandbox masks `.git`, and a folder import is the
person's own clone. Validation does not close a concurrent host rename/link-swap window.
Before every run, fs-safe no-follow checks require both `_scratch/<taskId>` and `scan.git`
to be real directories owned by the worker uid and not writable by group or other. This
refuses sandbox-owned repo-less task scratch outright. Scratch IO uses fs-safe, and Git
enters `/proc/self/fd/<held store fd>`; the descriptor remains open until all started runs
settle, so replacing the store name cannot redirect a command into the replacement.
Same-uid hostile host processes remain outside this isolation boundary.

Commands use `repo/git-exec.ts` as the worker user with hardened argv, system/global and
ambient Git config disabled, `STORED_OBJECTS_GIT_ENV`, lazy fetch disabled, and
`core.commitGraph=false` / `core.multiPackIndex=false`. Output is bounded and each run has a
default five-minute abort. Started commands are awaited before releasing the section.
This service supplies lifecycle and a Git handle only; fetch/deepen, ancestry selection and
snapshot issuance are separate units. A Git command that writes objects can refresh the mtime
of an object the source already holds (Git's freshen behavior); content is never changed.
The owner accepted this (2026-12-31), so object-writing commands may run against a borrowed store.

`repo/scan-git-fetch.ts` fetches validated named branches/tags into `refs/scan/` using
the stored remote and Haive credential helper, the imported host folder (including the
person's clone for read-only imports), or own storage when no remote exists. It shares
stored source selection with refresh and never reads the checkout's remote config.
Each request starts at depth 1, then deepens by at most 50 to a maximum requested depth
of 1001, with a 30-second deadline and 1 MiB output cap per command. Ref names are checked
in code before Git; fully qualified refspecs follow `--end-of-options`. Commit peeling
refuses non-commit tags. Missing refs/objects, moved tips and an unreached base refuse
explicitly (the latter names the depth); a SHA needs proven reachability through a named
ref, never a bare-SHA fetch. A visible merge base is accepted only with complete history
or after proving every reachable shallow boundary is its ancestor (or equal).
Git's bounded `rev-list --max-parents=0` supplies a superset of the shallow boundaries,
including natural roots, without reading scratch metadata by path; a listed root whose
stored commit object names no parent is natural and hides nothing, so it is skipped. At
most 64 roots are checked per round; a larger frontier keeps deepening. A base still
unproven when deepening stops (the depth bound, or a step that adds nothing) is refused
as "not proven", apart from a base that is not reachable at all. Raw transport output is withheld, credentials ride only in
the helper environment, and remote URLs carrying credential/suffix data are refused.
The workspace accepts only helper credentials, terminal-prompt control and `GIT_ALLOW_PROTOCOL=http:https:ssh`;
its boolean remote guard supplies `{}` itself, and every run strips ambient `GIT_*` and checks source/private-store guards.

The task-bound source and ancestry services are documented in [Step SDK scan git reads](#scan-git-host-reads).

Object format is detected from loose-object and pack/index name widths through a bounded fs-safe scan without reading source config; mixed widths and a mismatched existing scratch config are refused, while an empty store defaults safely to SHA-1 because it has no borrowed objects to misinterpret.
Alternates paths containing quotes, backslashes or control characters are written in Git's C-quoted form so folder-import names cannot split or redirect an alternates line.

### Core-row writes

`ctx.db` is trusted-module authority over the core database, not a database permission
sandbox (`StepContext` in `packages/shared/src/step/index.ts`; the runner passes its database
handle unchanged). Modules may make owner- and task-scoped writes to intended core extension
rows: `review_findings`, `task_dag_*` and `tasks.pre_answers`. Preserve core invariants,
row ownership, task epochs, step ownership, dispositions and idempotency across Retry and
recovery; the context's identity fields do not automatically scope a SQL write. Call
`ctx.host.assertStepOwnership` in the write's transaction ([Step SDK](#step-sdk)).

The API loader authenticates `/m/<id>` routes, but each module route must also constrain
finding and task ids through the task's repository and the authenticated owner's repository
ownership before reading or writing them. Authentication alone does not authorize an id.

Merge `tasks.pre_answers` at both the step and field keys; never replace the map with only
the module's answers. Account for `06-run-config`: it merges existing answers, fills missing
keys, and overwrites mapped keys whose source fields were explicitly submitted in run config,
then persists the whole merged map (`steps/workflow/06-run-config.ts`). Preserve that precedence
and coordinate concurrent read/merge/write operations so unrelated answers survive.

Modules add **no tables or columns to the core database**. Put module-owned schema in the
module's own database through `./ensure-schema` and its `withSchemaLock` transaction
(`packages/worker/src/modules/loader.ts`, `packages/shared/src/module-db/index.ts`). Required
core schema changes belong to core migrations. A read-only route opens the existing database with
`openModuleDatabase(db, id, { createIfMissing: false })`, which skips the database probe and creation;
worker bootstrap keeps the default create-if-missing behavior. The module database has a separate connection:
a core transaction cannot atomically commit its writes too. Use idempotent intents and
reconciliation for cross-database writes, with replay safe after either side fails.

Preserve [review-row history](review-findings.md): never write `fixed` or the superseded
`recurred` disposition, and never infer repair from absence, selection or a model's change
report. Keep disposition updates scoped to the task and current round and guarded on `open`,
so a refutation or human waiver keeps its verdict. A later scan records its own rows rather
than rewriting earlier tasks or rounds. Core `recordReviewFindings` is best-effort, and a manual Retry nulls step output, so
neither is a durable record a report can rely on. A module using rows as required state must make persistence and
replay part of its own step contract rather than assume the telemetry writer guarantees them.

### Output contracts

`@haive/shared/step-outputs` exposes frozen host references for `haive.code-review@1`
and `haive.code-audit@1`, inferred `CodeReviewOutput`/`CodeAuditOutput` and `FileCoverage`
types, exact-reference comparison and safe parsing. The Zod schemas stay private. Parsing
preserves unknown properties at every object boundary and performs no coercion, defaults
or transformations. `@haive/shared/step` re-exports the types only, retaining its runtime
control-class isolation. A module uses `satisfies StepDefinition<Detect, CodeReviewOutput>`
and declares `outputContract: {id: 'haive.code-review', version: 1}` on both the executable
and its composable manifest entry. Boot rejects unknown references and disagreement.

The frozen `STEP_ROLE_REGISTRY` also lists the canonical mixed-author spec ports
`haive.spec.draft@1`, `haive.spec.checked@1` and `haive.spec.resolved@1`. Their data contracts
preserve storage extensions while core readers project declared fields. They have no quote
projection or executable host policy. Module executable and local composable manifest entries may declare `providesRoles` and
`consumesRoles` using exact registered contracts, limited to roles without `hostPolicy`. Both declaration
arrays reject review/audit policy roles. Boot checks parity; declarations cannot
name another module's or core's physical step. Static seeds can carry `dataRoleBindings`,
limited to their own listed steps, and `selectsOwnProviders` (only when every listed step is the
module's own; the type then gets no model-health canary and New Task offers no task-level CLI for it, see [Task types](task-types.md)). Unchanged seeds retain their timestamps. Executable `outputContract` registration and v1/v2 replacement decoding remain
review/audit-only. Data role references are serialized in catalog entries and v3 pins
through the separate declaration schema. Existing v1/v2 role bindings and `replaces` remain limited to review and audit.
Prompt steps now expose own-line agent-only role tokens and host-parsed structured
outputs (see [Task types](task-types.md#prompt-template-steps)); these do not widen module
manifest or executable role authority. `ctx.host.loadRoleOutput(input)` resolves
the exact v3 consumer input under the captured identity and round ceiling, with cancellation
checks. It returns ready, absent, unselected, not-ready or invalid and bounded provenance.
Required unreadable inputs fail by name before dispatch, including after a detect replay.
Registry authorship selects the host adapter: mixed spec roles return
`{adapter: "spec", assignment, agentContext}`. The assignment preserves operator authority;
agent attachments are projected and fenced. Raw storage extensions, iterations and legacy
projections are never exposed. A human/mixed role without an adapter refuses. Module
producers are validated on successful output; an invalid data output fails that producer
and never enters the implementation fix loop. `DataEdgePlanError` also fails a module
consumer without a fix round, whether raised by the pre-dispatch required-input check or
the module's own `loadRoleOutput` call, even with `fixLoopOnError`.

`replaces` declares capability for the two review roles only, with the matching host
reference. It declares replacement capability; admission separately checks every candidate, exact contract equality, explicit role tokens, policy, producer uniqueness and final composition. Only the canonical review and audit roles are replaceable, in one hop. Existing catalog `entry` JSON holds
these serializable declarations; no SQL migration is needed.

The same portable entry exports `readStepRole` and the DTO role projector. A v2 task
binds a role to its physical producer and exact contract on each candidate; readers use that
pin, never live module metadata or a review-looking output. Module lifecycle changes and
catalog edits do not remap a task. Worker output reads, house-rule stamps, learning and prompt
guidance preserve physical invocation/event/source identity. Both task API surfaces project
`outputRoles` after checking ownership; browser code receives no full plan.

Creation writes v2 only when a candidate applies a replacement, and pins effective requirements and bindings at INSERT. The host supplies the canonical review fix evaluator or report-only audit policy (including broad-audit skip), never its CLI seats or dispatch grants. Replacement-capable definitions cannot declare conflicting fix/restart/revise/local/error-loop hooks or `metadata.allowSkip: true`; a review replacement may declare the host loop target without its own executable hook. Missing executable contract/policy support makes a task dead as `pinned-step-support-unavailable`; lifecycle actions never recompute its binding. Builtin output mismatches warn; only bound replacement mismatches fail `step-output-contract-invalid`.

Rollback stops new replacement creation and keeps v2-capable readers and workers for resumable v2 tasks. Never downgrade those pins.

The read-only step canvas displays a selected v2 replacement's review/audit ports from
its decoded candidate binding. Before path selection, task history clears replacement
bindings and labels the null-path graph as candidate-only. It returns only public
role/contract/authorship metadata and edges, never module-private entry fields, output
values, contract schemas or host policy hooks. Declaring replacement capability alone
does not create a runtime data edge. The task history graph stays read-only. Authoring graphs expose module data ports and
connections and prompt data ports. Additional replacement roles remain unsupported.

### Execution declarations

A module's static task-type seed may carry the strict version-1
`executionContract` described in [Task types](task-types.md#pinned-execution-declarations).
Its predicate ids use `module.<id>.<local>` and must belong to the seeding
module. The module-id portion uses the shared `MODULE_ID_PATTERN` rule,
including digit-leading ids and the 23-character bound. On a trusted `StepDefinition`, optional `guardPredicates` maps local
predicate ids to `{argsSchema, evaluate}`. The schema-only export below declares
the same ids and shares each exact schema object. Boot binds and namespaces those
callbacks, refuses unmatched declarations/evaluators, duplicates or missing functions, and
validates stored JSON args against the registered schema. Only the worker
evaluates a predicate, at a guarded span's first step through the guard services
(see Task types); the API never calls `evaluate`. Do not serialize JS,
SQL, expressions, schemas or callbacks into the seed.

An executable fix consumer declares `fixConsumer: {version: 1}` on its
`StepDefinition` and matching composable manifest entry. Boot rejects missing,
forged or mismatched capability metadata; the existing catalog entry JSON
carries the validated version for API admission. This capability grants no
output-contract replacement or host role policy. A capable step must also declare
`editsCodeOrTests: true`; boot rejects it otherwise (`fix-consumer-edits-code-required`). It must
not set `metadata.allowSkip`: boot rejects the combination (`fix-consumer-skippable`), since a
fix target the user could skip leaves a fix round with nothing to repair.
A fan-out step (`agentMining`) is not capable: repair evidence is captured only on the LLM
phase, so the host does not publish its capability, and availability, create and the worker (START, advance, boot, revive) refuse a pin naming one by name rather than let it repair without snapshots; the worker's refusal says it fans out, while availability and create, which see only the withheld capability, refuse it as not capable. The loader logs one warning per withheld step at boot, carrying only the step id. The catalog is synced at worker boot, so until a capable worker has booted, availability and create still read the older catalog and the task dies at START with a named reason.
Every gate admits a pin that selects a capable target on a static pinned run list (see Task types). The fix router resolves a pinned target (see Fix loop), `loadFixLoopDiagnosis()` supplies its
diagnosis, repair evidence follows the capability, and the next-round CLI choice, the gates'
provider options and the api display follow the target's own step id. Readers of the implementation's output follow the pinned target too: the changed-file supplement (`reportedFiles`) reads the target's `filesTouched` only as an array of strings and the git collector keeps the review scope, `loadTaskSimilarSites` reads the target's rounds, and learned guidance (`guidanceTargetStep`) is appended to the target.

The module-owned declaration participates in source-guarded upsert, no-op
comparison and content hashing. A declaration with a selected fix target creates and starts tasks only when the target is capable on a static pinned run list; any other is stored as a validated seed and refused at every gate. A
guarded declaration creates tasks only for a static type whose predicates are
registered. No admin authoring UI is added. Absence keeps the old NULL behavior; an
explicit empty declaration can be pinned. Preserve every task pin on rollback.

### Schema-only predicate registration

A module may export `./execution-predicates` as a default readonly array satisfying
`ModuleExecutionPredicates` from `@haive/shared/modularity`. Each item contains only
`{id, argsSchema}`. `id` is local (`[0-9a-z_-]+`), never `module.<id>.<local>`;
both hosts namespace it with the validated manifest id. The execution contract allows
up to 128 characters including that prefix. Duplicate ids, namespaced
or invalid ids, missing `safeParse`, extra item keys (including `evaluate`) and
non-array exports refuse boot. An absent export contributes an empty map.

For example, in a schema-only `execution-predicates.ts`:

```ts
import { z } from 'zod';
import type { ModuleExecutionPredicates } from '@haive/shared/modularity';

export const plannedArgs = z.strictObject({ producerStepId: z.string() });
export default [{ id: 'planned', argsSchema: plannedArgs }] satisfies ModuleExecutionPredicates;
```

Publish JavaScript and declarations for this entry in `package.json` exports, just
as for `./manifest`. The entry and its transitive imports must contain schemas only:
no step imports, evaluator, worker dependency or top-level effects. The generator
imports it into both API and worker registries; `./steps` stays worker-only. The
API does not inspect a step graph or evaluate a predicate. Installed-package name,
module-id, dependency and exact-version parity keep the existing boot/build checks.

The executable step imports `plannedArgs` from that schema-only file and declares
`guardPredicates: {planned: {argsSchema: plannedArgs, evaluate}}`. Worker boot
requires exactly one evaluator for every declaration and one declaration for every
evaluator, and refuses duplicate evaluators and invalid local ids. Schema comparison
uses object identity within the worker process: the exports must reuse the same
schema constant, including when schemas have refinements, transforms or closures.
A separately constructed lookalike refuses too. JSON-schema equivalence cannot
prove equivalent executable validation, and no schema is serialized or hashed into
storage. Modules should keep this shared entry unbundled across their exports so
both imports resolve the same object.

The API's validated boot map feeds public/admin availability, stored static
composition validation, structural PATCH checks and the
locked v3 pin builder. The create routes also pass it, as forward wiring: their bodies carry no
execution contract yet, so it validates nothing there today. Module lifecycle checks and their locks retain precedence.
Missing exports leave referenced predicates unknown and conditional validation
fails closed; catalog JSON never reconstructs a schema. Ordinary NULL/inert pins
keep their existing reads, locks and returned bytes.

No scan seed is installed. A valid guarded composition passes admission for a static type, and so does a pin selecting a capable module fix target. Registration itself evaluates nothing. There is no DDL.
Deploy module declarations and matching host support together. A module that declares `guardPredicates` without the `./execution-predicates` export fails worker boot ("has no declaration"). Rollback removes new
exports/importing consumers together (a module importing a new SDK symbol needs a
compatible host), retaining migration 0245 and every immutable pin/decision. Retain
capable workers for all resumable pins; never erase or reinterpret them for rollback.

### Fan-out seats

A module may declare optional `miningSeats` in its manifest, keyed by local exported
`agentMining` step id. For example, `miningSeats: { analyze: [{ id: 'security',
label: 'Security' }] }` describes the seat of `module.<id>.analyze`; use that same
seat id as the mining dispatch's `roleKey`. Derive the declaration and dispatch
roster from the module's own dimension list so the two stay in sync.

The shared manifest parser rejects namespaced or invalid step keys, duplicate
seat ids, empty lists, blank labels and descriptor fields other than `id` and
`label`. Seat ids are at most 32 characters, begin with a lowercase letter and
contain lowercase letters, digits, underscores or hyphens, with colon-separated
segments allowed. `default`, `fix:` slots and prototype names are reserved. The
worker also refuses a declaration whose step is not exported or has no
`agentMining`, and a seat id that equals one of that step's `cliRoles` ids, since
seats and roles share the same preference rows. Local names always belong to the
module, even when the same local name exists in core; they never replace a core
step's seats.

The API's `resolveMiningSeats` is the single union of core `STEP_MINING_SEATS` and
validated installed module declarations. When any installed module declares seats it
reads deactivation state on each call; otherwise it returns the core map without a
query. It serves role-preference loading, task step annotations (including upcoming and
New Task CLI lists) and current-step provider aggregation. Seats stay separate
from `cliRoles`, whose length controls loop passes. Existing task choices and
saved seat preferences keep their normal precedence and default-provider fallback.
Deactivating or removing a module hides its seats without deleting those choices;
reactivation restores them. There is no schema migration. Rollback removes the
optional declaration and consumer together, leaving stored choices inert.

## Published-image installs

An install that runs published images (`docker-compose.run.yml`, see
[Cutting a release](release.md)) has no pnpm and no source checkout, so `pnpm module` does not
exist there. Which modules it carries moves with the images it runs, and `/admin/modules` shows the
same states either way.

**The leak gate.** A per-customer channel's images are checked locally before anything is pushed:
`node scripts/channel-gate.mjs --expect <expect.json> --token-file <file>`. The vendor npm token must
appear nowhere (`scripts/smoke/scan-image.sh`, the token passed in its environment). The module names
found in every layer, registry `@haive-module+<id>@<version>` and folder modules under
`app/modules/<dir>/` and `app/external-modules/<dir>/`, must equal the entitled set for the api and the worker and be a subset of the
modules with web parts for the web image. A folder's `package.json` is read in every layer that
writes it, so a name a later layer overwrote still counts. The two folder trees retain distinct
paths even when their directory names match. A non-directory entry under either tree other than
`.gitkeep` is refused. Every registry module in the expectation names its version (one without is a
malformed expectation, exit 2). The api and worker images must carry exactly that version: another
version, or a module linked in with no version to read, is an offender. The standalone web image has
no `.pnpm` paths, so its versions come from its module list instead: an expected registry module with
web parts must be listed with its expected version. A local module's version is never compared. The generated module
registries, read inside the image with no network, must equal the expected sets; the api and the
worker must carry `HAIVE_VERSION`; and no `.npmrc` in any layer may hold a credential (the D1b rule,
which also finds an indented key). It exits 0 only when every image passed, 1 with one `OFFENDER`
line per finding, and 2 when it could not look, offenders still printed; it never prints the token or
an `.npmrc` value. A multi-platform `docker save` is refused (2): channel images are single-platform.

### Building a channel (`scripts/build-channel.mjs`)

`node scripts/build-channel.mjs --tag vX.Y.Z --channel <name> --modules <file.json> --token-file <file>
[--registry <output-prefix>] [--source-registry <stock-prefix>] [--out <dir>] [--replace]` builds one
customer's images locally and runs the gate on them. It never pushes or logs in; publishing is a separate
step that reads its record.

- Inputs: a final tag only (`vX.Y.Z`, no prerelease), resolved to its commit and exported with `git archive`
  into a temp dir outside the repository; never the working tree. `<file.json>` is a JSON array of exact
  `@haive-module/<id>@<version>` specifications. The channel name is 1-32 lowercase letters, digits or dashes.
- Preflight, before any network use: the tag's tree must hold `scripts/module.mjs`, `scripts/gen-modules.mjs`,
  `scripts/own-module-builder.mjs`, `docker/own-module-builder/Dockerfile`, `packages/api/package.json`, and, in
  each of the builder, api, worker and web Dockerfiles, an `id=npmrc` secret mount and a `production` stage
  (whole comment lines ignored, as Docker ignores them). v0.2.0 and older are refused
  (exit 2, the missing or unreadable file or the missing stage named). The working tree's `scripts/channel-gate.mjs` and
  `scripts/smoke/scan-image.sh` must be clean, because the gate runs from this checkout, not from the tag.
- Compatibility: a channel build runs the tag's own `scripts/module.mjs`. Tags cut before the
  `registry-module.mjs` fallback keep the metadata-only path: omitted exports fail with
  "does not export ./manifest". When registry entitlements are requested, preflight requires that
  tag's tree to contain `scripts/registry-module.mjs`, checked before `scripts/module.mjs`;
  otherwise it exits 2 before registry access and asks for a tag containing the fallback.
- Modules: `module add` runs once per entitled package inside the tree. A `modules/<dir>` counts as a local module
  only as `gen-modules` counts it: its package exports `./manifest` and the tag's api `package.json` depends on
  it. Its web parts are read from its `./dashboard` and `./web` exports; a folder without `package.json` is
  skipped, an unreadable or malformed one stops the build with its path named.
- Token: pnpm and `npm pack` read it through a private 0600 `.npmrc` in scratch, selected by
  `NPM_CONFIG_USERCONFIG`; BuildKit reads that file through `--secret id=npmrc`. Only the file's path
  reaches argv or env; the token stays out of argv, env and build ARGs. Streamed output is scrubbed of it
  across chunk boundaries. Scratch, the pnpm cache (`XDG_CACHE_HOME`) and the secret are removed on every
  path. Each registry-module inspection also removes its separate scratch directory holding the tarball
  and npm cache in `finally`. A cleanup failure prints the leftover path and keeps the original result.
- Images: api and worker are built with `--target production`, `--load`, `HAIVE_VERSION` and the build
  platform, tagged `<registry>/haive-<channel>-<host>:<version>`. The builder
  (`docker/own-module-builder/Dockerfile`) is built the same way from the same prepared tree as
  `haive-<channel>-builder`, always, because a channel install may add own modules later: it is the paid+own
  customer's builder, and it bakes in the entitled packages and their pnpm store but never the token. Web is rebuilt only when an entitled module
  exports web parts. Otherwise the stock `<source-registry>/haive-web:<version>` is pulled for that platform.
  `--source-registry` defaults to `HAIVE_REGISTRY`, then `ghcr.io/martinambrus`. An existing local tag is
  refused unless `--replace` is given. Default BuildKit attestations are kept. The gate's `docker save`
  accepts both a `--load` build and a single-platform pull of a multi-platform index on the containerd image
  store (one manifest entry), measured 2026-11-05.
- Result: the gate's exit code. Only on exit 0 is `<out>/build-record.json` written. A stale record is deleted
  before building, and a failed run leaves its tags for diagnosis. The record carries `"schema": 2`, the tag,
  commit, channel, version, platform, the docker image store, and per image its `ref`, `built`, `id` and, for
  the stock image, its `repoDigest`. Ids are read before and after the gate, and a change is refused. Under
  the containerd store `id` is the index digest; under the classic store it is the config digest. Schema 2
  adds `images.builder`; the boot check still reads a schema-1 record, publish refuses one (exit 2, "record
  has no builder"), since an older publisher would silently drop the builder.
- Gate: the builder is scanned with the api and worker rules (module footprint, `.npmrc`, token bytes, version
  stamp). It has no compiled module registry, so its module set is read from
  `/app/packages/{api,worker}/package.json` dependencies and the installed module metadata.

### Boot check (`scripts/channel-boot-check.mjs`)

`node scripts/channel-boot-check.mjs --record <build-record.json> [--timeout-ms <n>]` boots a built channel
and proves which modules its processes actually load. Plan item 9a requires it once per build, before
publishing, because an image carrying another customer's module is the one defect a later release cannot undo.

- Stack: one throwaway network with Postgres and Redis (the compose images), the migration applier, then the
  api and the worker, each run by its recorded image `id` with `--pull never` and the record's platform. A ref
  that no longer resolves to the recorded id is refused (exit 2). No `docker.sock`, no `--privileged`, no host
  bind mount; the api publishes one ephemeral port on 127.0.0.1. Web is not booted.
- Names are `hbc-<channel>-<random>`, never `haive-*`, and the network, both volumes and every container carry
  the label `haive.boot-check=<that name>`, so anything a killed run leaves is findable (images cannot be
  labelled). Containers, volumes and the network are removed on every path; SIGINT, SIGTERM and SIGHUP abort
  the run into that cleanup, a repeated signal does not interrupt it, and an EPIPE or EIO on stdout (a closed
  terminal) is ignored at any time so the cleanup finishes. A Postgres or Redis image is removed only when this run proved it absent before pulling it;
  a pull that failed leaves nothing to remove.
- Secrets (database password, encryption key, setup token, admin password) are generated per run, passed by a 0600 env file in a
  private temp dir outside the repository, and scrubbed from every printed line, failure logs included.
- Check: it registers the bootstrap admin and polls `GET /modules/loaded` until the worker half has reported.
  The ids each half loaded must equal the record's `modules` (entitled registry packages plus the tree's local
  ones). Exit 0 equal, 1 mismatch with one `OFFENDER` line per extra or missing id per half, 2 could not check
  (bad record, boot failure, timeout). `--timeout-ms` bounds each boot stage, not the whole run.
- Scope: it proves what LOADED, from the baked module registry. A package present in an image but not
  registered is invisible to it; the leak gate (`channel-gate.mjs`) proves what is PRESENT. Publishing must
  run both.

### Publishing a channel (`scripts/publish-channel.mjs`)

`node scripts/publish-channel.mjs --record <build-record.json> [--registry <prefix>] [--out <dir>] [--dry-run]
[--confirm-absent <ref>]... [--timeout-ms <n>]` publishes one gated build. The record exists only when the
leak gate passed; the script runs the boot check itself (the imported `run`, not a second copy) and pushes
nothing unless it exits 0.

- Order: re-check every recorded image `id` against its ref (mismatch exit 2), boot check, prove that EVERY
  destination tag is absent, print the plan, push api, worker and builder, copy the stock web, re-read each
  pushed digest, write `release.json` locally (no-overwrite), then build and push the manifest image LAST.
  `--dry-run` stops after the plan and also refuses an existing `release.json`.
- Destinations: `<registry>/haive-<channel>-{api,worker,web,builder,release}:<version>`, `<registry>` the record's own api
  prefix unless `--registry` says otherwise. What is pushed is the single platform image manifest the gate
  scanned: BuildKit attestation manifests that ride along with a `--load` build are left out, and the stock
  web is copied by the platform digest inside its recorded `repoDigest`.
- Manifest: produced by the `build-release-manifest.mjs`, migrations, shared schema source, compose
  bundle and `install/bundle-env.json` of `record.commit` (`git archive`), not the working tree, so
  `migrationHead`, `contracts` and target bundle hashes describe the tagged tree. The archived generator
  imports its archived schema with the invoking checkout's installed dependencies and reads that checkout's
  complete release-tag history. Base and run compose files are required; overlays may be absent. `images` hold pinned
  `<repository>@sha256:<digest>` refs, because a channel's images live in channel-named repositories a bare
  digest cannot be pulled from. `images.builder` is optional in the schema and set only by a channel publish;
  the public manifest has none. A public updater ignores `images` and composes refs from the version; a
  channel install upgrades to exactly these pins (see "Upgrading a channel install").
- Manifest image: `haive-<channel>-release:<version>` is `FROM scratch` with `/release.json`
  (byte-identical to the local file), `/bundle/<allowed compose files>` and the label `org.haive.release=1`.
  Its payload context holds only the manifest and the staged compose files the generator hashed; the
  Dockerfile is separate. The env declaration is removed before the build; `.env` is never archived. It gets the same absence proof,
  `--confirm-absent` and digest re-read as the others. An install reads it with `docker create`, `docker cp`
  and `docker rm`, so one registry credential reaches both the manifest and the images.
- Absence proof, fail-closed: a tag counts as absent only when the authenticated
  `docker buildx imagetools inspect` exits 1 with a line that is exactly `ERROR: <ref>: not found` (MEASURED
  on ghcr.io and `registry:3`) AND an anonymous registry GET (with the registry's anonymous Bearer token,
  same https host only, when it answers 401) returns 404 with only `MANIFEST_UNKNOWN`/`NAME_UNKNOWN` errors.
  When that anonymous read is denied (MEASURED: ghcr.io answers 401, and its anonymous token is DENIED for a
  repository that does not exist yet), the daemon's line decides alone. That shape sits in one constant
  marked volatile, so a reworded daemon or a normalized ref refuses rather than overwrites; an unrelated
  `not found` (a missing credential helper) does not count. Any other failure, `failed to authorize`
  included, exits 2. A first publish to a new private repository can prove neither:
  `--confirm-absent <exact ref>` is the operator's statement that it is absent, accepted only for a
  destination whose proof was denied, never for a 5xx, a network error or a tag seen present. UNMEASURED: an
  authenticated inspect of a missing tag in a private ghcr repository.
- Credentials: the operator's docker credential store. The script never runs `docker login`, never takes a
  token flag, and never prints a token or a helper's output.
- Local tags: a destination tagged locally for a push (the manifest image included) is put back as it was when
  anything between the tag and the push fails: the tag that existed before the run is restored, a tag the run
  created is removed; when the removal fails but a re-inspect finds the tag absent, nothing is reported. SIGINT,
  SIGTERM and SIGHUP abort the run, and the boot check inside it, into cleanup.
- Commands both scripts run go through one runner (`scripts/channel-capture.mjs`, `createCapture(<MiB>)`): each
  caller keeps its own output cap, a timeout fails with code `ETIMEDOUT`, and an abort or timeout sends SIGTERM
  then SIGKILL one second later.
- Exit 0 published; 1 a gate said no with nothing pushed (boot-check mismatch, an existing tag); 2 could not
  publish. A failure after a push exits 2 and names every attempted and verified remote ref; nothing remote is
  ever deleted, and a re-run then refuses on the existing tag. A failure before `release.json` is written
  leaves no manifest. A failure building or pushing the manifest image leaves the runtime tags public and
  keeps the local `release.json` (named in the error), with no install able to read it yet. Only then does the
  script print `recovery` lines: inspect the release ref first, then a shell-quoted command that rebuilds the
  manifest image from the retained `<out>/release.json.image/context` and its separate Dockerfile, then
  pushes it. This retains the bundle as well as the manifest after scratch cleanup. The retained context
  is removed on success or a failure before the manifest write; an existing context refuses before any
  push. Recovery lines name paths and refs only, never a credential.
- Limits: the absence check and the push are not atomic (registry tag writes are unconditional), so two
  concurrent publishers of one version can race; only registry-side tag immutability closes that. The script
  imports `packages/shared/src/release/manifest.ts`, so it needs the repository's installed dependencies and
  a Node with type stripping.

### Installing a channel

`install/install.sh --channel <c> --registry-user <u> --version <v> [--channel-registry <prefix>]` (PowerShell:
`install.ps1 -Channel <c> -RegistryUser <u> -Version <v> [-ChannelRegistry <prefix>]`, which also takes the GNU spellings and
the base's bare positional order Version, Dir, InstallId, Channel)
installs a channel from its private registry. `<c>` and `<prefix>` follow the build-channel CHANNEL and PREFIX rules;
the prefix defaults to `ghcr.io/martinambrus`. Public and channel installs both verify every fetched
compose file against `bundle.files` when present and write the initial `.haive-bundle.json` record
with the version and hashes of installed files only. A release without `bundle` writes no record.
Hash mismatches refuse before the destination is written, including with `--force`.
Both the host helper and updater require Docker Compose 2.24 or later for `!reset`.
Without `--channel`, or with `public`, none of the channel behavior below happens.
A channel has no `latest`: the version is required and its absence refuses.

- Token: from `HAIVE_REGISTRY_TOKEN` (removed from the environment at once) or a no-echo prompt that restores the
  terminal on every exit. It reaches `docker login --password-stdin` only, never argv, a file the installer
  writes or a message.
- Order: a scratch `DOCKER_CONFIG` (0700, `config.json` 0600, seeded with an empty auth entry so Docker Desktop does
  not pick a credential helper) holds the login. The installer pulls `haive-<c>-release:<version>`, reads
  `/release.json` by `docker create` + `docker cp` + `docker rm -f` (removed on every path), caps it at 1 MiB, and
  parses it with a strict JSON reader in awk (duplicate keys, escapes in keys and nesting past 64 refused). The
  manifest's `channel` and `version` must equal the request, and the `api`, `worker`, `web` and `builder` pins
  must each be `<prefix>/haive-<c>-<host>@sha256:<64 lowercase hex>`. Any failure refuses before the install
  directory is touched; there is no public fallback.
- Contexts: the daemon the user selected (`DOCKER_CONTEXT`, else the user config's `currentContext`) keeps
  working under the install credential. For each non-default name only `contexts/meta/<sha256(name)>` and
  `contexts/tls/<sha256(name)>` are copied, links dereferenced so nothing is changed in the user's store; a
  missing hash tool, a hash that is not 64 lowercase hex or a missing meta dir refuses. Both are kept in
  `<install>/.docker`; `currentContext` is written only when the user config named a non-default one, so a
  context selected by `DOCKER_CONTEXT` alone is used by `./haive` only from a shell that still sets it.
- Written: the keys under "Upgrading a channel install" go to `.env` (0600), and the scratch config becomes
  `<install>/.docker` only after `.env` is written, so a failure before then leaves no credential in the install
  directory and a `--force` retry works. The final `.docker` is claimed by an exclusive `mkdir`, so a destination
  that already holds one (or a link by that name, or a concurrent installer's) refuses; a run that loses the claim,
  fails or is interrupted afterwards removes only the `.docker` and `.env` it created, and `config.json` is 0600
  after the move. The install directory is normalised to the lexical form the updater
  compares (`./x`, `/./` and a trailing slash collapse), and a channel install refuses `..` and characters outside
  letters, digits, spaces, `_`, `-` and `.`. The PowerShell installer re-applies the owner-only DACL (or POSIX
  0700/0600) after the move.
- Bundle verification uses the already-read channel manifest; it never fetches a second manifest
  from the public release. Compose downloads are staged in private scratch and checked before
  credential placement or destination writes. The POSIX record has the install directory's
  owner/group and mode 0644; PowerShell uses the install directory's inherited Windows ACL.
- `--check`: login and manifest read under the scratch config, then removed; writes nothing.
- Generated `./haive`: reads `.env` as data (it never sources it) and exports `DOCKER_CONFIG` for compose, so
  `up` and `pull` use the install credential. `upgrade` runs the updater with `--channel`,
  `--manifest-image <prefix>/haive-<c>-release:<v>`, `--version`, `-e DOCKER_CONFIG=/install/.docker`,
  `-e HAIVE_INSTALL_DIR_HOST` and any extra arguments after the image (`--change-channel <c>`, `--check`). On every install, public included, `DATABASE_URL` and `CONFIG_ENCRYPTION_KEY` pass
  to the updater by name with the values in the docker child's environment only, as the api's POST /upgrade does.
- Uninstall: the generated script also removes `<install>/.docker`.
- Tests: `scripts/test/install-channel.test.mjs` runs both installers against a fake docker that records argv.
  CI's `Module scripts` step runs the shell controls; `platform-checks` `installer-controls` runs both shells on the
  pinned PowerShell image plus the public byte-identity baseline against full git history, and fails rather than
  skips when either is missing. UNMEASURED: native Windows DACLs across volumes and Windows PowerShell 5.1.

### Upgrading a channel install

A channel install's `.env` holds `HAIVE_CHANNEL`, `HAIVE_CHANNEL_REGISTRY`, `DOCKER_CONFIG=<install>/.docker`
and the three `HAIVE_{API,WORKER,WEB}_IMAGE` pins. Absent or `public` means a public install, whose upgrade path
is unchanged. `HAIVE_REGISTRY` stays the public registry: the updater image and the stock services are not
per-customer.

- Trigger: the admin page's POST /upgrade passes `--channel <c>`,
  `--manifest-image ${HAIVE_CHANNEL_REGISTRY}/haive-<c>-release:<version>`, `-e DOCKER_CONFIG=/install/.docker`
  and `-e HAIVE_INSTALL_DIR_HOST`, names only, never a token. It refuses a channel or registry that fails the
  build-channel CHANNEL/PREFIX rules. GET /upgrade reports `channel`. `docker-compose.run.yml` passes the three
  keys to the api.
- Credential: the updater applies the install `DOCKER_CONFIG` to its own docker calls before recovery and
  the manifest read, from the one read of `.env` made under the lock (a dry plan takes no lock and reads it up
  front). It must equal `<host install dir>/.docker` (refused otherwise), translated to
  `/install/.docker` inside the api-launched container. The own-module builder gets that directory mounted
  read-only plus `BUILDX_CONFIG=/tmp/buildx` and `DOCKER_HOST=unix:///var/run/docker.sock`, because buildx refuses a read-only `$DOCKER_CONFIG/buildx`
  (MEASURED: `mkdir ...: read-only file system`). Every updater and builder container that reads the install
  `.docker` (`./haive upgrade` in both shells, POST /upgrade, the builder) pins that `DOCKER_HOST`: a context kept
  for the host points at an endpoint the container cannot reach, and the container reaches the daemon only
  through the mounted socket. A public install's docker calls see no change.
- Manifest: `--manifest-image` and `--manifest` are exclusive, and a channel install requires the image (with
  `--version`); argv errors exit 2. A run with no target still finishes an interrupted upgrade first. The image must be `${HAIVE_CHANNEL_REGISTRY}/haive-<channel>-release:`; the
  updater reads `/release.json` by `docker create` + `docker cp <ctr>:/release.json -` + `docker rm -f` of a temp
  container, removed on every path. The tar stream is capped while it is read (1 MiB payload) and must hold one
  plain `release.json` entry with a valid header checksum; anything else refuses, and nothing is extracted. The
  image is pulled even when cached and kept afterwards (a few KB per version): a presence probe cannot prove this
  read owns it while another process may pull the same ref. A failed container removal after a successful read
  throws; after a failed read the read error wins and the removal failure is reported as a `warning` event naming
  the container. A manifest whose `channel`
  or `version` differs, or an image that cannot be pulled, refuses. There is no public fallback.
- Images: without own modules the overrides are the manifest's pinned api/worker/web; with own modules the base
  images and the builder come from the manifest, and a manifest without `builder` refuses. Every pin must be in
  `${HAIVE_CHANNEL_REGISTRY}/haive-<channel>-<host>`. The `.env` settings are read under the upgrade lock, so
  the journal's previous images are the ones in force; a channel install with no current pins, or with only some
  of the three, refuses (`rollback-images-missing`). Rollback inventory lists digest forms (`repo@digest` and
  `repo:tag@digest`) for a channel install and for a public install whose overrides carry a digest, so digest
  pins pass preflight.
- `--replace-modified-bundle` explicitly accepts replacing local compose edits or an unknown
  legacy bundle. The updater backs up accepted edits before replacement; see [Cutting a release](release.md).
  Generated required keys stay in `.env` after rollback so rollback cannot reopen missing auth.
- `--dry-plan` (channel installs only) prints the computed image plan from the manifest and touches no database.
- Revocation: the vendor revokes the token; the next pull fails closed and the running stack keeps running.

## Own modules on a published install

`haive-builder:<version>` supplies the core source, Node, pnpm, installed dependencies and pnpm
store. Its Dockerfile is `docker/own-module-builder/Dockerfile` (repository-root context); the
ordinary release matrix publishes it. A vendor builds the same Dockerfile from an entitlement-filtered
context for a customer with paid modules. Only that customer's packages may be installed or present:
the public builder must never contain private packages. Publish it only from the clean public
release checkout: a direct development-checkout build includes that checkout's external clones.
Vendor registry credentials use the optional
`npmrc` BuildKit secret, which is not copied into the image. A customer-side rebuild uses the baked
closure and can fetch public npm dependencies without receiving a vendor token. An incomplete private
closure fails the build; there is no credential fallback.

The one-shot accepts prepared module folders under `/input/<id>/` and `HAIVE_BUILD_PLAN` JSON:

```json
{
  "version": "0.2.0",
  "builderImage": "ghcr.io/martinambrus/haive-builder:0.2.0",
  "baseImages": {
    "api": "ghcr.io/martinambrus/haive-api:0.2.0",
    "worker": "ghcr.io/martinambrus/haive-worker:0.2.0"
  },
  "outputImages": {
    "api": "haive-own-api:0.2.0-install",
    "worker": "haive-own-worker:0.2.0-install"
  }
}
```

Run the matching builder with `docker run --rm`, mount `/var/run/docker.sock` at the same path,
mount the prepared module directory read-only at `/input`, and pass that JSON with
`-e HAIVE_BUILD_PLAN=...`. No host Node, pnpm or Haive checkout is needed. Inputs must already be
fetched and pinned, by hand or through the install sources below.
The builder checks its release stamp, refuses collisions with baked modules, adds own packages to
the disposable workspace dependency lists, installs dependencies, and runs existing codegen and
package builds. It derives only api and worker by default. A module exporting `./web` or
`./dashboard` requires `rebuildWeb: true` and web base/output image references; otherwise the build
fails before producing a candidate. Runtime-fetched declarative pages need no web rebuild.

This one-shot has host-root authority through the Docker socket, and module build scripts execute
with that authority. Only use trusted modules and trusted builder images. The input mount is read-only;
all package edits and dependency installation happen inside disposable build stages. Nested `.git`,
`.env`, `.env.*`, `.npmrc`, `node_modules` and the `.haive-source.json` pin marker are excluded
from the own-module build context (`BUILD_CONTEXT_IGNORE`, pinned by its test).

Installation callers run the one-shot before bringing up services, then persist the successful output
references as `HAIVE_API_IMAGE` and `HAIVE_WORKER_IMAGE` (and `HAIVE_WEB_IMAGE` when rebuilt) in `.env`.
The run overlay uses the API override for both api and db-migrate. Keep the source configuration in
that file too: `HAIVE_OWN_MODULES_HOST_DIR` is an absolute **daemon-side** prepared module directory;
`HAIVE_OWN_MODULES_REBUILD_WEB=true` opts into web builds; optional `HAIVE_BUILDER_IMAGE` is a
customer builder reference containing `{version}`. Its default is the install's registry plus
`/haive-builder:{version}`. Keep module selection in that directory exact; removing a folder omits
it from the next derived image without purging its data. An empty own-module directory is refused;
to remove the final own module, select the prebuilt images and clear the own-module configuration.

Upgrade Phase 0 pulls the new bases and matching builder, then repeats this build before draining.
Every attempt uses fresh local output tags, preserving the running images. Local image repositories
use `HAIVE_INSTALL_ID` from the install's `.env`; missing or empty means the default `haive`, even
when the updater's ambient environment names another install. The new image/build settings are
resolved together with Compose's `.env` rules (quotes, comments and interpolation); current installed
version/registry references resolve from the install file rather than the updater image's baked target.
Preflight and the build share that snapshot. Malformed settings fail before any hold or pin write.
A failed pull/build changes
no pins or maintenance state. The journal records the registry and exact previous and target overrides before the first
hold, so migration/commit one-shots use the derived targets and rollback/crash recovery restore the
previous references. Old journal rows without image overrides retain their original registry/tag
behavior. Do not prune previous local images before upgrading: preflight checks those exact references.
Vendor delivery must run the existing channel leak/token/module gate on the complete derived image set;
the builder does not replace entitlement/channel resolution or publication gates.

### Install sources (admin Modules page)

The admin Modules page records where each own module comes from (`module_sources`, migration 0221)
and fetches it into `HAIVE_OWN_MODULES_HOST_DIR`. It is live only on a published-image install:
`HAIVE_PUBLISHED_INSTALL: 'true'` is set for api and worker in `docker-compose.run.yml` and nowhere
else, so a source checkout gets 409 `source_checkout` on every write and the page shows a read-only
note pointing at `pnpm module add`. Saving or fetching never builds or swaps an image: a pinned
module applies at the next upgrade or an explicit build of the one-shot above.

- New and edited rows are git sources only (https URL without userinfo, query or fragment; a bare
  branch, tag or 40-hex SHA as ref). The module id is unique. Registry install sources are no longer
  offered or accepted; git sources cover this use. Stored registry rows remain readable, show as
  unsupported, and can be deleted with their token, even if their old fetch state is queued or fetching.
  They cannot be edited or fetched from the page. Fetching an unsupported stored kind returns 400
  `module_source_kind_unsupported`. This does not change registry package installation through
  `pnpm module`, generated module provenance, or channel packaging.
- A stored token belongs to the origin (scheme, host, port) it was entered for. An edit that moves the
  URL to another origin with a blank token field answers 400 `module_source_token_origin` and writes
  nothing: the dialog asks to enter the token again or clear it. A stored registry row has no URL, so
  the same applies when its token would move to a git URL. Edits on the same origin keep the token.
- The access token is install-wide per source, stored by `SecretsService` in `system_secrets`
  under `module_source:<id>:token`, and never returned: responses carry `hasToken`. A blank token
  on edit keeps the stored one; an explicit clear removes it. `has_token` records that a token was
  saved, so the list also reads the row and answers `tokenUnreadable` or `tokenMissing` (the key-loss
  discard removes the row), and a fetch of such a source fails rather than run without the token.
  Every add, edit, delete, fetch and refresh writes its audit row in the same transaction and fails
  with it. Changing a source's identity clears `resolved_sha` and its fetch state.
- Fetch (`POST /modules/sources/:id/fetch`) queues a job on its own queue (`QUEUE_NAMES.MODULE_SOURCE`,
  concurrency 1). The worker resolves its own image first (the pin helper runs from it), so a
  missing image fails before any git process or transfer. It clones through the hardened git path,
  resolves the ref to a commit SHA once and stores it in `resolved_sha`, with the namespace it came
  from (`refs/heads/<ref>`, else `refs/tags/<ref>`; a branch wins when both exist) in
  `resolved_ref` (migration 0222); later fetches build that SHA, and when a fetch by SHA exits
  non-zero the fallback fetches the recorded namespace, so a tag is never read as a same-named
  branch. A fetch by SHA that gives no answer (timed out, no exit status) does not fall back; it
  fails as "Module git fetch failed". A ref that is itself 40 lowercase hex and names no branch or
  tag on the remote is taken as that SHA on its first resolution: it is fetched by object,
  `resolved_ref` stays NULL, and a server that refuses the object ends `module_source_ref_unavailable`.
  A branch or tag with that name pointing at a different commit refuses
  (`module_source_ref_ambiguous`), so a SHA pin never builds another commit. A row pinned before
  0222 has no namespace: the fallback lists both and takes the one still
  pointing at the pin, else the branch; a ref that moved refuses (`module_source_ref_moved`), a ref
  that exists as neither refuses (`module_source_ref_unavailable`), and a fallback fetch that gives
  no answer (timed out, no exit status) fails as "Module git fetch failed". Only Refresh (`refresh: true`) re-resolves
  the ref to a newer commit, and it clears `resolved_ref` with `resolved_sha`. Status moves
  `queued`, `fetching`, then `pinned` or `failed` with a scrubbed `last_error`; a 10s sweep
  re-queues rows left `queued` or `fetching`.
- Size: the module tree limit (64 MiB) is enforced while git writes, not only afterwards
  (`boundedTransfer`). The fetch counts the packed objects under `.git`, the checkout counts the
  expanded work tree, each polled every 25 ms through no-follow reads and checked once more on
  exit. Past the limit, on a timeout or on overflowing output the git process group is stopped
  (SIGTERM, SIGKILL after 1 s, released after 2 s) and awaited before the temporary tree is removed,
  so no index-pack writes behind the removal; a size breach fails the row with "Module tree exceeds
  size limit". The poll is approximate by one interval; the exit check is exact, and pack overhead
  counts. The poll also refuses a tree deeper than 32 levels or past 5000 entries (files,
  directories and links alike; the same `MODULE_TREE_ENTRIES` limit the finished-checkout
  validation applies), failing the row with "Module tree exceeds entry limit". A single
  directory is listed whole before its entries are counted, so the entry poll is bounded by one
  directory listing rather than one interval.
- The storage CHECK constraints and legacy package/version columns remain for compatibility with
  stored registry rows; this change has no database migration. Rollback reverts the application
  change. A later cleanup must first inventory and migrate or delete remaining registry rows and
  tokens, then tighten the `module_sources` kind and fields CHECK constraints with a new guarded numbered
  migration (never `modules_source_check`, which records module provenance); restore those
  constraints before rolling that later cleanup back.
- The worker never resolves the host directory by name. It streams the validated tree (no nested
  `.git`, links or special files; depth, entry and size limits) as tar into a helper container run
  from the worker's own image (`--pull never`) with the directory bind-mounted, which stages it,
  writes `.haive-source.json` (url, ref, sha), and swaps it into `<dir>/<id>` with `renameat2` under
  `flock` LOCK_EX. The builder's snapshot takes LOCK_SH, so a build never reads a half-written pin.
  A module folder without a valid marker (placed by hand) is never replaced. Leftover
  `.<id>.tmp-*` stages are removed by the next pin of that id.
- Deleting a source removes the row and its token but keeps its pinned folder; remove the folder
  by hand to drop the module from the next build.

### Insight summary and conditional gate declarations

`@haive/shared/step` exports the version-1 `InsightSummary` type alongside the four
existing task-bound host services; there is no additional dispatch service. Summary
copies are bounded and never serve as verified-repair telemetry or control state.
The complete immutable `task.markdown_report` snapshot is paged through the owner-scoped
report route, remains readable after completion, and uses the generic Markdown reader.
Event polling pages its `items` array as well.

Composable entries may explicitly declare `loopBeforeClose` for a branch chosen before
a closing action, requiring `closes` and a loop target. Gate 3 uses it for human picks,
with `loopTargetWhenPresent: true` so lists without 08e remain valid and summary-only.
That conditional declaration requires a target, and when present its ordering and
cross-barrier constraints still apply. Built-in boot path closure is unchanged.
Default closing-barrier behavior and later cross-barrier loop refusal remain unchanged.
Retain compatible readers/workers for resumable tasks carrying new declarations or
insight continuations; never regenerate or downgrade their stored pins.
