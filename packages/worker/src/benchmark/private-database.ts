import { execPath } from 'node:process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnAndCollect } from '../sandbox/docker-runner.js';
import { OWNED_CONNECT_TIMEOUT_MS } from '../sandbox/owned-container.js';
import { assertEndpoint, type EndpointPolicy } from './resource-guards.js';
import type { OwnerIdentity, ResourceJournal } from './resource-owner.js';

/**
 * One freshly migrated core database and one login role per benchmark observation, on a server
 * the controller administers. Imports no module that opens a connection: the SQL access is
 * injected, so the controller decides which server and which session it talks to.
 */

export interface SqlRunner {
  unsafe(text: string): Promise<readonly Record<string, unknown>[]>;
  end(): Promise<void>;
}

export type StoreVerificationCode =
  | 'db_identity'
  | 'db_user'
  | 'db_nonce'
  | 'db_superuser'
  | 'db_server'
  | 'db_sibling_connect'
  | 'redis_unauthenticated'
  | 'redis_auth'
  | 'redis_nonce'
  | 'redis_run_id'
  | 'redis_policy'
  | 'redis_not_fresh'
  | 'redis_forbidden'
  | 'redis_binding';

/** The message names the code and a non-secret fact; never a password or a URL. */
export class StoreVerificationError extends Error {
  readonly code: StoreVerificationCode;
  constructor(code: StoreVerificationCode, fact: string) {
    super(`${code}: ${fact}`);
    this.name = 'StoreVerificationError';
    this.code = code;
  }
}

export interface PrivateDatabase {
  database: string;
  role: string;
  nonce: string;
  /** The server's postmaster start, read at provisioning: a per-server-start identity. */
  startedAt: string;
  /** Carries the generated password: a secret. */
  url: string;
}

export interface PrivateDatabaseHandle {
  database: string;
  role: string;
  nonce: string;
}

const CONNECTION_LIMIT = 20;
const SQL_CONNECT_TIMEOUT_S = OWNED_CONNECT_TIMEOUT_MS / 1000;
/** One provision, verify or teardown statement; postgres.js has no query limit of its own. */
const SQL_QUERY_TIMEOUT_S = 60;
const NAME = /^bench_(core|role)_[0-9a-f]{20}$/;
const RAG_DATABASE_NAME = /^bench_rag_[0-9a-f]{20}$/;
const RAG_ROLE_NAME = /^bench_rag_ro_[0-9a-f]{20}$/;
const HEX = /^[0-9a-f]+$/;
const CATALOG_NAME = /^[A-Za-z0-9_]{1,63}$/;
const NONCE_PREFIX = 'haive.benchmark.nonce=';
const STARTED_SQL = `pg_catalog.to_char(pg_catalog.pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

const quote = (name: string): string => `"${name}"`;
const lit = (value: string): string => `'${value}'`;

function assertName(name: string, kind: 'core' | 'role'): void {
  if (!NAME.test(name) || name.split('_')[1] !== kind) {
    throw new Error(`refusing a malformed ${kind} identifier`);
  }
}
function assertHex(value: string, what: string): void {
  if (!HEX.test(value)) throw new Error(`refusing a non-hex ${what}`);
}

export function privateDatabaseNames(identity: Pick<OwnerIdentity, 'observation'>): {
  database: string;
  role: string;
} {
  const hex = identity.observation.replace(/-/g, '').slice(0, 20);
  return { database: `bench_core_${hex}`, role: `bench_role_${hex}` };
}

/** Rows that name a database the role can CONNECT to besides its own. */
const offendersSql = (database: string, role: string): string =>
  `SELECT d.datname FROM pg_database d WHERE d.datallowconn AND d.datname <> ${lit(database)} ` +
  `AND has_database_privilege(${lit(role)}, d.oid, 'CONNECT')`;

async function offenders(admin: SqlRunner, database: string, role: string): Promise<string[]> {
  const rows = await admin.unsafe(offendersSql(database, role));
  return rows.map((r) => String(r.datname));
}

/** The retrieval store's database and read-only role: the same 20 hex as the core names. */
export function privateRagNames(identity: Pick<OwnerIdentity, 'observation'>): {
  database: string;
  role: string;
} {
  const hex = identity.observation.replace(/-/g, '').slice(0, 20);
  return { database: `bench_rag_${hex}`, role: `bench_rag_ro_${hex}` };
}

export function assertRagNames(names: { database: string; role: string }): void {
  if (!RAG_DATABASE_NAME.test(names.database) || !RAG_ROLE_NAME.test(names.role)) {
    throw new Error('refusing a malformed rag identifier');
  }
}

/** Throws `db_sibling_connect` when the role can reach another database; on a disposable server it first revokes PUBLIC CONNECT on each. */
export async function assertNoSiblingConnect(
  admin: SqlRunner,
  database: string,
  role: string,
  disposableServer: boolean,
): Promise<void> {
  let bad = await offenders(admin, database, role);
  if (bad.length > 0 && disposableServer) {
    for (const name of bad) {
      if (!CATALOG_NAME.test(name)) {
        throw new StoreVerificationError('db_sibling_connect', 'a database name is not plain');
      }
    }
    for (const name of bad) {
      await admin.unsafe(`REVOKE CONNECT ON DATABASE ${quote(name)} FROM PUBLIC`);
    }
    bad = await offenders(admin, database, role);
  }
  if (bad.length > 0) {
    throw new StoreVerificationError(
      'db_sibling_connect',
      `the role can connect to: ${bad.join(', ')}`,
    );
  }
}

export async function openSqlRunner(url: string): Promise<SqlRunner> {
  const { createDatabase } = await import('@haive/database');
  const bounded = new URL(url);
  bounded.searchParams.set('connect_timeout', String(SQL_CONNECT_TIMEOUT_S));
  bounded.searchParams.set('query_timeout', String(SQL_QUERY_TIMEOUT_S));
  const client = createDatabase(bounded.toString()).$client;
  return {
    unsafe: async (text) => await client.unsafe(text),
    end: async () => {
      await client.end({ timeout: 5 });
    },
  };
}

export async function provisionPrivateDatabase(opts: {
  admin: SqlRunner;
  identity: OwnerIdentity;
  endpoint: { host: string; port: number };
  disposableServer: boolean;
  /** The live endpoints this server must not be: checked before any statement, whatever `disposableServer` says. */
  endpointPolicy: EndpointPolicy;
  journal?: ResourceJournal;
  random?: (bytes: number) => string;
}): Promise<PrivateDatabase> {
  const { admin, identity, endpoint, disposableServer, journal } = opts;
  const random = opts.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const { database, role } = privateDatabaseNames(identity);
  const password = random(24);
  const nonce = random(16);
  assertName(database, 'core');
  assertName(role, 'role');
  assertHex(password, 'password');
  assertHex(nonce, 'nonce');
  const marker = lit(`${NONCE_PREFIX}${nonce}`);
  const handle = { database, role, nonce };
  const endpointUrl = `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${
    endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host
  }:${endpoint.port}/${database}`;
  await assertEndpoint(endpointUrl, opts.endpointPolicy);
  await journal?.intend('role', role, 'db', { nonce });
  await journal?.intend('database', database, 'db', { nonce });

  try {
    // One call, one implicit transaction: the role exists with its marker or not at all. The
    // role cannot comment on itself (it lacks CREATEROLE), so only the admin can change the marker.
    await admin.unsafe(
      `CREATE ROLE ${quote(role)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ` +
        `NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${CONNECTION_LIMIT} PASSWORD ${lit(password)}; ` +
        `COMMENT ON ROLE ${quote(role)} IS ${marker}`,
    );
    await journal?.created(role);
    // CREATE and DROP DATABASE refuse a multi-statement query, so each is its own call.
    await admin.unsafe(
      `CREATE DATABASE ${quote(database)} OWNER ${quote(role)} CONNECTION LIMIT ${CONNECTION_LIMIT}`,
    );
    await journal?.created(database);
    await admin.unsafe(`REVOKE ALL ON DATABASE ${quote(database)} FROM PUBLIC`);
    await admin.unsafe(`GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(role)}`);

    const started = await admin.unsafe(`SELECT ${STARTED_SQL} AS started`);
    const startedAt = String(started[0]?.started ?? '');
    if (startedAt === '') throw new Error('the server returned no start time');

    const flags = await admin.unsafe(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin ` +
        `FROM pg_roles WHERE rolname = ${lit(role)}`,
    );
    const f = flags[0];
    if (
      !f ||
      f.rolsuper !== false ||
      f.rolcreatedb !== false ||
      f.rolcreaterole !== false ||
      f.rolreplication !== false ||
      f.rolbypassrls !== false ||
      f.rolcanlogin !== true
    ) {
      throw new StoreVerificationError('db_superuser', 'the role has unexpected privilege flags');
    }
    const members = await admin.unsafe(
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member = ` +
        `(SELECT oid FROM pg_roles WHERE rolname = ${lit(role)})`,
    );
    if (Number(members[0]?.n) !== 0) {
      throw new StoreVerificationError('db_superuser', 'the role has memberships');
    }

    await assertNoSiblingConnect(admin, database, role, disposableServer);

    return { database, role, nonce, startedAt, url: endpointUrl };
  } catch (error) {
    await teardownPrivateDatabase(admin, handle);
    throw error;
  }
}

export async function verifyPrivateDatabase(
  sql: SqlRunner,
  expected: { database: string; role: string; nonce: string; startedAt: string },
): Promise<void> {
  // The role owns its database and can create objects and set its own search_path, and the runner
  // is a pool, so a session setting is not enough: every name resolves from pg_catalog explicitly.
  const rows = await sql.unsafe(
    `SELECT pg_catalog.current_database() AS db, current_user AS usr, session_user AS su, ` +
      `pg_catalog.current_setting('is_superuser') AS su_flag, ` +
      `pg_catalog.shobj_description((SELECT oid FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) current_user), 'pg_authid') AS nonce, ` +
      `${STARTED_SQL} AS started`,
  );
  const r = rows[0];
  if (!r || r.db !== expected.database) {
    throw new StoreVerificationError('db_identity', 'connected to another database');
  }
  if (r.usr !== expected.role || r.su !== expected.role) {
    throw new StoreVerificationError('db_user', 'connected as another role');
  }
  if (r.nonce !== `${NONCE_PREFIX}${expected.nonce}`) {
    throw new StoreVerificationError('db_nonce', 'the role carries another nonce');
  }
  if (r.su_flag !== 'off') {
    throw new StoreVerificationError('db_superuser', 'the session is a superuser');
  }
  if (r.started !== expected.startedAt) {
    throw new StoreVerificationError('db_server', 'another server instance');
  }
  const bad = await sql.unsafe(
    `SELECT d.datname FROM pg_catalog.pg_database d WHERE d.datallowconn ` +
      `AND d.datname OPERATOR(pg_catalog.<>) pg_catalog.current_database() ` +
      `AND pg_catalog.has_database_privilege(current_user, d.oid, 'CONNECT')`,
  );
  if (bad.length > 0) {
    throw new StoreVerificationError(
      'db_sibling_connect',
      `the role can connect to: ${bad.map((b) => String(b.datname)).join(', ')}`,
    );
  }
}

export interface MigrateDeps {
  installId: string;
  spawn?: typeof spawnAndCollect;
  timeoutMs?: number;
}

export async function migratePrivateDatabase(
  db: PrivateDatabase,
  deps: MigrateDeps,
): Promise<{ applied: number }> {
  const spawn = deps.spawn ?? spawnAndCollect;
  const script = fileURLToPath(new URL('migrate/index.js', import.meta.resolve('@haive/database')));
  const commandEnv = { PATH: process.env.PATH ?? '', DATABASE_URL: db.url };
  const r = await spawn(execPath, [script], {
    timeoutMs: deps.timeoutMs ?? 120_000,
    supervision: { installId: deps.installId, commandEnv },
  });
  if (r.exitCode !== 0) {
    throw new Error(`migrate exited with ${r.exitCode ?? 'no exit code'}`);
  }
  for (const line of r.stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { event?: string; applied?: number };
      if (event.event === 'done' && typeof event.applied === 'number') {
        return { applied: event.applied };
      }
    } catch {
      /* a line that is not JSON is not an event */
    }
  }
  throw new Error('migrate reported no done event');
}

/**
 * Never throws. The role is ours iff its comment is the marker, the database iff it exists and the
 * marked role owns it; anything else is left alone and reported `unknown`.
 */
export async function teardownPrivateDatabase(
  admin: SqlRunner,
  handle: PrivateDatabaseHandle,
): Promise<{ database: 'absent' | 'unknown'; role: 'absent' | 'unknown' }> {
  const result = {
    database: 'unknown' as 'absent' | 'unknown',
    role: 'unknown' as 'absent' | 'unknown',
  };
  try {
    assertName(handle.database, 'core');
    assertName(handle.role, 'role');
    assertHex(handle.nonce, 'nonce');
  } catch {
    return result;
  }
  const { database, role, nonce } = handle;
  const marker = `${NONCE_PREFIX}${nonce}`;
  const attempt = async (text: string): Promise<readonly Record<string, unknown>[] | undefined> => {
    try {
      return await admin.unsafe(text);
    } catch {
      return undefined;
    }
  };

  const roleRows = await attempt(
    `SELECT shobj_description(oid, 'pg_authid') AS c FROM pg_roles WHERE rolname = ${lit(role)}`,
  );
  const dbRows = await attempt(
    `SELECT r.rolname AS owner FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba ` +
      `WHERE d.datname = ${lit(database)}`,
  );
  if (dbRows === undefined || roleRows === undefined) return result;
  const roleOurs = roleRows.length > 0 && roleRows[0]!.c === marker;
  const dbOurs = roleOurs && dbRows.length > 0 && dbRows[0]!.owner === role;

  if (dbOurs) {
    await attempt(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${lit(database)} ` +
        `AND usename = ${lit(role)} AND pid <> pg_backend_pid()`,
    );
    await attempt(`ALTER DATABASE ${quote(database)} WITH IS_TEMPLATE false`);
    await attempt(`ALTER DATABASE ${quote(database)} WITH ALLOW_CONNECTIONS false`);
    await attempt(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
  }
  if (roleOurs) await attempt(`DROP ROLE IF EXISTS ${quote(role)}`);

  const dbAfter = await attempt(`SELECT 1 FROM pg_database WHERE datname = ${lit(database)}`);
  const roleAfter = await attempt(`SELECT 1 FROM pg_roles WHERE rolname = ${lit(role)}`);
  if (dbAfter !== undefined && dbAfter.length === 0) result.database = 'absent';
  if (roleAfter !== undefined && roleAfter.length === 0) result.role = 'absent';
  return result;
}

/**
 * Tears down what the journal names, by exact name and only after the marker check. Entries are
 * marked `removed` when both objects are gone; anything else stays `unverified`. Never throws.
 */
export async function teardownJournalledDatabases(
  admin: SqlRunner,
  journal: ResourceJournal,
): Promise<'verified' | 'unverified'> {
  const entries = journal.entries().filter((e) => e.kind === 'database' || e.kind === 'role');
  if (entries.length === 0) return 'verified';
  const mark = async (status: 'removed' | 'unverified'): Promise<void> => {
    for (const e of entries) await journal.mark(e.name, status).catch(() => undefined);
  };
  const names = privateDatabaseNames(journal.identity);
  const nonces = new Set(entries.map((e) => e.nonce));
  const [nonce] = nonces;
  const fits =
    nonces.size === 1 &&
    nonce !== undefined &&
    entries.every((e) => e.name === (e.kind === 'role' ? names.role : names.database));
  if (!fits) {
    await mark('unverified');
    return 'unverified';
  }
  const gone = await teardownPrivateDatabase(admin, { ...names, nonce });
  const verified = gone.database === 'absent' && gone.role === 'absent';
  await mark(verified ? 'removed' : 'unverified');
  return verified ? 'verified' : 'unverified';
}

/** The `extra` step of an observation scope that removes the journalled database and role. */
export const journalledDatabaseStep = (
  admin: SqlRunner,
): {
  name: string;
  run: (scope: { journal: ResourceJournal }) => Promise<'verified' | 'unverified'>;
} => ({
  name: 'database',
  run: (scope) => teardownJournalledDatabases(admin, scope.journal),
});
