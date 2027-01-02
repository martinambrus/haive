import type postgres from 'postgres';
import { logger } from '../logger/index.js';
import { isPgvectorUnavailable } from '../rag/connection.js';
import {
  IDENTIFIER_TSV_SENTINEL,
  identifierTsvSentinelQuery,
  identifierTsvSql,
} from '../rag/identifiers.js';
import type { GlobalKbConnection } from './connection.js';
import {
  ensureRagLexicalConfig,
  RAG_TEXT_CONFIG_SQL,
  RAG_ACCENT_STAMP_SQL,
  RAG_TSV_BACKFILL_PREDICATE,
} from '../rag/lexical-config.js';
import { canonicalFacetValueSql, orphanFacetMajorSql, trimFacetValueSql } from './schema.js';

const log = logger.child({ module: 'global-kb-schema' });

const ENTRIES_TABLE = 'global_kb_entries';
const VECTORS_TABLE = 'ai_rag_embeddings';

// Per-dimension expression GIN indexes this store used to create, dropped on every
// ensure so an install that has them converges. NO QUERY CAN USE THEM. The one facet
// filter in the codebase (`buildFacetClause`, shared/src/rag/search.ts) reads
//   NOT (facets ? '<dim>') OR jsonb_array_length(facets->'<dim>') = 0 OR (facets->'<dim>') ?| $n
// and GIN finds rows that HAVE a key, never rows that LACK one — so the first branch is
// unindexable, and an OR needs every branch indexable to build a BitmapOr. MEASURED with
// `SET enable_seqscan = off`, which prices a seq scan prohibitively: Postgres still
// answered `Seq Scan ... Disabled: true` for an indexed dimension AND an unindexed one,
// i.e. no index path existed either way.
//
// That negation is the SEMANTICS — an entry constraining no dimension matches every
// project — so it cannot be indexed away without reshaping the table. Listing only six
// of the nine dimensions therefore looked like a gap to close, and closing it would have
// added three more indexes no query can use. The dimension list is kept here rather than
// the six literal names because only the index NAME was lowercased; the JSONB key stays
// camelCase, and that asymmetry is what a hand-written DROP list gets wrong.
const RETIRED_FACET_INDEX_DIMENSIONS = [
  'framework',
  'language',
  'phpMajor',
  'nodeMajor',
  'packages',
  'tags',
];

// Every process and install sharing this store runs this ensure, and two at once collide on the
// catalog ("tuple concurrently updated"). So each statement runs in a transaction of its own under
// one lock, with a check or a drop in the same transaction as the write that depends on it: tied to
// the backend that holds the lock, and short, so a table lock is held no longer than its own step.
const SCHEMA_LOCK_KEY = 'haive:global-kb-schema';

/** Runs `run` in a transaction holding the schema lock, released at commit or rollback. With
 *  `timeoutMs` a wait for the lock, and any statement, is cut off after it. */
export function withGlobalKbSchemaLock<T>(
  pg: postgres.Sql,
  run: (tx: postgres.TransactionSql) => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs =
    opts.timeoutMs === undefined ? undefined : Math.max(1, Math.floor(opts.timeoutMs));
  return pg.begin(async (tx) => {
    if (timeoutMs !== undefined) {
      await tx.unsafe(`SET LOCAL lock_timeout = ${timeoutMs}`);
      await tx.unsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
    }
    await tx`SELECT pg_advisory_xact_lock(hashtext(${SCHEMA_LOCK_KEY}))`;
    return run(tx) as Promise<T>;
  }) as Promise<T>;
}

/** The fixed width of the vector table's `vector` column: null when there is none, NaN when it has no fixed width. */
export async function readVectorColumnWidth(tx: postgres.TransactionSql): Promise<number | null> {
  const columns = (await tx.unsafe(
    `SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
      WHERE a.attrelid = to_regclass('${VECTORS_TABLE}') AND a.attname = 'vector' AND NOT a.attisdropped`,
  )) as unknown as Array<{ type: string }>;
  return columns.length > 0 ? Number(/\((\d+)\)/.exec(columns[0]!.type)?.[1]) : null;
}

const IDENTIFIER_BACKFILL_BATCH = 2_000;

/** Idempotent schema creation for the global KB store (both the source-of-truth
 *  `global_kb_entries` and the global `ai_rag_embeddings` vector table), run on
 *  the global connection at first use. Mirrors the per-project `ensureRagSchema`
 *  (pgvector with jsonb fallback) but adds namespace/user_id/entry_id/facets and
 *  the JSONB facet indexes. Never touches the main DB or the per-project schema. */
export async function ensureGlobalKbSchema(
  conn: Pick<GlobalKbConnection, 'pg' | 'embeddingDimensions'>,
  opts: { timeoutMs?: number; resolveDims?: () => Promise<number> } = {},
): Promise<{ usedPgvector: boolean; identifierBackfillDone: boolean }> {
  const step = <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
    withGlobalKbSchemaLock(conn.pg, run, { timeoutMs: opts.timeoutMs });
  const exec = (statement: string) => step((tx) => tx.unsafe(statement));

  let usedPgvector = true;
  try {
    await step((tx) => tx`CREATE EXTENSION IF NOT EXISTS vector`);
  } catch (err) {
    if (!isPgvectorUnavailable(err)) throw err;
    log.warn({ err }, 'pgvector unavailable; global KB falls back to jsonb embeddings');
    usedPgvector = false;
  }

  let dims = conn.embeddingDimensions;

  // 1. Source-of-truth entries table. Enum-like fields use TEXT CHECK rather than
  //    PG enum types so there are no main-DB enum migrations to coordinate.
  await exec(`
    CREATE TABLE IF NOT EXISTS ${ENTRIES_TABLE} (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      namespace TEXT NOT NULL,
      user_id uuid,
      title TEXT NOT NULL,
      seed_text TEXT,
      body TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('general','tech_pattern','anti_pattern','best_practice','quick_reference')),
      facets jsonb NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL CHECK (status IN ('skeleton','enriching','draft','active','archived','failed')),
      source TEXT NOT NULL CHECK (source IN ('user','promoted')),
      source_task_id uuid,
      source_repo_id uuid,
      content_hash TEXT,
      topic_key TEXT,
      embed_status TEXT NOT NULL DEFAULT 'pending' CHECK (embed_status IN ('pending','embedded','failed','stale')),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      superseded_at TIMESTAMP
    )
  `);
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_kb_entries_ns_status ON ${ENTRIES_TABLE} (namespace, status)`,
  );
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_kb_entries_embed_status ON ${ENTRIES_TABLE} (embed_status)`,
  );
  // Cross-repo dedup key (category:tech). Additive column for pre-existing DBs.
  await exec(`ALTER TABLE ${ENTRIES_TABLE} ADD COLUMN IF NOT EXISTS topic_key TEXT`);
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_kb_entries_ns_topic_key ON ${ENTRIES_TABLE} (namespace, topic_key)`,
  );
  // Merge/update route: a draft links to the entry it enriches + supersedes on
  // activation. Additive column for pre-existing DBs.
  await exec(`ALTER TABLE ${ENTRIES_TABLE} ADD COLUMN IF NOT EXISTS supersedes_entry_id uuid`);
  // Indexed because the successor lookup WALKS this column: `GET /entries/:id` follows the
  // supersession chain forward to find the live entry that replaced an archived one, which is a
  // lookup per generation. Unindexed that is a sequential scan per level, up to the recursion's
  // depth cap — cheap on a small store and not something to leave for a large one.
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_kb_entries_supersedes ON ${ENTRIES_TABLE} (supersedes_entry_id)`,
  );
  await exec(`ALTER TABLE ${ENTRIES_TABLE} ADD COLUMN IF NOT EXISTS description TEXT`);
  // Widen the status CHECK to allow 'failed' on pre-existing DBs — a kb_author
  // enrich task that fails leaves its entry in a terminal 'failed' state. Idempotent:
  // drop the inline-named constraint and re-add it with the full value set.
  await step(async (tx) => {
    await tx.unsafe(
      `ALTER TABLE ${ENTRIES_TABLE} DROP CONSTRAINT IF EXISTS ${ENTRIES_TABLE}_status_check`,
    );
    await tx.unsafe(
      `ALTER TABLE ${ENTRIES_TABLE} ADD CONSTRAINT ${ENTRIES_TABLE}_status_check CHECK (status IN ('skeleton','enriching','draft','active','archived','failed'))`,
    );
  });

  // The approval (`enforced_hash`) is cleared by a trigger whenever an active entry leaves `active`.
  await exec(
    `ALTER TABLE ${ENTRIES_TABLE} ADD COLUMN IF NOT EXISTS enforce jsonb, ADD COLUMN IF NOT EXISTS enforced_hash TEXT, ADD COLUMN IF NOT EXISTS enforced_at TIMESTAMP, ADD COLUMN IF NOT EXISTS enforced_by uuid`,
  );
  await exec(`ALTER TABLE ${ENTRIES_TABLE} ADD COLUMN IF NOT EXISTS motivation jsonb`);
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_kb_entries_ns_enforced ON ${ENTRIES_TABLE} (namespace) WHERE enforced_hash IS NOT NULL`,
  );
  await exec(`
    CREATE OR REPLACE FUNCTION global_kb_clear_enforced_hash() RETURNS trigger AS $$
    BEGIN
      NEW.enforced_hash := NULL;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await step(async (tx) => {
    const triggerExists = await tx.unsafe(
      `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_global_kb_clear_enforced_hash' AND tgrelid = '${ENTRIES_TABLE}'::regclass`,
    );
    if (triggerExists.length === 0) {
      await tx.unsafe(`
        CREATE TRIGGER trg_global_kb_clear_enforced_hash
          BEFORE UPDATE OF status ON ${ENTRIES_TABLE}
          FOR EACH ROW
          WHEN (OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active')
          EXECUTE FUNCTION global_kb_clear_enforced_hash()
      `);
    }
  });

  // 2. Global vector table — the per-project ai_rag_embeddings shape PLUS
  //    namespace/user_id/entry_id/facets. pgvector primary, jsonb fallback.
  if (usedPgvector) {
    // The width is read under the lock, so a save that changed it and holds the lock is seen.
    await step(async (tx) => {
      const wanted = opts.resolveDims ? await opts.resolveDims() : dims;
      await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS ${VECTORS_TABLE} (
        id SERIAL PRIMARY KEY,
        namespace TEXT NOT NULL,
        user_id uuid,
        entry_id uuid NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'kb',
        source_path TEXT NOT NULL,
        section_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_hash TEXT,
        facets jsonb NOT NULL DEFAULT '{}'::jsonb,
        content TEXT NOT NULL,
        vector vector(${wanted}) NOT NULL,
        content_tsv tsvector,
        created_at TIMESTAMP DEFAULT NOW()
      )
      `);
      if (opts.resolveDims) {
        const actual = await readVectorColumnWidth(tx);
        dims = actual !== null && Number.isFinite(actual) ? actual : wanted;
      }
    });
  } else {
    await exec(`
      CREATE TABLE IF NOT EXISTS ${VECTORS_TABLE} (
        id SERIAL PRIMARY KEY,
        namespace TEXT NOT NULL,
        user_id uuid,
        entry_id uuid NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'kb',
        source_path TEXT NOT NULL,
        section_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_hash TEXT,
        facets jsonb NOT NULL DEFAULT '{}'::jsonb,
        content TEXT NOT NULL,
        embedding_json jsonb NOT NULL,
        content_tsv tsvector,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
  }

  // How each vector was made; NULL = unknown (written before this existed). Dense ranking reads `model` only.
  await exec(
    `ALTER TABLE ${VECTORS_TABLE} ADD COLUMN IF NOT EXISTS embed_kind TEXT CHECK (embed_kind IN ('model','hashed'))`,
  );
  await exec(`ALTER TABLE ${VECTORS_TABLE} ADD COLUMN IF NOT EXISTS embed_model TEXT`);
  if (usedPgvector) {
    // Model rows only: pgvector filters after the HNSW scan, so hash rows in the index would crowd model candidates out.
    try {
      await exec(
        `CREATE INDEX IF NOT EXISTS idx_global_rag_vector_hnsw_model ON ${VECTORS_TABLE} USING hnsw ((vector::halfvec(${dims})) halfvec_cosine_ops) WHERE embed_kind = 'model'`,
      );
      await exec(`DROP INDEX IF EXISTS idx_global_rag_vector_hnsw`);
    } catch (err) {
      log.warn({ err }, 'global KB HNSW index creation failed; vector search uses sequential scan');
    }
  }

  // Upsert key + lookup/scope indexes (both variants).
  await exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_global_rag_ns_entry_section_chunk ON ${VECTORS_TABLE} (namespace, entry_id, section_id, chunk_index)`,
  );
  await exec(`CREATE INDEX IF NOT EXISTS idx_global_rag_namespace ON ${VECTORS_TABLE} (namespace)`);
  await exec(`CREATE INDEX IF NOT EXISTS idx_global_rag_entry_id ON ${VECTORS_TABLE} (entry_id)`);
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_rag_content_tsv ON ${VECTORS_TABLE} USING GIN (content_tsv)`,
  );

  // Broad default-jsonb_ops GIN (NOT jsonb_path_ops), kept: it is the general-purpose
  // index for `?` / `?|` / `@>` against the whole column.
  await exec(
    `CREATE INDEX IF NOT EXISTS idx_global_rag_facets ON ${VECTORS_TABLE} USING GIN (facets)`,
  );
  for (const dim of RETIRED_FACET_INDEX_DIMENSIONS) {
    await exec(`DROP INDEX IF EXISTS idx_global_rag_facets_${dim.toLowerCase()}`);
  }

  // Mirrors ensureRagSchema's trigger: identifier lexemes make snake_case names match whole, the
  // sentinel marks a row built by this body (docs/architecture/identifier-search.md).
  await ensureRagLexicalConfig(step, log);
  await exec(`
    CREATE OR REPLACE FUNCTION update_content_tsv() RETURNS trigger AS $$
    BEGIN
      NEW.content_tsv := to_tsvector(${RAG_TEXT_CONFIG_SQL}, COALESCE(NEW.content, ''))
        || ${identifierTsvSql("COALESCE(NEW.content, '')")}
        || array_to_tsvector(ARRAY['${IDENTIFIER_TSV_SENTINEL}'])
        || ${RAG_ACCENT_STAMP_SQL};
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  // On a content write only (a hash-only UPDATE must not recompute the tsvector); a trigger
  // created without `OF content` is replaced in the same transaction.
  await step(async (tx) => {
    const existing = (await tx.unsafe(
      `SELECT tgattr::text = '' AS stale FROM pg_trigger WHERE tgname = 'trg_global_content_tsv' AND tgrelid = '${VECTORS_TABLE}'::regclass`,
    )) as unknown as Array<{ stale?: boolean }>;
    if (existing.length > 0 && !existing[0]!.stale) return;
    await tx.unsafe(`DROP TRIGGER IF EXISTS trg_global_content_tsv ON ${VECTORS_TABLE}`);
    await tx.unsafe(`
      CREATE TRIGGER trg_global_content_tsv
        BEFORE INSERT OR UPDATE OF content ON ${VECTORS_TABLE}
        FOR EACH ROW EXECUTE FUNCTION update_content_tsv()
    `);
  });

  const identifierBackfillDone = await backfillGlobalIdentifierTsv(step);

  // Facet values are stored LOWERCASE, because retrieval compares them two ways and only one
  // can be lenient: `facetsMatchProject` lowercases in JS while `buildFacetClause` uses jsonb
  // `?|`, which is exact. Every write path normalises now, and the PROJECT side is normalised
  // too — which is precisely what makes this backfill necessary rather than optional. An
  // upgraded install can still hold `Drupal` or `github.com/Azure/foo@1` written by the old
  // paths, and normalising only the live sides would leave those rows advertised by the digest
  // and unreachable through rag_search: worse than before the change, because before it both
  // sides were un-normalised and matched.
  //
  // Rides ensureGlobalKbSchema in the shape `backfillIdentifierTsv` established: no
  // applied-record, converges structurally, and re-running writes nothing because the predicate
  // only selects rows that still hold a non-lowercase VALUE. Both tables, since the search
  // reads the chunk's own copy of the facets rather than the entry's.
  //
  // Cost: `withGlobalKb` ensures the schema ONCE PER PROCESS, not per call, so this is one scan
  // at boot rather than one per request. It carries no per-run cap, unlike its model — the work
  // is bounded by the number of LEGACY rows, which is zero after the first successful pass, and
  // a migration that converges over several boots would leave retrieval half-fixed in between.
  // An empty or non-array dimension is OMITTED, never rewritten in place. `jsonb_agg` over zero
  // rows is SQL NULL, so carrying it through `jsonb_object_agg` stores JSON `null` — and
  // `buildFacetClause` calls `jsonb_array_length(facets->'<dim>')` on every candidate row, which
  // raises `cannot get array length of a scalar` and fails the WHOLE query rather than skipping
  // that row (MEASURED on a two-row set where one row was corrupt: the valid row was returned by
  // neither). Omitting matches `normalizeFacets` and costs no meaning, because absent and empty
  // are the same claim to both filters — `buildFacetClause` spells it out as its own
  // `jsonb_array_length(...) = 0` arm, and `facetsMatchProject` as `constrained.length === 0`.
  //
  // The predicate admits a NON-ARRAY value as well as a non-lowercase one, so this pass repairs a
  // row an earlier version of this same migration wrote instead of needing a migration of its own.
  // The value rule comes from `canonicalFacetValueSql`, which is generated from the same alias
  // table `normalizeFacets` reads, so this pass applies the WRITE path's rule rather than a
  // hand-written approximation of it. It had been exactly that approximation — `lower(v)` alone
  // — which left three classes of legacy row permanently unreachable: `PostgreSQL` was rewritten
  // to `postgresql`, which no project reports; an already-lowercase `postgresql` was not even
  // selected; and a padded ` drupal ` matched neither the predicate (`lower(v)` equals it) nor
  // `?|`, which does not trim. The predicate is now "the stored value differs from its canonical
  // form", which subsumes case, padding and aliases and needs no clause per rule.
  //
  // It must also catch the values the aggregation DROPS rather than rewrites. An empty or
  // whitespace-only token canonicalises TO ITSELF, so `canon <> v` is false for it while the
  // rewrite would still discard it — and a legacy `{"framework": [""]}` (the old API took a bare
  // `z.string()`) therefore kept a NON-EMPTY array that overlaps nothing, with
  // `jsonb_array_length` = 1 so `buildFacetClause`'s "= 0 applies to all" arm does not fire
  // either. Unreachable from every project. A null element is folded in for the same reason —
  // dropped, not rewritten — though that one is benign for retrieval on its own (MEASURED: `?|`
  // and `jsonb_array_length` both handle it).
  //
  // Every expansion is guarded by a CASE, the predicate's included. Its
  // `jsonb_typeof(kv.value) <> 'array' OR EXISTS (...)` READS like a guard and is not one:
  // Postgres documents that it does not promise OR evaluation order and names CASE as the way to
  // force it, and `jsonb_array_elements_text` raises on a scalar — MEASURED on 18.6, `cannot extract
  // elements from a scalar`. Evaluated in the other order, the non-array value this pass exists to
  // repair would fail the schema ensure at boot and stay unrepaired.
  //
  // And it applies the write path's RELATIONAL rule, not only its value rule: a major whose parent
  // is absent is dropped, because a major on its own matches that version of EVERY technology.
  // Without it the cleaning above MANUFACTURED that defect — MEASURED on the real engine, a legacy
  // `{"framework":[""],"frameworkMajor":["11"]}` (unreachable: its parent overlaps nothing) came
  // out as `{"frameworkMajor":["11"]}`, matching every framework's v11, because the blank parent is
  // dropped and the major survives. Two further shapes `normalizeFacets` drops — a bare
  // `{"framework":[],...}` parent and an already-clean `{"frameworkMajor":["11"]}` — were never
  // even SELECTED, so the predicate carries the same test. It is generated from
  // `FACET_MAJOR_PARENTS` and reads "blank" with the cleaning's own trim rule, so "parent
  // absent" means "absent after cleaning" within this one statement.
  const canon = canonicalFacetValueSql('kv.key', 'v');
  const orphan = orphanFacetMajorSql('kv.key', 't.facets');
  const trim = trimFacetValueSql('v');
  for (const table of [ENTRIES_TABLE, VECTORS_TABLE]) {
    await exec(`
      UPDATE ${table} AS t
      SET facets = COALESCE((
        SELECT jsonb_object_agg(kv.key, a.arr)
        FROM jsonb_each(t.facets) AS kv,
             LATERAL (
               SELECT jsonb_agg(DISTINCT ${canon}) AS arr
               FROM jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(kv.value) = 'array' THEN kv.value ELSE '[]'::jsonb END
               ) AS v
               WHERE ${trim} <> ''
             ) AS a
        WHERE a.arr IS NOT NULL AND NOT ${orphan}
      ), '{}'::jsonb)
      WHERE EXISTS (
        SELECT 1 FROM jsonb_each(t.facets) AS kv
        WHERE jsonb_typeof(kv.value) <> 'array'
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(kv.value) = 'array' THEN kv.value ELSE '[]'::jsonb END
             ) AS v
             WHERE v IS NULL OR ${trim} = '' OR ${canon} <> v
           )
           OR ${orphan}
      )
    `);
  }

  return { usedPgvector, identifierBackfillDone };
}

/** Rewrites global vectors missing their identifier or enabled accent stamp; warns, never throws,
 *  and answers whether it finished. The existing owed-backfill sweep retries either kind of debt.
 *  No row cap: the ensure runs it once per process. */
export async function backfillGlobalIdentifierTsv(
  step: (
    run: (tx: postgres.TransactionSql) => Promise<postgres.RowList<postgres.Row[]>>,
  ) => Promise<postgres.RowList<postgres.Row[]>>,
): Promise<boolean> {
  try {
    const unstamped = `FROM ${VECTORS_TABLE} WHERE ${RAG_TSV_BACKFILL_PREDICATE}`;
    const counted = await step((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n ${unstamped}`, [identifierTsvSentinelQuery()]),
    );
    const pending = Number((counted[0] as { n?: number } | undefined)?.n ?? 0);
    const maxPasses = Math.ceil(pending / IDENTIFIER_BACKFILL_BATCH) + 1;
    let total = 0;
    let finished = pending === 0;
    for (let pass = 0; pending > 0 && pass < maxPasses; pass++) {
      const result = await step((tx) =>
        tx.unsafe(
          `UPDATE ${VECTORS_TABLE} SET content = content
             WHERE id IN (SELECT id ${unstamped} LIMIT $2 FOR UPDATE SKIP LOCKED)`,
          [identifierTsvSentinelQuery(), IDENTIFIER_BACKFILL_BATCH],
        ),
      );
      const rows = result.count ?? 0;
      total += rows;
      if (rows < IDENTIFIER_BACKFILL_BATCH) {
        // A short batch may have skipped locked rows. Keep their debt owed for the retry sweep.
        const remaining = await step((tx) =>
          tx.unsafe(`SELECT count(*)::int AS n ${unstamped}`, [identifierTsvSentinelQuery()]),
        );
        finished = Number(remaining[0]?.n) === 0;
        break;
      }
    }
    if (total > 0) log.info({ rows: total }, 'backfilled identifier lexemes into content_tsv');
    return finished;
  } catch (err) {
    log.warn({ err }, 'identifier tsv backfill failed; lexical identifier search may be stale');
    return false;
  }
}
