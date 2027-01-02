# RAG embedding failures

**A blank repository can initialize RAG at its first workflow's `11c-rag-reindex`.**
Blank INIT seeds templates but runs neither tooling selection nor ingestion. 11c offers
internal storage with onboarding's embedding defaults when both repo mirrors are absent,
no onboarding task exists, and the repo has not been reset. Before ingestion,
`11b1-rag-source-selection` (index 11.6, between 11b and 11c) presents the shared onboarding
RAG directory picker before every configured or offered end-of-task ingestion. It scans the
worktree, using framework marker probes, Composer installer paths and `.gitignore` to
pre-exclude framework/library/generated folders, while keeping managed knowledge immune.
The tree, framework markers, Composer metadata and `.gitignore` all use the repository
root as their filesystem anchor with a relative worktree prefix. A linked worktree or
parent is refused rather than enumerated, and the displayed paths remain worktree-relative.
Framework markers at the root and `web/` are compared using the same match score and
completeness ratio as repository detection, so frontend tooling cannot hide a stronger
backend match in either location.
The winning base also prefixes framework exclusions: a Laravel app in `web/` excludes
`web/storage` and `web/bootstrap/cache`, while already-prefixed Drupal exclusions stay
unchanged. Composer and `.gitignore` metadata from both the repository root and the
winning app base contribute defaults, with each metadata file's paths rebased from its
own directory. Reads keep the repository anchor and relative worktree prefix.
Repository scope edits retain saved exclusions for paths absent from their
current tree. MEASURED on a blank Drupal repo: the picker excluded `web/core` and `vendor`
in the worktree, the main checkout lacked both when the repo editor was opened, and editing
other checkboxes dropped those exclusions. Both folders appeared after installation and
the next 02 sync then counted 10,026 code files. An unseen exclusion remains in force until
its folder is visible and explicitly re-enabled.
Both sync steps re-read the current repository deny list at apply time, so a cached form
cannot re-ingest code excluded after its file count was detected. Scope exclusions also
take precedence over worktree orphan protections when removing old indexed library rows.
Both code and managed KB ingestion also apply `taskSecretMaskPolicy`: untracked secret
paths stay out of the index, using the scan root's own tracked set and the repository's
custom allow/deny rules. An unavailable git listing treats all matches as untracked;
an unresolved task/repository policy fails closed before connecting or embedding.
Onboarding's `10-rag-populate` applies the same policy through the same helpers
(`resolveRagIngestionPolicy`, `purgeDeniedRagRows`); before it did, an untracked
`settings.php` or `secrets.*` was embedded at onboarding and stayed retrievable until the
next workflow sync purged it. A task with no repository has no rules to read, so populate
masks it with the default deny globs.
Previously indexed denied paths are purged within the repository's scope before embedding,
even when missing, protected by a worktree scan, or an embedding endpoint is down.
The picker refreshes its tree on every task and preselects the saved scope, including an
explicit `[]` (include everything). `01g-rag-source-selection` (index 1.95) also precedes
every configured `02-pre-rag-sync` on full, tasklist, and quick-fix paths. It scans the main
checkout, so files installed or edited outside the task worktree are visible before pre-sync;
11b1 scans the same worktree that 11c indexes. Onboarding already presents 09_7 immediately
before population. The shared scope tree collapses the internal `.haive` directory without
enumerating its task worktrees, which ingestion always ignores. Concurrent task copies
therefore do not multiply the displayed source counts or scan cost.
Both workflow pickers park even under auto-continue, since reviewing
new project folders is a current decision rather than a reusable past answer. Saving keeps
exclusions for directories absent from the displayed tree; visible directories can be
explicitly re-enabled. Managed knowledge remains immune to scope exclusions.
Once a repository scope has been saved, it supersedes onboarding's old custom-code
exclusion heuristic and retired directory allow list; those remain fallbacks only for
repositories without a saved scope. The onboarding extension selection still applies.
Quick fixes have no 11c ingestion and skip its end picker (retained in the registry for
compatibility with tasks already parked there). Unconfigured quick fixes defer setup to a
workflow that offers ingestion. Disabled or unconfigured RAG has no pre-sync picker.
`02-pre-rag-sync` waits while that scope is missing; the shared workflow indexer refuses
unscoped blank repositories even when replaying old detect outputs. An already parked 11c
can reach the new picker by retrying 11b. Saving the scope uses the existing repo-level deny
list; subsequent sync removes previously indexed files now excluded. Detect counts the new knowledge
and code without creating storage; selecting the sync persists tooling and a minimal
environment mirror containing the project name before the existing indexer creates the
database/schema. Both `rag_search` and later workflow syncs therefore resolve the same store,
and repository cleanup can identify it. These settings are stored on this install's repository
row; 11c does not commit mirror files. An explicit `ragMode: 'none'`, onboarding history,
or reset prevents this initialization offer. A conditional write followed by re-resolution
preserves settings saved concurrently. `02-pre-rag-sync` still skips an unconfigured repo.

**A failed embed never becomes a hash vector.** `hashEmbed` is a deterministic SHA-256
vector with no semantic content, so once an index holds real vectors a hash row is NOISE
in the dense half of the RRF fusion — it can outrank a genuine lexical hit, and nothing
downstream can tell the two apart. Every ingest loop used to `catch` any embed error and
substitute one, logging a `warn`. MEASURED on an 8-core CPU-only host with
`qwen3-embedding:4b`: a batch of 8 real code chunks takes 50-69s (2.6s on an RTX 3050) against
the old hard 60s budget, so on a CPU host that substitution was the DEFAULT outcome, not
an edge case — and the index it produced looked healthy.

`embedBatch` (`step-engine/steps/_rag-embed-health.ts`) is the one embed path for all three
loops (`workflow/_rag-index.ts` for 02/11c, `onboarding/10-rag-populate.ts`,
`queues/global-kb-sync-queue.ts` — which was also UNBATCHED, sending up to
`MAX_CHUNKS_PER_FILE` 80 chunks in one call). It returns `embedded` / `hashed` / `failed`.
`hashed` is reachable only two ways: the repo has no embedding endpoint at all (every chunk
hashes, which is homogeneous and therefore honest), or `CONFIG_KEYS.RAG_EMBED_STRICT_ENABLED`
is off and an embed failed. In the second case, with an endpoint configured, the hash rows are
written with a NULL `chunk_hash`, so the next sync re-embeds them as updates instead of
skipping them as unchanged, and the repo is recorded embed-degraded (dense half off) until a
run writes no hash batch. Onboarding embeds whenever an endpoint is configured (URL and model),
whatever its reachability probe said: a probe-down endpoint used to make 10-rag-populate hash
the WHOLE index, even under strict mode, and those rows were then never replaced. Rebuilding
an index marks it degraded until the re-embed lands.

In workflow syncs, an unreachable Ollama probe skips model warmup but never selects
hash mode for a configured endpoint. Batches still try that endpoint through `embedBatch`:
under strict mode an outage leaves new chunks absent and records degradation, so a later
healthy sync indexes them normally. This matters especially for greenfield initialization,
whose saved explicit URL does not set `ollamaUrlDerived`; hash rows written there would
otherwise survive every incremental sync after the service recovered.

**Private endpoints.** The Ollama helpers in `rag/embed.ts` dial through a guarded fetch by default
(`guardedProbeFetch`, the built-in hosts exempt): an embedder URL that resolves to a private, loopback or
link-local address is refused unless the administrator's private-endpoint allowlist lists it
(`api-auth.md`), the shipped default `http://host.docker.internal:11434` excepted (built in by exact
origin). A refusal reads as an unreachable endpoint (the probe says down and `embedBatch` takes its
failure path) and the worker log carries an `egress guard refused a private or unresolvable target` warn
with the host. The allowlist is read only when a dial needs it, so a public Ollama endpoint is unaffected
by a config-store outage; when it is needed and the store is down the dial rejects with
`ConfigUnavailableError`, which these helpers report as down, never as a pass. `resolveRagConnection`
dials a `ddev` or `external` store through the guarded socket the same way; for it the rejection arrives
as the socket's `error` event, and only a blocked IP literal rejects the factory itself. An operator
script that dials a target typed on its command line passes `fetchFn: fetch` (`rag-build-store.ts`,
`rag-eval.ts`) or `trustedTarget: true` (`rag-eval.ts`, the pg drop smoke).
`backfill-task-embeddings.ts` initialises the config store so it can read the list.

The population form's Ollama status shows the repository owner's own tooling URL, including
a gateway path prefix, as do its detect state and step 04's URL field. This is not the
Global KB setting. Global KB URL display redaction applies to its API responses/audit rows
and the sync queue's unreachable-embedder warning (see [Global knowledge base](global-kb.md)).

**What a failure does depends on WHEN the step runs.** `10-rag-populate` FAILS — "the index
is populated" is its whole contract and a human is watching onboarding. `02-pre-rag-sync`
and `11c-rag-reindex` leave the chunks UNINDEXED and carry on: 02 runs at the start of every
workflow task, so failing it would block all work on the repo over a broken index. An
absent row is honest; a stale row left by a skipped update still points at the right file.
Workflow sync upserts a changed key only after embedding succeeds. It also defers removing
old section/chunk keys until every replacement batch for that file succeeds, so renamed
headings and changed chunk boundaries keep their prior searchable rows through an outage.
A partial batch failure retains those old keys until a healthy retry; a deletion-only edit
can remove stale keys immediately because it has no replacements to embed.
If any replacement batch fails, orphan cleanup also retains missing source paths until
a healthy sync: a disappeared path may have been renamed to the failed replacement.
Paths excluded by the saved scope and files still present but outside indexing limits
are removed even during an outage, so an explicit exclusion does not wait for recovery.

**Two timeouts, because one call serves both jobs.** `ollamaEmbed` is used by bulk ingestion
AND by the interactive `rag_search` query embed, so a single budget is simultaneously too
tight for a CPU batch and far too loose for a tool call (MEASURED: one query embed is 0.44s
on the same CPU host). `RAG_EMBED_TIMEOUT_MS` (240000) and `RAG_QUERY_EMBED_TIMEOUT_MS`
(20000) split it; `resolveEmbedBudget` falls back to the module constants when ConfigService
is uninitialized, because `worker/scripts/rag-eval.ts` imports the module standalone.
Lowering `RAG_EMBED_BATCH_SIZE` is the better fix for a slow host than raising the timeout.

**One RAG writer per repository at a time.** The workflow sync (`runRagIndexSync`, steps 02 and 11c),
onboarding's `10-rag-populate` and the tooling page's RAG embed actions share one Redis lock,
`haive:rag-sync:<repositoryId>` (`@haive/shared/rag` `acquireRagSyncLock`): an owner token, a 2-minute expiry
renewed every 30 s, compare-and-delete on release. A second sync WAITS, polling every 5 s for up to 2 hours
(the longest measured populate ran ~71 minutes), shows that it is waiting, honours Stop, and fails with a
retryable error at the bound. The api does not wait: a RAG action while a sync runs answers 409, and 503
when Redis is down, before anything is written. A crashed holder frees the key when its expiry lapses. A
holder counts its lock lost once a heartbeat finds the key gone or taken over, or once no refresh has been
confirmed for a whole expiry. Both syncs open their store through `fenceRagStore`, which checks the lock
before every statement it sends, and they check it again before writing the degraded flag (also after
the awaited NULL-hash read that gates its clear); the api checks it before each re-embed batch and each
repository write. A sync that lost it fails with a retryable error, and the api answers 409, except
after a tooling save has committed: its second probe runs outside that transaction, with no repository
row lock held, then restores the degraded flag whether or not it still holds the RAG lock, and answers
200 for the save that landed. The restore has its own bounded row wait. If a relink holds that row
past the bound, the route logs the deferred restore and still answers 200: the flag can remain clear
over pending hash rows until the next sync (T516). A lock lost by expiry leaves no sync to
write the flag, and a flag restored needlessly is cleared by the next healthy sync. A statement
already in flight when the lock is lost still lands: the store cannot see the lock, so closing that
window would take a fencing token the store itself checks. A run with no repository id takes no lock.
A take the client rejected is released behind itself: a SET rejected at a command deadline may
still land, so a compare-and-delete with the owner token is queued after it on the same connection.
Deleting a repository reclaims its internal store under the same lock (`cleanupRagForRepository`): while
a sync holds it, or Redis cannot say, the cleanup defers by throwing `RagCleanupDeferredError` before it
touches anything, the cleanup row stays, and the stalled-cleanup sweep retries it every 10 minutes.
A deferral refunds the current claim regardless of the row's age because a live sync can keep
renewing its lock. The sweep counts the attempt before the job can run. A deferral is
unrecoverable for BullMQ and the refund consumes the claim stamp, so even a redelivery
cannot refund the same claim twice. Statements
inside a transaction of the fenced store are fenced too; a lock lost before the `DROP DATABASE` keeps the database. The per-repository lock does not
cover two repositories sharing one external store, so the claim of legacy rows with no repository
(`repository_id IS NULL`) runs per file in one transaction under `pg_advisory_xact_lock` on the path.

**Per-repo memory, because a step row does not survive a retry.** `repositories.
rag_embed_degraded_at` is the STRUCTURAL flag every reader gates on;
`rag_embed_degraded_reason` beside it is display copy that outlives the state it describes
(the message-column rule in [AGENTS.md](../../AGENTS.md)'s Conventions). Only a completed run with REAL embeddings clears it — a
hash-mode run proves nothing about whether embeddings work.
An unchanged scan also proves nothing: if the repo is already degraded and no file batch
produces a real embedding, workflow sync embeds one short health-check text before clearing
the flag. A failed or hashed check retains degradation and the step warning; a healthy
check permits recovery without requiring a source edit. A clear also needs the store to hold no
non-task row with a NULL `chunk_hash` (a fallback row or one reset for re-embed), and the tooling
page's Retry runs the same bounded probe before it clears: rows awaiting re-embed, or a configured
store that does not answer, keep the flag (`degradationKept`), while a missing internal database or
index table counts as nothing awaiting. A second probe after the save commits checks for rows that
appeared after the first; its restore is bounded as described above. The probe opens an internal store only if it exists, since
`resolveRagConnection` creates the database it is asked for. A degraded sync's first banner says
that rows await re-embed (fallback vectors or a pending rebuild) when the store holds them, rather than "not searchable".

**`rag_embed_lexical_only` is the accepted verdict, and it is NOT "keep hashing".** It forces
`ragHybridSearch`'s existing lexical-only branch (the one a jsonb-only store already takes), so an
accepted repo gets honest full-text ranking instead of full-text plus noise — VERIFIED on a live
9,197-row index: the same query returns 5 hits either way, `maxDense` 0.7233 with the dense half on
and 0.0000 with it off. The api reaches that branch by two routes and both skip the vector rather
than hashing one: the repo flag, and `embedQueryOrNull` returning null for a single query that could
not be embedded or came back at the wrong width (a model or dimension change reached pgvector as
SQLSTATE 22000, a 500). The global half of `rag_search`, global KB promotion
(`rankArticleIdsByRelevance`) and `scripts/rag-eval.ts` take the same null the same way. The global
half embeds before it opens the store, so the embed stays outside the store's deadline, and opens it
with the settings it embedded with (`GlobalKbCallOptions.settings`): a model or store switched in
between never meets a vector made for the other. `embedQuery` keeps its hash fallback for callers
that must have a vector of the right width. The lexical-only branch fuses the same identifier
ranker as the hybrid one (one `ident` CTE, `identifierCteSql`), so a degraded search keeps its
identifier matches; a query naming no identifier the store has seen still runs the single lexical
statement unchanged. Before that, an article naming `getUserById` ranked 2nd with a vector and
dropped out without one. Both halves of `rag_search` run their search in a
transaction for the server-side statement bound, so the identifier-statistics query runs in a
SAVEPOINT: its failure costs only the identifier ranker, never the whole search (MEASURED: an
injected failure answered 500 locally until the savepoint). The one opt-out is `strictIdentifierStats`
(`RagSearchConfig`, set only by the benchmark retrieval service, see [Benchmarks](benchmarks.md)): the
failure rejects the search, because a benchmark must never answer with a ranking the healthy store would
not give. The local half takes the same bounds as
the global one: 3 s to connect, 3 s per statement, a 6 s deadline that destroys the pool, and a
failure answers the loud local 500 rather than holding the request (a silent store held it the full
30 s connect default). Forcing a re-embed (`tooling-upgrades.ts`) resets the hashes in batches of
500, each its own transaction under a 3 s statement bound, inside a 60 s deadline; a timeout or the
deadline answers 503 with how many chunks were marked, and a re-run continues where it stopped. The
content trigger fires only on `UPDATE OF content`, so a hash-only reset no longer recomputes every
tsvector (MEASURED on 4,000 chunks: 7.6 s as one statement with the old trigger, 3.6 s batched with
the new one; a held lock answers in 3.0 s, a silent store at the deadline). A single statement over
a large store is what a 3 s bound could not hold.

Recovery re-embeds only where hash rows can actually exist — leaving lexical-only mode, or
the explicit Rebuild action for a repo indexed before this existed (those carry no
degradation record and have no other route back). A repo that merely failed under strict mode
has no hash rows, so its next incremental sync picks the missing chunks up as ordinary
inserts. `forceRagReembed` nulls `chunk_hash` rather than deleting: rows stay searchable
until they are replaced, and that RECOVERY path issues no DDL of its own.

Do not read that as "Haive never issues DDL against a user-owned store" — it does.
`ensureRagSchema` never reads `conn.mode`, and `ddev` is routed through `resolveExternal`, so
the full path (`CREATE EXTENSION vector`, `CREATE TABLE`, the indexes, `CREATE OR REPLACE
FUNCTION update_content_tsv`, the dedupe `DELETE`) runs against `external` and `ddev` stores
exactly as against `internal`, on every sync. While the current schema lacks the accent
configuration, the ensure also attempts `CREATE EXTENSION IF NOT EXISTS unaccent` and creates a
store-local text search configuration in the current schema; a store that refuses keeps verbatim
lexical search. Each of those statements runs in its own short
transaction behind `pg_advisory_xact_lock(hashtext('haive:rag-schema'))`, so two first ensures on
one store (two onboardings sharing an external store, two workflow tasks of one repository) take
turns instead of the loser failing on a duplicate catalog key. The mode-aware protection is on the DESTRUCTIVE
side only: `cleanupRagForRepository` drops databases and is kept off external/ddev by its
CALLER filtering `projectNames`, not by the function itself.

**A chunk the index cannot hold is skipped.** The lookup and unique btrees over `source_path` and
`section_id` refuse a row past 2,704 bytes (SQLSTATE 54000), and that error failed the whole step.
`indexableChunks` (`onboarding/_rag-connection.ts`) drops a chunk whose path and section id exceed
`RAG_INDEX_KEY_MAX_BYTES` (2,600) before it is embedded, and logs the file. The bytes are counted
raw, so a pair that would have compressed under the limit is skipped too. MEASURED on PostgreSQL 18:
an incompressible pair of 2,665 bytes still inserts. The code walker's longest path is 2,303 bytes
(9 components of 255) and still inserts with a short section name, so it takes a long section name
to reach the limit.
