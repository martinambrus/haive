import { createHash } from 'node:crypto';
import { databaseName, withDatabase } from '../naming/index.js';
import postgres from 'postgres';
import { hasPgCode, isDuplicateDatabase, type Database } from '@haive/database';
import { logger } from '../logger/index.js';
import { IN_STACK_OLLAMA_URL } from '../constants/index.js';
import { configService, CONFIG_KEYS, type ConfigService } from '../config/config.service.js';
import { secretsService, SECRET_KEYS } from '../config/secrets.service.js';
import { SecretUnreadableError } from '../config/secret-unreadable.js';
import { GlobalKbDeadlineError } from './errors.js';
import { assertUserPostgresDsn } from '../egress/user-postgres-dsn.js';

const log = logger.child({ module: 'global-kb-connection' });
const CONNECTION_CHECK_MS = 500;

/** Postgres NOTICEs — the idempotent schema DDL answers "already exists, skipping"
 *  on every boot — at debug. With no handler postgres.js `console.log`s each one,
 *  which dumped ~27 raw notice objects to stdout per worker and api boot. */
const onnotice = (notice: postgres.Notice): void =>
  log.debug({ code: notice.code, message: notice.message }, 'postgres notice');

/** Provider mode for the global KB store. Deliberately NOT `RagMode` — `ddev`
 *  and `none` are per-repo-only concepts (plan §4 intro). */
export type GlobalKbMode = 'internal' | 'external';

/** Dedicated DB name when `mode='internal'` (Haive is the provider), created on
 *  the main Postgres host just like a per-project `haive_rag_<project>` DB. */
export const GLOBAL_KB_DB_NAME = databaseName('kb_global');

/** Default embedding model + dimensions when unset, matching the per-repo RAG
 *  defaults in onboarding step 04 so a global KB embeds with the same model. */
export const DEFAULT_EMBED_MODEL = 'qwen3-embedding:4b';
const DEFAULT_EMBED_DIMENSIONS = 2560;

/** Default window before a superseded (archived) entry is hard-deleted by the
 *  retention sweep. 0 = keep archived entries forever. */
const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;

/** Instance-level global KB settings resolved from ConfigService + SecretsService. */
export interface GlobalKbSettings {
  enabled: boolean;
  /** List stack-matching entry titles in every rag-wired agent prompt. Costs
   *  prompt tokens on each dispatch, so it carries its own kill switch rather
   *  than riding `enabled`. */
  digestEnabled: boolean;
  mode: GlobalKbMode;
  namespace: string;
  /** External connection string (secret). Required when `mode='external'`. */
  connectionString: string | null;
  /** A connection string is stored but the encryption key cannot read it. */
  connectionStringUnreadable?: boolean;
  /** Both carry a default (see the constants above), so resolveGlobalKbSettings —
   *  the only producer — never returns null for either. The nullable type is kept
   *  because consumers declare their own copies of this shape and guard on it. */
  ollamaUrl: string | null;
  embedModel: string | null;
  embeddingDimensions: number;
  /** Days a superseded (archived) entry is kept before the retention sweep
   *  hard-deletes it. 0 = never purge. */
  archiveRetentionDays: number;
}

export interface GlobalKbConnection {
  mode: GlobalKbMode;
  pg: postgres.Sql;
  namespace: string;
  embeddingDimensions: number;
  ollamaUrl: string | null;
  embedModel: string | null;
  close: () => Promise<void>;
  /** Invalidate this connection's internal bootstrap memo on a coded missing database. */
  onError?: (err: unknown) => void;
}

/** An absent key reads on, as the seed has it, for every reader. */
export const resolveGlobalKbEnabled = (
  config: Pick<ConfigService, 'getBoolean'>,
): Promise<boolean> => config.getBoolean(CONFIG_KEYS.GLOBAL_KB_ENABLED, true);

export const resolveHouseRulesEnabled = (
  config: Pick<ConfigService, 'getBoolean'>,
): Promise<boolean> => config.getBoolean(CONFIG_KEYS.GLOBAL_KB_HOUSE_RULES_ENABLED, true);

/** Read the instance-level global KB settings. Non-secret values come from
 *  ConfigService (Redis); the external connection string comes from
 *  SecretsService (encrypted system_secrets). Both singletons must be
 *  initialized by the api/worker boot before this is called. */
export async function resolveGlobalKbSettings(): Promise<GlobalKbSettings> {
  const [
    enabled,
    digestEnabled,
    mode,
    namespace,
    ollamaUrl,
    embedModel,
    embeddingDimensions,
    archiveRetentionDays,
  ] = await Promise.all([
    resolveGlobalKbEnabled(configService),
    configService.getBoolean(CONFIG_KEYS.GLOBAL_KB_DIGEST_ENABLED, true),
    // Mode and connection string skip the 30 s caches: another process may switch or clear them.
    configService.getFresh(CONFIG_KEYS.GLOBAL_KB_MODE),
    configService.get(CONFIG_KEYS.GLOBAL_KB_NAMESPACE),
    configService.get(CONFIG_KEYS.GLOBAL_KB_OLLAMA_URL),
    configService.get(CONFIG_KEYS.GLOBAL_KB_EMBED_MODEL),
    configService.getNumber(CONFIG_KEYS.GLOBAL_KB_EMBED_DIMS, DEFAULT_EMBED_DIMENSIONS),
    configService.getNumber(
      CONFIG_KEYS.GLOBAL_KB_ARCHIVE_RETENTION_DAYS,
      DEFAULT_ARCHIVE_RETENTION_DAYS,
    ),
  ]);
  const secret = await secretsService.getOptional(SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING);
  // Leaving external writes the mode before it removes the string, so external is read again.
  const settledMode =
    mode === 'external' ? await configService.getFresh(CONFIG_KEYS.GLOBAL_KB_MODE) : mode;
  return {
    enabled,
    digestEnabled,
    mode: settledMode === 'external' ? 'external' : 'internal',
    namespace: namespace || 'default',
    connectionString: secret.state === 'stored' ? secret.value || null : null,
    connectionStringUnreadable: secret.state === 'unreadable',
    // Older saves can contain padding or only whitespace, which should use the defaults.
    ollamaUrl: ollamaUrl?.trim() || IN_STACK_OLLAMA_URL,
    embedModel: embedModel?.trim() || DEFAULT_EMBED_MODEL,
    embeddingDimensions,
    archiveRetentionDays,
  };
}

/** Maximum lifetime of the disposable internal database bootstrap client. */
export const GLOBAL_KB_ADMIN_DEADLINE_MS = 10_000;

/** Per-call connection limits; see `GlobalKbCallOptions`. */
export interface GlobalKbConnectOptions {
  /** Bounds the dedicated admin client used for internal database creation. */
  deadlineMs?: number;
  signal?: AbortSignal;
  connectTimeoutSeconds?: number;
  /** False skips the query that teaches the driver the array types of the store. */
  fetchTypes?: boolean;
}

const poolOptions = (opts: GlobalKbConnectOptions) => ({
  max: 5,
  onnotice,
  ...(opts.connectTimeoutSeconds === undefined
    ? {}
    : { connect_timeout: opts.connectTimeoutSeconds }),
  ...(opts.fetchTypes === undefined ? {} : { fetch_types: opts.fetchTypes }),
});

// Success only: failed/aborted attempts must probe again. Concurrent first calls own their
// private admin clients, so one caller cancellation never invalidates another call.
const internalDatabaseReady = new Set<string>();

async function resolveInternal(
  settings: GlobalKbSettings,
  _haiveDb: Database,
  opts: GlobalKbConnectOptions,
): Promise<GlobalKbConnection> {
  const dbName = GLOBAL_KB_DB_NAME;
  const haiveUrl = process.env.DATABASE_URL;
  if (!haiveUrl) throw new Error('DATABASE_URL not set');
  opts.signal?.throwIfAborted();
  const adminKey = createHash('sha256').update(haiveUrl).digest('hex');
  if (!internalDatabaseReady.has(adminKey)) {
    // Never issue this work on the shared worker/API pool: a Promise.race cannot remove a
    // queued query there, and cancelling it must not destroy unrelated application queries.
    // CREATE DATABASE cannot run in a transaction, so use a bounded, single-use admin session
    // with a startup statement_timeout (internal Haive server only), rather than SET LOCAL.
    const deadlineMs = Math.min(
      opts.deadlineMs ?? GLOBAL_KB_ADMIN_DEADLINE_MS,
      GLOBAL_KB_ADMIN_DEADLINE_MS,
    );
    const admin = postgres(haiveUrl, {
      ...poolOptions(opts),
      max: 1,
      fetch_types: false,
      connection: {
        statement_timeout: Math.max(1, Math.trunc(deadlineMs)),
        client_connection_check_interval: CONNECTION_CHECK_MS,
      },
    });
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(opts.signal!.reason);
    opts.signal?.addEventListener('abort', forwardAbort, { once: true });
    if (opts.signal?.aborted) forwardAbort();
    const timer = setTimeout(
      () => controller.abort(new GlobalKbDeadlineError(deadlineMs)),
      deadlineMs,
    );
    timer.unref();
    const destroy = () => {
      void admin.end({ timeout: 0 }).catch(() => {});
    };
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        destroy();
        reject(controller.signal.reason);
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    try {
      await Promise.race([
        (async () => {
          controller.signal.throwIfAborted();
          const rows = await admin.unsafe(`SELECT 1 FROM pg_database WHERE datname = '${dbName}'`);
          controller.signal.throwIfAborted();
          if (rows.length === 0) {
            await admin.unsafe(`CREATE DATABASE "${dbName}"`);
            controller.signal.throwIfAborted();
            log.info({ dbName }, 'created internal global KB database');
          }
        })(),
        aborted,
      ]);
    } catch (err) {
      if (!isDuplicateDatabase(err)) throw err;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', forwardAbort);
      controller.signal.removeEventListener('abort', onAbort);
      // Do not let close() add five seconds to the caller's bound.
      destroy();
    }
    controller.signal.throwIfAborted();

    internalDatabaseReady.add(adminKey);
  }

  const pg = postgres(withDatabase(haiveUrl, dbName), {
    ...poolOptions(opts),
    // Internal only: end abandoned statements on Haive's server when close() drops the socket.
    connection: { client_connection_check_interval: CONNECTION_CHECK_MS },
  });
  return {
    ...buildConnection('internal', pg, settings),
    onError: (err) => {
      if (hasPgCode(err, '3D000')) internalDatabaseReady.delete(adminKey);
    },
  };
}

function resolveExternal(
  settings: GlobalKbSettings,
  connectionString: string,
  opts: GlobalKbConnectOptions,
): GlobalKbConnection {
  assertUserPostgresDsn(connectionString, 'stored-global-kb');
  const pg = postgres(connectionString, poolOptions(opts));
  return buildConnection('external', pg, settings);
}

function buildConnection(
  mode: GlobalKbMode,
  pg: postgres.Sql,
  settings: GlobalKbSettings,
): GlobalKbConnection {
  return {
    mode,
    pg,
    namespace: settings.namespace,
    embeddingDimensions: settings.embeddingDimensions,
    ollamaUrl: settings.ollamaUrl,
    embedModel: settings.embedModel,
    close: async () => {
      await pg.end({ timeout: 5 });
    },
  };
}

/** Open a connection to the global KB store. `internal` ensures+connects the
 *  dedicated `haive_kb_global` DB on the main host; `external` connects the
 *  configured central/remote Postgres. Caller owns `close()`. */
export async function resolveGlobalKbConnection(
  settings: GlobalKbSettings,
  haiveDb: Database,
  opts: GlobalKbConnectOptions = {},
): Promise<GlobalKbConnection> {
  if (settings.mode === 'external') {
    if (!settings.connectionString) {
      if (settings.connectionStringUnreadable) {
        throw new SecretUnreadableError(
          'The stored global KB connection string is unreadable, enter it again in the Global KB settings.',
          [SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING],
        );
      }
      throw new Error('external globalKbMode requires the GLOBAL_KB_CONNECTION_STRING secret');
    }
    return resolveExternal(settings, settings.connectionString, opts);
  }
  return resolveInternal(settings, haiveDb, opts);
}
