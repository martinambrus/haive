import { connectRedis, startPrivateRedis } from './private-redis.js';
import { startPrivatePostgres } from './private-postgres.js';
import {
  migratePrivateDatabase,
  openSqlRunner,
  provisionPrivateDatabase,
  type SqlRunner,
} from './private-database.js';
import { provisionRetrievalStore, ragConnectionOpener } from './retrieval-store.js';
import type { EndpointPolicy } from './resource-guards.js';
import type {
  ObservationStores,
  RetrievalMaterial,
  StartStoresInput,
} from './observation-stores.js';

/** The only messages this module throws: never a url, a password or a cause's text. */
export const OBSERVATION_STORES_CODES = [
  'stores_aborted',
  'stores_failed',
  'stores_closed',
] as const;
export type ObservationStoresCode = (typeof OBSERVATION_STORES_CODES)[number];

export class ObservationStoresError extends Error {
  constructor(readonly code: ObservationStoresCode) {
    super(code);
    this.name = 'ObservationStoresError';
  }
}

/** A hung `end()` must not hold the observation's cleanup; the server container is removed by the scope anyway. */
export const STORES_CLOSE_MS = 10_000;
/** The dev stack's well-known ports are forbidden to the child whatever the private ones are. */
const FORBIDDEN_REDIS_PORT = 6379;
const FORBIDDEN_POSTGRES_PORT = 5432;
const LOOPBACK = '127.0.0.1';

export interface ObservationStoresDeps {
  startPostgres?: typeof startPrivatePostgres;
  openSql?: typeof openSqlRunner;
  provisionDatabase?: typeof provisionPrivateDatabase;
  migrate?: typeof migratePrivateDatabase;
  startRedis?: typeof startPrivateRedis;
  connect?: typeof connectRedis;
  provisionStore?: typeof provisionRetrievalStore;
  openRag?: typeof ragConnectionOpener;
}

const noResolve = async (): Promise<string[]> => [];
const policy = (port: number): EndpointPolicy => ({
  forbidden: [{ host: LOOPBACK, port }],
  resolve: noResolve,
});

/**
 * The private Postgres and Redis of one observation. The database and role are not journalled (the
 * Postgres container id is the record); the two containers are journalled into the scope's journal
 * and removed by the scope cleanup, never here.
 */
export async function startObservationStores(
  input: StartStoresInput & {
    images: { postgres: string; redis: string };
    limits?: { closeMs?: number };
  },
  deps: ObservationStoresDeps = {},
): Promise<ObservationStores> {
  const { docker, journal, identity, signal } = input;
  const closeMs = input.limits?.closeMs ?? STORES_CLOSE_MS;
  const startPostgres = deps.startPostgres ?? startPrivatePostgres;
  const openSql = deps.openSql ?? openSqlRunner;
  const provisionDatabase = deps.provisionDatabase ?? provisionPrivateDatabase;
  const migrate = deps.migrate ?? migratePrivateDatabase;
  const startRedis = deps.startRedis ?? startPrivateRedis;
  const connect = deps.connect ?? connectRedis;
  const provisionStore = deps.provisionStore ?? provisionRetrievalStore;
  const openRag = deps.openRag ?? ragConnectionOpener;

  let admin: SqlRunner | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const runner = admin;
      if (!runner) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        runner.end().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, closeMs);
        }),
      ]);
      clearTimeout(timer);
    })();
    return closing;
  };
  const checkAborted = (): void => {
    if (signal.aborted) throw new ObservationStoresError('stores_aborted');
  };

  try {
    checkAborted();
    const pg = await startPostgres({ docker, journal, image: input.images.postgres, signal });
    admin = await openSql(pg.adminUrl);
    const endpointPolicy: EndpointPolicy = { forbidden: [], resolve: noResolve };
    const db = await provisionDatabase({
      admin,
      identity,
      endpoint: pg.endpoint,
      disposableServer: true,
      endpointPolicy,
    });
    await migrate(db, { installId: identity.installId });
    checkAborted();
    const redis = await startRedis({
      docker,
      journal,
      image: input.images.redis,
      forbiddenPorts: [FORBIDDEN_REDIS_PORT],
      connect,
    });
    checkAborted();
    const runner = admin;
    return {
      postgres: { id: pg.id, name: pg.name },
      provisionRetrieval: async (m: RetrievalMaterial) => {
        if (closing) throw new ObservationStoresError('stores_closed');
        return provisionStore({
          admin: runner,
          identity,
          endpoint: pg.endpoint,
          disposableServer: true,
          endpointPolicy,
          corpus: m.corpus,
          snapshotId: m.snapshotId,
          treeBefore: m.treeBefore,
          repositoryId: m.repositoryId,
          openDatabase: openRag(pg.adminUrl),
        });
      },
      child: {
        databaseUrl: db.url,
        redisUrl: redis.url,
        launch: {
          db: { database: db.database, role: db.role, nonce: db.nonce, startedAt: db.startedAt },
          redis: {
            nonce: redis.nonce,
            runId: redis.runId,
            forbiddenPorts: [FORBIDDEN_REDIS_PORT],
          },
        },
        endpoints: {
          database: policy(FORBIDDEN_POSTGRES_PORT),
          redis: policy(FORBIDDEN_REDIS_PORT),
        },
      },
      close,
    };
  } catch {
    await close();
    throw new ObservationStoresError(signal.aborted ? 'stores_aborted' : 'stores_failed');
  }
}
