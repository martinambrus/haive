import { randomBytes } from 'node:crypto';
import { RAG_TABLE, type RagConnection } from '@haive/shared/rag';
import {
  assertNoSiblingConnect,
  assertRagNames,
  openSqlRunner,
  privateRagNames,
  type SqlRunner,
} from './private-database.js';
import { assertEndpoint, type EndpointPolicy } from './resource-guards.js';
import type { OwnerIdentity } from './resource-owner.js';
import { restoreLexicalStore } from './retrieval-restore.js';

/**
 * The lexical store the retrieval service reads: a database and a read-only login role inside the
 * observation's private Postgres. Imports no module that opens a connection; the SQL access is
 * injected. There is no teardown: the database and role die with the container the journal owns.
 */

export type RetrievalStoreCode =
  'store_provision_failed' | 'store_restore_failed' | 'store_role_unsafe' | 'store_not_read_only';

/** The message is the code alone: never SQL text, a password or a URL, and no cause is chained. */
export class RetrievalStoreError extends Error {
  readonly code: RetrievalStoreCode;
  readonly proofDetail = 'store_unreachable';
  constructor(code: RetrievalStoreCode) {
    super(code);
    this.name = 'RetrievalStoreError';
    this.code = code;
  }
}

export const RETRIEVAL_STORE_CONNECTION_LIMIT = 20;
/** The lexical branch never reads the vector width; the value only completes the connection shape. */
export const RETRIEVAL_STORE_DIMENSIONS = 8;
const CONNECT_TIMEOUT_S = 5;
const CLOSE_TIMEOUT_S = 5;
const HEX = /^[0-9a-f]+$/;

const quote = (name: string): string => `"${name}"`;
const lit = (value: string): string => `'${value}'`;
const hostPart = (a: { host: string; port: number }): string =>
  `${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`;

export async function openRagConnection(url: string): Promise<RagConnection> {
  const { createDatabase } = await import('@haive/database');
  const bounded = new URL(url);
  bounded.searchParams.set('connect_timeout', String(CONNECT_TIMEOUT_S));
  const client = createDatabase(bounded.toString()).$client;
  return {
    mode: 'internal',
    pg: client,
    embeddingDimensions: RETRIEVAL_STORE_DIMENSIONS,
    close: async () => {
      await client.end({ timeout: CLOSE_TIMEOUT_S });
    },
  };
}

/** The admin url carries a password; it is parsed here and never copied into a message. */
export function ragConnectionOpener(
  adminUrl: string,
): (database: string) => Promise<RagConnection> {
  return (database) => {
    const target = new URL(adminUrl);
    target.pathname = `/${database}`;
    return openRagConnection(target.toString());
  };
}

export interface RetrievalStore {
  database: string;
  role: string;
  /** The role's generated password: a secret. */
  password: string;
  rows: number;
  /** The role's url without its password, for the address the retrieval process reaches. */
  storeUrl(address: { host: string; port: number }): string;
}

async function phase<T>(code: RetrievalStoreCode, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RetrievalStoreError) throw error;
    throw new RetrievalStoreError(code);
  }
}

/**
 * The built-in large-object creators PostgreSQL leaves executable by PUBLIC. `lo_put`, `lowrite`,
 * `lo_open` and `lo_unlink` are not listed: they need an existing object, which a fresh role neither
 * owns nor holds a grant on. `lo_import` and `lo_export` are not PUBLIC-executable.
 */
const LARGE_OBJECT_CREATORS = [
  'pg_catalog.lo_create(pg_catalog.oid)',
  'pg_catalog.lo_creat(pg_catalog.int4)',
  'pg_catalog.lo_from_bytea(pg_catalog.oid, pg_catalog.bytea)',
] as const;

const flagsOk = (f: Record<string, unknown> | undefined): boolean =>
  !!f &&
  f.rolsuper === false &&
  f.rolcreatedb === false &&
  f.rolcreaterole === false &&
  f.rolreplication === false &&
  f.rolbypassrls === false &&
  f.rolcanlogin === true;

/** Proves, as the role itself, who it is, what it can reach and that it cannot write. */
export async function verifyRetrievalStoreRole(
  sql: SqlRunner,
  expected: { database: string; role: string },
): Promise<void> {
  const unsafe = (): never => {
    throw new RetrievalStoreError('store_role_unsafe');
  };
  const rows = await phase('store_role_unsafe', () =>
    sql.unsafe(
      `SELECT pg_catalog.current_database() AS db, current_user AS usr, session_user AS su, ` +
        `pg_catalog.current_setting('is_superuser') AS su_flag`,
    ),
  );
  const r = rows[0];
  if (!r || r.db !== expected.database) unsafe();
  if (r!.usr !== expected.role || r!.su !== expected.role) unsafe();
  if (r!.su_flag !== 'off') unsafe();
  const bad = await phase('store_role_unsafe', () =>
    sql.unsafe(
      `SELECT d.datname FROM pg_catalog.pg_database d WHERE d.datallowconn ` +
        `AND d.datname OPERATOR(pg_catalog.<>) pg_catalog.current_database() ` +
        `AND pg_catalog.has_database_privilege(current_user, d.oid, 'CONNECT')`,
    ),
  );
  if (bad.length > 0) unsafe();

  const table = `public.${RAG_TABLE}`;
  const has = (priv: string, alias: string): string =>
    `pg_catalog.has_table_privilege(current_user, ${lit(table)}, ${lit(priv)}) AS ${alias}`;
  const privileges = await phase('store_not_read_only', () =>
    sql.unsafe(
      `SELECT ${has('SELECT', 'sel')}, ${has('INSERT', 'ins')}, ${has('UPDATE', 'upd')}, ` +
        `${has('DELETE', 'del')}, ${has('TRUNCATE', 'trunc')}, ${has('REFERENCES', 'refs')}, ` +
        `${has('TRIGGER', 'trig')}, ` +
        `pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create, ` +
        `pg_catalog.has_database_privilege(current_user, pg_catalog.current_database(), 'CREATE') AS db_create, ` +
        `pg_catalog.has_database_privilege(current_user, pg_catalog.current_database(), 'TEMPORARY') AS db_temp`,
    ),
  );
  const p = privileges[0];
  const wanted: Record<string, boolean> = {
    sel: true,
    ins: false,
    upd: false,
    del: false,
    trunc: false,
    refs: false,
    trig: false,
    schema_create: false,
    db_create: false,
    db_temp: false,
  };
  for (const [key, value] of Object.entries(wanted)) {
    if (!p || p[key] !== value) throw new RetrievalStoreError('store_not_read_only');
  }
  const creators = await phase('store_not_read_only', () =>
    sql.unsafe(
      `SELECT f FROM (VALUES ${LARGE_OBJECT_CREATORS.map((f) => `(${lit(f)})`).join(', ')}) AS t(f) ` +
        `WHERE pg_catalog.has_function_privilege(current_user, t.f, 'EXECUTE')`,
    ),
  );
  if (creators.length > 0) throw new RetrievalStoreError('store_not_read_only');
}

/** Every failure is a `RetrievalStoreError`; no statement runs before the names and endpoint pass. */
export async function provisionRetrievalStore(opts: {
  admin: SqlRunner;
  identity: OwnerIdentity;
  endpoint: { host: string; port: number };
  disposableServer: boolean;
  endpointPolicy: EndpointPolicy;
  corpus: Parameters<typeof restoreLexicalStore>[0]['corpus'];
  snapshot: Parameters<typeof restoreLexicalStore>[0]['snapshot'];
  treeBefore: Parameters<typeof restoreLexicalStore>[0]['treeBefore'];
  repositoryId: string;
  openDatabase: (database: string) => Promise<RagConnection>;
  connect?: (url: string) => Promise<SqlRunner>;
  restore?: typeof restoreLexicalStore;
  random?: (bytes: number) => string;
}): Promise<RetrievalStore> {
  const { admin, endpoint } = opts;
  const random = opts.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const connect = opts.connect ?? openSqlRunner;
  const restore = opts.restore ?? restoreLexicalStore;
  const { database, role } = privateRagNames(opts.identity);
  const password = random(24);

  await phase('store_provision_failed', async () => {
    assertRagNames({ database, role });
    if (!HEX.test(password)) throw new Error('refusing a non-hex password');
    await assertEndpoint(
      `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${hostPart(endpoint)}/${database}`,
      opts.endpointPolicy,
    );
    await admin.unsafe(
      `CREATE ROLE ${quote(role)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ` +
        `NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${RETRIEVAL_STORE_CONNECTION_LIMIT} PASSWORD ${lit(password)}`,
    );
    // Owned by the admin, so the role can never alter or grant on what it reads.
    await admin.unsafe(
      `CREATE DATABASE ${quote(database)} CONNECTION LIMIT ${RETRIEVAL_STORE_CONNECTION_LIMIT}`,
    );
    await admin.unsafe(`REVOKE ALL ON DATABASE ${quote(database)} FROM PUBLIC`);
    await admin.unsafe(`GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(role)}`);
  });

  await phase('store_role_unsafe', async () => {
    const flags = await admin.unsafe(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin ` +
        `FROM pg_roles WHERE rolname = ${lit(role)}`,
    );
    if (!flagsOk(flags[0])) throw new RetrievalStoreError('store_role_unsafe');
    const members = await admin.unsafe(
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member = ` +
        `(SELECT oid FROM pg_roles WHERE rolname = ${lit(role)})`,
    );
    if (Number(members[0]?.n) !== 0) throw new RetrievalStoreError('store_role_unsafe');
    await assertNoSiblingConnect(admin, database, role, opts.disposableServer);
    // The core role must stay out: the child verifies it has no sibling CONNECT.
    const others = await admin.unsafe(
      `SELECT r.rolname FROM pg_roles r CROSS JOIN pg_database d WHERE d.datname = ${lit(database)} ` +
        `AND r.rolcanlogin AND NOT r.rolsuper AND r.rolname <> ${lit(role)} ` +
        `AND has_database_privilege(r.oid, d.oid, 'CONNECT')`,
    );
    if (others.length > 0) throw new RetrievalStoreError('store_role_unsafe');
  });

  const conn = await phase('store_restore_failed', () => opts.openDatabase(database));
  let rows: number;
  try {
    rows = await phase('store_restore_failed', async () => {
      const restored = await restore({
        admin: conn,
        corpus: opts.corpus,
        snapshot: opts.snapshot,
        treeBefore: opts.treeBefore,
        repositoryId: opts.repositoryId,
      });
      return restored.rows;
    });
    // Only after the restore: the table exists and the restore's own statements ran as the admin.
    await phase('store_provision_failed', async () => {
      await conn.pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${quote(role)}`);
      await conn.pg.unsafe(`GRANT SELECT ON ${RAG_TABLE} TO ${quote(role)}`);
      // PUBLIC may create large objects; the read-only role must not fill the scratch database.
      for (const fn of LARGE_OBJECT_CREATORS) {
        await conn.pg.unsafe(`REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC`);
      }
    });
  } finally {
    await conn.close().catch(() => undefined);
  }

  const roleUrl = `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${hostPart(endpoint)}/${database}`;
  const sql = await phase('store_provision_failed', () => connect(roleUrl));
  try {
    await verifyRetrievalStoreRole(sql, { database, role });
  } catch (error) {
    throw error instanceof RetrievalStoreError
      ? error
      : new RetrievalStoreError('store_role_unsafe');
  } finally {
    await sql.end().catch(() => undefined);
  }

  return {
    database,
    role,
    password,
    rows,
    storeUrl: (address) =>
      `postgres://${encodeURIComponent(role)}@${hostPart(address)}/${database}`,
  };
}
