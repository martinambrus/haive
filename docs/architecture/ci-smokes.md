# CI smokes

`smoke:ci` of `@haive/api`, `@haive/worker` and `@haive/database` is
`node ../../scripts/run-smokes.mjs smoke:a smoke:b=480 ...`. Every name is a script of that package, and
`=seconds` sets that smoke's limit (default 120 s).

## How a smoke runs

- A smoke is `pnpm run <name>` in its own process group. At its limit the group is SIGKILLed and the smoke is named
  (`run-smokes: <name> hit its <N>s limit and was killed`, an `::error::` annotation under GitHub Actions). After any
  smoke closes, its group is killed again, so a failed smoke leaves no straggler for the next one.
- The chain continues after a failed or timed-out smoke and exits 1 at the end, with a summary naming every smoke that
  did not pass. Stopping at the first failure hid later smokes: in PR #951 one hung smoke cancelled the job at its
  30-minute limit and 46 of 52 smokes never ran.
- SIGINT, SIGTERM and SIGHUP are passed to the running smoke's group, since a detached group gets no terminal Ctrl-C. A
  second signal is SIGKILL; the exit code is 128+n.
- A smoke that leaves its group (setsid, a container from `docker run`) outlives the kill. No current smoke does.

## Limits

The smoke limits are CI numbers, MEASURED over the 16 green runs of 2026-10-31 that print per-smoke times: 51 of the 53
smokes took at most 19 s, repo-refresh 176-291 s (limit 480) and two-install 50-85 s (limit 240). A new smoke needs an
override only if it can take more than about 40 s; one that exceeds its limit fails by name.

A hung smoke or step costs its limit in place of its usual time, so each job's limit has to cover a green run and the
largest hang. The former combined `smokes` job is now two independent jobs: `smokes` retains the check name
**End-to-end smokes** (api/worker/migration smokes and Redis scripts), and `postgres-gated` adds **Postgres-gated tests**.
The latter owns the ordered GATED list (115 rows at the split on 2026-11-01). Since T742 it is a matrix of
`GATED_BUDGET.shards` legs (four since T987, fail-fast off). `planShards` assigns the longest rows first to the
leg with the fewest modelled seconds. Ties use list order for rows and the lowest leg number for legs, so appending
an ordinary row leaves earlier assignments intact. Each leg runs its assigned rows in list
order, serially, with its own Postgres, pgvector and Redis, so every row runs exactly once. The **Postgres-gated tests**
check name now belongs to the aggregate job `postgres-gated-result`, which runs `always()` and passes only when
`needs.postgres-gated.result` is `success`, so a failed, cancelled or skipped leg fails it.
`pnpm test:gated` runs rows of that list locally (see Workflow scanners and [Testing](testing.md)).
Neither job waits for the other, shares a service or passes database state/artifacts to it. Each has its own Postgres
and Redis; only `postgres-gated` needs pgvector. Both build shared/database, web-kit and modules, generate module
registrations, set Redis to noeviction and apply the migrations before running checks. The module preparation used
to live inside the gated check but supplied the later smokes too; moving it into both setups preserves that prerequisite.

The limits use the previous measurements, not a claimed measurement of the split. MEASURED over the 59 green runs
of the combined `smokes` job from 2026-10-30 through main run 41198565486: the job took 995-1591 s, its gated step
378-704 s, and at most 907 s was spent outside that step. The gated files cost about 7.5 s per row on the slowest
runners (79-96 rows in those runs). Repeated setup/services cost 54 s median, 62 s maximum. The existing `budget` pin
now models each split job with those historical numbers and explicit setup allowances:

- `smokes`: 907 + 62 = 969 s modelled green. Its 32-minute limit (1920 s) leaves 951 s over that model and covers
  the largest check's entire 900 s limit plus modelled green (1869 s), so later checks still have room after a hang.
  The extra 62 s conservatively allows moving module preparation from the old gated step into this job's setup.
- `postgres-gated` allows 120 s for setup and modules per leg and 10 s per ordinary row. `HEAVY_ROW_SECONDS` uses
  the green PR #1760 times measured on 2026-12-26 for benchmark-runtime-db (300 s) and project-state-writer-postgres
  (116 s). Round-robin put both on leg 2. Three legs hold at most 2520 s of modelled load (3 x 1260 s / 1.5) within
  the 21-minute step, and the list models 2566 s. On 2026-11-12 on ubuntu-latest, the gated step
  took 1222 s for 134 rows on main and 1423 s for 143 rows, about 10 s per row, so the older 7.5 s figure
  undercounted. The 120 s allowance rounds up the historical 62 s setup maximum to include module preparation.
- Both jobs retain at least 600 s over modelled green, stay within twice that model and leave room for a check's
  whole time limit plus the rest of a green run. The gated step also retains at least 1.5 times its modelled row time,
  and the job limit covers the setup plus that step's whole limit.
- The constants and the formula live in one place: the `smokes` budget in `scripts/test/ci-step-independence.test.mjs`,
  and `GATED_BUDGET`, `minimumLimits` and `suggestedShards` in `scripts/lib/ci-gated-budget.mjs` for the gated legs
  (`rowHeadroom` is per leg, `shards` the matrix size). None of this document, `ci.yml` or
  `scripts/test/ci-gated-list.test.mjs` states the current number of rows, so adding a GATED row needs no edit to a
  count or a limit, until a leg outgrows the limits in `ci.yml`. The pin then fails and names the minutes to raise both limits to, which
  hold the largest leg plus `rowHeadroom` rows, so the rows added after a raise need no edit either.
  `suggestedShards` subtracts headroom when comparing the load to the target and uses the full load for the step
  limit. If the list outgrows the matrix, `ci-gated-shards.test.mjs` names the required shard count. Add matrix
  legs and raise `GATED_BUDGET.shards` together. Remeasure a green run and check both limits. The ceiling of twice
  a green run bounds `rowHeadroom`, and the test checks that it does.
- The five guarded-span controls added on 2026-11-18 ran in 6.4 to 18.8 s each locally including Vitest startup,
  11.5 s on average, close to the modelled 10 s; this does not remeasure the complete CI job. The historical 10 s
  model still applies to ordinary rows. Verify it on the next green CI run.

The original two-leg projection replayed the per-row times of main run 45119606760 (176 rows, gated step 1684 s)
over the former round-robin split. That gave legs of 944 s and 740 s, inside the then 26-minute step and 29-minute
job limits. Rows vary (one took 182 s), so a leg can run a few minutes over its model.

The old model at 115 rows was 907 + 862.5 = 1769.5 s in one job. The split's expected critical path is the larger
of 969 s and 982.5 s (about 16.4 minutes rather than 29.5), subject to runner scheduling and repeated setup. This is
a projection; only green Actions runs of the split can establish the improvement. Other jobs may become the critical
path: historical e2e took 584-927 s and lint/unit tests 579-1017 s (unit tests now run in the `unit-tests` matrix,
worker in two shards; see [Testing](testing.md)). Total runner work increases with duplicated setup.

Only GATED row growth is modelled dynamically. The 907 s grew from 629 s in the week to 2026-10-31 (worker smokes and
the auth throttle script), and the pin cannot see future growth outside the list: measure each split job again whenever
a green run comes within 600 s of its limit, including whether the new setup allowances remain adequate.

A check that is not a `smoke:ci` chain has its own `timeout-minutes`, set well above its slowest green run (MEASURED over
the same runs): the Postgres-gated tests 378-704 s (then 26 minutes; now each leg's step limit comes from `GATED_BUDGET`), the auth throttle script 90-149 s (10 minutes), the
other five Redis scripts at most 10 s (5 minutes). The recovery re-drive script came later and has no CI runs yet: 6 s
locally (5 minutes, as its siblings). Repo refresh retries has a separate five-minute Redis check,
using database 5 so its queue cleanup cannot reach another check's jobs. A new such check gets a limit
the same way.

`smoke:all` is the local chain and stays a plain `&&` chain: beside other suites on one host, CI's limits would time
out falsely, and Ctrl-C works there.

## CI steps

Every environment-gated test under `packages/` needs a GATED row or an explicit reasoned exemption in `scripts/test/ci-gated-list.test.mjs`, which also verifies that exempt Redis files already run in another workflow step with their guard environment. It also pins that the list is exactly the gated files that are not exempt, so a missing, doubled or stale row fails and no count is edited when a row is added; a gated file deleted together with its row is not flagged.

In the `smokes` and `postgres-gated` jobs of `.github/workflows/ci.yml` every step up to `Apply database migrations`
(id `migrate`) is setup and keeps the default condition, so a failed one skips everything after it. Every step after it is an independent
check, run on `if: ${{ !cancelled() && steps.migrate.conclusion == 'success' }}`: a failed check (the Postgres-gated
tests in their own job, an api smoke, a Redis script) does not skip the others, the job still fails with it, and a run
cancelled by a newer push stops. A check names `migrate` and never a sibling; a step the checks need goes above `migrate`. A
mistyped step id reads as empty and a mistyped status never matches; either skips the check with the job still green. A
red run no longer ends early, so it takes about as long as a green one.

A check that is not a `smoke:ci` chain also has a `timeout-minutes`. A step that reaches it fails (the runner ends it
as failed, not cancelled, so `!cancelled()` stays true) and the checks after it still run; without one a hang burns
the job's limit and cancels them.

Both jobs build web-kit/modules and run `gen-modules` in a setup step before `migrate`, using the runner's default
`bash -e {0}`. A failed build therefore stops the checks. The gated loop's `set -uo pipefail` adds -u and pipefail
and leaves -e on; its explicit per-row failure accumulation still lets later rows run before the final failing exit.

Four more jobs have the same shape, with the id of their last setup step in the guard: `compose-boot` (`runtime`; its
three cleanup steps keep `always()`, `failure()`, `always()`), `schema-parity` (`build`), the web checks of
`production-images` (`build`; the guard also keeps `&& matrix.service == 'web'`) and `macos-preflight` in
`.github/workflows/platform-checks.yml` (`checkout`). Only `e2e` and `lint-typecheck-test` keep the default condition:
`e2e` is one pipeline ending in cleanup steps, and `lint-typecheck-test` would hold its red verdict until its slowest
check ends if guarded.

`scripts/test/ci-step-independence.test.mjs` pins the setup steps of each of the six jobs (a new one is added to its
`setup` list), the exact guard on every check, the cleanup conditions of `compose-boot`, that the `production-images`
matrix still has the `web` leg and no `exclude`, and that nothing in the jobs sets `continue-on-error`, which would
leave a failed step green or let the checks run after a failed setup step. It also pins that no step of the six jobs
(cleanup steps excepted) swallows a command failure (see Workflow scanners). For both split jobs it also pins that
every check that is not a `smoke:ci` chain has a `timeout-minutes` of whole minutes, that the Redis databases do not
clash, and each job's limits (`budget`, see Limits): a modelled green run grows with the rows of the GATED list, so the
pin fails when the list outgrows the gated step's limit or the job's. `scripts/test/run-smokes.test.mjs` pins the
runner and that every `smoke:ci` goes through it.

## Workflow scanners

`scripts/test/workflow.mjs` is the one YAML reader of the workflow pins (`ci-step-independence`, `ci-gated-loop`,
`ci-browser-budget`). It uses Prettier's YAML parser, fails on a duplicate key and keeps scalars as strings, so
indentation and comments cannot satisfy a pin. `ci-gated-loop.test.mjs` runs the real gated step script of `ci.yml`
against stubbed `docker` and `pnpm` over a three-row fixture list.

`pnpm test:gated` (`scripts/run-gated-tests.mjs`, see [Testing](testing.md)) runs the GATED list on a developer
machine. It reads the rows, images and env of the `postgres-gated` job through that same reader and holds no list of
its own. `run-gated-tests.test.mjs` runs the real gated step script against stubs for one row per package and
server, and pins that the runner makes the same row, file, variable, database and server choice, passes the same
argv to migrate and vitest, sets every variable the loop adds to those calls and reaches the same completeness
verdict, and that the `migrate` step runs what the runner runs at setup: a change to the loop in `ci.yml` (row
columns, argv, env, migrate, completeness check) needs the matching change in the runner.

`scripts/test/shell-source.mjs` is a test-only lexical scan of a step's `run` script, used by `ci-step-independence`
for two things: `swallowedFailure` (a command failure that does not fail the step) and `redisDatabases` (the Redis
URLs a check uses). It is not a shell parser and it never runs the script.

- It blanks `${{ }}` expressions and reads comments, quotes, `$()`, backticks, `${}` and arithmetic. Quoted text is
  masked for the failure scan and visible to the Redis URL scan. Each substitution and each `sh -c` or `bash -c`
  string is scanned as a code part of its own, because what ends a script is judged for each part.
- A heredoc needs a quoted delimiter and is classified by the command that consumes it: `cat`, `tee`, `read` and
  `done` take data (inert); `python3`, `node` and `psql` are interpreters (the body supplies Redis URLs only); `bash`,
  `sh`, `dash`, `ksh` and `zsh` take code (scanned).
- It throws, naming the step and the command, instead of guessing: an unquoted heredoc delimiter, a pipe after a
  heredoc operator, an unclassified heredoc consumer, an unterminated quote, heredoc, expansion or expression, `eval`,
  `ssh`, `source` or `.`, `su ... -c`, a pipe or here-string into a shell, and `case` inside a substitution. A new
  workflow shape that trips one of these needs the scanner extended or the script reshaped, not a pin skipped.
- It flags `|| true`, `|| :`, `|| exit 0`, `|| (exit 0)`, `; :`, `&& true` followed by more commands, `set +e`,
  `set +o errexit` and a bare `true` outside the body of a construct.

Limits, which the pins do not cover: a script written to a file and run later, a shell whose name is built at run time,
shell text inside a `${{ 'literal' }}` expression, text returned to a shell (`bash -c "$(cat <<'EOF' ... EOF)"` or
`bash < <(cat <<'EOF' ... EOF)`), `bash -ce` and `sh -ce` (a `c` followed by another flag), `su -lc`, `ssh` spelled
with a path (`/usr/bin/ssh`), and an escaped space before `#` (read as a comment). No workflow script has any of these
today.

The Redis rule in `checkRedisIsolation` applies within each job's own Redis service: the job-wide `REDIS_URL`
(database 0), the databases of the gated step when present and each later check need distinct literal databases;
a Redis URL whose database is not a literal number fails the pin. The databases are the `*_REDIS_URL` values in `ci.yml`; read them there. A clash fails the pin naming both steps (main's
recovery re-drive script and the usage-auth script both sat on database 8 until it caught them), and a new Redis check
takes a database no other step in its job uses. The existing collision negative controls also retain a fixture of the
former combined shape; the live jobs are checked separately.
