import { randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { DEFAULT_RAG_SEARCH_CONFIG, ragHybridSearch, type RagConnection } from '@haive/shared/rag';
import { ensureRagSchema } from '../src/step-engine/steps/onboarding/_rag-connection.js';
import { recipeSourceHash } from '../src/benchmark/corpus-export.js';
import {
  decodeLexicalCorpus,
  decodeLexicalSnapshot,
  type LexicalCorpus,
} from '../src/benchmark/payloads.js';
import { resolveIdentity } from '../src/benchmark/resource-owner.js';
import { lexicalRepositoryId, restoreLexicalStore } from '../src/benchmark/retrieval-restore.js';
import {
  provisionRetrievalStore,
  ragConnectionOpener,
  verifyRetrievalStoreRole,
} from '../src/benchmark/retrieval-store.js';
import {
  mintRetrievalToken,
  startRetrievalServer,
  type RetrievalServiceConfig,
} from '../src/benchmark/retrieval-service.js';

const url = process.env.BENCHMARK_RETRIEVAL_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_retrieval_test')
  throw new Error('scratch database required: benchmark_retrieval_test');
if (url && ['', '5432', '6379'].includes(new URL(url).port))
  throw new Error('refusing the app ports: use a scratch server');

const first = (rows: postgres.RowList<postgres.Row[]>) => rows[0]!;
const settings = { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true } as const;
const hex = (n = 6) => randomBytes(n).toString('hex');
const DIMS = 8;
const MAIN = 'snap-main';
const CANARY = `canary${hex(5)}zz`;

/* ---------------------------- synthetic corpus ---------------------------- */

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const PLAIN = [
  'invoice',
  'render',
  'cache',
  'queue',
  'session',
  'payment',
  'refund',
  'ledger',
  'router',
  'handler',
  'schema',
  'migration',
  'tenant',
  'webhook',
  'retry',
];
const IDENTS = [
  'retry_backoff_ms',
  'cache_key_prefix',
  'PaymentGatewayClient',
  'TenantScopedRepository',
  'src.lib.util.helpers',
  'Config.Cache.driver',
  'webhook_signature_v2',
];
const LONG = Array.from({ length: 700 }, (_, i) => `filler${i % 23} workspace`).join(' ');

type Spec = { path: string; type: 'code' | 'kb'; content: string; index?: number };
const HAND: Spec[] = [
  {
    path: 'src/billing/invoice.ts',
    type: 'code',
    content:
      'export function render_invoice_pdf(order) { return pdf_generator.build(order.lines); } workspace',
  },
  {
    path: 'src/billing/renderer.ts',
    type: 'code',
    content:
      'class InvoiceRenderer extends BaseRenderer { renderInvoicePdf() { return this.pdf; } } workspace',
  },
  {
    path: 'src/config/pool.ts',
    type: 'code',
    content:
      "const pool = require('app.config.database.pool'); // dotted path app.config.database.pool workspace",
  },
  {
    path: 'src/users/profile.ts',
    type: 'code',
    content: 'function getUserProfileById(userId) { return fetchUserProfile(userId); } workspace',
  },
  {
    path: '.haive/kb/cafe-accented.md',
    type: 'kb',
    content:
      'The café menu lists crème brûlée and naïve résumé entries for the kotolňa team. workspace',
  },
  {
    path: '.haive/kb/cafe-plain.md',
    type: 'kb',
    content: 'Plain cafe notes mention creme brulee and naive resume lines for kotolna. workspace',
  },
  { path: '.haive/kb/stop.md', type: 'kb', content: 'the and of to a in is it' },
  { path: 'src/long/blob.ts', type: 'code', content: `${LONG} needle_unique_ident_zq` },
  {
    path: 'src/dup/one.ts',
    type: 'code',
    content: 'duplicate phrase alpha beta gamma delta workspace',
  },
  {
    path: 'src/dup/two.ts',
    type: 'code',
    content: 'duplicate phrase alpha beta gamma delta workspace',
  },
];
function specs(): Spec[] {
  const rnd = prng(20261218);
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
  const out = [...HAND];
  for (let i = 0; i < 52; i++) {
    const words = Array.from({ length: 12 }, () => (rnd() < 0.3 ? pick(IDENTS) : pick(PLAIN)));
    const kb = i % 5 === 0;
    out.push({
      path: kb ? `.haive/kb/gen${(i / 5) % 4}.md` : `src/gen/file${i % 20}.ts`,
      type: kb ? 'kb' : 'code',
      content: `${words.join(' ')} workspace`,
      index: Math.floor(i / 20),
    });
  }
  return out;
}
function snapshot(role: 'initial' | 'review', list: Spec[], tag: string) {
  const files = [...new Map(list.map((s) => [s.path, s])).values()].map((s) => ({
    path: s.path,
    sha256: sha256(`${tag}:${s.path}`),
    bytes: s.content.length,
    sourceType: s.type,
  }));
  return {
    role,
    commit: sha256(`commit:${tag}`).slice(0, 40),
    gitTree: sha256(`tree:${tag}`).slice(0, 40),
    sourceTreeHash: sha256(`source:${tag}`),
    files,
    chunks: list.map((s, i) => ({
      id: `${tag}-${i}`,
      sourcePath: s.path,
      sectionId: 'file',
      chunkIndex: s.index ?? 0,
      sourceType: s.type,
      content: s.content,
      chunkHash: sha256(s.content),
      metadata: {},
    })),
  };
}
const treeOf = (snap: ReturnType<typeof snapshot>) => ({
  hash: snap.sourceTreeHash,
  files: snap.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
});

async function buildCorpus(textConfig: LexicalCorpus['recipe']['textConfig']) {
  const main = snapshot('initial', specs(), 'main');
  const other = snapshot(
    'review',
    [{ path: 'src/other/secret.ts', type: 'code', content: `${CANARY} workspace` }],
    'other',
  );
  const corpus = decodeLexicalCorpus({
    version: 2,
    recipe: {
      version: 's4b-lexical-v1',
      collectorSourceHash: await recipeSourceHash('_rag-collect.ts'),
      chunkerSourceHash: await recipeSourceHash('_rag-chunkers.ts'),
      textConfig,
      postgresMajor: 18,
    },
    settings,
  });
  return {
    corpus,
    snapshot: decodeLexicalSnapshot(main),
    otherSnapshot: decodeLexicalSnapshot(other),
    tree: treeOf(main),
    chunks: main.chunks.length,
  };
}

/* ------------------------------- harness ---------------------------------- */

describe.skipIf(!url)('benchmark retrieval store and service', () => {
  const admin = postgres(url!, { max: 2, onnotice: () => {} });
  const databases: string[] = [];
  const roles: string[] = [];
  const pools: postgres.Sql[] = [];
  const closers: Array<() => Promise<void>> = [];
  const repositoryId = lexicalRepositoryId(MAIN);

  const urlFor = (db: string, user?: string, password?: string) => {
    const u = new URL(url!);
    u.pathname = `/${db}`;
    if (user) {
      u.username = user;
      u.password = password ?? '';
    }
    return u.toString();
  };
  async function scratch() {
    const name = `bench_rag_${hex()}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    databases.push(name);
    const pg = postgres(urlFor(name), { max: 2, onnotice: () => {} });
    pools.push(pg);
    const conn: RagConnection = {
      mode: 'internal',
      pg,
      embeddingDimensions: DIMS,
      close: () => pg.end(),
    };
    return { name, pg, conn };
  }
  async function readOnlyRole(db: string) {
    const role = `bench_rag_ro_${hex()}`;
    const password = hex(16);
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    roles.push(role);
    const owner = postgres(urlFor(db), { max: 1, onnotice: () => {} });
    try {
      await owner.unsafe(`GRANT CONNECT ON DATABASE ${db} TO ${role}`);
      await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await owner.unsafe(`GRANT SELECT ON ai_rag_embeddings TO ${role}`);
    } finally {
      await owner.end();
    }
    return { role, password };
  }
  async function serve(
    db: string,
    creds?: { role: string; password: string },
    connectPg?: RetrievalServiceConfig['connectPg'],
  ) {
    const signingKey = hex(32);
    const taskId = `bench:${randomUUID()}:unit`;
    const server = await startRetrievalServer(
      {
        storeUrl: creds ? urlFor(db, creds.role, creds.password) : urlFor(db),
        settings,
        repositoryId,
        signingKey,
        taskId,
        ...(connectPg ? { connectPg } : {}),
      },
      { host: '127.0.0.1', port: 0 },
    );
    closers.push(server.close);
    const token = mintRetrievalToken({ signingKey, taskId, ttlSeconds: 600 });
    const post = async (body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${server.address.port}/rag/search`, {
        method: 'POST',
        headers: { [`Author${'ization'}`]: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as { hits?: unknown[]; error?: string } };
    };
    return { server, post };
  }

  let textConfig: LexicalCorpus['recipe']['textConfig'];
  let other: LexicalCorpus['recipe']['textConfig'];
  let built: Awaited<ReturnType<typeof buildCorpus>>;
  let primary: Awaited<ReturnType<typeof scratch>>;
  let twin: Awaited<ReturnType<typeof scratch>>;
  let primaryService: Awaited<ReturnType<typeof serve>>;
  let twinService: Awaited<ReturnType<typeof serve>>;
  let reader: { role: string; password: string };

  beforeAll(async () => {
    const { n } = first(
      await admin.unsafe(
        `SELECT count(*)::int AS n FROM pg_available_extensions WHERE name = 'unaccent'`,
      ),
    );
    textConfig = n > 0 ? 'haive_english_unaccent_v1' : 'haive_english_verbatim_v1';
    other = n > 0 ? 'haive_english_verbatim_v1' : 'haive_english_unaccent_v1';
    built = await buildCorpus(textConfig);
    primary = await scratch();
    twin = await scratch();
    const restore = (s: typeof primary) =>
      restoreLexicalStore({
        admin: s.conn,
        corpus: built.corpus,
        snapshot: built.snapshot,
        treeBefore: built.tree,
        repositoryId,
      });
    expect(await restore(primary)).toEqual({ textConfig, rows: built.chunks });
    expect(await restore(twin)).toEqual({ textConfig, rows: built.chunks });
    reader = await readOnlyRole(primary.name);
    primaryService = await serve(primary.name, reader);
    const twinReader = await readOnlyRole(twin.name);
    twinService = await serve(twin.name, twinReader);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(closers.map((c) => c().catch(() => {})));
    await Promise.all(pools.map((p) => p.end({ timeout: 1 }).catch(() => {})));
    for (const db of databases)
      await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
    for (const r of roles) await admin.unsafe(`DROP ROLE IF EXISTS ${r}`).catch(() => {});
    await admin.end({ timeout: 1 });
  }, 60_000);

  const reference = async (conn: RagConnection, query: string, topKRaw: unknown, clamp = true) => {
    const valid = typeof topKRaw === 'number' && Number.isInteger(topKRaw) && topKRaw > 0;
    const topK = valid ? (clamp ? Math.min(topKRaw, 50) : topKRaw) : undefined;
    const hits = await ragHybridSearch(
      conn,
      [],
      query.trim(),
      { ...settings, lexicalOnly: true, ...(topK ? { topK } : {}) },
      undefined,
      repositoryId,
    );
    return JSON.parse(
      JSON.stringify(hits.map((h) => ({ ...h, scope: 'local' })).sort((a, b) => b.rrf - a.rrf)),
    ) as unknown[];
  };

  const TOP_KS: unknown[] = [undefined, 1, 3, 8, 50, 51, 0, -1, 2.5, '8'];
  function queries(count: number) {
    const rnd = prng(77);
    const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
    const fixed = [
      'render_invoice_pdf',
      'workspace',
      'needle_unique_ident_zq',
      'app.config.database.pool',
      'getUserProfileById',
      'creme brulee',
      'café',
      'missing_ident_xyz',
      'the and of to',
      'duplicate phrase alpha beta gamma',
      CANARY,
    ];
    const out: Array<{ q: string; top_k: unknown }> = fixed.map((q, i) => ({
      q,
      top_k: TOP_KS[i % TOP_KS.length],
    }));
    while (out.length < count) {
      const kind = rnd();
      const words = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () =>
        pick(kind < 0.5 ? PLAIN : [...PLAIN, ...IDENTS]),
      );
      const q =
        kind < 0.8
          ? words.join(' ')
          : kind < 0.9
            ? `${pick(['crème', 'creme', 'brûlée', 'kotolňa', 'naïve'])} ${pick(PLAIN)}`
            : `${pick(['no_such_', 'Missing', 'x.y.'])}${hex(3)}_ident`;
      out.push({ q, top_k: pick(TOP_KS) });
    }
    return out;
  }
  const body = (q: string, top_k: unknown) => ({
    query: q,
    ...(top_k === undefined ? {} : { top_k }),
  });

  it('stores only the selected snapshot and never returns the other snapshot canary', async () => {
    const { n } = first(
      await primary.pg.unsafe('SELECT count(*)::int AS n FROM ai_rag_embeddings'),
    );
    expect(n).toBe(built.chunks);
    const { c } = first(
      await primary.pg.unsafe(
        `SELECT count(*)::int AS c FROM ai_rag_embeddings WHERE content LIKE '%' || $1 || '%'`,
        [CANARY],
      ),
    );
    expect(c).toBe(0);
    const r = await primaryService.post({ query: CANARY });
    expect(r.status).toBe(200);
    expect(r.body.hits).toEqual([]);
  });

  it('serves hand-checked golden orders', async () => {
    const first = async (q: string) =>
      ((await primaryService.post({ query: q })).body.hits as Array<{ sourcePath: string }>)[0]
        ?.sourcePath;
    expect(await first('render_invoice_pdf')).toBe('src/billing/invoice.ts');
    expect(await first('needle_unique_ident_zq')).toBe('src/long/blob.ts');
    expect(await first('app.config.database.pool')).toBe('src/config/pool.ts');
    expect(await first('getUserProfileById')).toBe('src/users/profile.ts');
    expect((await primaryService.post({ query: 'the and of to' })).body.hits).toEqual([]);
    const paths = (await primaryService.post({ query: 'creme brulee' })).body.hits as Array<{
      sourcePath: string;
    }>;
    const set = new Set(paths.map((h) => h.sourcePath));
    expect(set.has('.haive/kb/cafe-plain.md')).toBe(true);
    expect(set.has('.haive/kb/cafe-accented.md')).toBe(textConfig === 'haive_english_unaccent_v1');
    const dup = (await primaryService.post({ query: 'duplicate phrase alpha beta gamma' })).body
      .hits as Array<{ sourcePath: string }>;
    expect(
      dup
        .slice(0, 2)
        .map((h) => h.sourcePath)
        .sort(),
    ).toEqual(['src/dup/one.ts', 'src/dup/two.ts']);
  }, 60_000);

  it('matches the reference search for 250 seeded queries and every top_k shape', async () => {
    const all = queries(250);
    let compared = 0;
    let nonEmpty = 0;
    for (const { q, top_k } of all) {
      const got = await primaryService.post(body(q, top_k));
      if (q.trim() === '') continue;
      expect(got.status).toBe(200);
      expect([q, top_k, got.body.hits]).toEqual([
        q,
        top_k,
        await reference(primary.conn, q, top_k),
      ]);
      compared++;
      if ((got.body.hits ?? []).length > 0) nonEmpty++;
    }
    for (const top_k of TOP_KS) {
      const r = await primaryService.post(body('workspace', top_k));
      expect(r.body.hits).toEqual(await reference(primary.conn, 'workspace', top_k));
    }
    for (const q of ['', '   ', '\n\t'])
      expect((await primaryService.post({ query: q })).status).toBe(400);
    expect(compared).toBeGreaterThanOrEqual(240);
    expect(nonEmpty).toBeGreaterThanOrEqual(150);
    expect(((await primaryService.post(body('workspace', 51))).body.hits as unknown[]).length).toBe(
      50,
    );
  }, 240_000);

  it('fails the parity assertion when the reference drops the top_k clamp', async () => {
    const got = (await primaryService.post(body('workspace', 51))).body.hits;
    const wrong = await reference(primary.conn, 'workspace', 51, false);
    expect(wrong.length).toBe(51);
    expect(got).not.toEqual(wrong);
  });

  it('is deterministic across two restores', async () => {
    for (const { q, top_k } of queries(80).filter((x) => x.q.trim() !== '')) {
      const a = await primaryService.post(body(q, top_k));
      const b = await twinService.post(body(q, top_k));
      expect([q, b.body.hits]).toEqual([q, a.body.hits]);
    }
  }, 120_000);

  it.each([
    ['lexical', { lexicalOnly: true, candidatePool: 6 }, 'invoice workspace'],
    ['lexical with an identifier', { lexicalOnly: true, candidatePool: 6 }, 'retry_backoff_ms'],
    ['hybrid', {}, 'invoice workspace'],
    ['hybrid with an identifier', {}, 'retry_backoff_ms'],
  ])('breaks ties by id in a %s search', async (_name, cfg, query) => {
    const { pg, conn } = await scratch();
    await ensureRagSchema(conn);
    // Stored last id first, so an unbroken tie comes back in the wrong order.
    for (let id = 12; id > 0; id--)
      await pg`INSERT INTO ai_rag_embeddings (id, source_type, source_path, section_id, content, vector)
        VALUES (${id}, 'code', ${`src/f${id}.ts`}, 'file', 'retry_backoff_ms invoice workspace', '[1,1,1,1,1,1,1,1]')`;
    const hits = await ragHybridSearch(conn, Array(DIMS).fill(1), query, { ...cfg, topK: 4 });
    expect(hits.map((h) => h.sourcePath)).toEqual([1, 2, 3, 4].map((id) => `src/f${id}.ts`));
    if (query === 'retry_backoff_ms') expect(hits[0]!.ranks!.ident).toBe(1);
  });

  it.each([
    [
      'hybrid',
      {},
      'invoice workspace',
      [
        ['invoice workspace invoice workspace', '[1,1,1,1,1,1,1,0.5]'],
        ['invoice filler filler workspace', '[1,1,1,1,1,1,1,1]'],
      ],
    ],
    [
      'lexical with an identifier',
      { lexicalOnly: true },
      'getUserById retry_backoff_ms',
      [
        ['getUserById retry_backoff_ms getUserById retry_backoff_ms', '[1,1,1,1,1,1,1,1]'],
        ['getUserById filler filler retry_backoff_ms', '[1,1,1,1,1,1,1,1]', 'fn-getuserbyid'],
      ],
    ],
  ])('breaks a tie in the final score by id in a %s search', async (_name, cfg, query, pair) => {
    const { pg, conn } = await scratch();
    await ensureRagSchema(conn);
    // Row 1 wins one ranking and row 2 the other, so both end on the same score.
    for (const id of [2, 1]) {
      const [content, vector, section = 'file'] = pair[id - 1]!;
      await pg`INSERT INTO ai_rag_embeddings (id, source_type, source_path, section_id, content, vector)
        VALUES (${id}, 'code', ${`src/f${id}.ts`}, ${section}, ${content!}, ${vector!})`;
    }
    const hits = await ragHybridSearch(conn, Array(DIMS).fill(1), query, cfg);
    expect(hits.map((h) => h.sourcePath)).toEqual(['src/f1.ts', 'src/f2.ts']);
    expect(hits[0]!.rrf).toBe(hits[1]!.rrf);
    expect(hits[0]!.ranks).not.toEqual(hits[1]!.ranks);
  });

  it('serves through a read-only role that cannot write', async () => {
    const ro = postgres(urlFor(primary.name, reader.role, reader.password), {
      max: 1,
      onnotice: () => {},
    });
    try {
      await expect(
        ro.unsafe(
          `INSERT INTO ai_rag_embeddings (source_type, source_path, section_id, content, vector) VALUES ('code','x','y','z','[1,1,1,1,1,1,1,1]')`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(ro.unsafe('DELETE FROM ai_rag_embeddings')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await ro.end({ timeout: 1 });
    }
    expect((await primaryService.post({ query: 'render_invoice_pdf' })).status).toBe(200);
  });

  it('answers 500 and counts it when the store has no table', async () => {
    const empty = await scratch();
    const svc = await serve(empty.name);
    const r = await svc.post({ query: 'workspace' });
    expect(r.status).toBe(500);
    expect(r.body.hits).toBeUndefined();
    expect(r.body.error).toBe('rag search failed');
    expect(svc.server.stats().failed).toBe(1);
  });

  it('reads inside a read only transaction even with a write-capable role', async () => {
    const seen: unknown[] = [];
    const connectPg: RetrievalServiceConfig['connectPg'] = (u, o) => {
      const pg = postgres(u, o);
      const realBegin = pg.begin.bind(pg) as (...a: unknown[]) => Promise<unknown>;
      return new Proxy(pg, {
        get(t, k) {
          if (k !== 'begin') return Reflect.get(t, k);
          return (a: unknown, b?: unknown) => {
            const cb = (typeof a === 'function' ? a : b) as (tx: postgres.Sql) => unknown;
            const run = (tx: postgres.Sql) => {
              let probed = false;
              return cb(
                new Proxy(tx, {
                  get(t2, k2) {
                    if (k2 !== 'unsafe') return Reflect.get(t2, k2);
                    return async (...args: Parameters<postgres.Sql['unsafe']>) => {
                      if (!probed) {
                        probed = true;
                        const rows = await tx.unsafe('SHOW transaction_read_only');
                        seen.push(rows[0]!.transaction_read_only);
                      }
                      return tx.unsafe(...args);
                    };
                  },
                }),
              );
            };
            return typeof a === 'function' ? realBegin(run) : realBegin(a, run);
          };
        },
      });
    };
    const svc = await serve(primary.name, undefined, connectPg);
    expect((await svc.post({ query: 'render_invoice_pdf' })).status).toBe(200);
    expect(seen).toEqual(['on']);
  });

  it('answers 500 and counts it when only the identifier statistics fail', async () => {
    const owner = postgres(urlFor(primary.name), { max: 1, onnotice: () => {} });
    const fn = `bench_rls_probe_${hex()}`;
    const policy = `bench_rls_policy_${hex()}`;
    try {
      await owner.unsafe(
        `CREATE FUNCTION ${fn}() RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN
           IF position('AS t(term)' in current_query()) > 0 THEN
             RAISE EXCEPTION 'statistics refused';
           END IF;
           RETURN true;
         END $f$`,
      );
      await owner.unsafe(
        `CREATE POLICY ${policy} ON ai_rag_embeddings FOR SELECT TO ${reader.role} USING (${fn}())`,
      );
      await owner.unsafe('ALTER TABLE ai_rag_embeddings ENABLE ROW LEVEL SECURITY');
      const svc = await serve(primary.name, reader);
      const plain = await svc.post({ query: 'invoice render' });
      expect(plain.status).toBe(200);
      const r = await svc.post({ query: 'render_invoice_pdf' });
      expect(r.status).toBe(500);
      expect(r.body.hits).toBeUndefined();
      expect(r.body.error).toBe('rag search failed');
      expect(svc.server.stats()).toMatchObject({ served: 1, failed: 1 });
    } finally {
      await owner
        .unsafe('ALTER TABLE ai_rag_embeddings DISABLE ROW LEVEL SECURITY')
        .catch(() => {});
      await owner.unsafe(`DROP POLICY IF EXISTS ${policy} ON ai_rag_embeddings`).catch(() => {});
      await owner.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`).catch(() => {});
      await owner.end({ timeout: 1 });
    }
  });

  describe('restore of the main snapshot', () => {
    it('K4 writes the rows v1 wrote for the same snapshot', async () => {
      const s = await scratch();
      await restoreLexicalStore({
        admin: s.conn,
        corpus: built.corpus,
        snapshot: built.snapshot,
        treeBefore: built.tree,
        repositoryId,
      });
      const rows = [
        ...(await s.pg.unsafe(
          `SELECT source_path, section_id, chunk_index, source_type, chunk_hash, content, repository_id::text AS repository_id, task_id::text AS task_id FROM ai_rag_embeddings ORDER BY source_path, chunk_index, section_id`,
        )),
      ];
      expect(rows.length).toBe(62);
      expect(rows.every((r) => r.task_id === null)).toBe(true);
      expect(sha256(JSON.stringify(rows))).toBe(
        '0fe01243adf428506a4624dde20d6ac60c7c1a3a11bc1d55c87571af299c652f',
      );
    });

    it('restores a corpus captured with the pre-T919 chunker', async () => {
      const s = await scratch();
      const recipe = {
        ...built.corpus.recipe,
        chunkerSourceHash: '13fd30be087b0971e69c98be3606c9cbefab5b3c15471af8a34539ad003d9631',
      };
      expect(
        await restoreLexicalStore({
          admin: s.conn,
          corpus: { ...built.corpus, recipe },
          snapshot: built.snapshot,
          treeBefore: built.tree,
          repositoryId,
        }),
      ).toEqual({ textConfig, rows: built.chunks });
    });

    it('K4b refuses a snapshot bound to another tree', async () => {
      const s = await scratch();
      await expect(
        restoreLexicalStore({
          admin: s.conn,
          corpus: built.corpus,
          snapshot: built.snapshot,
          treeBefore: { ...built.tree, hash: sha256('another tree') },
          repositoryId,
        }),
      ).rejects.toThrow(/snapshot binding/);
    });
  });

  describe('restore refusals', () => {
    const hashes = async () => ({
      collector: await recipeSourceHash('_rag-collect.ts'),
      chunker: await recipeSourceHash('_rag-chunkers.ts'),
    });
    const attempt = async (
      s: Awaited<ReturnType<typeof scratch>>,
      over: Partial<Parameters<typeof restoreLexicalStore>[0]> = {},
    ) =>
      restoreLexicalStore({
        admin: s.conn,
        corpus: built.corpus,
        snapshot: built.snapshot,
        treeBefore: built.tree,
        repositoryId,
        ...over,
      });
    const rows = async (s: Awaited<ReturnType<typeof scratch>>) => {
      const { n } = first(await s.pg.unsafe('SELECT count(*)::int AS n FROM ai_rag_embeddings'));
      return n as number;
    };

    it('refuses a snapshot of another unit and a tree mismatch', async () => {
      const s = await scratch();
      await expect(attempt(s, { snapshot: built.otherSnapshot })).rejects.toThrow(
        /snapshot binding/,
      );
      await expect(
        attempt(s, { treeBefore: { ...built.tree, hash: sha256('moved') } }),
      ).rejects.toThrow(/snapshot binding/);
      await expect(
        attempt(s, { treeBefore: { ...built.tree, files: built.tree.files.slice(1) } }),
      ).rejects.toThrow(/snapshot binding/);
      const { t } = first(await s.pg.unsafe(`SELECT to_regclass('ai_rag_embeddings')::text AS t`));
      expect(t).toBeNull();
    });

    it('refuses chunker and collector drift', async () => {
      const s = await scratch();
      const real = await hashes();
      await expect(attempt(s, { hashes: { ...real, chunker: sha256('drift') } })).rejects.toThrow(
        /chunker source hash/,
      );
      await expect(attempt(s, { hashes: { ...real, collector: sha256('drift') } })).rejects.toThrow(
        /collector source hash/,
      );
    });

    it('refuses a text config the store does not resolve', async () => {
      const s = await scratch();
      const claim = (await buildCorpus(other)).corpus;
      await expect(attempt(s, { corpus: claim })).rejects.toThrow(/text config/);
      expect(await rows(s)).toBe(0);
    });

    it('refuses a store that differs from the snapshot after insert and leaves it empty', async () => {
      const s = await scratch();
      await ensureRagSchema(s.conn);
      await s.pg.unsafe(
        `CREATE FUNCTION a_tamper() RETURNS trigger AS $$ BEGIN NEW.content := NEW.content || ' tampered'; RETURN NEW; END; $$ LANGUAGE plpgsql`,
      );
      await s.pg.unsafe(
        'CREATE TRIGGER a_tamper BEFORE INSERT ON ai_rag_embeddings FOR EACH ROW EXECUTE FUNCTION a_tamper()',
      );
      await expect(attempt(s)).rejects.toThrow(/read-back/);
      expect(await rows(s)).toBe(0);
    });

    it('refuses a row whose tsv lacks the identifier sentinel', async () => {
      const s = await scratch();
      await ensureRagSchema(s.conn);
      await s.pg.unsafe(
        `CREATE FUNCTION z_unstamp() RETURNS trigger AS $$ BEGIN NEW.content_tsv := to_tsvector('simple', 'x'); RETURN NEW; END; $$ LANGUAGE plpgsql`,
      );
      await s.pg.unsafe(
        'CREATE TRIGGER z_unstamp BEFORE INSERT ON ai_rag_embeddings FOR EACH ROW EXECUTE FUNCTION z_unstamp()',
      );
      await expect(attempt(s)).rejects.toThrow(/tsv sentinel/);
      expect(await rows(s)).toBe(0);
    });

    it('refuses a store that already holds other rows', async () => {
      const s = await scratch();
      await ensureRagSchema(s.conn);
      await s.pg.unsafe(
        `INSERT INTO ai_rag_embeddings (source_type, source_path, section_id, content, vector) VALUES ('code','stray','file','stray','[1,1,1,1,1,1,1,1]')`,
      );
      await expect(attempt(s)).rejects.toThrow(/row count/);
      expect(await rows(s)).toBe(1);
    });
  });

  describe('provisioned retrieval store', () => {
    const provision = async () => {
      const address = { host: new URL(url!).hostname, port: Number(new URL(url!).port) };
      const store = await provisionRetrievalStore({
        admin: { unsafe: async (text) => await admin.unsafe(text), end: async () => {} },
        identity: resolveIdentity(
          { owner: 't867-p6', experiment: randomUUID(), observation: randomUUID() },
          'live_a',
        ),
        endpoint: address,
        // the scratch server is throwaway: revoking PUBLIC CONNECT on its other databases is safe
        disposableServer: true,
        endpointPolicy: { forbidden: [], resolve: async () => [] },
        corpus: built.corpus,
        snapshot: built.snapshot,
        treeBefore: built.tree,
        repositoryId,
        openDatabase: ragConnectionOpener(url!),
      });
      databases.push(store.database);
      roles.push(store.role);
      return { store, address };
    };

    it('refuses large-object creation through the provisioned role', async () => {
      const { store } = await provision();
      const ro = postgres(urlFor(store.database, store.role, store.password), {
        max: 1,
        onnotice: () => {},
      });
      try {
        for (const text of [
          'SELECT lo_create(0)',
          'SELECT lo_creat(-1)',
          `SELECT lo_from_bytea(0, '\\x00'::bytea)`,
        ]) {
          await expect(ro.unsafe(text)).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await ro.end({ timeout: 1 });
      }
    }, 120_000);

    it('fails verification when the role regains a large-object creator', async () => {
      const { store } = await provision();
      const owner = postgres(urlFor(store.database), { max: 1, onnotice: () => {} });
      try {
        await owner.unsafe(`GRANT EXECUTE ON FUNCTION pg_catalog.lo_creat(int4) TO ${store.role}`);
      } finally {
        await owner.end({ timeout: 1 });
      }
      const ro = postgres(urlFor(store.database, store.role, store.password), {
        max: 1,
        onnotice: () => {},
      });
      try {
        await expect(
          verifyRetrievalStoreRole(
            { unsafe: async (text) => await ro.unsafe(text), end: async () => {} },
            { database: store.database, role: store.role },
          ),
        ).rejects.toMatchObject({ code: 'store_not_read_only' });
      } finally {
        await ro.end({ timeout: 1 });
      }
    }, 120_000);

    it('serves through the provisioned role and holds the read-only boundary', async () => {
      const { store, address } = await provision();
      expect(store.rows).toBe(built.chunks);
      expect(new URL(store.storeUrl(address)).password).toBe('');

      const ro = postgres(urlFor(store.database, store.role, store.password), {
        max: 1,
        onnotice: () => {},
      });
      try {
        const statements = [
          `INSERT INTO ai_rag_embeddings (source_type, source_path, section_id, content, vector) VALUES ('code','x','y','z','[1,1,1,1,1,1,1,1]')`,
          `UPDATE ai_rag_embeddings SET content = 'x'`,
          'DELETE FROM ai_rag_embeddings',
          'TRUNCATE ai_rag_embeddings',
          'CREATE TABLE bench_rag_scratch (id int)',
        ];
        for (const text of statements) {
          await expect(ro.unsafe(text)).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await ro.end({ timeout: 1 });
      }

      const maintenance = postgres(urlFor('postgres', store.role, store.password), {
        max: 1,
        onnotice: () => {},
      });
      try {
        await expect(maintenance.unsafe('SELECT 1')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await maintenance.end({ timeout: 1 });
      }

      const stand = `bench_rag_ro_${hex(10)}`;
      const standPassword = hex(16);
      await admin.unsafe(`CREATE ROLE ${stand} LOGIN PASSWORD '${standPassword}'`);
      roles.push(stand);
      const { ok } = first(
        await admin.unsafe(
          `SELECT has_database_privilege('${stand}', '${store.database}', 'CONNECT') AS ok`,
        ),
      );
      expect(ok).toBe(false);
      const other = postgres(urlFor(store.database, stand, standPassword), {
        max: 1,
        onnotice: () => {},
      });
      try {
        await expect(other.unsafe('SELECT 1')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await other.end({ timeout: 1 });
      }

      const served = await serve(store.database, { role: store.role, password: store.password });
      const hit = await served.post({ query: 'render_invoice_pdf' });
      expect(hit.status).toBe(200);
      expect(hit.body.hits?.length).toBeGreaterThan(0);
      const bare = `http://127.0.0.1:${served.server.address.port}/rag/search`;
      const call = async (headers: Record<string, string>) =>
        (
          await fetch(bare, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ query: 'render_invoice_pdf' }),
          })
        ).status;
      expect(await call({})).toBe(401);
      expect(await call({ [`Author${'ization'}`]: `Bearer ${hex(16)}` })).toBe(401);
      expect(served.server.stats().denied).toBe(2);
    }, 120_000);
  });
});
