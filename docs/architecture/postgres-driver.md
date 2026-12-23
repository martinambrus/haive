# Postgres driver

How the api, worker and database packages use postgres.js, and the tests that pin its behavior.
Read this before upgrading postgres.js or changing connection, retry, transaction or shutdown
handling.

postgres.js v4.3.0 is unpatched; the 3.4.9 patch and its pnpm entry are gone.
`pg-startup-storm.test.ts` pins bounded startup retries through `connect_timeout`, stable
connection error codes and zero unhandled rejections, with `eager_types` on for type loading.
Retries now back off until the deadline, rather than stopping after `hosts × 3` closes;
disabling `connect_timeout` permits indefinite retries.
`pg-transaction-fence.test.ts` (database, CI) covers closed, rejected and committed handles,
nested savepoints and parent recovery on unpatched v4 through ESM and Node 26's
`require().default` (the same ESM implementation). Keep it green on upgrades.
`smoke:pg-drop` pins backend-drop survival, pool reuse and RAG/global-KB closure. A terminated
transaction reports the server's `PostgresError` SQLSTATE `57P01`; a later query on its closed
connection reports `CONNECTION_CLOSED`. Decisions use codes and classes, never messages.
Keep `end({ timeout: 5 })` on job pools to bound shutdown while queries are outstanding.
`pg-end-timeout.test.ts` pins shutdown: in-flight, queued, begin and reserve work reject
with `CONNECTION_DESTROYED` at the fake-clock deadline.
Api/worker error-level unhandled-rejection handlers remain as defense in depth; v4's pool
handles type-loading rejections itself. `tsx watch` does not restart a crash.
Dependabot may update postgres again. Deploy dependency changes with `pnpm docker rebuild`.
