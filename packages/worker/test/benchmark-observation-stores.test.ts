import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  resolveIdentity,
  type DockerPort,
  type ResourceJournal,
} from '../src/benchmark/resource-owner.js';
import type { SqlRunner } from '../src/benchmark/private-database.js';
import type { RetrievalMaterial } from '../src/benchmark/observation-stores.js';
import {
  startObservationStores,
  OBSERVATION_STORES_CODES,
} from '../src/benchmark/observation-stores-production.js';

const hex = (n = 8): string => randomBytes(n).toString('hex');
const LIVE = 'live_a';
const identity = resolveIdentity(
  { owner: 't867p5c-test', experiment: randomUUID(), observation: randomUUID() },
  LIVE,
);
const images = { postgres: `sha256:${hex(32)}`, redis: `redis-img-${hex(4)}` };

/** Seeded credentials: each must never reach an error text. */
const adminPw = hex(12);
const dbPw = hex(12);
const redisPw = hex(12);
const seeds = [adminPw, dbPw, redisPw];

const PHASES = ['startPostgres', 'openSql', 'provisionDatabase', 'migrate', 'startRedis'] as const;
type Phase = (typeof PHASES)[number];

function build(opts: { failAt?: Phase; hungEnd?: boolean; abortAt?: Phase } = {}) {
  const order: string[] = [];
  const controller = new AbortController();
  const docker = vi.fn() as unknown as DockerPort;
  const journal = { marker: hex(4) } as unknown as ResourceJournal;
  const pg = {
    id: hex(32),
    name: `pg-${hex(4)}`,
    port: 55432,
    endpoint: { host: '127.0.0.1' as const, port: 55432 },
    adminUrl: `postgres://admin:${adminPw}@127.0.0.1:55432/postgres`,
    teardown: vi.fn(),
  };
  const db = {
    database: `bench_core_${hex(10)}`,
    role: `bench_role_${hex(10)}`,
    nonce: hex(8),
    startedAt: '2026-12-19T00:00:00.000000',
    url: `postgres://role:${dbPw}@127.0.0.1:55432/db`,
  };
  const redis = {
    id: hex(32),
    name: `rd-${hex(4)}`,
    port: 56379,
    url: `redis://:${redisPw}@127.0.0.1:56379`,
    nonce: hex(8),
    runId: hex(8),
  };
  const admin: SqlRunner = {
    unsafe: vi.fn(async () => []),
    end: vi.fn(async () => {
      if (opts.hungEnd) await new Promise(() => {});
    }),
  };
  const step = <T>(phase: Phase, value: T) =>
    vi.fn(async (..._a: unknown[]): Promise<T> => {
      order.push(phase);
      if (opts.abortAt === phase) controller.abort();
      if (opts.failAt === phase) {
        throw new Error(`boom ${adminPw} ${dbPw} ${redisPw} ${phase}`);
      }
      return value;
    });
  const retrieved = { password: hex(6), storeUrl: `postgres://r:${hex(6)}@127.0.0.1:55432/rag` };
  const opener = vi.fn();
  const deps = {
    startPostgres: step('startPostgres', pg),
    openSql: step('openSql', admin),
    provisionDatabase: step('provisionDatabase', db),
    migrate: step('migrate', { applied: 1 }),
    startRedis: step('startRedis', redis),
    connect: vi.fn(),
    provisionStore: vi.fn(async (..._a: unknown[]) => retrieved),
    openRag: vi.fn((..._a: unknown[]) => opener),
  };
  const start = (over: { signal?: AbortSignal; closeMs?: number } = {}) =>
    startObservationStores(
      {
        docker,
        journal,
        identity,
        signal: over.signal ?? controller.signal,
        images,
        limits: { closeMs: over.closeMs ?? 50 },
      },
      deps as never,
    );
  return {
    order,
    controller,
    docker,
    journal,
    pg,
    db,
    redis,
    admin,
    deps,
    start,
    retrieved,
    opener,
  };
}

const material = {
  corpus: { marker: hex(4) },
  snapshot: { marker: hex(4), files: [{ path: 'a.ts' }] },
  treeBefore: { marker: hex(4) },
  repositoryId: hex(4),
} as unknown as RetrievalMaterial;

const failure = async (p: Promise<unknown>): Promise<Error & { code?: string }> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: Error) => e,
  );

describe('startObservationStores', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('S1: runs the phases in order with the exact arguments and maps the handles', async () => {
    const h = build();
    const stores = await h.start();
    expect(h.order).toEqual([...PHASES]);
    expect(h.deps.startPostgres.mock.calls[0]![0]).toEqual({
      docker: h.docker,
      journal: h.journal,
      image: images.postgres,
      signal: h.controller.signal,
    });
    expect(h.deps.openSql.mock.calls[0]).toEqual([h.pg.adminUrl]);
    const provisioned = h.deps.provisionDatabase.mock.calls[0]![0] as Record<string, unknown>;
    expect('journal' in provisioned).toBe(false);
    expect(provisioned).toMatchObject({
      admin: h.admin,
      identity,
      endpoint: h.pg.endpoint,
      disposableServer: true,
    });
    const policy = provisioned.endpointPolicy as {
      forbidden: unknown[];
      resolve(h: string): Promise<string[]>;
    };
    expect(policy.forbidden).toEqual([]);
    expect(await policy.resolve('x')).toEqual([]);
    expect(h.deps.migrate.mock.calls[0]).toEqual([h.db, { installId: identity.installId }]);
    expect(h.deps.startRedis.mock.calls[0]![0]).toEqual({
      docker: h.docker,
      journal: h.journal,
      image: images.redis,
      forbiddenPorts: [6379],
      connect: h.deps.connect,
    });
    expect(stores.postgres).toEqual({ id: h.pg.id, name: h.pg.name });
    expect(stores.child.databaseUrl).toBe(h.db.url);
    expect(stores.child.redisUrl).toBe(h.redis.url);
    expect(stores.child.launch).toEqual({
      db: {
        database: h.db.database,
        role: h.db.role,
        nonce: h.db.nonce,
        startedAt: h.db.startedAt,
      },
      redis: { nonce: h.redis.nonce, runId: h.redis.runId, forbiddenPorts: [6379] },
    });
    const { database, redis } = stores.child.endpoints;
    expect(database.forbidden).toEqual([{ host: '127.0.0.1', port: 5432 }]);
    expect(redis.forbidden).toEqual([{ host: '127.0.0.1', port: 6379 }]);
    expect(await database.resolve('x')).toEqual([]);
    expect(await redis.resolve('x')).toEqual([]);
    expect(h.docker).not.toHaveBeenCalled();
  });

  it.each(PHASES)(
    'S2: a failure at %s ends the admin once if opened, with a fixed code',
    async (phase) => {
      const h = build({ failAt: phase });
      const error = await failure(h.start());
      expect(error.code).toBe('stores_failed');
      expect(error.message).toBe('stores_failed');
      for (const text of [error.message, String(error), JSON.stringify(error)]) {
        for (const seed of seeds) expect(text).not.toContain(seed);
      }
      expect((error as { cause?: unknown }).cause).toBeUndefined();
      const opened = PHASES.indexOf(phase) > PHASES.indexOf('openSql');
      expect(h.admin.end).toHaveBeenCalledTimes(opened ? 1 : 0);
      expect(OBSERVATION_STORES_CODES).toContain(error.code);
    },
  );

  it('S3: an already aborted signal throws stores_aborted before any call', async () => {
    const h = build();
    h.controller.abort();
    const error = await failure(h.start());
    expect(error.code).toBe('stores_aborted');
    expect(error.message).toBe('stores_aborted');
    expect(h.order).toEqual([]);
    expect(h.docker).not.toHaveBeenCalled();
  });

  it('S3: an abort during the migrate stops before Redis and ends the admin', async () => {
    const h = build({ abortAt: 'migrate' });
    const error = await failure(h.start());
    expect(error.code).toBe('stores_aborted');
    expect(h.order).not.toContain('startRedis');
    expect(h.admin.end).toHaveBeenCalledTimes(1);
  });

  it('S3: an abort after Redis started ends the admin', async () => {
    const h = build({ abortAt: 'startRedis' });
    const error = await failure(h.start());
    expect(error.code).toBe('stores_aborted');
    expect(h.order).toContain('startRedis');
    expect(h.admin.end).toHaveBeenCalledTimes(1);
  });

  it('S3: a failure while the signal is aborted reads as stores_aborted', async () => {
    const h = build({ failAt: 'startPostgres', abortAt: 'startPostgres' });
    expect((await failure(h.start())).code).toBe('stores_aborted');
  });

  it('S4: close is idempotent and ends the admin once', async () => {
    const h = build();
    const stores = await h.start();
    await Promise.all([stores.close(), stores.close()]);
    await stores.close();
    expect(h.admin.end).toHaveBeenCalledTimes(1);
  });

  it('S4: a hung end() does not hold the caller past the bound', async () => {
    const h = build({ hungEnd: true });
    const stores = await h.start({ closeMs: 40 });
    let done = false;
    const closing = stores.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(39);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(done).toBe(true);
    await stores.close();
    expect(h.admin.end).toHaveBeenCalledTimes(1);
  });

  it('S4: provisionRetrieval after close is stores_closed', async () => {
    const h = build();
    const stores = await h.start();
    await stores.close();
    const error = await failure(stores.provisionRetrieval(material));
    expect(error.message).toBe('stores_closed');
    expect(h.deps.provisionStore).not.toHaveBeenCalled();
  });

  it('S5: provisionRetrieval builds the store from the PG endpoint and admin url', async () => {
    const h = build();
    const stores = await h.start();
    const result = await stores.provisionRetrieval(material);
    expect(result).toBe(h.retrieved);
    expect(h.deps.openRag.mock.calls[0]).toEqual([h.pg.adminUrl]);
    const given = h.deps.provisionStore.mock.calls[0]![0] as Record<string, unknown>;
    expect(given).toMatchObject({
      admin: h.admin,
      identity,
      endpoint: h.pg.endpoint,
      disposableServer: true,
      corpus: (material as unknown as { corpus: unknown }).corpus,
      snapshot: material.snapshot,
      treeBefore: material.treeBefore,
      repositoryId: material.repositoryId,
      openDatabase: h.opener,
    });
    expect(given.snapshot).toEqual(material.snapshot);
    const policy = given.endpointPolicy as { forbidden: unknown[] };
    expect(policy.forbidden).toEqual([]);
    expect('journal' in given).toBe(false);
  });
});
