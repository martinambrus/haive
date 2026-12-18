import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { signTaskToken } from '@haive/shared/task-token';
import {
  createRetrievalHandler,
  mintRetrievalToken,
  startRetrievalServer,
  type RetrievalServiceConfig,
} from '../src/benchmark/retrieval-service.js';

const settings = { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true } as const;
const hex = (n = 32) => randomBytes(n).toString('hex');
const AUTH = 'Author' + 'ization';

interface Call {
  sql: string;
  params: unknown[];
}
function fakeStore(
  rows: Record<string, unknown>[] = [],
  fail?: (sql: string) => Error | undefined,
) {
  const calls: Call[] = [];
  const opens: { url: string; options: Record<string, unknown> }[] = [];
  const ended = { n: 0 };
  const begins: unknown[] = [];
  const unsafe = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const err = fail?.(sql);
    if (err) throw err;
    if (sql.includes('information_schema')) return [{ column_name: 'vector' }];
    if (sql.includes('unnest($1::text[])')) return [{ term: 'foo_bar', df: 1, total: 5 }];
    if (sql.includes('SET LOCAL')) return [];
    return rows;
  };
  const connectPg = (url: string, options: Record<string, unknown>) => {
    opens.push({ url, options });
    return {
      begin: async (a: unknown, b?: (tx: unknown) => unknown) => {
        const cb = (typeof a === 'function' ? a : b) as (tx: unknown) => unknown;
        begins.push(typeof a === 'function' ? undefined : a);
        return cb({ unsafe });
      },
      unsafe,
      end: async () => {
        ended.n++;
      },
    } as unknown as postgres.Sql;
  };
  return {
    calls,
    opens,
    ended,
    begins,
    connectPg: connectPg as RetrievalServiceConfig['connectPg'],
  };
}
const row = (id: number, rrf: number) => ({
  source_path: `f${id}.ts`,
  section_id: 'file',
  chunk_index: 0,
  source_type: 'code',
  content: `content ${id}`,
  id,
  dense_sim: 0,
  ts_norm: 0.5,
  hybrid: 0.5,
  rrf,
  d_rank: null,
  l_rank: id,
  i_rank: null,
});

const signingKey = hex();
const taskId = `bench:${randomUUID()}:unit`;
const repositoryId = randomUUID();
const logCalls: unknown[][] = [];
const log = {
  warn: (...a: unknown[]) => void logCalls.push(a),
  error: (...a: unknown[]) => void logCalls.push(a),
} as unknown as RetrievalServiceConfig['log'];

let closers: Array<() => Promise<void>> = [];
async function serve(
  over: Partial<RetrievalServiceConfig> = {},
  store = fakeStore([row(1, 0.01)]),
) {
  const server = await startRetrievalServer(
    {
      storeUrl: `postgres://reader@store.invalid/${hex(4)}`,
      settings,
      repositoryId,
      signingKey,
      taskId,
      connectPg: store.connectPg,
      log,
      ...over,
    },
    { host: '127.0.0.1', port: 0 },
  );
  closers.push(server.close);
  return { server, store };
}

interface Reply {
  status: number;
  text: string;
  json: () => any;
}
function call(
  port: number,
  o: {
    method?: string;
    path?: string;
    token?: string;
    body?: string | Buffer;
    chunked?: boolean;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { 'content-type': 'application/json' };
    if (o.token !== undefined) headers[AUTH] = o.token;
    if (o.body !== undefined && !o.chunked) headers['content-length'] = Buffer.byteLength(o.body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: o.method ?? 'POST',
        path: o.path ?? '/rag/search',
        headers,
        agent: false,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) });
        });
      },
    );
    let answered = false;
    req.on('response', () => (answered = true));
    req.on('error', (err) => {
      if (!answered) reject(err);
    });
    if (o.body !== undefined) {
      if (o.chunked)
        for (let i = 0; i < o.body.length; i += 8192) req.write(o.body.slice(i, i + 8192));
      else req.write(o.body);
    }
    req.end();
  });
}
const bearer = (t: string) => `Bearer ${t}`;
const good = () => bearer(mintRetrievalToken({ signingKey, taskId, ttlSeconds: 600 }));
const search = (port: number, body: unknown, token = good()) =>
  call(port, { token, body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeEach(() => {
  logCalls.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const run = closers;
  closers = [];
  await Promise.all(run.map((c) => c()));
});

describe('retrieval service auth and transport', () => {
  it('answers the auth matrix', async () => {
    const { server, store } = await serve();
    const port = server.address.port;
    const other = hex();
    const sign = (claims: Parameters<typeof signTaskToken>[0], key = signingKey) =>
      bearer(signTaskToken(claims, key));
    const q = { query: 'hello world' };
    const denied: Array<[string, string | undefined]> = [
      ['no header', undefined],
      ['garbled', bearer('v1.not.valid')],
      ['no scheme', mintRetrievalToken({ signingKey, taskId, ttlSeconds: 600 })],
      ['ddev audience', sign({ aud: 'ddev', taskId, ttlSeconds: 600 })],
      ['wrong key', sign({ aud: 'rag', taskId, ttlSeconds: 600 }, other)],
      ['other unit', sign({ aud: 'rag', taskId: `${taskId}-other`, ttlSeconds: 600 })],
    ];
    for (const [name, token] of denied) {
      const r = await call(port, { token, body: JSON.stringify(q) });
      expect([name, r.status]).toEqual([name, 401]);
      expect(r.json()).toEqual({ error: 'invalid or missing rag token', code: null });
    }
    expect(store.opens).toHaveLength(0);
    const ok = await search(port, q);
    expect(ok.status).toBe(200);
    expect(ok.json().hits).toHaveLength(1);
    expect(server.stats()).toEqual({ served: 1, denied: denied.length, failed: 0 });
  });

  it('refuses an expired token', async () => {
    const { server } = await serve();
    vi.useFakeTimers({ toFake: ['Date'] });
    const token = good();
    vi.setSystemTime(Date.now() + 601_000);
    expect((await search(server.address.port, { query: 'hello' }, token)).status).toBe(401);
  });

  it('answers 413 before the token is looked at, for a declared and a streamed body', async () => {
    const { server, store } = await serve();
    const big = JSON.stringify({ query: 'x'.repeat(70 * 1024) });
    for (const chunked of [false, true]) {
      const r = await call(server.address.port, { body: big, chunked });
      expect(r.status).toBe(413);
      expect(r.json()).toEqual({ error: 'Request body exceeds 65536 bytes', code: null });
    }
    expect(store.opens).toHaveLength(0);
    expect(server.stats().denied).toBe(0);
  });

  it('serves only POST /rag/search', async () => {
    const { server } = await serve();
    const port = server.address.port;
    for (const path of ['/', '/rag', '/rag/search/', '/rag/searches', '/health'])
      expect([path, (await call(port, { path, token: good() })).status]).toEqual([path, 404]);
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH'])
      expect([method, (await call(port, { method, token: good() })).status]).toEqual([method, 405]);
  });

  it('applies the production query and top_k leniency', async () => {
    const { server, store } = await serve();
    const port = server.address.port;
    const page = async (body: unknown) => {
      store.calls.length = 0;
      const r = await search(port, body);
      const main = store.calls.find((c) => c.sql.includes('LIMIT'));
      return { status: r.status, query: main?.params[0], topK: main?.params[2] };
    };
    const d = settings.topK;
    const table: Array<[unknown, number]> = [
      [undefined, d],
      [1, 1],
      [3, 3],
      [8, 8],
      [50, 50],
      [51, 50],
      [0, d],
      [-1, d],
      [2.5, d],
      ['8', d],
      [null, d],
      [Number.NaN, d],
    ];
    for (const [top_k, topK] of table) {
      const r = await page({ query: '  hello world ', ...(top_k === undefined ? {} : { top_k }) });
      expect([String(top_k), r]).toEqual([
        String(top_k),
        { status: 200, query: 'hello world', topK },
      ]);
    }
    for (const body of [
      {},
      { query: '' },
      { query: '   ' },
      { query: 7 },
      [],
      null,
      'not json',
      '{"query"',
    ])
      expect((await search(port, body)).status).toBe(400);
    const r = await search(port, {});
    expect(r.json()).toEqual({ error: 'query is required', code: null });
  });

  it('sorts hits by rrf descending and tags them local', async () => {
    const { server } = await serve(
      {},
      fakeStore([row(1, 0.01), row(2, 0.03), row(3, 0.01), row(4, 0.02)]),
    );
    const r = await search(server.address.port, { query: 'hello world' });
    const hits = r.json().hits as Array<{ sourcePath: string; scope: string }>;
    expect(hits.map((h) => h.sourcePath)).toEqual(['f2.ts', 'f4.ts', 'f1.ts', 'f3.ts']);
    expect(new Set(hits.map((h) => h.scope))).toEqual(new Set(['local']));
  });

  it('opens one bounded pool per request and closes it', async () => {
    const { server, store } = await serve();
    await search(server.address.port, { query: 'hello world' });
    await search(server.address.port, { query: 'hello world' });
    expect(store.opens.map((o) => o.options)).toEqual([
      expect.objectContaining({ max: 1, connect_timeout: 3, fetch_types: false }),
      expect.objectContaining({ max: 1, connect_timeout: 3, fetch_types: false }),
    ]);
    expect(store.ended.n).toBe(2);
    expect(store.calls.some((c) => c.sql.includes('SET LOCAL statement_timeout'))).toBe(true);
  });
});

describe('retrieval service failures', () => {
  it('turns every store failure into a counted 500, never empty hits', async () => {
    const queryCanary = hex(8);
    const failures: Array<[string, (sql: string) => Error | undefined]> = [
      [
        'undefined table',
        () => Object.assign(new Error(`relation missing ${queryCanary}`), { code: '42P01' }),
      ],
      ['other', () => Object.assign(new Error(`boom ${queryCanary}`), { code: 'XX000' })],
    ];
    for (const [name, fail] of failures) {
      const { server } = await serve({}, fakeStore([row(1, 0.01)], fail));
      const r = await search(server.address.port, { query: `find ${queryCanary}` });
      expect([name, r.status]).toEqual([name, 500]);
      expect(r.json()).toEqual({ error: 'rag search failed', code: null });
      expect(server.stats().failed).toBe(1);
      expect(r.text).not.toContain(queryCanary);
    }
    expect(JSON.stringify(logCalls)).not.toContain(queryCanary);
  });

  it('answers 500 and never a fallback ranking when the identifier statistics fail', async () => {
    const canary = hex(8);
    const { server } = await serve(
      {},
      fakeStore([row(1, 0.01)], (sql) =>
        sql.includes('unnest($1::text[])')
          ? Object.assign(new Error(`stats ${canary}`), { code: 'XX000' })
          : undefined,
      ),
    );
    const r = await search(server.address.port, { query: 'find foo_bar now' });
    expect(r.status).toBe(500);
    expect(r.json()).toEqual({ error: 'rag search failed', code: null });
    expect(server.stats()).toEqual({ served: 0, denied: 0, failed: 1 });
    expect(r.text).not.toContain(canary);
    expect(JSON.stringify(logCalls)).not.toContain(canary);
  });

  it('reads inside a read only transaction', async () => {
    const { server, store } = await serve();
    await search(server.address.port, { query: 'hello world' });
    expect(store.begins).toEqual(['read only']);
  });

  it('answers 400 for a NUL in the query without opening a store or counting a failure', async () => {
    const { server, store } = await serve();
    const r = await search(server.address.port, { query: 'bad\u0000query' });
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: 'query must not contain NUL', code: null });
    expect(store.opens).toEqual([]);
    expect(server.stats()).toEqual({ served: 0, denied: 0, failed: 0 });
    const ok = await search(server.address.port, { query: 'hello world' });
    expect(ok.status).toBe(200);
    expect(server.stats().served).toBe(1);
  });

  it('counts nothing when the client hangs up mid-body, and still counts a store failure', async () => {
    const store = fakeStore([row(1, 0.01)], () => new Error('boom'));
    const handler = createRetrievalHandler({
      storeUrl: `postgres://reader@store.invalid/${hex(4)}`,
      settings,
      repositoryId,
      signingKey,
      taskId,
      connectPg: store.connectPg,
      log,
    });
    const req = Object.assign(new PassThrough(), {
      url: '/rag/search',
      method: 'POST',
      headers: { 'content-length': '100' },
    });
    const res = {
      destroyed: true,
      headersSent: false,
      destroy: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
    };
    handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    req.write('{"query":');
    req.destroy(new Error('aborted'));
    await vi.waitFor(() => expect(res.destroy).toHaveBeenCalledTimes(1));
    expect(handler.stats().failed).toBe(0);
    expect(res.writeHead).not.toHaveBeenCalled();

    const { server } = await serve({}, store);
    const r = await search(server.address.port, { query: 'hello world' });
    expect(r.status).toBe(500);
    expect(server.stats().failed).toBe(1);
  });

  it('still counts an unexpected throw after a request that completed normally', async () => {
    const handler = createRetrievalHandler({
      storeUrl: `postgres://reader@store.invalid/${hex(4)}`,
      settings,
      repositoryId,
      signingKey,
      taskId,
      connectPg: fakeStore().connectPg,
      log,
    });
    const body = '{"query":"hello world"}';
    const req = Object.assign(new PassThrough(), {
      url: '/rag/search',
      method: 'POST',
      headers: { 'content-length': String(body.length) },
    });
    req.end(body);
    const res = {
      destroyed: false,
      headersSent: false,
      destroy: vi.fn(),
      writeHead: vi.fn().mockImplementationOnce(() => {
        throw new Error('write failed');
      }),
      end: vi.fn(),
    };
    handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    await vi.waitFor(() => expect(res.end).toHaveBeenCalledTimes(1));
    expect(handler.stats().failed).toBe(1);
    expect(res.writeHead).toHaveBeenCalledTimes(2);
    expect(res.writeHead.mock.calls[1]![0]).toBe(500);
    expect(res.destroy).not.toHaveBeenCalled();
  });

  it('answers 500 when the pool cannot even be opened', async () => {
    const { server } = await serve({
      connectPg: () => {
        throw new Error('no store');
      },
    });
    const r = await search(server.address.port, { query: 'hello world' });
    expect(r.status).toBe(500);
    expect(server.stats().failed).toBe(1);
  });
});

describe('retrieval service construction', () => {
  const base = (): RetrievalServiceConfig => ({
    storeUrl: 'postgres://reader@store.invalid/x',
    settings,
    repositoryId,
    signingKey,
    taskId,
  });
  it('refuses unsafe configuration', () => {
    expect(() => createRetrievalHandler(base())).not.toThrow();
    expect(() =>
      createRetrievalHandler({ ...base(), settings: { ...settings, lexicalOnly: false } as never }),
    ).toThrow(/lexicalOnly/);
    expect(() => createRetrievalHandler({ ...base(), taskId: '' })).toThrow(/task id/);
    expect(() => createRetrievalHandler({ ...base(), signingKey: hex(15) })).toThrow(/signing key/);
    expect(() => createRetrievalHandler({ ...base(), signingKey: hex(16) })).not.toThrow();
  });
});

describe('retrieval service stays lexical and offline', () => {
  it('sends no dense SQL and touches only the injected store', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const connectSpy = vi.spyOn(Socket.prototype, 'connect');
    const store = fakeStore([row(1, 0.01)]);
    const { server } = await serve({}, store);
    for (const query of ['hello world', 'call foo_bar now', 'café daily'])
      expect((await search(server.address.port, { query })).status).toBe(200);
    expect(store.calls.some((c) => c.sql.includes('information_schema'))).toBe(true);
    expect(store.calls.some((c) => c.sql.includes('ts_rank_cd'))).toBe(true);
    for (const c of store.calls) {
      expect(c.sql).not.toContain('<=>');
      expect(c.sql).not.toContain('::vector');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    const targets = connectSpy.mock.calls.map((c) => {
      const first = Array.isArray(c[0]) ? c[0][0] : c[0];
      return typeof first === 'object' ? (first as { port?: number }).port : first;
    });
    expect(new Set(targets)).toEqual(new Set([server.address.port]));
  });

  it('never exposes the signing key or the query, and never reads the environment', async () => {
    const keyCanary = hex();
    const queryCanary = hex(8);
    const ownKey = hex();
    const envName = 'CONFIG_ENCRYPTION' + '_KEY';
    const before = process.env[envName];
    process.env[envName] = keyCanary;
    try {
      const { server } = await serve({ signingKey: ownKey });
      const port = server.address.port;
      const viaEnv = bearer(signTaskToken({ aud: 'rag', taskId, ttlSeconds: 600 }, keyCanary));
      const refused = await search(port, { query: queryCanary }, viaEnv);
      expect(refused.status).toBe(401);
      const served = await search(
        port,
        { query: queryCanary },
        bearer(mintRetrievalToken({ signingKey: ownKey, taskId, ttlSeconds: 60 })),
      );
      expect(served.status).toBe(200);
      const all = [refused.text, served.text, JSON.stringify(logCalls)].join('\n');
      for (const canary of [keyCanary, ownKey, queryCanary]) expect(all).not.toContain(canary);
    } finally {
      if (before === undefined) delete process.env[envName];
      else process.env[envName] = before;
    }
  });
});

describe('retrieval sources (structural)', () => {
  const src = (rel: string) =>
    ts.createSourceFile(
      rel,
      readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
  const embedSource = ts.createSourceFile(
    'embed.ts',
    readFileSync(new URL('../../shared/src/rag/embed.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const asyncEmbedExports = embedSource.statements
    .filter(
      (s): s is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(s) &&
        !!s.name &&
        !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
    )
    .map((s) => s.name!.text);
  const forbidden = [
    'embedQuery',
    'embedQueryOrNull',
    'embedTexts',
    'ollamaEmbed',
    'probeOllama',
    'warmOllamaModel',
    'unloadOllamaModel',
    'listResidentOllamaModels',
    'getOllamaModelPlacement',
    'resolveEmbedBudget',
    'hashEmbed',
    'resolveRagConnection',
    'withGlobalKb',
    'resolveGlobalKbEnabled',
    'resolveGlobalKbSettings',
    'configService',
    'getDb',
    'executeRagSearch',
  ];

  it('lists every async embed export as forbidden', () => {
    expect(asyncEmbedExports).toContain('embedQueryOrNull');
    for (const name of asyncEmbedExports) expect(forbidden).toContain(name);
  });

  for (const rel of ['benchmark/retrieval-service.ts', 'benchmark/retrieval-restore.ts']) {
    it(`${rel} imports no embedding, global KB, api or environment access`, () => {
      const source = src(rel);
      const names: string[] = [];
      const modules: string[] = [];
      for (const s of source.statements)
        if (ts.isImportDeclaration(s)) {
          modules.push((s.moduleSpecifier as ts.StringLiteral).text);
          const c = s.importClause;
          if (c?.name) names.push(c.name.text);
          if (c?.namedBindings && ts.isNamedImports(c.namedBindings))
            for (const e of c.namedBindings.elements) names.push((e.propertyName ?? e.name).text);
          if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings))
            names.push(c.namedBindings.name.text);
        }
      expect(names.filter((n) => forbidden.includes(n))).toEqual([]);
      expect(modules.filter((m) => /^@haive\/api|^hono|child_process|node:fs/.test(m))).toEqual([]);
      const text = source.getFullText();
      for (const banned of ['process.env', 'DATABASE_URL', 'CONFIG_ENCRYPTION_KEY', 'console.'])
        expect(text).not.toContain(banned);
    });
  }
});
