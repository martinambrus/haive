# Testing

How tests are written and run. The rule exists because the unit tests outgrew their CI job: on 2026-11-12
three PRs in a row (#1098, #1099, #1100) were cancelled at the job's 20 min limit with no failing test.
MEASURED locally the same day (vitest JSON reporter, 16 cores): 1,687 test files, 1,690 s of summed per-file
time, 1,404 s of it in `@haive/worker`; the slowest 40 files were 63% of the total and 63 files ran over 5 s.
Almost all of that came from two habits, which the rules below replace: proving a limit by building data at the
production limit (one file spent 103 s on 11 tests building 4,096 entries and 16 MiB), and running every input
variant against real git, real timers or a real server.

## Pick the cheapest layer that can fail

- A pure function gets a unit test on in-memory input.
- Logic behind a seam (the git runner, the database, Redis, `fetch`, the clock) gets a unit test with the seam
  faked. Split the decision out of the I/O when it is not already separate, and test the decision.
- Real git, PostgreSQL, Redis, HTTP, WebSockets or Docker only when the behaviour under test IS that
  interaction: git's own semantics (a merge, a ref transaction, a pathspec), SQL locking and constraints, a real
  redirect or upgrade handshake, a child process that must really exit. Then one representative test per
  behaviour; the input variants go to unit tests of the pure part.
- End-to-end and smoke tests (`pnpm test:e2e`, `smoke:*`) cover a user path across services, not a branch of one
  function. A test that needs a database or Redis server is an env-gated file (`describe.skipIf` on its URL)
  with a row in the CI GATED list, or a reasoned exemption in `scripts/test/ci-gated-list.test.mjs` when another
  CI step already runs it with its guard environment (several Redis files run in the smokes job); CI fails a gated
  file with neither ([CI smokes](ci-smokes.md)). `pnpm test:gated <file>` runs a gated file on your machine
  (Running the gated files locally).

## Limits are injectable

Code that enforces a size, count or time limit takes it as an optional parameter (or option) defaulting to the
named production constant. A test proves the bound at a small value (a limit of 4 entries proves the same branch
as 4,096), and one assertion pins the production constant's value. Never build megabytes or thousands of entries
to reach a branch.

## No real waiting

Use fake timers (`vi.useFakeTimers`, `vi.advanceTimersByTimeAsync`) for every timeout, retry, backoff, poll and
debounce. A real deadline only where an external process or socket must actually expire, at the smallest value
that proves it. An assertion on elapsed wall time ("finished within 800 ms") is not a unit test: it fails on a
loaded runner. Assert the order of events or the timer that was armed instead.

A fake server must answer the way the code under test treats as final. postgres.js retries a closed connection
during startup with a randomized backoff, so a listener that accepts and destroys the socket can turn one dial into
several over seconds (`rag-connection-guard.test.ts` timed out that way); answer with a terminal PostgreSQL error
such as `28P01` and assert the number of dials. In an e2e spec, a rich-text editor's deferred autofocus can collapse
a native DOM selection made before it lands, so clear the editor with its own keymap (`ControlOrMeta+a`, `Delete`),
not `fill('')`, and assert it is empty before saving (`global-kb-edit.spec.ts`).

## Fixtures are built once

A git repository or file tree that several tests read is built once in `beforeAll` and copied per test (a
recursive copy of a template directory), not replayed with `git init` and commits in every `beforeEach`. Each test
still gets its own copy when it writes.

A git repository is copied only with maintenance off in it (`maintenance.auto=false` or `gc.auto=0`). Git 2.47 and
later run `git maintenance run --auto --detach` after a commit, and the detached process holds
`.git/objects/maintenance.lock`; a copy that lists the directory while the lock is there and reaches the file after
it went fails with ENOENT (seen on CI in `git-nested-repositories.test.ts`). MEASURED in the worker image on git
2.56.1, CI's version: the lock was there right after the commit in 28 of 40 commits, for 0.1 to 0.6 ms, and in 0 of
40 with either key. The window is short, so the failure is rare, and 300 local copies made straight after a commit
did not hit it. The dev host's git 2.43 runs maintenance in the foreground, so it shows only on CI or in a
container. CI's test jobs also
set both keys globally (`ci.yml`, "Git fixture settings"), which covers a fixture that sets neither.

## Budget

A new or changed test file runs in under 5 s locally (`pnpm --filter <pkg> exec vitest run <file>
--reporter=json --outputFile=<tmp>` reports per-file time). A file over that states its reason in the PR.

## Running one package

`pnpm typecheck` and `pnpm test` run through turbo, whose `typecheck` and `test` tasks depend on `^build`: every
workspace package the target depends on is built first, the installed modules among them. A package-level run
(`pnpm --filter @haive/worker typecheck`) builds nothing, so in a fresh worktree, or after pulling a change to a
dependency, a server package's generated `modules.generated.ts` cannot resolve an installed module's manifest export.
Run the package's task through turbo instead (`pnpm exec turbo run typecheck --filter=@haive/worker`), or build its
dependencies once first (`pnpm exec turbo run build --filter='@haive/worker^...'`, which builds database, shared,
web-kit and the installed modules).

A direct Vitest run (`pnpm --filter <pkg> exec vitest run <file>`) also skips the package's `test` script, the step
that writes the api's and the worker's gitignored `modules.generated.ts`. After the dependency build, pass the file
to the script instead (`pnpm --filter @haive/worker test <file>` runs `gen-modules.mjs`, then `vitest run <file>`),
or run `node scripts/gen-modules.mjs` once from the repository root.

## How CI runs them

Unit tests run in their own matrix job, separate from lint and typecheck: `@haive/worker` as two vitest shards
and one shared job for all other packages. Each job lists its 15 slowest files in the job summary; the list is
report only, because a timing gate on shared runners would flake. Env-gated real-store tests run in the `postgres-gated` matrix (three legs, each with its own Postgres, pgvector and
Redis), reported under the **Postgres-gated tests** check by the aggregate job `postgres-gated-result`, or in the step
their exemption names. `scripts/test/ci-gated-list.test.mjs` checks every column of a row (package, file, variable,
database, server) against the file's own guard; the admin-URL suites with no database-name predicate are listed in
`unrestrictedDatabases` with a reason. Each row runs vitest with `--maxWorkers=2`.

The **desktop-bridge-go** job runs `gofmt -l`, `go vet` for linux, windows and darwin on amd64 and arm64, and
`go test -c` for each target plus native Linux `go test -p 1 ./...` for `docker/desktop-extension/bridge/`,
in the golang image the extension's Dockerfile pins
(`scripts/test/ci-desktop-bridge.test.mjs` keeps the two equal). It always starts and reports; its checks run only
when the bridge, its embedded installers, the Dockerfile or the job's own files changed against the base commit.

## Running the gated files locally

`pnpm test:gated <selection...>` (`scripts/run-gated-tests.mjs`) runs rows of the CI GATED list the way the CI loop
runs them. A selection is a test file (`test/pg-transaction-fence.test.ts`, optionally behind its package:
`database/test/...`), a package name (all its rows) or `all`. No selection, or a name that matches no row, exits 2
before any container starts. Rows run one at a time in list order; a failed row does not stop the later ones. The runner does not shard: it runs every
selected row. The CI step script defaults `GATED_SHARD` and `GATED_SHARDS` to 1, so the script harnesses that run it
without a matrix see the whole list.

The runner keeps no list of its own. `scripts/lib/ci-gated.mjs` reads the rows, the service images and the job and
step env from the `postgres-gated` job of `.github/workflows/ci.yml` through the reader the workflow pins use
(`scripts/test/workflow.mjs`). `scripts/test/run-gated-tests.test.mjs` pins that: it compares the rows with the raw
heredoc text and runs the real CI step script and the runner against stub `docker` and `pnpm`, one row per package
and server. Both must pick the same package, file, variable, database and server, pass the same argv to the row's
migrate and vitest calls, reach the same completeness verdict, and the runner must set every variable the loop adds
to those calls; the job's `migrate` step must run what the runner runs at setup. A change to the loop in `ci.yml`
is a change to the runner too.

Per row it does what the loop does: probe for the database and create it when missing, apply
`pnpm --filter @haive/database migrate` to it, run `vitest run <file>` with the row's variable set to the database
URL, and read the JSON report. A file with no passing test, or any skipped or todo test, did not run in full and
fails the row. The summary lists each file as passed, FAILED, INCOMPLETE or TIMEOUT; the exit code is 0 only when
every row passed, 1 otherwise, and 128 plus the signal number after an interrupt.

It starts its own throwaway containers, `gated-tests-<id>-postgres`, `-pgvector` and `-redis`, never the dev stack's,
and only the servers the selection needs (Redis only for a file that reads a Redis variable of the gated step). Each
uses the image the CI job declares, is published on an ephemeral port of `127.0.0.1` and has a random password.
`docker rm -fv` removes them after success, failure and interrupt (SIGINT, SIGTERM, SIGHUP), and every wait has a
deadline: a row that overruns its limit is killed and reported TIMEOUT. SIGKILL cannot be handled and also leaves the
running test process and a `gated-tests-*` temp directory behind: list the containers with
`docker ps -a --filter name=gated-tests-` and remove them with `docker rm -fv`.

The test process gets the CI job and step env with every Postgres and Redis URL pointed at these containers, or
dropped when that server is not running, so a `DATABASE_URL` or `REDIS_URL` in the developer's shell never reaches
it. Two things differ from CI: every row also gets `<variable minus _URL>_PORT` set to its container's port (the
api task-integration admission test accepts a 127.0.0.1 URL only when its port equals that variable, where CI
relies on `CI=true` and `localhost:5432`), and `CI` is not set.

`packages/worker/test/benchmark-runtime-db.test.ts` (`BENCHMARK_RUNTIME_TEST_URL`, database `benchmark_runtime_test`,
plus the companion `BENCHMARK_RUNTIME_REDIS_URL`) is the one gated file that also needs Docker. It provisions two
per-observation databases and roles on that disposable server (`disposableServer: true`, which revokes PUBLIC CONNECT
on the other databases), migrates both with the core migrate CLI, and starts a real private Redis container
(`redis:8.4-alpine`, `--pull never`) under a benchmark install id, then removes it by exact id through the journal.
The companion Redis is only the endpoint the private one must differ from and refuse; the test never writes to it.
It exceeds the 5 s budget because two real migrations and a container start cannot be faked without voiding the proof.

`packages/worker/test/benchmark-runner-db.test.ts` (`BENCHMARK_RUNNER_TEST_URL`, database `benchmark_runner_test`, plus
`BENCHMARK_RUNNER_REDIS_URL`, loopback database 10) drives the committed run controller, settlement, journal, artifact
store and replay against the real module schema and its C2 triggers with a fake `ObservationPort` (no CLI, model, auth or
Docker). It proves what a fake store cannot: the slot claim race, the last-budget race between a contestant and a judge
(ordered with `waitForRowLock`, both ways), a crash at every hook point, the settlement rows in the admission ledger as
exact decimal strings, exact and conflicting duplicate finalization, the secret fallback across every `benchmark_*` table
and the artifact root, and replay with a key correction. The Redis database must be empty at start and is never flushed;
every test then asserts it still holds no key (the controller advances no task), with a BullMQ `Queue.add` as the detector
control; `REDIS_URL` points at that database for the file, so a queue singleton created anywhere in the process lands where
the detector looks. The replay test runs with `fetch`, `net.connect` and `http(s).request` replaced by throwing stubs and
still succeeds. The grade port is injected because the synthetic pack's key objects are not a real grading key. Negative
controls (an unguarded dispatch claim, a planted secret, the queue detector, a replay whose deps reach for `fetch`) show
each detector can fail. The file exceeds the 5 s budget (a `beforeAll` of up to 60 s) because it migrates a throwaway
Postgres schema and runs 24 real-database tests, which measured 4.4 to 5.8 s over five runs under the helper.

`packages/worker/test/benchmark-seed-db.test.ts` (`BENCHMARK_SEED_TEST_URL`, database `benchmark_seed_test`) migrates
three scratch databases on the disposable server (a decoy owner, the private one, a leaky control), seeds the private one
and scans every table for the decoy's values; it calls no Docker itself. `packages/worker/test/benchmark-retrieval-db.test.ts`
(`BENCHMARK_RETRIEVAL_TEST_URL`, database `benchmark_retrieval_test`, a pgvector server, refuses the app ports) restores a
synthetic lexical snapshot into two scratch databases, serves one over loopback through a SELECT-only role and compares
250 seeded queries with `ragHybridSearch`; it uses the `unaccent` text config only when the server offers the extension.
`packages/worker/test/benchmark-credential-broker-docker.test.ts` is opt-in, not a GATED row
(`BENCHMARK_BROKER_DOCKER_TEST=1` plus `BENCHMARK_BROKER_IMAGE_ID`, an image already present locally): it runs the
broker's helper scripts with `--pull never` and removes every volume and container it created by exact name.
`packages/worker/test/benchmark-plan-verify-db.test.ts` (`BENCHMARK_PLAN_VERIFY_TEST_URL`, database
`benchmark_plan_verify_test`, any other name throws) runs the real plan applier through `verifyPlanPatch`, each
verification in a transaction that is rolled back; it calls no Docker and no model.
`packages/worker/test/benchmark-replay-judged-db.test.ts` (`BENCHMARK_REPLAY_JUDGED_TEST_URL`, database
`benchmark_replay_judged_test`, any other name throws) runs the C6-1 judged-replay chain over the module's own schema
(`ensureSchema` under the schema lock; CI's core `migrate` does not create module tables) on synthetic packs. It covers:

- pending, combined K1 and weights-corrected K2, the default key staying on K2's head and an explicit K1 reported
  `historical`;
- same-key `unchanged`;
- two replays racing at the store's head guard (exactly one head, the loser `grade_head_changed`);
- partial evidence refusing with no plain fallback;
- the stored judging policy and a missing blob;
- JSONB and run binding.

Hoisted mocks make BullMQ, Redis, the executor, the credential broker and provider secrets throw on import, and network
calls throw. About 3 s.
`packages/worker/test/benchmark-runtime-pins-docker.test.ts` is opt-in, not a GATED row
(`BENCHMARK_RUNTIME_PINS_DOCKER_TEST=1`, optionally `BENCHMARK_RUNTIME_PINS_IMAGE`, an image already present locally): it
runs the real DockerPort with `--pull never` and asserts no container labelled `haive.benchmark.owner=runtime-pins` is left.
Not run in CI.

`packages/worker/test/benchmark-protected-verify-docker.test.ts` is opt-in, not a GATED row
(`BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST=1`, optionally `BENCHMARK_PROTECTED_VERIFY_IMAGE`, an image already present locally,
and `BENCHMARK_PROTECTED_VERIFY_OWNER`, the owner label of everything the run creates, default `s3f-test`):
it runs the real supervisor and `--pull never` containers over a synthetic candidate, and removes each container it created
by exact id through the journal. It asserts that `release()` succeeds and that no container, volume or network with the
exact owner or experiment label is left; an `afterAll` release does not swallow a failure. An enabled run without its image fails, it never skips. CI runs it only from the
`workflow_dispatch` workflow `benchmark-php-acceptance.yml`, which preloads a digest-pinned image and fails when the
control did not run to completion (`scripts/test/benchmark-php-acceptance.test.mjs` pins that).
`packages/worker/test/egress-gateway-docker.test.ts` is opt-in, not a GATED row (`EGRESS_GATEWAY_DOCKER_TEST=1`; the digest-pinned
squid image must already be present locally, an enabled run without it fails instead of skipping): it drives the real
`createEgressGateway`, `renderSquidConfig` and `reapOrphanedEgress` over `--internal` docker networks, fully offline, with
`--pull never`, under a nondefault `HAIVE_INSTALL_ID` and an owner label, and removes everything it created by exact id (anonymous
volumes by exact name). Its negative controls run raw squid containers on the frozen legacy config and on the new config with `-n`
or the private deny stripped, so each probe is proven able to fail; its preflight fails before any docker resource exists when the
new exports are missing. The same flows run against fake docker ports in `egress-gateway.test.ts` and `egress-reaper.test.ts`, and
the config text is pinned by `squid-config.test.ts`.

`benchmark-child-run-docker.test.ts` (`BENCHMARK_CHILD_RUN_DOCKER_TEST=1`) joins the egress-gateway row as a manual opt-in docker row: a local stub image, network none, no model, no credential, no pull, every resource labelled and removed by exact id, an enabled run without its image fails in `beforeAll` rather than skipping, and `scripts/test/ci-gated-list.test.mjs` carries its exemption twice (the `exemptions` map and the manual-row exclusion).

`benchmark-production-judge-docker.test.ts` (`BENCHMARK_PRODUCTION_JUDGE_DOCKER_TEST=1`) is the same kind of row for the production judge launcher: a real host child through `createChildRunner` and the production executor, the private stores from `startObservationStores`, a stub judge CLI. By default it uses a prebuilt `benchmark-judge-stub:local` (`BENCHMARK_PRODUCTION_JUDGE_IMAGE`) and keeps it; with `BENCHMARK_PRODUCTION_JUDGE_BUILD_STUB=1` it builds the stub from `test/support/benchmark-judge-stub/` over a local node image (`BENCHMARK_PRODUCTION_JUDGE_NODE_IMAGE`, `--pull=false`) and removes that image by id afterwards.

`benchmark-production-runtime-root-docker.test.ts` (`BENCHMARK_RUNTIME_ROOT_DOCKER_TEST=1`, image `BENCHMARK_RUNTIME_ROOT_IMAGE`, default `node:26-bookworm-slim`, which must already be local) is the manual docker row of the G3-5 daemon-visibility probe: as uid 1000 with `--pull never` and no network, a sandbox-readable marker passes and a root-owned 0600 one refuses. Every container is labelled and removed by exact id; an enabled run without the local image fails. CI skips it; the unit behaviour is in `benchmark-production-runtime-root.test.ts`.

The CI setup steps are not repeated: run `pnpm install`, build `@haive/shared`, `@haive/database` and
`@haive/web-kit`, build the modules and, for api and worker rows, run `node scripts/gen-modules.mjs` (see Running
one package). Docker must be running.

Repository preparation fixtures that call a handler directly use
`worker/test/support/repo-preparation.ts`: it models API admission with a fresh UUID and enters
the same invocation ownership scope as the queue. It is test-only and never grants production
jobs ownership. Queue/SQL race controls instead use the real queue processor and explicit
admission tokens (`refresh-checkout-holders-db.test.ts`), with promise barriers at detection,
root-claim acquisition and post-ready import; no timed sleeps. That gated file also calls the
actual maintenance list and updater count while the initial import is held. Its cross-package
imports are test-only; the worker runtime imports neither API nor updater code.

`refresh-rebuild-retries.test.ts` runs the real repo worker on its own Redis database.
Its fixture admits a pending UUID before enqueueing that exact `jobId`, and uses the shared
fake database predicate evaluator for owner-qualified reads and updates, including `returning()`.
`repo-completion-retry.test.ts` keeps the queue processor real and models checkout replacement
at the handler seam: a failed completion clear must retain ready, preserve edits made between
attempts and resume imports without calling the destructive handler again.

`api/test/checkout-access-db.test.ts` is in GATED and uses only its throwaway database. Promise
barriers hold a streamed body, real Git reconciliation and plan mirror removal while a competing
root claim tries to rebuild. `checkout-read-rename.test.ts` uses real temporary files with syscall
seams to rename before anchor open, during descriptor verification and after handle acquisition;
input variants and capability rejection stay in fake-database tests. No development checkout,
queues or data stores participate in these controls.

Relink probes must target the fresh client used by the Git transaction, after the separate intent
transaction; intercepting `getDb().transaction` no longer injects a relink failure. Held-row
fixtures also take the mutation lease a real relink holds. A competing relink is now refused
with `checkout_unavailable`; its retry can succeed only after restoration and release. The
process-death probe mounts both route handlers and blocks the final repository UPDATE with a
Postgres trigger and a parent-held advisory lock, after Git but before the client can send COMMIT.
A deferred COMMIT trigger is unsuitable: after client death the server can finish an already
submitted COMMIT. The probe kills the child first, releases the barrier, verifies no early repair,
then models lease expiry on the scratch row before the sweep repairs it. Git fixtures in
`checkout-access-db.test.ts` are built once and copied for each test.

`interactive-checkout.test.ts` fakes Docker to pin drain/stop/defer ordering, detached shells,
failed root tasks, anonymous-volume removal with named-volume retention, bounded drains and unrelated-repository exclusion. The existing
Terminal and Editor lifecycle fixtures delay real opens/boots at promise barriers; the refresh
fixture proves committed cloning precedes suspension and no rename occurs before it finishes.
Editor identity controls simulate a surviving container after loss of process-local state.
`editor-handshake.test.ts` and the mocked terminal socket fixture pin late attach refusal,
replacement epoch binding and retained exit reasons. `browser-vnc-attach.test.ts` uses mocked
transports to hold input and the VNC greeting until the TCP attach admission settles, and to
prove a refused attach forwards no input. `browser-vnc-upgrade-checkout.test.ts` drives the
installed upgrade handler with fake transports and real epoch admission: an omitted or stale
epoch must refuse before probing or ensuring a runtime, while a matching or initial null epoch
can attach. `interactive-status.test.ts` exercises both task and repository routers for owner
status/epoch responses, no-store caching and foreign-user/invalid-ID refusals. Ordinary fake-Docker lifecycle tests stub
only the filesystem identity seam, keeping actual reuse comparisons and labels in the test.
Projection/refresh tests that are about Git/SQL stub the suspension seam; they must not contact a
live daemon or session registry.

A Docker mount-identity control must use uniquely named throwaway containers/volumes and a
temporary bind mount; no development service, queue, runtime or task terminal is a fixture.

Recovery controls pin legacy-container retention, inode-only remount comparison, scratch
shell reuse without repository lookups, ordinary runtime recovery during running steps, upload
Editor suspension before swap, terminal failure versus bounded retry, and stranded suspension
recovery. The real-Git refresh fixture recounts holders before suspension. The
`repo-refresh-smoke` injects only `suspendSessions` into the actual refresh handler: it is a
Git/SQL recovery smoke and requires neither Redis nor Docker session services. Its suspension seam is asserted without opening production services.

`api/test/project-tooling-consent-db.test.ts` is in GATED under
`PROJECT_TOOLING_CONSENT_TEST_URL`, restricted to `project_tooling_consent_test`. It proves
concurrent generation decisions, revoke fencing, required-audit rollback and preservation of
unrelated settings. Offline CLI acceptance is an external Docker harness, never an ordinary unit test.
