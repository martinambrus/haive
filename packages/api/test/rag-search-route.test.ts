import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';

const DIMS = 8;
const LOCAL_OLLAMA = 'http://local-ollama.test';
const GLOBAL_OLLAMA = 'http://global-ollama.test';
const SECRET = randomBytes(32).toString('hex');

type Embed = { vector?: number[]; fail?: boolean; delayMs?: number };
type Hit = { sourcePath: string; rrf: number; sourceType: string };

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  recorded: [] as unknown[],
  warn: vi.fn(),
  localEmbed: {} as Embed,
  globalEmbed: {} as Embed,
  localHits: [] as Hit[],
  globalHits: [] as Hit[],
  search: vi.fn(),
  events: [] as string[],
  openOptions: [] as unknown[],
  statements: [] as string[],
  tx: {} as { unsafe: (statement: string) => Promise<unknown[]> },
  pg: {} as unknown,
  stores: new Map<
    string,
    { behaviour: string; connections: number; queries: number; ends: unknown[] }
  >(),
  realStore: false,
  connectionString: '',
  invocation: vi.fn(),
  localOpenOptions: [] as unknown[],
  localStatements: [] as string[],
  localTx: {} as { unsafe: (statement: string) => Promise<unknown[]> },
  localPg: {} as unknown,
  localEnds: [] as unknown[],
  realLocalStore: false,
  localConnectionString: '',
}));

// The route owns store deadlines; postgres' own wire protocol is covered in connection tests.
vi.mock('postgres', () => ({
  default: (url: string, options: { fetch_types?: boolean; connect_timeout?: number }) => {
    const store = h.stores.get(url)!;
    store.connections++;
    expect(options.fetch_types).toBe(false);
    const pg = {
      begin: async (run: (tx: unknown) => Promise<unknown>) => run(pg),
      unsafe: () => {
        store.queries++;
        if (store.behaviour === 'hang-up') {
          return Promise.reject(
            Object.assign(new Error('connection closed'), { code: 'CONNECTION_CLOSED' }),
          );
        }
        return new Promise<never>((_, reject) => {
          if (store.behaviour === 'mute') {
            setTimeout(
              () =>
                reject(Object.assign(new Error('connect timeout'), { code: 'CONNECT_TIMEOUT' })),
              (options.connect_timeout ?? 30) * 1_000,
            );
          }
        });
      },
      end: async (options: unknown) => {
        store.ends.push(options);
      },
    };
    return pg;
  },
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('@haive/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared')>();
  const child = (bindings: { module: string }) => {
    const log = actual.logger.child(bindings);
    if (bindings.module === 'rag-routes') log.warn = h.warn;
    return log;
  };
  return { ...actual, logger: Object.create(actual.logger, { child: { value: child } }) };
});
vi.mock('@haive/shared/global-kb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/global-kb')>();
  return {
    ...actual,
    resolveTaskStackContext: async () => ({
      repositoryId: 'repo-1',
      tooling: {
        ragMode: h.realLocalStore ? 'external' : 'internal',
        ragConnectionString: h.localConnectionString,
        ollamaUrl: LOCAL_OLLAMA,
        embeddingModel: 'local-model',
        embeddingDimensions: DIMS,
      },
      envDetectData: null,
      confirmed: null,
    }),
    withGlobalKb: async (...args: Parameters<typeof actual.withGlobalKb>) => {
      const [, fn, options] = args;
      h.events.push('open');
      h.openOptions.push(options);
      if (h.realStore) return actual.withGlobalKb(...args);
      return fn({
        conn: { embeddingDimensions: DIMS, pg: h.pg },
        db: {},
        settings: options?.settings ?? (await actual.resolveGlobalKbSettings()),
      } as unknown as GlobalKbContext);
    },
  };
});
// The guard dials a real socket; this test stubs global fetch to check the embed request.
vi.mock('@haive/shared/egress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/egress')>()),
  guardedProbeFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));

vi.mock('@haive/shared/rag', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/rag')>();
  return {
    ...actual,
    resolveRagConnection: async (...args: Parameters<typeof actual.resolveRagConnection>) => {
      h.localOpenOptions.push(args[3]);
      if (h.realLocalStore) return actual.resolveRagConnection(...args);
      return { embeddingDimensions: DIMS, pg: h.localPg, close: async () => {} };
    },
    ragHybridSearch: (...args: unknown[]) => h.search(...args),
  };
});

vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: Context<AppEnv>, next: () => Promise<void>) => {
    c.set('userId', 'viewer');
    await next();
  },
}));

import { Hono, type Context } from 'hono';
import { ragPlaygroundRoutes } from '../src/routes/rag-playground.js';
import { CONFIG_KEYS, configService, secretsService } from '@haive/shared';
import type { GlobalKbContext } from '@haive/shared/global-kb';
import { signTaskToken } from '@haive/shared/task-token';
import { ragRoutes, executeRagSearch } from '../src/routes/rag.js';
import { customMcpRoutes } from '../src/routes/custom-mcp.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const app = new Hono<AppEnv>();
app.route('/rag', ragRoutes);
app.route('/rag/playground', ragPlaygroundRoutes);
app.route('/custom-mcp', customMcpRoutes);
app.onError(errorHandler);

it('reports a refused stored RAG parameter with actionable, secret-free copy', async () => {
  h.realLocalStore = true;
  h.localConnectionString = `postgres://user:${randomBytes(12).toString('hex')}@db.invalid/store?sslcert=`;
  await expect(executeRagSearch('task-1', 'query', 8, 'local')).rejects.toMatchObject({
    code: 'user_postgres_dsn_refused',
    message:
      'PostgreSQL connection parameter "sslcert" is not allowed. Update the connection string in onboarding step 04 (Tooling and infrastructure) without this parameter.',
  });
});

const REFUSAL_NOTE =
  'Global KB unavailable; returning per-repo results only. PostgreSQL connection parameter "sslkey" is not allowed. Ask an admin to replace the connection string in Settings > Global KB without this parameter.';

it('keeps per-repo hits and discloses a refused global DSN on rag_search', async () => {
  h.realStore = true;
  const password = randomBytes(12).toString('hex');
  h.connectionString = `postgres://user:${password}@db.invalid/store?sslkey=%2Fprivate%2Ffile`;
  const res = await app.request('/rag/search', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${signTaskToken({ aud: 'rag', taskId: 'task-1' }, SECRET)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: 'query' }),
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    hits: [expect.objectContaining({ sourcePath: 'src/session.ts', scope: 'local' })],
    note: REFUSAL_NOTE,
  });
  expect(JSON.stringify(body)).not.toContain(password);
  expect(JSON.stringify(body)).not.toContain('/private/file');
});

it('returns the safe global DSN refusal alongside local playground results', async () => {
  h.realStore = true;
  const password = randomBytes(12).toString('hex');
  h.connectionString = `postgres://user:${password}@db.invalid/store?sslkey=%2Fprivate%2Ffile`;
  const res = await app.request('/rag/playground/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: randomUUID(), query: 'query' }),
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    hits: [expect.objectContaining({ sourcePath: 'src/session.ts', scope: 'local' })],
    text: expect.stringContaining('[local] src/session.ts'),
    note: REFUSAL_NOTE,
  });
  for (const hidden of [password, 'db.invalid', 'postgres://', '/private/file']) {
    expect(JSON.stringify(body)).not.toContain(hidden);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain(hidden);
  }
  expect(h.warn).toHaveBeenCalledWith(
    expect.objectContaining({ diagnosis: expect.stringContaining('"sslkey"') }),
    'global KB search failed; returning local-only',
  );
  expect(h.recorded).toEqual([]);
});

it.each(['all', 'global'] as const)(
  'discloses a refused global DSN through a custom rag-query tool with scope %s',
  async (scope) => {
    h.realStore = true;
    h.connectionString = `postgres://user:${randomBytes(12).toString('hex')}@db.invalid/store?sslkey=`;
    const tool = {
      name: 'lookup',
      description: 'Search',
      action: 'rag-query',
      scope,
      topK: 8,
      maxResponseBytes: 4096,
    };
    const invocation = {
      taskId: 'task-1',
      taskStepId: 'step-1',
      endedAt: null,
      supersededAt: null,
      stepId: 'custom.test.alpha',
      requiresRepository: true,
      customSteps: {
        'custom.test.alpha': {
          slug: 'alpha',
          title: 'Search',
          template: 'Search',
          capabilities: [],
          tools: [tool],
          timeoutMs: 60000,
        },
      },
    };
    const finishes: unknown[] = [];
    const db = h.db as Record<string, unknown>;
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      limit: async () => [invocation],
    };
    db.select = () => chain;
    db.transaction = async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        execute: async () => {},
        select: () => ({ from: () => ({ where: async () => [{ n: 0 }] }) }),
        insert: () => ({ values: () => ({ returning: async () => [{ id: 'call-1' }] }) }),
      });
    db.update = () => ({
      set: (row: unknown) => ({
        where: async () => {
          finishes.push(row);
        },
      }),
    });
    const res = await app.request('/custom-mcp/call', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${signTaskToken({ aud: 'custom-mcp', taskId: 'task-1', taskStepId: 'step-1', cliInvocationId: 'invocation-1' }, SECRET)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tool: 'lookup', arguments: { query: 'query' } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; text: string };
    expect(body.ok).toBe(true);
    expect(body.text).toContain(REFUSAL_NOTE);
    if (scope === 'all') expect(body.text).toContain('src/session.ts');
    else expect(body.text).toContain('No results.');
    expect(finishes).toEqual([expect.objectContaining({ outcome: 'ok', reason: null })]);
  },
);

const hit = (sourcePath: string, sourceType: string, rrf: number): Hit => ({
  sourcePath,
  sourceType,
  rrf,
});

type SearchConfig = { lexicalOnly?: boolean };
type SearchCall = { pg: unknown; vec: number[]; config: SearchConfig; filter: unknown };

/** The calls ragHybridSearch got, split by store: only the global KB search passes a facet filter. */
function searches(): { local: SearchCall[]; global: SearchCall[] } {
  const calls = h.search.mock.calls.map(([conn, vec, , config, filter]): SearchCall => ({
    pg: conn.pg,
    vec,
    config,
    filter,
  }));
  return {
    local: calls.filter((c) => c.filter === undefined),
    global: calls.filter((c) => c.filter !== undefined),
  };
}

async function search(): Promise<{ status: number; paths: string[] }> {
  const res = await app.request('/rag/search', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${signTaskToken({ aud: 'rag', taskId: 'task-1' }, SECRET)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: 'where is the session cookie set' }),
  });
  const body = (await res.json().catch(() => ({}))) as { hits?: Hit[] };
  return { status: res.status, paths: (body.hits ?? []).map((x) => x.sourcePath) };
}

beforeEach(() => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', SECRET);
  h.stores.clear();
  h.recorded = [];
  h.warn.mockClear();
  h.db = {
    query: {
      cliInvocations: { findFirst: h.invocation },
      tasks: {
        findFirst: async () => ({ title: 'Add a feature', description: null, metadata: {} }),
      },
      repositories: {
        findFirst: async () => ({ ragEmbedLexicalOnly: false, ragEmbedDegradedAt: null }),
      },
    },
    insert: () => ({
      values: async (row: unknown) => {
        h.recorded.push(row);
      },
    }),
  };
  h.localEmbed = { vector: Array(DIMS).fill(0.1) };
  h.invocation.mockReset();
  h.globalEmbed = { vector: Array(DIMS).fill(0.2) };
  h.localHits = [hit('src/session.ts', 'code', 0.05)];
  h.globalHits = [hit('global_kb/cookies-11111111.md', 'kb', 0.04)];
  h.events = [];
  h.openOptions = [];
  h.statements = [];
  h.tx = {
    unsafe: async (statement) => {
      h.statements.push(statement);
      return [];
    },
  };
  h.pg = {
    unsafe: async (statement: string) => {
      h.statements.push(`outside a transaction: ${statement}`);
      return [];
    },
    begin: async (run: (tx: unknown) => Promise<unknown>) => {
      h.statements.push('begin');
      return run(h.tx);
    },
  };
  h.realStore = false;
  h.connectionString = 'postgres://kb:kb@127.0.0.1:1/kb';
  h.localOpenOptions = [];
  h.localEnds = [];
  h.localStatements = [];
  h.localTx = {
    unsafe: async (statement) => {
      h.localStatements.push(statement);
      return [];
    },
  };
  h.localPg = {
    unsafe: async (statement: string) => {
      h.localStatements.push(`outside a transaction: ${statement}`);
      return [];
    },
    begin: async (run: (tx: unknown) => Promise<unknown>) => {
      h.localStatements.push('begin');
      return run(h.localTx);
    },
    end: async (options: unknown) => {
      h.localEnds.push(options);
    },
  };
  h.realLocalStore = false;
  h.localConnectionString = 'postgres://rag:rag@127.0.0.1:1/rag';
  h.search.mockReset();
  h.search.mockImplementation(
    async (
      conn: { embeddingDimensions: number },
      vec: number[],
      _text: string,
      config: SearchConfig,
      filter: unknown,
    ) => {
      // pgvector refuses a query vector of another width (SQLSTATE 22000, measured on pgvector/pgvector:pg18).
      if (!config.lexicalOnly && vec.length !== conn.embeddingDimensions) {
        throw Object.assign(
          new Error(`expected ${conn.embeddingDimensions} dimensions, not ${vec.length}`),
          { code: '22000' },
        );
      }
      return filter === undefined ? h.localHits : h.globalHits;
    },
  );

  const config = new Map<string, string>([
    [CONFIG_KEYS.GLOBAL_KB_MODE, 'external'],
    [CONFIG_KEYS.GLOBAL_KB_OLLAMA_URL, GLOBAL_OLLAMA],
    [CONFIG_KEYS.GLOBAL_KB_EMBED_MODEL, 'global-model'],
  ]);
  vi.spyOn(configService, 'get').mockImplementation(async (key) =>
    // The real-store tests dial a loopback fake; the guard refuses it unless the allowlist covers it.
    key === CONFIG_KEYS.PRIVATE_ENDPOINT_ALLOWLIST && h.realLocalStore
      ? '127.0.0.1'
      : (config.get(key) ?? null),
  );
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) => config.get(key) ?? null);
  vi.spyOn(configService, 'getBoolean').mockImplementation(
    async (_key, fallback = false) => fallback,
  );
  vi.spyOn(configService, 'getNumber').mockImplementation(async (key, fallback = 0) =>
    key === CONFIG_KEYS.GLOBAL_KB_EMBED_DIMS ? DIMS : fallback,
  );
  vi.spyOn(secretsService, 'get').mockImplementation(async () => h.connectionString);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const isGlobal = new URL(String(url)).origin === GLOBAL_OLLAMA;
      const embed = isGlobal ? h.globalEmbed : h.localEmbed;
      h.events.push(isGlobal ? 'embed:global' : 'embed:local');
      if (embed.delayMs) await new Promise((resolve) => setTimeout(resolve, embed.delayMs));
      if (embed.fail) throw new Error('connection refused');
      return Response.json({ embeddings: [embed.vector] });
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('rag_search, the global half', () => {
  it.each([
    ['unbound', {}, 'Global KB query failed'],
    ['bound', { parameters: ['private-value'], code: '22000' }, 'Database operation failed'],
  ] as const)(
    'logs a bounded diagnosis for a %s query without driver text',
    async (_, fields, diagnosis) => {
      const driver = Object.assign(new Error('private driver text ' + h.connectionString), fields);
      h.search.mockRejectedValueOnce(driver);
      expect(await executeRagSearch('task-1', 'q', 3, 'global')).toEqual([]);
      expect(h.warn).toHaveBeenCalledWith(
        {
          taskId: 'task-1',
          cause: { name: 'Error', ...('code' in fields ? { code: fields.code } : {}) },
          diagnosis,
        },
        'global KB search failed; returning local-only',
      );
    },
  );

  it('searches lexical-only, with no vector, when its query embed fails', async () => {
    h.globalEmbed = { fail: true };

    const { status, paths } = await search();

    expect(status).toBe(200);
    const { global } = searches();
    expect(global).toHaveLength(1);
    expect.soft(global[0]!.vec).toEqual([]);
    expect.soft(global[0]!.config.lexicalOnly).toBe(true);
    expect(paths).toContain('global_kb/cookies-11111111.md');
  });

  it('gives the global search its dense vector when the query embeds', async () => {
    const { status } = await search();

    expect(status).toBe(200);
    const { global, local } = searches();
    expect(global[0]!.config.lexicalOnly).toBeFalsy();
    expect(global[0]!.vec).toEqual(h.globalEmbed.vector);
    expect(local[0]!.config.lexicalOnly).toBe(false);
  });
});

describe('rag_search, a query vector of the wrong width', () => {
  const WRONG = Array(DIMS - 5).fill(0.3);

  it('searches the local half lexical-only and does not answer 500', async () => {
    h.localEmbed = { vector: WRONG };

    const { status, paths } = await search();

    expect(status).toBe(200);
    const { local } = searches();
    expect.soft(local[0]!.vec).toEqual([]);
    expect.soft(local[0]!.config.lexicalOnly).toBe(true);
    expect(paths).toContain('src/session.ts');
  });

  it('searches the global half lexical-only and still serves its hits', async () => {
    h.globalEmbed = { vector: WRONG };

    const { status, paths } = await search();

    expect(status).toBe(200);
    const { global } = searches();
    expect.soft(global[0]!.vec).toEqual([]);
    expect.soft(global[0]!.config.lexicalOnly).toBe(true);
    expect(paths).toContain('global_kb/cookies-11111111.md');
  });
});

function fakePostgres(behaviour: 'mute' | 'silent' | 'hang-up') {
  const url = `postgres://kb:kb@127.0.0.1:1234/${h.stores.size}`;
  const seen = { behaviour, connections: 0, queries: 0, ends: [] as unknown[] };
  h.stores.set(url, seen);
  return { url, seen };
}

async function finish<T>(work: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(3_000);
  return work;
}

async function deadlineAfterEmbed(
  store: ReturnType<typeof fakePostgres>,
  scope: 'local' | 'global',
) {
  let settled = false;
  const work = search().then((result) => {
    settled = true;
    return result;
  });
  await vi.advanceTimersByTimeAsync(0);
  // A slow embed must not spend the store's six-second budget.
  await vi.advanceTimersByTimeAsync(1_499);
  expect(h.events).toContain(`embed:${scope}`);
  expect(scope === 'global' ? h.openOptions : h.localStatements).toEqual([]);
  expect(store.seen.queries).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(store.seen.queries).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(5_999);
  expect(settled).toBe(false);
  expect(store.seen.ends).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  const result = await work;
  expect(store.seen.ends).toContainEqual({ timeout: 0 });
  return result;
}

describe('rag_search, the global store', () => {
  const EMBED_MS = 1_500;
  const DEADLINE_MS = 6_000;

  it('embeds the query before it opens the store, and opens it with the dispatch bounds', async () => {
    await search();

    expect(h.events.filter((event) => event !== 'embed:local')).toEqual(['embed:global', 'open']);
    expect(h.openOptions).toEqual([
      {
        connectTimeoutSeconds: 3,
        deadlineMs: DEADLINE_MS,
        signal: expect.any(AbortSignal),
        settings: expect.objectContaining({ ollamaUrl: GLOBAL_OLLAMA, embedModel: 'global-model' }),
      },
    ]);
  });

  it('searches the store the query was embedded for, when the settings change in between', async () => {
    const read = vi.mocked(configService.get).getMockImplementation()!;
    let namespaceReads = 0;
    vi.mocked(configService.get).mockImplementation(async (key) => {
      if (key !== CONFIG_KEYS.GLOBAL_KB_NAMESPACE) return read(key);
      namespaceReads += 1;
      return namespaceReads === 1 ? 'embedded-for' : 'switched-to';
    });

    await search();

    expect(searches().global.map((call) => call.filter)).toEqual([
      expect.objectContaining({ namespace: 'embedded-for' }),
    ]);
  });

  it('reads the store in one transaction, under a server-side statement timeout', async () => {
    await search();

    expect(h.statements.slice(0, 2)).toEqual(['begin', "SET LOCAL statement_timeout = '3000ms'"]);
    expect(h.statements.filter((statement) => statement.startsWith('outside'))).toEqual([]);
    expect(searches().global[0]!.pg).toBe(h.tx);
  });

  it('answers with the local hits when the server cancels a statement', async () => {
    h.tx.unsafe = async (statement) => {
      if (statement.startsWith('SET LOCAL')) return [];
      throw Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      });
    };

    const { status, paths } = await search();

    expect(status).toBe(200);
    expect(paths).toEqual(['src/session.ts']);
  });

  it('answers with the local hits when the store never answers, a deadline after the embed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('silent');
    h.realStore = true;
    h.connectionString = store.url;
    h.globalEmbed = { vector: Array(DIMS).fill(0.2), delayMs: EMBED_MS };

    const { status, paths } = await deadlineAfterEmbed(store, 'global');

    expect(status).toBe(200);
    expect(paths).toEqual(['src/session.ts']);
    expect(store.seen.queries).toBeGreaterThan(0);
  });

  it('answers with the local hits when the store accepts the connection and never speaks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('mute');
    h.realStore = true;
    h.connectionString = store.url;

    const { status, paths } = await finish(search());

    expect(status).toBe(200);
    expect(paths).toEqual(['src/session.ts']);
    expect(store.seen.connections).toBeGreaterThan(0);
  });

  it('answers with the local hits when the store hangs up on its first query', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('hang-up');
    h.realStore = true;
    h.connectionString = store.url;

    const { status, paths } = await finish(search());

    expect(status).toBe(200);
    expect(paths).toEqual(['src/session.ts']);
    expect(store.seen.queries).toBeGreaterThan(0);
  });
});

describe('rag_search, the local store', () => {
  const EMBED_MS = 1_500;

  const failLocal = (error: Error): void => {
    h.search.mockImplementation(async (_conn, _vec, _text, _config, filter) => {
      if (filter === undefined) throw error;
      return h.globalHits;
    });
  };

  // The stubbed search never touches its store, so make it ask the way the real one's first statement does.
  const searchAsksStore = (): void => {
    h.search.mockImplementation(
      async (conn: { pg: { unsafe: (statement: string) => Promise<unknown> } }) => {
        await conn.pg.unsafe('SELECT 1');
        return h.localHits;
      },
    );
  };

  it('opens the store with a connect timeout and without the driver type fetch', async () => {
    await search();

    expect(h.localOpenOptions).toEqual([{ connectTimeoutSeconds: 3, fetchTypes: false }]);
  });

  it('reads the store in one transaction, under a server-side statement timeout', async () => {
    await search();

    expect(h.localStatements).toEqual(['begin', "SET LOCAL statement_timeout = '3000ms'"]);
    const { local } = searches();
    expect(local).toHaveLength(1);
    expect(local[0]!.pg).toBe(h.localTx);
    const call = h.search.mock.calls.find(([, , , , filter]) => filter === undefined)!;
    expect(call[5]).toBe('repo-1');
    expect(h.localEnds).toEqual([]);
  });

  it('answers 500, and destroys the pool at once, when the server cancels a statement', async () => {
    failLocal(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    );

    const { status } = await search();

    expect(status).toBe(500);
    expect(h.localEnds).toEqual([{ timeout: 0 }]);
  });

  it('answers with the global hits when the index is not built yet', async () => {
    failLocal(
      Object.assign(new Error('relation "ai_rag_embeddings" does not exist'), { code: '42P01' }),
    );

    const { status, paths } = await search();

    expect(status).toBe(200);
    expect(paths).toEqual(['global_kb/cookies-11111111.md']);
  });

  it('answers 500 when the store goes silent, a deadline after the embed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('silent');
    h.realLocalStore = true;
    h.localConnectionString = store.url;
    searchAsksStore();
    h.localEmbed = { vector: Array(DIMS).fill(0.1), delayMs: EMBED_MS };

    const { status } = await deadlineAfterEmbed(store, 'local');

    expect(status).toBe(500);
    expect(store.seen.queries).toBeGreaterThan(0);
  });

  it('answers 500 when the store accepts the connection and never speaks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('mute');
    h.realLocalStore = true;
    h.localConnectionString = store.url;
    searchAsksStore();

    const { status } = await finish(search());

    expect(status).toBe(500);
    expect(store.seen.connections).toBeGreaterThan(0);
  });

  it('answers 500 when the store hangs up on its first query', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const store = fakePostgres('hang-up');
    h.realLocalStore = true;
    h.localConnectionString = store.url;
    searchAsksStore();

    const { status } = await finish(search());

    expect(status).toBe(500);
    expect(store.seen.queries).toBeGreaterThan(0);
  });
});

describe('RAG result snapshots', () => {
  it('captures the final expanded response of an agent call', async () => {
    await search();
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]).toMatchObject({
      taskId: 'task-1',
      resultHits: [
        expect.objectContaining({ sourcePath: 'src/session.ts', scope: 'local' }),
        expect.objectContaining({ sourcePath: 'global_kb/cookies-11111111.md', scope: 'global' }),
      ],
    });
  });
  it('leaves telemetry untouched when the playground uses the retrieval function', async () => {
    await executeRagSearch('task-1', 'session cookies', 5);
    expect(h.recorded).toEqual([]);
  });
});

describe('RAG invocation attribution security', () => {
  const taskId = randomUUID();
  const stepId = randomUUID();
  const a = randomUUID();
  const b = randomUUID();
  const live = (id = a) => ({
    id,
    taskId,
    taskStepId: stepId,
    startedAt: new Date(),
    endedAt: null,
    supersededAt: null,
    step: { id: stepId, taskId },
  });
  const call = (
    claims: { taskStepId?: string; cliInvocationId?: string } = {},
    body: Record<string, unknown> = {},
  ) =>
    app.request('/rag/search', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${signTaskToken({ aud: 'rag', taskId, ...claims }, SECRET)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query: 'cookies', ...body }),
    });
  const bound = (id = a) => ({ taskStepId: stepId, cliInvocationId: id });

  it('ignores a forged invocation id with a shared task token and logs explicit unknown', async () => {
    h.invocation.mockResolvedValue(live(b));
    expect((await call({}, { cliInvocationId: b, invocationId: b })).status).toBe(200);
    expect(h.recorded).toEqual([expect.objectContaining({ cliInvocationId: null })]);
    expect(h.invocation).not.toHaveBeenCalled();
  });

  const keyedInvocations = (...rows: ReturnType<typeof live>[]) => {
    const byId = new Map<string, ReturnType<typeof live>>(rows.map((row) => [row.id, row]));
    h.invocation.mockImplementation(async ({ where }: { where: SQL }) => {
      const lookup = new PgDialect().sqlToQuery(where);
      expect(lookup.sql).toBe('"cli_invocations"."id" = $1');
      return byId.get(lookup.params[0] as string);
    });
  };

  it('attributes a credential for A only to A even when the body claims B', async () => {
    keyedInvocations(live(a), live(b));
    expect((await call(bound(), { cliInvocationId: b, invocationId: b })).status).toBe(200);
    expect(h.recorded).toEqual([expect.objectContaining({ cliInvocationId: a })]);
  });

  it.each([
    ['ended', () => ({ ...live(), endedAt: new Date() })],
    ['superseded', () => ({ ...live(), supersededAt: new Date() })],
    ['not started', () => ({ ...live(), startedAt: null })],
    ['wrong task', () => ({ ...live(), taskId: randomUUID() })],
    ['wrong step', () => ({ ...live(), taskStepId: randomUUID() })],
    [
      'step owned by another task',
      () => ({ ...live(), step: { id: stepId, taskId: randomUUID() } }),
    ],
    ['missing step', () => ({ ...live(), step: null })],
    ['missing invocation', () => undefined],
    ['different invocation', () => live(b)],
  ])('logs unknown and still retrieves for %s proof', async (_name, row) => {
    h.invocation.mockResolvedValue(row());
    const response = await call(bound());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { hits: unknown[] }).hits).not.toHaveLength(0);
    expect(h.recorded).toEqual([expect.objectContaining({ cliInvocationId: null })]);
  });

  it('keeps concurrent fan-out invocations distinct', async () => {
    keyedInvocations(live(a), live(b));
    const responses = await Promise.all([call(bound(a)), call(bound(b))]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(h.recorded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cliInvocationId: a }),
        expect.objectContaining({ cliInvocationId: b }),
      ]),
    );
  });

  it('logs unknown if the attribution lookup is unavailable', async () => {
    h.invocation.mockRejectedValue(new Error('lookup unavailable'));
    expect((await call(bound())).status).toBe(200);
    expect(h.recorded).toEqual([expect.objectContaining({ cliInvocationId: null })]);
  });

  it.each([{ cliInvocationId: a }, { taskStepId: stepId }])(
    'requires both signed binding claims: %j',
    async (claims) => {
      expect((await call(claims)).status).toBe(200);
      expect(h.recorded).toEqual([expect.objectContaining({ cliInvocationId: null })]);
      expect(h.invocation).not.toHaveBeenCalled();
    },
  );
});

describe('executeRagSearch: the scope', () => {
  const page = (prefix: string, sourceType: string, top: number): Hit[] =>
    Array.from({ length: 4 }, (_, i) =>
      hit(`${prefix}${i}`, sourceType, Number((top - i * 0.001).toFixed(3))),
    );
  const seen = (hits: Array<{ sourcePath: string; scope?: string }>) =>
    hits.map((x) => [x.sourcePath, x.scope]);

  beforeEach(() => {
    h.localHits = page('src/local-', 'code', 0.09);
    h.globalHits = page('global_kb/rule-', 'kb', 0.05);
  });

  it('gives a global scope every slot of topK, where the merge kept one', async () => {
    const hits = await executeRagSearch('task-1', 'q', 3, 'global');

    expect(seen(hits)).toEqual([
      ['global_kb/rule-0', 'global'],
      ['global_kb/rule-1', 'global'],
      ['global_kb/rule-2', 'global'],
    ]);
  });

  it('gives a local scope every slot of topK', async () => {
    const hits = await executeRagSearch('task-1', 'q', 3, 'local');

    expect(seen(hits)).toEqual([
      ['src/local-0', 'local'],
      ['src/local-1', 'local'],
      ['src/local-2', 'local'],
    ]);
  });

  it('never opens or embeds for the local store on a global scope', async () => {
    await executeRagSearch('task-1', 'q', 3, 'global');

    expect(h.localOpenOptions).toEqual([]);
    expect(h.localStatements).toEqual([]);
    expect(h.events).toEqual(['embed:global', 'open']);
    expect(searches().local).toHaveLength(0);
    expect(searches().global).toHaveLength(1);
  });

  it('never opens or embeds for the global KB on a local scope', async () => {
    await executeRagSearch('task-1', 'q', 3, 'local');

    expect(h.events).toEqual(['embed:local']);
    expect(h.statements).toEqual([]);
    expect(searches().global).toHaveLength(0);
    expect(searches().local).toHaveLength(1);
  });

  it('searches both stores and keeps the global reserve on the all scope, given or not', async () => {
    const unscoped = await executeRagSearch('task-1', 'q', 3);
    const callsWithoutScope = searches();
    h.search.mockClear();
    h.events = [];
    const scoped = await executeRagSearch('task-1', 'q', 3, 'all');

    expect(seen(unscoped)).toEqual([
      ['src/local-0', 'local'],
      ['src/local-1', 'local'],
      ['global_kb/rule-0', 'global'],
    ]);
    expect(scoped).toEqual(unscoped);
    expect(callsWithoutScope.local).toHaveLength(1);
    expect(callsWithoutScope.global).toHaveLength(1);
    expect(searches().local).toHaveLength(1);
    expect(searches().global).toHaveLength(1);
    expect(h.events).toEqual(['embed:local', 'embed:global', 'open']);
  });

  it('takes no scope from the body of an agent call: both stores are still searched', async () => {
    const res = await app.request('/rag/search', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${signTaskToken({ aud: 'rag', taskId: 'task-1' }, SECRET)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query: 'q', scope: 'global' }),
    });

    const { hits } = (await res.json()) as { hits: Array<{ scope: string }> };
    expect(res.status).toBe(200);
    expect(new Set(hits.map((x) => x.scope))).toEqual(new Set(['local', 'global']));
    expect(searches().local).toHaveLength(1);
    expect(searches().global).toHaveLength(1);
  });

  it('answers a global scope with no hits, never the local ones, when the global KB search fails', async () => {
    h.search.mockImplementation(async (_conn, _vec, _text, _config, filter) => {
      if (filter !== undefined) throw new Error('statement timeout');
      return h.localHits;
    });

    expect(await executeRagSearch('task-1', 'q', 3, 'global')).toEqual([]);
  });
});
