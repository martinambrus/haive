import { createHash } from 'node:crypto';
import { hasPgCode, type Database } from '@haive/database';
import {
  resolveGlobalKbConnection,
  resolveGlobalKbSettings,
  type GlobalKbConnection,
  type GlobalKbSettings,
} from './connection.js';
import { configService, CONFIG_KEYS } from '../config/config.service.js';
import { secretsService, SECRET_KEYS } from '../config/secrets.service.js';
import { backfillGlobalIdentifierTsv, ensureGlobalKbSchema } from './ensure-schema.js';
import { GlobalKbDeadlineError, rethrowIfGlobalKbTimeout } from './errors.js';
import { createGlobalKbDb, type GlobalKbDb } from './schema.js';

// Schema DDL is memoized per process and store: the first call for a store ensures it, calls
// meanwhile wait for that one, and later calls skip it. The settings can switch stores at runtime.
const schemaReady = new Map<string, Promise<unknown>>();
// Stores whose identifier backfill failed or stopped early in this process: the memoized ensure
// will not run it again, so the reconcile sweep retries it.
const identifierBackfillOwed = new Set<string>();

function noteIdentifierBackfill(key: string, done: boolean): void {
  if (done) identifierBackfillOwed.delete(key);
  else identifierBackfillOwed.add(key);
}

function storeKey(settings: GlobalKbSettings): string {
  if (settings.mode !== 'external') return settings.mode;
  return createHash('sha256')
    .update(settings.connectionString ?? '')
    .digest('hex');
}

export interface GlobalKbConnectionContext {
  conn: GlobalKbConnection;
  settings: GlobalKbSettings;
  /** Cancelled at the call deadline as well as by its owner. */
  signal?: AbortSignal;
}

export interface GlobalKbContext extends GlobalKbConnectionContext {
  db: GlobalKbDb;
}

/** Bounds for one call, and the settings it opens. Production callers choose a budget for their work. */
export interface GlobalKbCallOptions {
  /** Seconds postgres.js allows for TCP, TLS, startup and auth. */
  connectTimeoutSeconds?: number;
  /** Past it the pool is destroyed and the call rejects with `GlobalKbDeadlineError`; nothing else
   *  bounds a socket that goes silent once connected. */
  deadlineMs?: number;
  /** Cancels this call and destroys its pool, for background worker shutdown. */
  signal?: AbortSignal;
  /** Settings the caller already read, so what it did with them (a query embed) and the store this
   *  call opens are one snapshot; read afresh when absent. */
  settings?: GlobalKbSettings;
}

// Ordinary store work leaves room around a 30 s namespace lock. Embedding callers choose a
// longer budget explicitly; tests inject milliseconds through the same options.
export const GLOBAL_KB_CALL_DEADLINE_MS = 60_000;
export const GLOBAL_KB_CONNECT_TIMEOUT_SECONDS = 30;

export function globalKbCallOptions(
  opts: GlobalKbCallOptions = {},
  deadlineMs = GLOBAL_KB_CALL_DEADLINE_MS,
): GlobalKbCallOptions {
  return {
    ...opts,
    deadlineMs: opts.deadlineMs ?? deadlineMs,
    connectTimeoutSeconds: opts.connectTimeoutSeconds ?? GLOBAL_KB_CONNECT_TIMEOUT_SECONDS,
    signal: opts.signal ?? new AbortController().signal,
  };
}

async function ensureAndRun<T>(
  { conn, settings, signal }: GlobalKbConnectionContext,
  fn: (ctx: GlobalKbContext) => Promise<T>,
  opts: GlobalKbCallOptions,
): Promise<T> {
  const key = storeKey(settings);
  // Fresh, not cached: the api may have saved a new width a moment ago in another process. It
  // applies only while the configured store is still the one this call opened.
  const configuredStore = async () => {
    const [mode, secret] = await Promise.all([
      configService.getFresh(CONFIG_KEYS.GLOBAL_KB_MODE),
      secretsService.getOptional(SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING),
    ]);
    return storeKey({
      ...settings,
      mode: mode === 'external' ? 'external' : 'internal',
      connectionString: secret.state === 'stored' ? secret.value || null : null,
    });
  };
  const resolveDims = async () => {
    // Store read before AND after the width, so a switch landing between them is seen.
    if ((await configuredStore()) !== key) return settings.embeddingDimensions;
    const raw = Number.parseInt(
      (await configService.getFresh(CONFIG_KEYS.GLOBAL_KB_EMBED_DIMS)) ?? '',
      10,
    );
    if ((await configuredStore()) !== key) return settings.embeddingDimensions;
    return Number.isNaN(raw) ? settings.embeddingDimensions : raw;
  };
  // A call with a deadline never starts the shared ensure: its deadline kills the pool under it.
  const shared = schemaReady.get(key);
  if (shared) {
    await shared;
  } else if (opts.deadlineMs === undefined && !opts.signal) {
    const ready = ensureGlobalKbSchema(conn, { resolveDims }).then(
      (r) => noteIdentifierBackfill(key, r.identifierBackfillDone),
      (err: unknown) => {
        schemaReady.delete(key);
        throw err;
      },
    );
    schemaReady.set(key, ready);
    await ready;
  } else {
    const r = await ensureGlobalKbSchema(conn, { timeoutMs: opts.deadlineMs, resolveDims });
    opts.signal?.throwIfAborted();
    noteIdentifierBackfill(key, r.identifierBackfillDone);
    if (!schemaReady.has(key)) schemaReady.set(key, Promise.resolve());
  }
  opts.signal?.throwIfAborted();
  const db = createGlobalKbDb(conn.pg);
  return await fn({ conn, db, settings, signal });
}

async function openAndRun<T>(
  haiveDb: Database,
  fn: (ctx: GlobalKbConnectionContext) => Promise<T>,
  opts: GlobalKbCallOptions,
  onOpen?: (conn: GlobalKbConnection) => void,
): Promise<T> {
  const settings = opts.settings ?? (await resolveGlobalKbSettings());
  opts.signal?.throwIfAborted();
  const conn = await resolveGlobalKbConnection(settings, haiveDb, {
    connectTimeoutSeconds: opts.connectTimeoutSeconds,
    deadlineMs: opts.deadlineMs,
    signal: opts.signal,
    // Bounded calls must not leave an implicit type-loading query without an awaiter.
    ...(opts.deadlineMs === undefined && !opts.signal ? {} : { fetchTypes: false }),
  });
  onOpen?.(conn);
  try {
    opts.signal?.throwIfAborted();
    return await fn({ conn, settings, signal: opts.signal });
  } catch (err) {
    conn.onError?.(err);
    if (hasPgCode(err, '3D000')) schemaReady.delete(storeKey(settings));
    throw err;
  } finally {
    await conn.close().catch(() => {});
  }
}

/** Open the global KB store, ensure its schema once per process and store, run `fn`, then
 *  close the connection. Mirrors the rag route's open/close-per-call pattern;
 *  used by both the API CRUD route and the worker sync job. The main-db argument stays for
 *  compatibility; internal database creation uses a private client on DATABASE_URL. */
async function runWithGlobalKb<T>(
  haiveDb: Database,
  fn: (ctx: GlobalKbConnectionContext) => Promise<T>,
  opts: GlobalKbCallOptions,
): Promise<T> {
  const { deadlineMs, signal } = opts;
  if (deadlineMs === undefined && !signal) return openAndRun(haiveDb, fn, opts);

  // Both timeout and shutdown invalidate late opens/ensures before they can publish readiness
  // or call fn. The private ensure commits one idempotent step at a time; destroying its pool
  // rolls back the active step, and a retry resumes the rest without poisoning shared waiters.
  const controller = new AbortController();
  let open: GlobalKbConnection | null = null;
  let timer: NodeJS.Timeout | undefined;
  const destroy = (conn: GlobalKbConnection | null): void => {
    void conn?.pg.end({ timeout: 0 }).catch(() => {});
  };
  const forwardAbort = () => controller.abort(signal!.reason);
  signal?.addEventListener('abort', forwardAbort, { once: true });
  if (signal?.aborted) forwardAbort();
  if (deadlineMs !== undefined) {
    timer = setTimeout(() => controller.abort(new GlobalKbDeadlineError(deadlineMs)), deadlineMs);
    timer.unref();
  }
  let rejectAborted!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = () => {
      destroy(open);
      reject(controller.signal.reason);
    };
    controller.signal.addEventListener('abort', rejectAborted, { once: true });
    if (controller.signal.aborted) rejectAborted();
  });
  const work = openAndRun(haiveDb, fn, { ...opts, signal: controller.signal }, (conn) => {
    open = conn;
    if (controller.signal.aborted) destroy(conn);
  });
  try {
    return await Promise.race([work, aborted]);
  } catch (err) {
    rethrowIfGlobalKbTimeout(err);
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
    controller.signal.removeEventListener('abort', rejectAborted);
  }
}

/** Open, ensure and run one store operation with the caller's bounds. */
export function withGlobalKb<T>(
  haiveDb: Database,
  fn: (ctx: GlobalKbContext) => Promise<T>,
  opts: GlobalKbCallOptions = {},
): Promise<T> {
  return runWithGlobalKb(
    haiveDb,
    (ctx) => ensureAndRun(ctx, fn, { ...opts, signal: ctx.signal }),
    opts,
  );
}

/** Bare sibling for probes and width checks: no schema mutation, same deadline and cancellation. */
export function withGlobalKbConnection<T>(
  haiveDb: Database,
  fn: (ctx: GlobalKbConnectionContext) => Promise<T>,
  opts: GlobalKbCallOptions,
): Promise<T> {
  return runWithGlobalKb(haiveDb, fn, opts);
}

/** Retries the identifier backfill of the CURRENT store when this process's ensure of it failed or
 *  stopped early; a converged store is not touched, since its count is a scan the index cannot serve. */
export async function retryOwedGlobalIdentifierBackfill(
  haiveDb: Database,
  opts: GlobalKbCallOptions = {},
): Promise<void> {
  const settings = await resolveGlobalKbSettings();
  const key = storeKey(settings);
  if (!identifierBackfillOwed.has(key)) return;
  await withGlobalKb(
    haiveDb,
    async ({ conn, signal }) => {
      const done = await backfillGlobalIdentifierTsv((run) => conn.pg.begin(run));
      signal?.throwIfAborted();
      noteIdentifierBackfill(key, done);
    },
    globalKbCallOptions({ ...opts, settings }),
  );
}
