import type { TransactionSql } from 'postgres';
import {
  type RagConnection,
  KNOWLEDGE_SOURCE_TYPES,
  RAG_TABLE,
  TASK_SOURCE_TYPE,
} from './connection.js';
import { logger } from '../logger/index.js';
import { vectorLiteral } from './embed.js';
import { extractIdentifiers, identifierTsQuery } from './identifiers.js';
import { RAG_TEXT_CONFIG_SQL } from './lexical-config.js';

const log = logger.child({ module: 'rag-search' });

/** Keeps the effort estimator's per-task embeddings out of every candidate CTE — see
 *  TASK_SOURCE_TYPE. A literal from our own constant, not a bind parameter, because the
 *  param numbering in both branches below is positional and hand-computed; adding one
 *  more placeholder would shift the facet, boost, repository and identifier offsets. */
const EXCLUDE_TASK_ROWS = `source_type <> '${TASK_SOURCE_TYPE}'`;

/** Tunable knobs for hybrid retrieval. Defaults are conservative and chosen so
 *  a dense-strong / lexical-zero code hit still clears the gate — the exact
 *  failure mode the legacy `0.7*dense + 0.3*bm25` vs 0.7-gate scheme suffered.
 *  Recalibrate with packages/worker/scripts/rag-eval.ts against a populated DB. */
export interface RagSearchConfig {
  /** Candidate pool size pulled from each of the dense and lexical rankers
   *  before fusion. On the HNSW path the dense half ends after `hnsw.ef_search`
   *  candidates (200 for a per-repo read, else the default 40; identical vectors share one),
   *  so it can return fewer. */
  candidatePool: number;
  /** RRF constant k. Larger = flatter rank weighting. 60 is the common default. */
  rrfK: number;
  /** Minimum dense cosine similarity for a row to be eligible when it has NO
   *  lexical match. Rows with any lexical match (ts > 0) bypass this floor.
   *  This is the floor for KB / non-code chunks. */
  denseFloor: number;
  /** Dense floor for `source_type='code'` chunks. Code embeds further from
   *  natural-language queries than prose KB, so it needs a lower floor to clear
   *  the gate; KB stays at `denseFloor` so weak prose matches aren't admitted.
   *  Starting point — recalibrate with worker/scripts/rag-eval.ts against the
   *  new rag_query_log stats. */
  codeDenseFloor: number;
  /** Number of fused results returned to the agent. */
  topK: number;
  /** Display-only weighted-sum weights (the `hybrid` field). Not used for
   *  ranking or gating — RRF does both. Kept for tuning visibility. */
  denseWeight: number;
  lexWeight: number;
  /** Final-RRF multiplier applied ONLY to `source_type='runbook'` rows (bug
   *  investigations). >1 boosts run-books (bug-fix tasks), <1 demotes them
   *  (new-feature tasks), 1 = neutral / no run-books present. Other source types
   *  are untouched. Tunable with scripts/rag-eval.ts once run-books accumulate. */
  runbookBoost: number;
  /** Rank by full-text relevance ALONE, ignoring any stored vectors. Set for a
   *  repository whose owner accepted lexical-only RAG after embeddings failed:
   *  its rows carry hash vectors, which are not weak embeddings but noise, and a
   *  noisy dense half of the RRF fusion can outrank a genuine lexical hit. Reuses
   *  the branch a jsonb-only store already takes, so there is no second ranking
   *  implementation to keep in step. */
  lexicalOnly: boolean;
  /** Result slots held for knowledge chunks (`KNOWLEDGE_SOURCE_TYPES`) so a
   *  code-heavy corpus cannot crowd the KB out of the page entirely. A QUOTA, not
   *  a boost: MEASURED on a 9156-code / 41-KB repo, the KB chunk that answered the
   *  query sat at dense rank 41 behind 40 code chunks, and 11 of 18 logged queries
   *  returned no KB at all. An RRF multiplier cannot close a rank-41 gap reliably
   *  without over-promoting the queries where KB already surfaces. Floor, not
   *  ceiling — a page that already holds this many knowledge hits is untouched.
   *  0 disables the reserve and restores the previous ranking exactly. */
  knowledgeReserve: number;
  /** A reserved slot is filled only when the candidate's dense similarity is at
   *  least this fraction of the best CODE hit's. MEASURED across 18 real queries,
   *  best-KB/best-code ranged 0.630-1.043, and the two below 0.75 were the pure
   *  symbol lookups (`CProduct class d_product.inc ...`, `PDF certificate
   *  generation mPDF pdf_generation.class.inc`) where the KB genuinely has less to
   *  say. So the reserve stands down on exactly those, and needs no absolute
   *  threshold that would have to be re-tuned per corpus. */
  knowledgeReserveRatio: number;
  /** Add a third RRF ranker that matches CODE IDENTIFIERS as whole lexemes.
   *  Postgres' parser splits snake_case, so the `english` half stores
   *  `pdf_generator` as `pdf` + `generat` and can only match common words — which
   *  is why the lexical half was inert (MEASURED: 17 of 18 real queries matched
   *  zero rows) and why turning it on naively surfaced junk. Off restores the
   *  previous ranking exactly, even against a store that already carries the
   *  identifier lexemes: they are simply never queried. */
  identifierSearch: boolean;
  /** How many identifier matches may enter the fused candidate set. Deliberately
   *  far below `candidatePool`: an identifier ranker drawing 50 candidates injects
   *  dozens of RRF terms and rewrites the page, and MEASURED that displaced
   *  `notification_bell.tpl.php` (dense 0.725) from a query that literally says
   *  "notification bell". Bounding the INJECTION is what fixes that, not lowering
   *  the ranker's weight — MEASURED at half weight the motivating case
   *  (`pdf_generator`, 3 chunks in 9197) stops surfacing at all, while a cap of 3
   *  at full weight keeps it and cuts displaced top-3 code hits from 3 of 18 to 2.
   *  So an exact identifier match is worth a couple of slots, not the right to
   *  rewrite the ranking — the same bargain `knowledgeReserve` strikes. */
  identifierCandidates: number;
  /** A caller that must never answer with a ranking the healthy store would not give:
   *  a failed identifier-statistics read rejects the search instead of dropping the ranker. */
  strictIdentifierStats?: boolean;
}

export const DEFAULT_RAG_SEARCH_CONFIG: RagSearchConfig = {
  candidatePool: 50,
  rrfK: 60,
  denseFloor: 0.3,
  codeDenseFloor: 0.2,
  topK: 8,
  denseWeight: 0.7,
  lexWeight: 0.3,
  runbookBoost: 1.0,
  lexicalOnly: false,
  knowledgeReserve: 2,
  knowledgeReserveRatio: 0.75,
  identifierSearch: true,
  identifierCandidates: 3,
};

/** Per-task-type run-book RRF multipliers applied by the /rag/search route.
 *  Calibrated with scripts/rag-eval.ts against seeded run-books: 1.5 clusters the
 *  relevant run-books near the top for a bug query without dragging irrelevant ones
 *  in (2.5 over-pulls); 0.5 demotes them for feature tasks ("present but lower
 *  priority"). 1.0 (neutral) is the default when a task type is unknown. */
export const RUNBOOK_BOOST_BUGFIX = 1.5;
export const RUNBOOK_BOOST_FEATURE = 0.5;

export interface RagSearchHit {
  sourcePath: string;
  sectionId: string;
  chunkIndex: number;
  sourceType: string;
  content: string;
  /** Cosine similarity in ~[0,1]. 0 when the row came only from the lexical
   *  ranker and the store has no vector column (jsonb fallback). */
  denseSim: number;
  /** ts_rank_cd squashed to [0,1] via ts/(ts+1). 0 when no lexical match. */
  tsNorm: number;
  /** Display-only weighted sum (denseWeight*denseSim + lexWeight*tsNorm). */
  hybrid: number;
  /** Reciprocal-rank-fusion score — the actual ranking signal. */
  rrf: number;
  ranks?: { dense: number | null; fts: number | null; ident: number | null };
  /** Which store the hit came from. Set by the /rag/search route when merging
   *  per-repo (local) and global KB results; undefined for a single-store call. */
  scope?: 'local' | 'global';
}

/** Options `applyKnowledgeReserve` reads. A subset of `RagSearchConfig` so the
 *  api can re-apply the reserve when it trims the local page, without holding a
 *  whole search config. */
export interface KnowledgeReserveOptions {
  topK: number;
  knowledgeReserve: number;
  knowledgeReserveRatio: number;
}

const KNOWLEDGE_TYPE_SET: ReadonlySet<string> = new Set(KNOWLEDGE_SOURCE_TYPES);

export function isKnowledgeHit(hit: RagSearchHit): boolean {
  return KNOWLEDGE_TYPE_SET.has(hit.sourceType);
}

/** Hold up to `knowledgeReserve` of a page's slots for knowledge chunks, so a
 *  corpus with two orders of magnitude more code than KB cannot fill every slot
 *  with code. Pure, and the ONLY place the quota is expressed — used both when a
 *  search builds its page and when `mergeHits` trims that page to make room for
 *  the global KB, since a reserve that survives only the first is not a reserve.
 *
 *  Ranking is untouched: promoted hits keep the `rrf` they earned (usually low,
 *  which is why they were being cut) and are appended AFTER the rrf-ranked rows
 *  rather than being given a fabricated score. `rrf` is shown to agents and
 *  logged, so it must keep meaning what it says.
 *
 *  Three ways the reserve stands down, all deliberate:
 *  - no code hits, so there is nothing crowding anything out and no denominator
 *    for the ratio (this is the global-KB store, where every row is `kb`);
 *  - the best knowledge candidate is too far below the best code hit
 *    (`knowledgeReserveRatio`) — the query was a symbol lookup the KB cannot
 *    answer;
 *  - the page already holds that many knowledge hits.
 *  Slots the reserve does not fill go back to code, mirroring the global reserve
 *  in `mergeHits`. */
export function applyKnowledgeReserve(
  hits: RagSearchHit[],
  opts: KnowledgeReserveOptions,
): RagSearchHit[] {
  const { topK, knowledgeReserve, knowledgeReserveRatio } = opts;
  if (topK <= 0) return [];
  const byRrf = [...hits].sort((a, b) => b.rrf - a.rrf);
  if (knowledgeReserve <= 0) return byRrf.slice(0, topK);

  // A small page must not be handed over to the reserve: topK reaches this route
  // as low as 4, where a flat 2 would be half of it.
  const reserve = Math.min(knowledgeReserve, Math.floor(topK / 3));
  if (reserve <= 0) return byRrf.slice(0, topK);

  // Only rows the page would otherwise CUT are promoted. A page that already ranks
  // its knowledge hits keeps them exactly where the fusion put them — the reserve
  // is a floor on presence, never a re-ordering.
  const base = byRrf.slice(0, topK);
  const codeSims = base.filter((h) => !isKnowledgeHit(h)).map((h) => h.denseSim);
  if (codeSims.length === 0) return base;
  const slots = reserve - base.filter(isKnowledgeHit).length;
  if (slots <= 0) return base;

  const held = new Set(base.map(hitKey));
  const floor = Math.max(...codeSims) * knowledgeReserveRatio;
  const promoted = byRrf
    .filter((h) => isKnowledgeHit(h) && !held.has(hitKey(h)) && h.denseSim >= floor)
    .sort((a, b) => b.denseSim - a.denseSim)
    .slice(0, slots);
  if (promoted.length === 0) return base;

  // Make room by dropping the weakest CODE rows, never a knowledge hit the page
  // already earned on rank.
  let toDrop = promoted.length;
  const kept: RagSearchHit[] = [];
  for (let i = base.length - 1; i >= 0; i -= 1) {
    const hit = base[i]!;
    if (toDrop > 0 && !isKnowledgeHit(hit)) {
      toDrop -= 1;
      continue;
    }
    kept.unshift(hit);
  }
  return [...kept, ...promoted];
}

function hitKey(hit: RagSearchHit): string {
  return [hit.sourcePath, hit.sectionId, hit.chunkIndex].join('\u0000');
}

/** Optional metadata filter for the GLOBAL KB store: restricts candidates to a
 *  namespace and to chunks whose version/variant facets are compatible with the
 *  current project (plan §3.3/§3.4). Omitted for per-repo searches, which then
 *  run the original SQL byte-for-byte. */
export interface RagFacetFilter {
  namespace: string;
  /** Per-dimension allowed values for the CURRENT project. A chunk matches a
   *  dimension iff it does not constrain that dimension OR its set overlaps the
   *  project's; an empty project array excludes chunks that constrain it. */
  facets: Record<string, string[]>;
  /** The configured embedding model: the dense half ranks only vectors this model wrote. */
  embedModel: string;
}

/** The dimensions the facet filter constrains. Exported so a consumer that
 *  filters the same facet shape outside SQL (the global KB prompt digest) cannot
 *  drift from what retrieval actually scopes on. */
/** The dimensions that RESTRICT retrieval: a project with no value for one of these is
 *  excluded from entries that constrain it, which is the conservative direction.
 *
 *  `tags` is deliberately NOT here, though an entry may carry it (`FACET_DIMENSIONS`). A tag is
 *  a topical label on the ARTICLE — "performance", "caching" — and a PROJECT has no counterpart:
 *  `extractProjectFacets` builds its set from the detected stack and leaves `tags` empty for
 *  everyone. So a constrained `tags` could never be satisfied, only fail. MEASURED against the
 *  live store: an article facetted `{framework:['drupal'], language:['php'], tags:[...]}` passed
 *  both stack clauses and was rejected by the tags clause alone, i.e. invisible to every
 *  project. Put it back only when projects actually carry tags. */
export const FACET_FILTER_DIMENSIONS = [
  'framework',
  'frameworkMajor',
  'language',
  'phpMajor',
  'nodeMajor',
  'database',
  'dbMajor',
  'packages',
] as const;

interface RawRow {
  source_path: string;
  section_id: string;
  chunk_index: number | string;
  source_type: string;
  content: string;
  id: string | number;
  dense_sim: number | string | null;
  ts_norm: number | string | null;
  hybrid: number | string | null;
  rrf: number | string | null;
  d_rank?: number | string | null;
  l_rank?: number | string | null;
  i_rank?: number | string | null;
}

function rank(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function num(v: number | string | null): number {
  if (v === null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function hasVectorColumn(conn: RagConnection): Promise<boolean> {
  const rows = (await conn.pg.unsafe(
    `SELECT column_name FROM information_schema.columns
       WHERE table_name = $1 AND column_name = 'vector'`,
    [RAG_TABLE],
  )) as unknown as Array<{ column_name: string }>;
  return rows.length > 0;
}

/** Build a Postgres text[] array literal from string values, e.g.
 *  ['drupal','drupal7'] -> {"drupal","drupal7"}, [] -> {}. Passed as a bound
 *  param and cast `$n::text[]` so we never rely on driver array binding. */
function pgTextArrayLiteral(values: string[]): string {
  if (!values || values.length === 0) return '{}';
  const escaped = values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return `{${escaped.join(',')}}`;
}

/** The float8[] twin of `pgTextArrayLiteral`, bound and cast the same way. */
function pgFloatArrayLiteral(values: number[]): string {
  return `{${values.join(',')}}`;
}

/** Namespace + per-dimension facet predicate shared by the dense and lexical
 *  candidate CTEs, plus its positional params beginning at `$startIdx`. The same
 *  param indexes are referenced from both CTEs (Postgres allows reuse). */
function buildFacetClause(
  filter: RagFacetFilter,
  startIdx: number,
): { core: string; params: string[] } {
  const params: string[] = [filter.namespace];
  const parts: string[] = [`namespace = $${startIdx}`];
  let n = startIdx + 1;
  for (const dim of FACET_FILTER_DIMENSIONS) {
    params.push(pgTextArrayLiteral(filter.facets[dim] ?? []));
    parts.push(
      `(NOT (facets ? '${dim}') OR jsonb_array_length(facets->'${dim}') = 0 OR (facets->'${dim}') ?| $${n}::text[])`,
    );
    n += 1;
  }
  return { core: parts.join('\n          AND '), params };
}

/** Inverse document frequency for each query identifier, in the SAME order, and
 *  0 for one the store has never seen.
 *
 *  The identifier ranker needs IDF for two independent reasons, and neither is a
 *  preference. First, `array_to_tsvector` stores POSITIONLESS lexemes and
 *  MEASURED `ts_rank_cd` returns exactly 0 for them, so the usual ranker cannot
 *  order identifier matches at all. Second, identifiers differ in selectivity by
 *  orders of magnitude — on one repo `mpdf` appears in 22.8% of chunks while
 *  `pdf_generator` is in 0.03% — and an unweighted OR let the common one bury
 *  the rare one, which is exactly the lookup the ranker exists to serve.
 *  `ln(N/df)` separates those two by 5.4x and needs no tuned threshold.
 *
 *  Scoped by the same facet/repository predicates as the search itself, so df is
 *  relative to the corpus actually being searched rather than the whole store. */
const IDENTIFIER_IDF_FLOOR = 1e-6;

async function identifierIdfs(
  conn: RagConnection,
  terms: string[],
  facetFilter: RagFacetFilter | undefined,
  repositoryId: string | undefined,
  strict = false,
): Promise<number[]> {
  // Own numbering: $1 is the term array, facet params follow, repository_id last.
  const fc = facetFilter ? buildFacetClause(facetFilter, 2) : null;
  const repoParam = 2 + (fc?.params.length ?? 0);
  // Task rows are never searched, so they must not count toward df or the total either.
  const conds = [
    ...(fc ? [fc.core] : []),
    ...(repositoryId ? [`repository_id = $${repoParam}`] : []),
    EXCLUDE_TASK_ROWS,
  ];
  const where = `WHERE ${conds.join(' AND ')}`;
  const scoped = `${conds.join(' AND ')} AND `;
  const statistics = (pg: Pick<RagConnection['pg'], 'unsafe'>) =>
    pg.unsafe(
      `
      WITH n AS (SELECT count(*)::float8 AS total FROM ${RAG_TABLE} ${where})
      SELECT t.term,
             (SELECT count(*)::float8 FROM ${RAG_TABLE} e
               WHERE ${scoped}e.content_tsv @@ ('''' || t.term || '''')::tsquery) AS df,
             (SELECT total FROM n) AS total
        FROM unnest($1::text[]) AS t(term)
      `,
      [pgTextArrayLiteral(terms), ...(fc?.params ?? []), ...(repositoryId ? [repositoryId] : [])],
    );
  try {
    // A failed statement aborts the transaction it runs in; a savepoint keeps that to this one.
    const tx = conn.pg as Partial<TransactionSql>;
    const rows = (await (tx.savepoint
      ? tx.savepoint(statistics)
      : statistics(conn.pg))) as unknown as Array<{
      term: string;
      df: number | string;
      total: number | string;
    }>;
    const byTerm = new Map(rows.map((r) => [r.term, { df: num(r.df), total: num(r.total) }]));
    return terms.map((t) => {
      const stat = byTerm.get(t);
      // df 0 means the store has never seen the identifier — contribute nothing
      // rather than an infinite weight.
      if (!stat || stat.df <= 0 || stat.total <= 0) return 0;
      // A term in every row has ln(1) = 0 but is still known; the floor keeps it a match.
      return Math.max(Math.log(stat.total / stat.df), IDENTIFIER_IDF_FLOOR);
    });
  } catch (err) {
    if (strict) throw err;
    const code = (err as { code?: unknown } | null)?.code;
    log.warn({ code: typeof code === 'string' ? code : undefined }, 'identifier statistics failed');
    // A store predating the identifier lexemes answers this fine (every df is 0),
    // so a throw here is a real fault — degrade to no identifier ranker rather
    // than failing a search that would otherwise work.
    return terms.map(() => 0);
  }
}

/** What the identifier ranker needs for one query: the terms, their IDF weights and the
 *  tsquery, with `use` false when the query holds no identifier the store has ever seen. */
async function planIdentifierRanker(
  conn: RagConnection,
  queryText: string,
  cfg: RagSearchConfig,
  filter: RagFacetFilter | undefined,
  repositoryId: string | undefined,
): Promise<{ terms: string[]; idfs: number[]; query: string | null; use: boolean }> {
  const terms =
    cfg.identifierSearch && cfg.identifierCandidates > 0 ? extractIdentifiers(queryText) : [];
  const query = identifierTsQuery(terms);
  const idfs = query
    ? await identifierIdfs(conn, terms, filter, repositoryId, cfg.strictIdentifierStats === true)
    : [];
  return { terms, idfs, query, use: query !== null && idfs.some((v: number) => v > 0) };
}

/** The `ident` CTE both branches fuse in: `extra` is the branch's own filter predicates and
 *  the three params are the placeholders its statement binds the terms, weights and tsquery to. */
function identifierCteSql(
  cfg: RagSearchConfig,
  extra: string,
  termsParam: number,
  idfsParam: number,
  queryParam: number,
): string {
  return `ident AS (
        SELECT id, row_number() OVER (ORDER BY defines DESC, idf_score DESC, id) AS i_rank
        FROM (
          SELECT e.id,
                 (SELECT COALESCE(sum(u.idf), 0)
                    FROM unnest($${termsParam}::text[], $${idfsParam}::float8[]) AS u(term, idf)
                   WHERE e.content_tsv @@ ('''' || u.term || '''')::tsquery) AS idf_score,
                 EXISTS (SELECT 1 FROM unnest($${termsParam}::text[]) AS d(term)
                          WHERE right(lower(split_part(e.section_id, '~', 1)), length(d.term) + 1)
                                = '-' || d.term) AS defines
          FROM ${RAG_TABLE} e
          WHERE e.content_tsv @@ $${queryParam}::tsquery${extra}
        ) s
        WHERE idf_score > 0
        ORDER BY defines DESC, idf_score DESC, id
        LIMIT ${Math.max(0, cfg.identifierCandidates)}
      ),`;
}

/** The global HNSW index holds every model row and `embed_model` filters after its scan, so old-model rows can exhaust `ef_search`. */
const GLOBAL_DENSE_SCAN: DenseScanSettings = [['hnsw.iterative_scan', 'relaxed_order']];

const REPO_DENSE_SCAN: DenseScanSettings = [
  ['hnsw.ef_search', '200'],
  ['cpu_operator_cost', '0.1'],
  ['hnsw.iterative_scan', 'relaxed_order'],
];

type DenseScanSettings = ReadonlyArray<readonly [name: string, value: string]>;

/** A global or per-repo dense read runs in a transaction with its SETs in a savepoint, and puts
 *  the prior values back after the statement, since a caller's transaction outlives it. */
async function denseRead(
  conn: RagConnection,
  filter: RagFacetFilter | undefined,
  text: string,
  params: unknown[],
  widen = false,
): Promise<RawRow[]> {
  const settings = filter ? GLOBAL_DENSE_SCAN : widen ? REPO_DENSE_SCAN : [];
  if (settings.length === 0) {
    return (await conn.pg.unsafe(text, params as never)) as unknown as RawRow[];
  }
  const run = async (pg: RagConnection['pg']): Promise<RawRow[]> => {
    let prior: Array<readonly [string, string | null]> = [];
    try {
      await (pg as unknown as TransactionSql).savepoint(async (sp) => {
        const names = settings.map(([name]) => name);
        const [row] = (await sp.unsafe(
          `SELECT ${names.map((_, i) => `current_setting($${i + 1}, true) AS s${i}`).join(', ')}`,
          names,
        )) as unknown as Array<Record<string, string | null>>;
        for (const [name, value] of settings) await sp.unsafe(`SET LOCAL ${name} = ${value}`);
        prior = names.map((name, i) => {
          const was = row?.[`s${i}`];
          return [name, typeof was === 'string' ? was : null] as const;
        });
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      log.warn(
        { code: typeof code === 'string' ? code : undefined },
        'dense scan settings unavailable',
      );
    }
    try {
      return (await pg.unsafe(text, params as never)) as unknown as RawRow[];
    } finally {
      for (const [name, was] of prior) {
        await (
          was === null
            ? pg.unsafe(`SET LOCAL ${name} TO DEFAULT`)
            : pg.unsafe('SELECT set_config($1, $2, true)', [name, was] as never)
        ).catch(() => undefined);
      }
    }
  };
  const inTransaction = typeof (conn.pg as Partial<TransactionSql>).savepoint === 'function';
  return inTransaction ? run(conn.pg) : ((await conn.pg.begin(run as never)) as RawRow[]);
}

/** Hybrid dense + lexical retrieval over a project RAG database.
 *
 *  Ranking uses Reciprocal Rank Fusion of the dense (pgvector cosine) and
 *  lexical (Postgres FTS ts_rank_cd) rankers. RRF is the structural fix for the
 *  reported bug: a row that is strong in dense but absent from the lexical
 *  ranker still earns its full dense RRF contribution, so relevant code can
 *  never be capped below a gate by a zero lexical score. The gate is a relevance
 *  FLOOR on results (denseFloor OR any lexical match), not a "score < X -> grep"
 *  rule — callers should treat a non-empty result as "use RAG".
 *
 *  `filter` is the GLOBAL-KB-only namespace + facet predicate (plan §3.4). It is
 *  applied INSIDE the dense and lexical candidate CTEs (before LIMIT) so the
 *  candidate pool is not starved by post-filtering.
 *
 *  `repositoryId` is the LOCAL per-repo scope: when set (internal mode), every
 *  candidate CTE is filtered to that repository_id so co-tenant repos sharing a
 *  project-name-keyed RAG database never leak into each other's results. Omit it
 *  for the global KB (which is cross-project by design). */
export async function ragHybridSearch(
  conn: RagConnection,
  queryVec: number[],
  queryText: string,
  config: Partial<RagSearchConfig> = {},
  filter?: RagFacetFilter,
  repositoryId?: string,
): Promise<RagSearchHit[]> {
  const cfg = { ...DEFAULT_RAG_SEARCH_CONFIG, ...config };
  const usePgvector = (await hasVectorColumn(conn)) && !cfg.lexicalOnly;
  const dims = conn.embeddingDimensions;

  let rows: RawRow[];

  if (usePgvector) {
    const qv = vectorLiteral(queryVec);
    // Base params are $1..$9; facet params (if any) start at $10; the run-book
    // boost param follows the facets; the optional repository_id filter is last.
    const fc = filter ? buildFacetClause(filter, 10) : null;
    const boostParam = 9 + (fc?.params.length ?? 0) + 1;
    const repoParam = repositoryId ? boostParam + 1 : 0;
    const repoCond = repositoryId ? `repository_id = $${repoParam}` : null;
    // The dense and lexical candidate CTEs share the same namespace + facet +
    // repository predicates. Local search passes repositoryId (per-repo isolation);
    // the global KB passes the facet filter. They are mutually exclusive today but
    // combine cleanly (AND) if both are ever supplied.
    const conds = [fc?.core, repoCond, EXCLUDE_TASK_ROWS].filter(Boolean) as string[];
    const modelParam = (repositoryId ? repoParam : boostParam) + 1;
    const denseConds = filter
      ? [...conds, `embed_kind = 'model'`, `embed_model = $${modelParam}`]
      : conds;
    const denseWhere = denseConds.length ? `WHERE ${denseConds.join('\n          AND ')}` : '';
    const lexExtra = conds.map((c) => `\n          AND ${c}`).join('');
    // The identifier ranker is a THIRD input to the fusion, appended after every
    // existing param so none of the numbering above shifts. When the query holds
    // no identifiers its CTE is omitted entirely and the statement is
    // byte-identical to the one that shipped before it existed — which is the
    // whole risk story for queries that never mention code.
    const ident = await planIdentifierRanker(conn, queryText, cfg, filter, repositoryId);
    const useIdent = ident.use;
    const identTermsParam = (repositoryId ? repoParam : boostParam) + (filter ? 2 : 1);
    const identIdfsParam = identTermsParam + 1;
    const identQueryParam = identIdfsParam + 1;
    // pgvector's HNSW index (idx_rag_vector_hnsw) is built on the `vector::halfvec(dims)`
    // cast, so the dense candidate CTE must ORDER BY the SAME cast to use it — an
    // uncast `vector <=>` falls back to a full sequential scan. The outer `dense`
    // CTE re-derives d_rank over the returned pool and recomputes dense_sim at full
    // `vector` precision for the relevance gate. Every other ORDER BY ends on `id`, so equal
    // scores keep one order; this one cannot, or it would lose the index.
    //
    // A per-repo read widens hnsw.ef_search to 200 (40 settles in the wrong region), raises
    // cpu_operator_cost so the planner keeps HNSW, and scans iteratively to fill a shared store's pool.
    // A global row reached only by words reports no dense similarity: its vector was never ranked.
    const denseSimFallback = 'COALESCE(d.dense_sim, 1 - (e.vector <=> (SELECT qv FROM q)))';
    const denseSimSel = filter ? 'd.dense_sim' : denseSimFallback;
    const hybridSim = filter ? 'COALESCE(d.dense_sim, 0)' : denseSimFallback;
    const sqlText = `
      WITH q AS (
        SELECT $1::vector AS qv, ($1::vector)::halfvec(${dims}) AS qvh,
               plainto_tsquery(${RAG_TEXT_CONFIG_SQL}, $2) AS qq
      ),
      dense_c AS (
        SELECT id, vector,
               (vector::halfvec(${dims})) <=> (SELECT qvh FROM q) AS hd
        FROM ${RAG_TABLE}
        ${denseWhere}
        ORDER BY (vector::halfvec(${dims})) <=> (SELECT qvh FROM q)
        LIMIT $3
      ),
      dense AS (
        SELECT id,
               row_number() OVER (ORDER BY hd, id) AS d_rank,
               1 - (vector <=> (SELECT qv FROM q)) AS dense_sim
        FROM dense_c
      ),
      lex AS (
        SELECT id,
               row_number() OVER (
                 ORDER BY ts_rank_cd(content_tsv, (SELECT qq FROM q)) DESC, id
               ) AS l_rank,
               ts_rank_cd(content_tsv, (SELECT qq FROM q)) AS ts
        FROM ${RAG_TABLE}
        WHERE content_tsv @@ (SELECT qq FROM q)${lexExtra}
        ORDER BY ts DESC, id
        LIMIT $3
      ),
      ${
        useIdent
          ? identifierCteSql(cfg, lexExtra, identTermsParam, identIdfsParam, identQueryParam)
          : ''
      }
      cand AS (
        SELECT id FROM dense
        UNION
        SELECT id FROM lex
        ${useIdent ? 'UNION\n        SELECT id FROM ident' : ''}
      )
      SELECT
        e.source_path, e.section_id, e.chunk_index, e.source_type, e.content, e.id,
        ${denseSimSel} AS dense_sim,
        (COALESCE(l.ts, 0) / (COALESCE(l.ts, 0) + 1)) AS ts_norm,
        (
          $6 * ${hybridSim}
          + $7 * (COALESCE(l.ts, 0) / (COALESCE(l.ts, 0) + 1))
        ) AS hybrid,
        (
          (
            CASE WHEN d.d_rank IS NOT NULL THEN 1.0 / ($4 + d.d_rank) ELSE 0 END
            + CASE WHEN l.l_rank IS NOT NULL THEN 1.0 / ($4 + l.l_rank) ELSE 0 END
            ${useIdent ? `+ CASE WHEN i.i_rank IS NOT NULL THEN 1.0 / ($4 + i.i_rank) ELSE 0 END` : ''}
          ) * (CASE WHEN e.source_type = 'runbook' THEN $${boostParam}::double precision ELSE 1 END)
        ) AS rrf,
        d.d_rank AS d_rank,
        l.l_rank AS l_rank,
        ${useIdent ? 'i.i_rank' : 'NULL::bigint'} AS i_rank
      FROM cand c
      JOIN ${RAG_TABLE} e ON e.id = c.id
      LEFT JOIN dense d ON d.id = c.id
      LEFT JOIN lex l ON l.id = c.id
      ${useIdent ? 'LEFT JOIN ident i ON i.id = c.id' : ''}
      WHERE COALESCE(d.dense_sim, 1 - (e.vector <=> (SELECT qv FROM q)))
              >= (CASE WHEN e.source_type = 'code' THEN $9::double precision
                       ELSE $5::double precision END)
         OR COALESCE(l.ts, 0) > 0
         ${useIdent ? 'OR i.i_rank IS NOT NULL' : ''}
      ORDER BY rrf DESC, e.id
      LIMIT $8
      `;
    const params = [
      qv,
      queryText,
      cfg.candidatePool,
      cfg.rrfK,
      cfg.denseFloor,
      cfg.denseWeight,
      cfg.lexWeight,
      cfg.topK,
      cfg.codeDenseFloor,
      ...(fc?.params ?? []),
      cfg.runbookBoost,
      ...(repositoryId ? [repositoryId] : []),
      ...(filter ? [filter.embedModel] : []),
      ...(useIdent
        ? [pgTextArrayLiteral(ident.terms), pgFloatArrayLiteral(ident.idfs), ident.query as string]
        : []),
    ];
    rows = await denseRead(conn, filter, sqlText, params, Boolean(repositoryId));
  } else {
    // No usable dense half — either a jsonb-fallback store with no vector column,
    // or `lexicalOnly` for a repo whose vectors cannot be trusted. Lexical ranking.
    // Base params are $1..$3; facet params (if any) start at $4; the run-book
    // boost follows the facets; the optional repository_id filter is last.
    const fc = filter ? buildFacetClause(filter, 4) : null;
    const boostParamJ = 3 + (fc?.params.length ?? 0) + 1;
    const repoParamJ = repositoryId ? boostParamJ + 1 : 0;
    const conds = [
      fc?.core,
      repositoryId ? `repository_id = $${repoParamJ}` : null,
      EXCLUDE_TASK_ROWS,
    ].filter(Boolean) as string[];
    const lexExtra = conds.map((c) => ` AND ${c}`).join('');
    const baseParams = [
      queryText,
      cfg.rrfK,
      cfg.topK,
      ...(fc?.params ?? []),
      cfg.runbookBoost,
      ...(repositoryId ? [repositoryId] : []),
    ];
    // A query with no identifier the store knows keeps the single-statement search below
    // unchanged; only one that has gets the fused statement.
    const ident = await planIdentifierRanker(conn, queryText, cfg, filter, repositoryId);
    if (ident.use) {
      const identTermsParam = baseParams.length + 1;
      const identIdfsParam = identTermsParam + 1;
      const identQueryParam = identIdfsParam + 1;
      const poolParam = identQueryParam + 1;
      rows = (await conn.pg.unsafe(
        `
      WITH q AS (SELECT plainto_tsquery(${RAG_TEXT_CONFIG_SQL}, $1) AS qq),
      lex AS (
        SELECT id,
               row_number() OVER (
                 ORDER BY ts_rank_cd(content_tsv, (SELECT qq FROM q)) DESC, id
               ) AS l_rank,
               ts_rank_cd(content_tsv, (SELECT qq FROM q)) AS ts
        FROM ${RAG_TABLE}
        WHERE content_tsv @@ (SELECT qq FROM q)${lexExtra}
        ORDER BY ts DESC, id
        LIMIT $${poolParam}
      ),
      ${identifierCteSql(cfg, lexExtra, identTermsParam, identIdfsParam, identQueryParam)}
      cand AS (
        SELECT id FROM lex
        UNION
        SELECT id FROM ident
      )
      SELECT
        e.source_path, e.section_id, e.chunk_index, e.source_type, e.content, e.id,
        0 AS dense_sim,
        (COALESCE(l.ts, 0) / (COALESCE(l.ts, 0) + 1)) AS ts_norm,
        (COALESCE(l.ts, 0) / (COALESCE(l.ts, 0) + 1)) AS hybrid,
        (
          (
            CASE WHEN l.l_rank IS NOT NULL THEN 1.0 / ($2 + l.l_rank) ELSE 0 END
            + CASE WHEN i.i_rank IS NOT NULL THEN 1.0 / ($2 + i.i_rank) ELSE 0 END
          ) * (CASE WHEN e.source_type = 'runbook' THEN $${boostParamJ}::double precision ELSE 1 END)
        ) AS rrf,
        NULL::bigint AS d_rank,
        l.l_rank AS l_rank,
        i.i_rank AS i_rank
      FROM cand c
      JOIN ${RAG_TABLE} e ON e.id = c.id
      LEFT JOIN lex l ON l.id = c.id
      LEFT JOIN ident i ON i.id = c.id
      ORDER BY rrf DESC, e.id
      LIMIT $3
      `,
        [
          ...baseParams,
          pgTextArrayLiteral(ident.terms),
          pgFloatArrayLiteral(ident.idfs),
          ident.query as string,
          cfg.candidatePool,
        ],
      )) as unknown as RawRow[];
    } else {
      rows = (await conn.pg.unsafe(
        `
      WITH q AS (SELECT plainto_tsquery(${RAG_TEXT_CONFIG_SQL}, $1) AS qq)
      SELECT
        source_path, section_id, chunk_index, source_type, content, id,
        0 AS dense_sim,
        (ts_rank_cd(content_tsv, (SELECT qq FROM q))
          / (ts_rank_cd(content_tsv, (SELECT qq FROM q)) + 1)) AS ts_norm,
        (ts_rank_cd(content_tsv, (SELECT qq FROM q))
          / (ts_rank_cd(content_tsv, (SELECT qq FROM q)) + 1)) AS hybrid,
        (1.0 / ($2 + row_number() OVER (
          ORDER BY ts_rank_cd(content_tsv, (SELECT qq FROM q)) DESC, id
        ))) * (CASE WHEN source_type = 'runbook' THEN $${boostParamJ}::double precision ELSE 1 END) AS rrf,
        NULL::bigint AS d_rank,
        row_number() OVER (
          ORDER BY ts_rank_cd(content_tsv, (SELECT qq FROM q)) DESC, id
        ) AS l_rank,
        NULL::bigint AS i_rank
      FROM ${RAG_TABLE}
      WHERE content_tsv @@ (SELECT qq FROM q)${lexExtra}
      ORDER BY rrf DESC, id
      LIMIT $3
      `,
        baseParams,
      )) as unknown as RawRow[];
    }
  }

  const hits = rows.map(toHit);

  // The reserve needs a dense similarity to rank and gate on, and every row on the
  // lexical-only branch reports 0 — a jsonb store with no vector column, a repo whose
  // owner accepted `rag_embed_lexical_only` after embeddings failed, or a single query
  // that could not be embedded. Nothing to reserve from, so leave the page alone.
  if (!usePgvector || cfg.knowledgeReserve <= 0) return hits;
  // Skipped outright when the page holds no code, which is the global KB store (every
  // row there is `kb`): no crowding to correct, and no second query to pay for.
  if (!hits.some((h) => !isKnowledgeHit(h))) return hits;

  const candidates = await fetchKnowledgeCandidates(conn, {
    qv: vectorLiteral(queryVec),
    dims,
    limit: cfg.knowledgeReserve,
    denseFloor: cfg.denseFloor,
    filter,
    repositoryId,
  });
  const ranked = new Set(rows.map((r) => String(r.id)));
  const extra = candidates.filter((r) => !ranked.has(String(r.id)));
  return applyKnowledgeReserve([...hits, ...extra.map(toHit)], cfg);
}

function toHit(r: RawRow): RagSearchHit {
  return {
    sourcePath: r.source_path,
    sectionId: r.section_id,
    chunkIndex: typeof r.chunk_index === 'number' ? r.chunk_index : Number(r.chunk_index),
    sourceType: r.source_type,
    content: r.content,
    denseSim: num(r.dense_sim),
    tsNorm: num(r.ts_norm),
    hybrid: num(r.hybrid),
    rrf: num(r.rrf),
    ranks: { dense: rank(r.d_rank), fts: rank(r.l_rank), ident: rank(r.i_rank) },
  };
}

/** The best knowledge chunks for a query, ranked by dense similarity alone —
 *  candidates for `applyKnowledgeReserve`, not results.
 *
 *  A SECOND query rather than another CTE unioned into the main one, because a row
 *  reached only through such a union carries no `d_rank` and no `l_rank`, so it scores
 *  `rrf = 0` and the main statement's own `ORDER BY rrf DESC LIMIT` discards it before
 *  any caller sees it — the reserve would have had nothing to draw on. Keeping it
 *  separate also leaves the ranking SQL byte-for-byte unchanged.
 *
 *  `source_type = ANY(...)` on the knowledge types is served by `idx_rag_source_type`:
 *  MEASURED on a 9197-row index, 1.6 ms against 8.6 ms for a `<> 'code'` sequential
 *  scan. `denseFloor` (never `codeDenseFloor`) applies, so a promoted row has still
 *  cleared the same relevance gate the main query would have held it to. */
async function fetchKnowledgeCandidates(
  conn: RagConnection,
  opts: {
    qv: string;
    dims: number;
    limit: number;
    denseFloor: number;
    filter?: RagFacetFilter;
    repositoryId?: string;
  },
): Promise<RawRow[]> {
  const { qv, dims, limit, denseFloor, filter, repositoryId } = opts;
  // Base params are $1..$4; facet params (if any) start at $5; repository_id last.
  const fc = filter ? buildFacetClause(filter, 5) : null;
  const repoParam = 5 + (fc?.params.length ?? 0);
  const modelParam = repoParam + (repositoryId ? 1 : 0);
  const conds = [
    `source_type = ANY($2::text[])`,
    ...(fc ? [fc.core, `embed_kind = 'model'`, `embed_model = $${modelParam}`] : []),
    ...(repositoryId ? [`repository_id = $${repoParam}`] : []),
  ];
  const params: (string | number)[] = [
    qv,
    pgTextArrayLiteral([...KNOWLEDGE_SOURCE_TYPES]),
    limit,
    denseFloor,
    ...(fc?.params ?? []),
    ...(repositoryId ? [repositoryId] : []),
    ...(filter ? [filter.embedModel] : []),
  ];

  return denseRead(
    conn,
    filter,
    `
      WITH q AS (SELECT $1::vector AS qv, ($1::vector)::halfvec(${dims}) AS qvh)
      SELECT source_path, section_id, chunk_index, source_type, content, id,
             1 - (vector <=> (SELECT qv FROM q)) AS dense_sim,
             0 AS ts_norm, 0 AS hybrid, 0 AS rrf,
             NULL::bigint AS d_rank, NULL::bigint AS l_rank, NULL::bigint AS i_rank
      FROM ${RAG_TABLE}
      WHERE ${conds.join('\n        AND ')}
        AND (1 - (vector <=> (SELECT qv FROM q))) >= $4::double precision
      ORDER BY (vector::halfvec(${dims})) <=> (SELECT qvh FROM q)
      LIMIT $3
      `,
    params,
  );
}
