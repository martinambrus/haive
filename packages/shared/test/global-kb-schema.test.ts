import { beforeEach, describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../src/logger/index.js', () => {
  const noop = () => {};
  const child = { warn: logged.warn, info: logged.info, debug: noop, error: noop, trace: noop };
  return { logger: { child: () => child } };
});

import { ensureGlobalKbSchema } from '../src/global-kb/ensure-schema.js';
import {
  IDENTIFIER_TSV_SENTINEL,
  identifierTsvSentinelQuery,
  identifierTsvSql,
} from '../src/rag/identifiers.js';
import { orphanFacetMajorSql, trimFacetValueSql } from '../src/global-kb/schema.js';
import { RAG_TEXT_CONFIG_SQL } from '../src/rag/lexical-config.js';

type EnsureConn = Parameters<typeof ensureGlobalKbSchema>[0];

// Mirrors the repo's RAG tests (e.g. worker insertChunk upsert SQL): no live
// Postgres — a fake connection captures the generated SQL and we assert on it.
// The full insert/select round-trip is exercised against the running stack by
// Slice 2/3.
/** A failure carrying its SQLSTATE, as postgres.js reports one. */
const pgError = (code: string) => Object.assign(new Error(`SQLSTATE ${code}`), { code });

function fakeConn(
  opts: {
    vectorThrows?: string;
    unaccentThrows?: string;
    lexicalFailure?: { match: string; code: string };
    lockThrowsOnce?: string;
    hnswThrows?: boolean;
    columnType?: string;
    triggersExist?: 'current' | 'stale';
    unstampedRows?: number;
    stamping?: boolean;
    backfillThrows?: boolean;
  } = {},
): {
  conn: EnsureConn;
  queries: () => string;
  transactions: () => string[][];
  backfillParams: () => unknown[][];
} {
  let unstamped = opts.unstampedRows ?? 0;
  const backfillParams: unknown[][] = [];
  const captured: string[] = [];
  const configs = new Set<string>();
  let lockFailure = opts.lockThrowsOnce;
  let lexicalFailure = opts.lexicalFailure;
  const tag = (strings: TemplateStringsArray) => {
    const q = strings.join('');
    captured.push(q);
    if (lockFailure && q.includes('pg_advisory_xact_lock')) {
      const code = lockFailure;
      lockFailure = undefined;
      return Promise.reject(pgError(code));
    }
    if (opts.vectorThrows && q.includes('CREATE EXTENSION')) {
      return Promise.reject(pgError(opts.vectorThrows));
    }
    return Promise.resolve([]);
  };
  const tx = Object.assign(tag, {
    unsafe: (q: string, params?: unknown[]) => {
      captured.push(q);
      if (lexicalFailure && q.includes(lexicalFailure.match)) {
        const { code } = lexicalFailure;
        lexicalFailure = undefined;
        return Promise.reject(pgError(code));
      }
      if (q.includes('CREATE EXTENSION IF NOT EXISTS unaccent') && opts.unaccentThrows) {
        return Promise.reject(pgError(opts.unaccentThrows));
      }
      if (q.startsWith('SELECT c.oid AS config')) {
        const name = /cfgname = '([^']+)'/.exec(q)![1]!;
        return Promise.resolve([{ config: configs.has(name) ? name : null }]);
      }
      if (q.includes('CREATE TEXT SEARCH CONFIGURATION')) {
        configs.add(/CONFIGURATION ([^\s]+)/.exec(q)![1]!);
      }
      if (q.includes('AS dictionary')) return Promise.resolve([{ dictionary: 'public.unaccent' }]);
      if (q.includes('SET content = content')) {
        backfillParams.push(params ?? []);
        if (opts.backfillThrows) return Promise.reject(new Error('statement timeout'));
        const done = Math.min(unstamped, Number(params?.[1]));
        if (opts.stamping !== false) unstamped -= done;
        return Promise.resolve(Object.assign([], { count: done }));
      }
      if (q.includes('count(*)') && q.includes('content_tsv')) {
        return Promise.resolve([{ n: unstamped }]);
      }
      if (opts.columnType && q.includes('format_type')) {
        return Promise.resolve([{ type: opts.columnType }]);
      }
      if (opts.hnswThrows && q.includes('USING hnsw')) {
        return Promise.reject(new Error('hnsw unavailable'));
      }
      if (q.includes('FROM pg_trigger') && opts.triggersExist) {
        return Promise.resolve([{ stale: opts.triggersExist === 'stale' }]);
      }
      return Promise.resolve([]);
    },
  });
  // A stand-in for the postgres.js pool: complete before the cast, so the cast is the only place
  // the fake is told it is the real thing.
  const pg = {
    begin: async (run: (sql: typeof tx) => Promise<unknown>) => {
      captured.push('BEGIN');
      try {
        const result = await run(tx);
        captured.push('COMMIT');
        return result;
      } catch (err) {
        captured.push('ROLLBACK');
        throw err;
      }
    },
  } as unknown as EnsureConn['pg'];
  const transactions = () => {
    const txs: string[][] = [];
    let open: string[] | null = null;
    for (const q of captured) {
      if (q === 'BEGIN') open = [];
      else if (q === 'COMMIT' || q === 'ROLLBACK') {
        txs.push(open ?? []);
        open = null;
      } else if (open) open.push(q);
      else txs.push(['outside a transaction', q]);
    }
    return txs;
  };
  return {
    conn: { pg, embeddingDimensions: 2560 },
    queries: () => captured.join('\n'),
    transactions,
    backfillParams: () => backfillParams,
  };
}

describe('ensureGlobalKbSchema', () => {
  it.each(['42501', '58P01', '0A000'])(
    'records a verbatim fallback and warns once if unaccent is unavailable (%s)',
    async (code) => {
      logged.warn.mockClear();
      const { conn, queries } = fakeConn({ unaccentThrows: code });
      await ensureGlobalKbSchema(conn);
      await ensureGlobalKbSchema(conn);
      expect(queries()).toContain('CREATE TEXT SEARCH CONFIGURATION haive_english_verbatim_v1');
      expect(queries()).not.toContain('CREATE TEXT SEARCH CONFIGURATION haive_english_unaccent_v1');
      expect(logged.warn).toHaveBeenCalledTimes(1);
      expect(logged.warn.mock.calls[0]![0]).toMatchObject({ err: { code } });
    },
  );

  it.each(
    ['55P03', '57014', '42710', 'XX000'].flatMap((code) =>
      ['SELECT c.oid AS config', 'CREATE TEXT SEARCH CONFIGURATION'].map((match) => ({
        code,
        match,
      })),
    ),
  )(
    'does not record unavailability for a transient lexical failure ($code, $match)',
    async ({ code, match }) => {
      logged.warn.mockClear();
      const { conn, queries } = fakeConn({ lexicalFailure: { code, match } });
      await expect(ensureGlobalKbSchema(conn)).resolves.toMatchObject({ usedPgvector: true });
      expect(queries()).not.toContain('CREATE TEXT SEARCH CONFIGURATION haive_english_verbatim_v1');
      expect(logged.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.objectContaining({ code }) }),
        expect.stringContaining('configuration setup failed'),
      );
      expect(logged.warn.mock.calls.every(([, message]) => !message.includes('unavailable'))).toBe(
        true,
      );
      await ensureGlobalKbSchema(conn);
      expect(queries()).toContain('CREATE TEXT SEARCH CONFIGURATION haive_english_unaccent_v1');
    },
  );

  it('creates both tables, the upsert key, facet indexes, checks, and trigger (pgvector path)', async () => {
    const { conn, queries } = fakeConn();
    const res = await ensureGlobalKbSchema(conn);
    const sql = queries();

    expect(res.usedPgvector).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS global_kb_entries');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ai_rag_embeddings');
    expect(sql).toContain('vector(2560)');
    // Upsert key the sync job's ON CONFLICT targets.
    expect(sql).toContain('uq_global_rag_ns_entry_section_chunk');
    expect(sql).toContain('(namespace, entry_id, section_id, chunk_index)');
    // Enum-like guards.
    expect(sql).toContain(
      "category IN ('general','tech_pattern','anti_pattern','best_practice','quick_reference')",
    );
    expect(sql).toContain(
      "status IN ('skeleton','enriching','draft','active','archived','failed')",
    );
    // Facet filter support: the broad default-jsonb_ops GIN, and NO per-dimension
    // expression GIN — `buildFacetClause`'s leading `NOT (facets ? dim)` makes the
    // whole OR unindexable, so those six only ever cost writes (measured: with
    // enable_seqscan off, Postgres still refused an index path for an INDEXED
    // dimension). They are dropped on every ensure so an old install converges.
    expect(sql).toContain('USING GIN (facets)');
    expect(sql).not.toContain("USING GIN ((facets->'framework'))");
    expect(sql).toContain('DROP INDEX IF EXISTS idx_global_rag_facets_framework');
    // Only the index NAME was ever lowercased; the JSONB key is camelCase, which is
    // exactly what a hand-written DROP list gets wrong.
    expect(sql).toContain('DROP INDEX IF EXISTS idx_global_rag_facets_phpmajor');
    expect(sql).not.toContain('idx_global_rag_facets_phpMajor');
    // tsvector trigger.
    expect(sql).toContain('trg_global_content_tsv');
  });

  // An older install gets the column on its next ensure. No CHECK: Postgres counts code points
  // where the api and the render count UTF-16 units, so a constraint would refuse what they accept.
  it('adds the description column in a statement of its own, and constrains nothing', async () => {
    const { conn, queries, transactions } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const statement = 'ALTER TABLE global_kb_entries ADD COLUMN IF NOT EXISTS description TEXT';

    expect(queries()).toContain(statement);
    expect(
      transactions()
        .filter((tx) => tx.includes(statement))
        .map((tx) => tx.length),
    ).toEqual([2]);
    const mentioning = transactions()
      .flat()
      .filter((q) => /\bdescription\b/.test(q));
    expect(mentioning).toEqual([statement]);
  });

  // NULL means unknown (a row written before provenance existed), so neither column has a default.
  it.each([
    ['pgvector', {}],
    ['jsonb', { vectorThrows: '0A000' }],
  ])(
    'adds the provenance columns in a locked step each, on the %s variant',
    async (_label, opts) => {
      const { conn, transactions } = fakeConn(opts);
      await ensureGlobalKbSchema(conn);
      const kind =
        "ALTER TABLE ai_rag_embeddings ADD COLUMN IF NOT EXISTS embed_kind TEXT CHECK (embed_kind IN ('model','hashed'))";
      const model = 'ALTER TABLE ai_rag_embeddings ADD COLUMN IF NOT EXISTS embed_model TEXT';

      for (const statement of [kind, model]) {
        const steps = transactions().filter((tx) => tx.includes(statement));
        expect(steps).toHaveLength(1);
        expect(steps[0]).toHaveLength(2);
        expect(steps[0]![0]).toContain('pg_advisory_xact_lock');
      }
    },
  );

  it('emits the same guarded statements on a second run', async () => {
    const first = fakeConn();
    await ensureGlobalKbSchema(first.conn);
    const second = fakeConn();
    await ensureGlobalKbSchema(second.conn);

    expect(second.queries()).toBe(first.queries());
  });

  it('never lets the facet backfill store a JSON null', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const sql = queries();

    // `jsonb_agg` over zero rows is SQL NULL, so aggregating an EMPTY dimension straight into
    // `jsonb_object_agg` rewrites it as JSON `null`. Retrieval then calls
    // `jsonb_array_length(facets->'<dim>')` on it and raises `cannot get array length of a
    // scalar`, which fails the WHOLE query — MEASURED, a two-row set with one corrupt row
    // returned neither row. Empty dimensions are dropped instead, which costs no meaning
    // because absent and empty are the same claim to both filters.
    expect(sql).toContain('WHERE a.arr IS NOT NULL');
    expect(sql).toContain("CASE WHEN jsonb_typeof(kv.value) = 'array'");
    // The predicate admits a non-array value, so the pass REPAIRS a row an earlier version of
    // this migration wrote rather than needing a migration of its own.
    expect(sql).toContain("WHERE jsonb_typeof(kv.value) <> 'array'");
  });

  it("backfills through the write path's rule, not an approximation of it", async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const sql = queries();

    // `lower(v)` alone left three classes of legacy row permanently unreachable: `PostgreSQL`
    // was rewritten to `postgresql`, which no project reports; an already-lowercase
    // `postgresql` was never selected; and a padded ` drupal ` matched neither the predicate
    // (`lower(v)` equals it) nor `?|` (which does not trim). The rule is generated from the same
    // alias table `normalizeFacets` reads, so the two engines cannot drift.
    expect(sql).toContain(`lower(${trimFacetValueSql('v')})`);
    expect(sql).toContain(
      `WHEN kv.key = 'database' AND lower(${trimFacetValueSql('v')}) = 'postgresql'`,
    );
    expect(sql).toContain(`WHERE ${trimFacetValueSql('v')} <> ''`);
    // The predicate is "differs from its canonical form", which subsumes case, padding and
    // aliases — the case-only test must NOT come back.
    expect(sql).not.toContain('v <> lower(v)');
  });

  // The cleaning drops a blank parent, so without the relational rule it MANUFACTURED an orphan
  // major: a legacy `{"framework":[""],"frameworkMajor":["11"]}` came out as a rule matching every
  // framework's v11. It has to sit in BOTH places — the aggregation, so a selected row drops the
  // major, and the predicate, so an already-clean `{"frameworkMajor":["11"]}` is selected at all —
  // and on BOTH tables, since retrieval reads the chunk's own copy of the facets.
  it("applies the write path's parent/major rule in the facet backfill", async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const sql = queries();
    const orphan = orphanFacetMajorSql('kv.key', 't.facets');
    const count = (needle: string): number => sql.split(needle).length - 1;
    expect(count(`WHERE a.arr IS NOT NULL AND NOT ${orphan}`)).toBe(2);
    expect(count(`OR ${orphan}`)).toBe(2);
  });

  // `jsonb_typeof(x) <> 'array' OR EXISTS (... jsonb_array_elements_text(x) ...)` reads like a guard
  // and is not one: Postgres does not promise OR evaluation order, and the expansion raises on a
  // scalar. Pinned as an invariant over ALL emitted SQL rather than one site, so a new unguarded
  // expansion anywhere in the ensure fails here.
  it('guards every jsonb_array_elements_text with a CASE', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const firstTokens = [...queries().matchAll(/jsonb_array_elements_text\(\s*(\S+)/g)].map(
      (m) => m[1],
    );
    expect(firstTokens.length).toBeGreaterThan(0);
    expect(firstTokens.filter((t) => t !== 'CASE')).toEqual([]);
  });

  it.each([
    ['0A000', 'not installed'],
    ['58P01', 'missing its files'],
    ['42501', 'not permitted'],
  ])('falls back to jsonb embeddings when pgvector is %s (%s)', async (code) => {
    const { conn, queries } = fakeConn({ vectorThrows: code });
    const res = await ensureGlobalKbSchema(conn);
    const sql = queries();

    expect(res.usedPgvector).toBe(false);
    expect(sql).toContain('embedding_json jsonb NOT NULL');
    expect(sql).not.toContain('vector(2560)');
    // Upsert key + facet indexes still created on the fallback table.
    expect(sql).toContain('uq_global_rag_ns_entry_section_chunk');
    expect(sql).toContain('USING GIN (facets)');
  });

  it('rethrows a failure to take the schema lock, and creates nothing', async () => {
    const { conn, queries } = fakeConn({ lockThrowsOnce: '57014' });

    await expect(ensureGlobalKbSchema(conn)).rejects.toMatchObject({ code: '57014' });
    expect(queries()).not.toContain('CREATE TABLE');
  });

  it('rethrows an extension failure that says nothing about pgvector, and creates nothing', async () => {
    const { conn, queries } = fakeConn({ vectorThrows: 'XX000' });

    await expect(ensureGlobalKbSchema(conn)).rejects.toMatchObject({ code: 'XX000' });
    expect(queries()).not.toContain('CREATE TABLE');
  });

  // Every process and install sharing the store runs this ensure, so each statement takes the
  // schema lock in a transaction of its own: a table lock ends with its step, not the ensure.
  it('runs each statement in a transaction of its own, under the schema lock', async () => {
    const { conn, transactions } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const txs = transactions();
    const head = (q: string) => q.trim().split(/\s+/).slice(0, 4).join(' ');

    expect(txs.length).toBeGreaterThan(20);
    for (const tx of txs) expect(tx[0]).toBe('SELECT pg_advisory_xact_lock(hashtext())');
    expect(txs.filter((tx) => tx.length > 2).map((tx) => tx.slice(1).map(head))).toEqual([
      ['ALTER TABLE global_kb_entries DROP', 'ALTER TABLE global_kb_entries ADD'],
      ['SELECT 1 FROM pg_trigger', 'CREATE TRIGGER trg_global_kb_clear_enforced_hash BEFORE'],
      [
        'SELECT c.oid AS config',
        "SELECT format('%I.unaccent', n.nspname) AS",
        'CREATE TEXT SEARCH CONFIGURATION',
        'ALTER TEXT SEARCH CONFIGURATION',
        'ALTER TEXT SEARCH CONFIGURATION',
      ],
      [
        "SELECT tgattr::text = ''",
        'DROP TRIGGER IF EXISTS',
        'CREATE TRIGGER trg_global_content_tsv BEFORE',
      ],
    ]);
  });

  it('bounds every step with a lock and a statement timeout, ahead of the schema lock, when given one', async () => {
    const { conn, transactions } = fakeConn();
    await ensureGlobalKbSchema(conn, { timeoutMs: 1500.9 });
    const txs = transactions();

    expect(txs.length).toBeGreaterThan(20);
    for (const tx of txs) {
      expect(tx.slice(0, 3)).toEqual([
        'SET LOCAL lock_timeout = 1500',
        'SET LOCAL statement_timeout = 1500',
        'SELECT pg_advisory_xact_lock(hashtext())',
      ]);
    }
  });

  // Four columns or none, and no NOT NULL, DEFAULT or CHECK: an older build inserts rows without them.
  it('adds the four house-rules columns in one statement of their own, and constrains nothing', async () => {
    const { conn, transactions } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const adding = transactions().filter((tx) =>
      tx.some((q) => q.includes('ADD COLUMN IF NOT EXISTS enforce ')),
    );

    expect(adding.map((tx) => tx.length)).toEqual([2]);
    const statement = adding[0]![1]!;
    for (const column of [
      'enforce jsonb',
      'enforced_hash TEXT',
      'enforced_at TIMESTAMP',
      'enforced_by uuid',
    ]) {
      expect(statement).toContain(`ADD COLUMN IF NOT EXISTS ${column}`);
    }
    expect(statement).not.toMatch(/NOT NULL|DEFAULT|CHECK|REFERENCES/);
  });

  it('indexes the approved entries of a namespace, keyed on the hash', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);

    expect(queries()).toContain(
      'CREATE INDEX IF NOT EXISTS idx_global_kb_entries_ns_enforced ON global_kb_entries (namespace) WHERE enforced_hash IS NOT NULL',
    );
  });

  it('clears the hash when an active entry leaves active, through a function and a trigger', async () => {
    const { conn, queries, transactions } = fakeConn();
    await ensureGlobalKbSchema(conn);

    expect(queries()).toContain('CREATE OR REPLACE FUNCTION global_kb_clear_enforced_hash()');
    expect(queries()).toContain('NEW.enforced_hash := NULL');
    const creating = transactions().filter((tx) =>
      tx.some((q) => q.includes('CREATE TRIGGER trg_global_kb_clear_enforced_hash')),
    );
    expect(creating).toHaveLength(1);
    const [lock, check, create] = creating[0]!;
    expect(lock).toContain('pg_advisory_xact_lock');
    expect(check).toContain("tgname = 'trg_global_kb_clear_enforced_hash'");
    expect(check).toContain("tgrelid = 'global_kb_entries'::regclass");
    expect(create).toContain('BEFORE UPDATE OF status ON global_kb_entries');
    expect(create).toContain('FOR EACH ROW');
    expect(create).toContain(
      "WHEN (OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active')",
    );
    expect(create).toContain('EXECUTE FUNCTION global_kb_clear_enforced_hash()');
  });

  it('creates neither trigger again when both exist, and still converges the functions', async () => {
    const { conn, queries } = fakeConn({ triggersExist: 'current' });
    await ensureGlobalKbSchema(conn);

    expect(queries()).not.toContain('CREATE TRIGGER');
    expect(queries()).not.toContain('DROP TRIGGER');
    expect(queries()).toContain('CREATE OR REPLACE FUNCTION global_kb_clear_enforced_hash()');
  });

  // A hash-only UPDATE must not recompute every row's tsvector: the trigger fires on content writes.
  it('creates the tsvector trigger for content writes only', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);

    expect(queries()).toContain('BEFORE INSERT OR UPDATE OF content ON ai_rag_embeddings');
    expect(queries()).not.toMatch(/BEFORE INSERT OR UPDATE ON/);
  });

  it('replaces a tsvector trigger that fires on every update, in the one transaction', async () => {
    const { conn, transactions } = fakeConn({ triggersExist: 'stale' });
    await ensureGlobalKbSchema(conn);
    const replacing = transactions().find((tx) => tx.some((q) => q.includes('DROP TRIGGER')))!;

    expect(replacing.map((q) => q.trim().split(/\s+/).slice(0, 3).join(' '))).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext())',
      'SELECT tgattr::text =',
      'DROP TRIGGER IF',
      'CREATE TRIGGER trg_global_content_tsv',
    ]);
  });

  it('rolls back only its own step when the HNSW index is refused, and carries on', async () => {
    const { conn, queries } = fakeConn({ hnswThrows: true });
    const res = await ensureGlobalKbSchema(conn);
    const sql = queries();

    expect(res.usedPgvector).toBe(true);
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_global_rag_vector_hnsw_model [^\n]*\nROLLBACK/,
    );
    expect(sql.split('ROLLBACK')[1]).toContain('uq_global_rag_ns_entry_section_chunk');
    // A refused model index keeps the old full one rather than leaving no index at all.
    expect(sql).not.toContain('DROP INDEX IF EXISTS idx_global_rag_vector_hnsw\n');
  });

  it('indexes model vectors only, replacing the full HNSW index, so hash rows cannot crowd the scan', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const sql = queries();
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_global_rag_vector_hnsw_model ON [^\n]* USING hnsw [^\n]*WHERE embed_kind = 'model'/,
    );
    expect(sql).not.toMatch(/CREATE INDEX IF NOT EXISTS idx_global_rag_vector_hnsw ON/);
    expect(sql).toContain('DROP INDEX IF EXISTS idx_global_rag_vector_hnsw');
    expect(sql.indexOf('ADD COLUMN IF NOT EXISTS embed_kind')).toBeLessThan(
      sql.indexOf('idx_global_rag_vector_hnsw_model'),
    );
  });

  describe('with a width resolved under the lock', () => {
    const hnsw = (sql: string) => /halfvec\((\d+)\)/.exec(sql)?.[1];

    it('creates the vector column at the resolved width, read inside the transaction that creates it', async () => {
      const { conn, queries, transactions } = fakeConn();
      const resolveDims = vi.fn(async () => 16);
      await ensureGlobalKbSchema(conn, { resolveDims });
      const create = transactions().find((tx) => tx.some((q) => q.includes('vector(')));

      expect(resolveDims).toHaveBeenCalledTimes(1);
      expect(create?.[0]).toBe('SELECT pg_advisory_xact_lock(hashtext())');
      expect(create?.join('\n')).toContain('vector(16) NOT NULL');
      expect(queries()).not.toContain('vector(2560)');
      expect(hnsw(queries())).toBe('16');
    });

    it('indexes at the width of a table that already exists, not the resolved one', async () => {
      const { conn, queries } = fakeConn({ columnType: 'vector(768)' });
      await ensureGlobalKbSchema(conn, { resolveDims: async () => 16 });

      expect(hnsw(queries())).toBe('768');
    });

    it('indexes at the resolved width when the column has no fixed width', async () => {
      const { conn, queries } = fakeConn({ columnType: 'vector' });
      await ensureGlobalKbSchema(conn, { resolveDims: async () => 16 });

      expect(hnsw(queries())).toBe('16');
    });

    it('creates nothing when the width cannot be resolved', async () => {
      const { conn, queries } = fakeConn();

      await expect(
        ensureGlobalKbSchema(conn, {
          resolveDims: async () => {
            throw new Error('settings unavailable');
          },
        }),
      ).rejects.toThrow('settings unavailable');
      expect(queries()).not.toContain('CREATE TABLE IF NOT EXISTS ai_rag_embeddings');
    });

    it('leaves the DDL as it was without one: the connection width, and no width read', async () => {
      const { conn, queries } = fakeConn({ columnType: 'vector(768)' });
      await ensureGlobalKbSchema(conn);

      expect(queries()).toContain('vector(2560) NOT NULL');
      expect(queries()).not.toContain('format_type');
      expect(hnsw(queries())).toBe('2560');
    });
  });

  it('stores identifiers whole: the trigger function adds the identifier lexemes and the sentinel', async () => {
    const { conn, queries } = fakeConn();
    await ensureGlobalKbSchema(conn);
    const fn = queries().match(
      /CREATE OR REPLACE FUNCTION update_content_tsv\(\)[\s\S]*?LANGUAGE plpgsql/,
    )![0];

    expect(fn).toContain(`to_tsvector(${RAG_TEXT_CONFIG_SQL}, COALESCE(NEW.content, ''))`);
    expect(fn).toContain(identifierTsvSql("COALESCE(NEW.content, '')"));
    expect(fn).toContain(`array_to_tsvector(ARRAY['${IDENTIFIER_TSV_SENTINEL}'])`);
  });

  describe('the identifier backfill', () => {
    const updateTxs = (txs: string[][]) => txs.filter((tx) => tx.some(isBackfill));
    const isBackfill = (q: string) => q.includes('SET content = content');

    beforeEach(() => {
      logged.warn.mockClear();
      logged.info.mockClear();
    });

    it('runs through the bounded step, after the trigger, selecting rows without the sentinel', async () => {
      const { conn, transactions, backfillParams } = fakeConn({ unstampedRows: 5 });
      await ensureGlobalKbSchema(conn, { timeoutMs: 1500 });
      const txs = transactions();
      const [update] = updateTxs(txs);

      expect(update!.slice(0, 3)).toEqual([
        'SET LOCAL lock_timeout = 1500',
        'SET LOCAL statement_timeout = 1500',
        'SELECT pg_advisory_xact_lock(hashtext())',
      ]);
      expect(update![3]).toContain('UPDATE ai_rag_embeddings SET content = content');
      expect(update![3]).toContain('NOT (content_tsv @@ $1::tsquery)');
      expect(backfillParams()).toEqual([[identifierTsvSentinelQuery(), 2_000]]);
      expect(txs.indexOf(update!)).toBeGreaterThan(
        txs.findIndex((tx) => tx.some((q) => q.includes('CREATE TRIGGER trg_global_content_tsv'))),
      );
    });

    it('counts the unstamped rows first, through the bounded step, and writes nothing when there are none', async () => {
      const none = fakeConn({ unstampedRows: 0 });
      await ensureGlobalKbSchema(none.conn, { timeoutMs: 1500 });
      const counts = none
        .transactions()
        .filter((tx) => tx.some((q) => q.includes('count(*)') && q.includes('content_tsv')));
      expect(counts).toHaveLength(1);
      expect(counts[0]!.slice(0, 2)).toEqual([
        'SET LOCAL lock_timeout = 1500',
        'SET LOCAL statement_timeout = 1500',
      ]);
      expect(updateTxs(none.transactions())).toHaveLength(0);
    });

    it('goes on while a batch comes back full and stops on a short one', async () => {
      const full = fakeConn({ unstampedRows: 4_007 });
      await ensureGlobalKbSchema(full.conn);
      expect(updateTxs(full.transactions())).toHaveLength(3);
      expect(logged.info).toHaveBeenCalledWith({ rows: 4_007 }, expect.any(String));

      const partial = fakeConn({ unstampedRows: 1_999 });
      await ensureGlobalKbSchema(partial.conn);
      expect(updateTxs(partial.transactions())).toHaveLength(1);
    });

    it('rewrites every unstamped row of a store larger than the per-repo cap in one ensure', async () => {
      const { conn, transactions } = fakeConn({ unstampedRows: 50_000 });
      await ensureGlobalKbSchema(conn);
      expect(updateTxs(transactions())).toHaveLength(26);
      expect(logged.info).toHaveBeenCalledWith({ rows: 50_000 }, expect.any(String));
    });

    it('stops a trigger that does not stamp after ceil(count / batch) + 1 passes', async () => {
      const endless = fakeConn({ unstampedRows: 5_000, stamping: false });
      await ensureGlobalKbSchema(endless.conn);
      expect(updateTxs(endless.transactions())).toHaveLength(4);
    });

    it('logs a failure and still resolves', async () => {
      const { conn } = fakeConn({ unstampedRows: 1, backfillThrows: true });

      await expect(ensureGlobalKbSchema(conn)).resolves.toEqual({
        usedPgvector: true,
        identifierBackfillDone: false,
      });
      expect(logged.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        expect.stringContaining('identifier'),
      );
    });

    it('reports a finished pass', async () => {
      await expect(ensureGlobalKbSchema(fakeConn({ unstampedRows: 1 }).conn)).resolves.toEqual({
        usedPgvector: true,
        identifierBackfillDone: true,
      });
    });
  });
});

it('appends nullable motivation on both initial and repeated ensures', async () => {
  const { conn, queries } = fakeConn();
  await ensureGlobalKbSchema(conn);
  await ensureGlobalKbSchema(conn);
  expect(
    queries().match(/ALTER TABLE global_kb_entries ADD COLUMN IF NOT EXISTS motivation jsonb$/gm),
  ).toHaveLength(2);
  expect(queries().indexOf('ADD COLUMN IF NOT EXISTS motivation')).toBeGreaterThan(
    queries().indexOf('ADD COLUMN IF NOT EXISTS enforced_by'),
  );
});
