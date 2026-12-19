import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { RagConnection } from '@haive/shared/rag';
import {
  StoreVerificationError,
  assertNoSiblingConnect,
  assertRagNames,
  privateDatabaseNames,
  privateRagNames,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import {
  RETRIEVAL_STORE_CONNECTION_LIMIT,
  RETRIEVAL_STORE_DIMENSIONS,
  RetrievalStoreError,
  openRagConnection,
  provisionRetrievalStore,
  ragConnectionOpener,
  verifyRetrievalStoreRole,
} from '../src/benchmark/retrieval-store.js';
import { resolveIdentity, type OwnerIdentity } from '../src/benchmark/resource-owner.js';
import type { EndpointPolicy } from '../src/benchmark/resource-guards.js';

type Row = Record<string, unknown>;
type Rule = { match: RegExp; rows?: Row[]; error?: Error };

const identity = (): OwnerIdentity =>
  resolveIdentity(
    { owner: 't867-p6', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
const endpoint = { host: '127.0.0.1', port: 55432 };
const policy: EndpointPolicy = { forbidden: [], resolve: async () => [] };
const MARK = `marker${randomBytes(6).toString('hex')}`;
const PASSWORD = 'ab'.repeat(24);
const fixedRandom = (n: number): string => 'ab'.repeat(n);

const goodFlags: Rule = {
  match: /rolcreatedb/,
  rows: [
    {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      rolcanlogin: true,
    },
  ],
};
const adminRules = (over: Rule[] = []): Rule[] => [
  ...over,
  goodFlags,
  { match: /pg_auth_members/, rows: [{ n: 0 }] },
  { match: /datallowconn/, rows: [] },
  { match: /r\.rolcanlogin/, rows: [] },
];
const goodPrivileges = {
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
const roleRules = (names: { database: string; role: string }, over: Rule[] = []): Rule[] => [
  ...over,
  {
    match: /su_flag/,
    rows: [{ db: names.database, usr: names.role, su: names.role, su_flag: 'off' }],
  },
  { match: /datallowconn/, rows: [] },
  { match: /has_table_privilege/, rows: [goodPrivileges] },
  { match: /has_function_privilege/, rows: [] },
];

function fakeRunner(tag: string, order: string[], rules: Rule[]): SqlRunner & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    async unsafe(text) {
      log.push(text);
      order.push(`${tag}|${text}`);
      const rule = rules.find((r) => r.match.test(text));
      if (rule?.error) throw rule.error;
      return rule?.rows ?? [];
    },
    async end() {
      order.push(`${tag}|end`);
    },
  };
}

function fakeConnection(order: string[], over: Rule[] = []) {
  const runner = fakeRunner('conn', order, over);
  let closed = 0;
  const conn = {
    mode: 'internal',
    pg: { unsafe: runner.unsafe },
    embeddingDimensions: RETRIEVAL_STORE_DIMENSIONS,
    close: async () => {
      closed++;
      order.push('conn|close');
    },
  } as unknown as RagConnection;
  return { conn, runner, closed: () => closed };
}

interface Setup {
  adminRules?: Rule[];
  roleRulesOver?: Rule[];
  connRules?: Rule[];
  restoreError?: Error;
  openError?: Error;
  connectError?: Error;
  disposableServer?: boolean;
  random?: (n: number) => string;
  endpointPolicy?: EndpointPolicy;
  id?: OwnerIdentity;
}

async function run(s: Setup = {}) {
  const id = s.id ?? identity();
  const names = privateRagNames(id);
  const order: string[] = [];
  const admin = fakeRunner('admin', order, adminRules(s.adminRules));
  const role = fakeRunner('role', order, roleRules(names, s.roleRulesOver));
  const connection = fakeConnection(order, s.connRules);
  const restoreArgs: Record<string, unknown>[] = [];
  const connectUrls: string[] = [];
  const opened: string[] = [];
  const call = () =>
    provisionRetrievalStore({
      admin,
      identity: id,
      endpoint,
      disposableServer: s.disposableServer ?? false,
      endpointPolicy: s.endpointPolicy ?? policy,
      corpus: { corpus: true } as never,
      snapshot: { snapshot: true } as never,
      treeBefore: { hash: 'tree' } as never,
      repositoryId: 'repo-1',
      openDatabase: async (database) => {
        opened.push(database);
        order.push('open');
        if (s.openError) throw s.openError;
        return connection.conn;
      },
      connect: async (url) => {
        connectUrls.push(url);
        order.push('connect');
        if (s.connectError) throw s.connectError;
        return role;
      },
      restore: (async (input: Record<string, unknown>) => {
        restoreArgs.push(input);
        order.push('restore');
        if (s.restoreError) throw s.restoreError;
        return { textConfig: 'haive_english_verbatim_v1', rows: 7 };
      }) as never,
      random: s.random ?? fixedRandom,
    });
  return { id, names, order, admin, role, connection, restoreArgs, connectUrls, opened, call };
}

async function failureOf(p: Promise<unknown>): Promise<RetrievalStoreError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RetrievalStoreError);
    return e as RetrievalStoreError;
  }
  throw new Error('expected a throw');
}

describe('privateRagNames', () => {
  it('shares the 20 hex of the core names and stays distinct from them', () => {
    const id = identity();
    const hex = id.observation.replace(/-/g, '').slice(0, 20);
    const rag = privateRagNames(id);
    expect(rag).toEqual({ database: `bench_rag_${hex}`, role: `bench_rag_ro_${hex}` });
    const core = privateDatabaseNames(id);
    expect(new Set([rag.database, rag.role, core.database, core.role]).size).toBe(4);
    expect(() => assertRagNames(rag)).not.toThrow();
  });

  it('refuses a malformed or crossed name', () => {
    const rag = privateRagNames(identity());
    expect(() => assertRagNames({ ...rag, database: 'bench_rag_x"; DROP' })).toThrow(/malformed/);
    expect(() => assertRagNames({ ...rag, role: 'bench_rag_ro_xyz' })).toThrow(/malformed/);
    expect(() => assertRagNames({ database: rag.role, role: rag.database })).toThrow(/malformed/);
    expect(() =>
      assertRagNames({ ...rag, database: privateDatabaseNames(identity()).database }),
    ).toThrow(/malformed/);
  });
});

describe('assertNoSiblingConnect', () => {
  const sibling = (n: string): Rule => ({ match: /datallowconn/, rows: [{ datname: n }] });

  it('passes when the role reaches nothing else', async () => {
    const sql = fakeRunner('a', [], []);
    await expect(assertNoSiblingConnect(sql, 'db1', 'r1', false)).resolves.toBeUndefined();
    expect(sql.log).toHaveLength(1);
  });

  it('throws db_sibling_connect on a shared server without revoking', async () => {
    const sql = fakeRunner('a', [], [sibling('other')]);
    const e = await assertNoSiblingConnect(sql, 'db1', 'r1', false).catch((x) => x);
    expect(e).toBeInstanceOf(StoreVerificationError);
    expect(e.code).toBe('db_sibling_connect');
    expect(sql.log.some((s) => /REVOKE/.test(s))).toBe(false);
  });

  it('revokes PUBLIC connect on a disposable server and re-checks', async () => {
    let calls = 0;
    const sql: SqlRunner & { log: string[] } = {
      log: [],
      async unsafe(text) {
        this.log.push(text);
        if (/datallowconn/.test(text)) return calls++ === 0 ? [{ datname: 'other' }] : [];
        return [];
      },
      async end() {},
    };
    await expect(assertNoSiblingConnect(sql, 'db1', 'r1', true)).resolves.toBeUndefined();
    expect(sql.log.some((s) => /REVOKE CONNECT ON DATABASE "other" FROM PUBLIC/.test(s))).toBe(
      true,
    );
  });

  it('refuses a database name that is not plain before revoking', async () => {
    const sql = fakeRunner('a', [], [sibling('we"ird')]);
    const e = await assertNoSiblingConnect(sql, 'db1', 'r1', true).catch((x) => x);
    expect(e.code).toBe('db_sibling_connect');
    expect(sql.log.some((s) => /REVOKE/.test(s))).toBe(false);
  });
});

describe('provisionRetrievalStore', () => {
  it('provisions in order and returns the store without a password in its url', async () => {
    const h = await run();
    const store = await h.call();
    const { database, role } = h.names;
    expect(store.database).toBe(database);
    expect(store.role).toBe(role);
    expect(store.rows).toBe(7);
    expect(store.password).toMatch(/^[0-9a-f]{48}$/);
    expect(store.password).toBe(PASSWORD);

    const verbs = h.admin.log.map((s) => s.split(/\s+/).slice(0, 2).join(' '));
    expect(verbs.slice(0, 4)).toEqual([
      'CREATE ROLE',
      'CREATE DATABASE',
      'REVOKE ALL',
      'GRANT CONNECT',
    ]);
    expect(h.admin.log[0]).toContain(
      `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${RETRIEVAL_STORE_CONNECTION_LIMIT}`,
    );
    expect(h.admin.log[2]).toBe(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
    expect(h.admin.log[3]).toBe(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
    for (const s of h.admin.log) expect(s.trim().replace(/;$/, '')).not.toContain(';');

    const url = new URL(store.storeUrl({ host: '10.0.0.5', port: 6543 }));
    expect(url.username).toBe(role);
    expect(url.password).toBe('');
    expect(url.host).toBe('10.0.0.5:6543');
    expect(url.pathname).toBe(`/${database}`);
    expect(store.storeUrl({ host: '::1', port: 5 })).toContain('@[::1]:5/');

    const roleUrl = new URL(h.connectUrls[0]!);
    expect(roleUrl.username).toBe(role);
    expect(roleUrl.password).toBe(PASSWORD);
    expect(roleUrl.host).toBe('127.0.0.1:55432');
    expect(roleUrl.pathname).toBe(`/${database}`);
  });

  it('generates a random password when none is injected', async () => {
    const h = await run();
    const store = await provisionRetrievalStore({
      admin: h.admin,
      identity: h.id,
      endpoint,
      disposableServer: false,
      endpointPolicy: policy,
      corpus: {} as never,
      snapshot: {} as never,
      treeBefore: {} as never,
      repositoryId: 'r',
      openDatabase: async () => h.connection.conn,
      connect: async () => h.role,
      restore: (async () => ({ textConfig: 'x', rows: 1 })) as never,
    });
    expect(store.password).toMatch(/^[0-9a-f]{48}$/);
    expect(store.password).not.toBe(PASSWORD);
  });

  it('refuses an injected identifier before any statement', async () => {
    const h = await run({ id: { ...identity(), observation: 'x"; DROP' } });
    const e = await failureOf(h.call());
    expect(e.code).toBe('store_provision_failed');
    expect(h.order).toEqual([]);
  });

  it('refuses a forbidden endpoint before the first statement', async () => {
    const h = await run({
      endpointPolicy: {
        forbidden: [{ host: endpoint.host, port: endpoint.port }],
        resolve: async () => [],
      },
    });
    const e = await failureOf(h.call());
    expect(e.code).toBe('store_provision_failed');
    expect(h.order).toEqual([]);
  });

  it('refuses a non-hex password before any statement', async () => {
    const h = await run({ random: () => 'zz' });
    const e = await failureOf(h.call());
    expect(e.code).toBe('store_provision_failed');
    expect(h.order).toEqual([]);
  });

  it('creates the database for the admin, never for the role', async () => {
    const h = await run();
    await h.call();
    const create = h.admin.log.find((s) => s.startsWith('CREATE DATABASE'))!;
    expect(create).not.toContain(h.names.role);
    expect(create).not.toMatch(/\bOWNER\b/);
  });

  it('grants exactly connect, schema usage and table select, and only after the restore', async () => {
    const h = await run();
    await h.call();
    const all = [...h.admin.log, ...h.connection.runner.log, ...h.role.log];
    const naming = all.filter((s) => s.includes(`"${h.names.role}"`));
    const grants = naming.filter((s) => !/^CREATE ROLE/.test(s));
    expect(grants.sort()).toEqual(
      [
        `GRANT CONNECT ON DATABASE "${h.names.database}" TO "${h.names.role}"`,
        'GRANT SELECT ON ai_rag_embeddings TO "' + h.names.role + '"',
        'GRANT USAGE ON SCHEMA public TO "' + h.names.role + '"',
      ].sort(),
    );
    expect(h.admin.log.some((s) => /GRANT (USAGE|SELECT)/.test(s))).toBe(false);
    expect(h.connection.runner.log).toEqual([
      `GRANT USAGE ON SCHEMA public TO "${h.names.role}"`,
      `GRANT SELECT ON ai_rag_embeddings TO "${h.names.role}"`,
      'REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(pg_catalog.oid) FROM PUBLIC',
      'REVOKE EXECUTE ON FUNCTION pg_catalog.lo_creat(pg_catalog.int4) FROM PUBLIC',
      'REVOKE EXECUTE ON FUNCTION pg_catalog.lo_from_bytea(pg_catalog.oid, pg_catalog.bytea) FROM PUBLIC',
    ]);
    expect(all.some((s) => /DEFAULT PRIVILEGES|\bALL\b.*TO "bench_rag_ro/.test(s))).toBe(false);
    const at = (needle: string) => h.order.findIndex((s) => s.includes(needle));
    expect(at('restore')).toBeGreaterThan(at('open'));
    expect(at('conn|GRANT USAGE')).toBeGreaterThan(at('restore'));
    expect(at('conn|GRANT SELECT')).toBeGreaterThan(at('conn|GRANT USAGE'));
    expect(at('connect')).toBeGreaterThan(at('conn|GRANT SELECT'));
    expect(h.order.indexOf('conn|close')).toBeGreaterThan(at('conn|GRANT SELECT'));
    expect(h.order.indexOf('conn|close')).toBeLessThan(at('connect'));
  });

  it('opens the new database and hands the restore its corpus arguments', async () => {
    const h = await run();
    await h.call();
    expect(h.opened).toEqual([h.names.database]);
    expect(h.restoreArgs).toHaveLength(1);
    expect(h.restoreArgs[0]).toEqual({
      admin: h.connection.conn,
      corpus: { corpus: true },
      snapshot: { snapshot: true },
      treeBefore: { hash: 'tree' },
      repositoryId: 'repo-1',
    });
  });

  it('closes the admin connection and the role connection on success', async () => {
    const h = await run();
    await h.call();
    expect(h.connection.closed()).toBe(1);
    expect(h.order.at(-1)).toBe('role|end');
  });

  it('closes the admin connection when the restore fails', async () => {
    const h = await run({ restoreError: new Error(`restore ${MARK}`) });
    const e = await failureOf(h.call());
    expect(e.code).toBe('store_restore_failed');
    expect(h.connection.closed()).toBe(1);
    expect(h.connection.runner.log).toEqual([]);
    expect(h.connectUrls).toEqual([]);
  });

  it('maps an open failure to store_restore_failed', async () => {
    const h = await run({ openError: new Error(`open ${MARK}`) });
    expect((await failureOf(h.call())).code).toBe('store_restore_failed');
    expect(h.restoreArgs).toEqual([]);
  });

  it('maps a failing grant to store_provision_failed and still closes', async () => {
    const h = await run({ connRules: [{ match: /GRANT SELECT/, error: new Error(`g ${MARK}`) }] });
    expect((await failureOf(h.call())).code).toBe('store_provision_failed');
    expect(h.connection.closed()).toBe(1);
  });

  it('maps a provisioning SQL error to store_provision_failed', async () => {
    const h = await run({
      adminRules: [{ match: /CREATE DATABASE/, error: new Error(`sql ${MARK}`) }],
    });
    expect((await failureOf(h.call())).code).toBe('store_provision_failed');
    expect(h.opened).toEqual([]);
  });

  it('maps a role connection failure to store_provision_failed and ends nothing it never opened', async () => {
    const h = await run({ connectError: new Error(`c ${MARK}`) });
    expect((await failureOf(h.call())).code).toBe('store_provision_failed');
  });

  it('refuses a role with unsafe flags as store_role_unsafe', async () => {
    const h = await run({
      adminRules: [
        {
          match: /rolcreatedb/,
          rows: [
            {
              rolsuper: true,
              rolcreatedb: false,
              rolcreaterole: false,
              rolreplication: false,
              rolbypassrls: false,
              rolcanlogin: true,
            },
          ],
        },
      ],
    });
    expect((await failureOf(h.call())).code).toBe('store_role_unsafe');
    expect(h.opened).toEqual([]);
  });

  it('refuses a role with memberships as store_role_unsafe', async () => {
    const h = await run({ adminRules: [{ match: /pg_auth_members/, rows: [{ n: 1 }] }] });
    expect((await failureOf(h.call())).code).toBe('store_role_unsafe');
  });

  it('refuses a role that can connect to a sibling database as store_role_unsafe', async () => {
    const h = await run({ adminRules: [{ match: /datallowconn/, rows: [{ datname: 'other' }] }] });
    expect((await failureOf(h.call())).code).toBe('store_role_unsafe');
    expect(h.opened).toEqual([]);
  });

  it('refuses another login role that can connect to the new database as store_role_unsafe', async () => {
    const h = await run({
      adminRules: [
        { match: /r\.rolcanlogin/, rows: [{ rolname: privateDatabaseNames(identity()).role }] },
      ],
    });
    expect((await failureOf(h.call())).code).toBe('store_role_unsafe');
    expect(h.opened).toEqual([]);
  });

  it('refuses a role holding a write privilege as store_not_read_only and ends the connection', async () => {
    const h = await run({
      roleRulesOver: [{ match: /has_table_privilege/, rows: [{ ...goodPrivileges, ins: true }] }],
    });
    expect((await failureOf(h.call())).code).toBe('store_not_read_only');
    expect(h.order.at(-1)).toBe('role|end');
  });

  it('refuses a role that can still execute a large-object creator', async () => {
    const h = await run({
      roleRulesOver: [{ match: /has_function_privilege/, rows: [{ f: 'pg_catalog.lo_creat' }] }],
    });
    expect((await failureOf(h.call())).code).toBe('store_not_read_only');
    expect(h.order.at(-1)).toBe('role|end');
  });

  it('leaks neither the password, the admin url nor sql text in any failure', async () => {
    const adminUrl = `postgres://postgres:${MARK}@127.0.0.1:1/postgres`;
    const sqlText = `SELECT ${MARK} FROM secrets`;
    const boom = new Error(`${adminUrl} ${sqlText} ${PASSWORD}`);
    const cases: Setup[] = [
      { adminRules: [{ match: /CREATE ROLE/, error: boom }] },
      { restoreError: boom },
      { openError: boom },
      { connectError: boom },
      { connRules: [{ match: /GRANT/, error: boom }] },
      { roleRulesOver: [{ match: /su_flag/, error: boom }] },
      { adminRules: [{ match: /datallowconn/, rows: [{ datname: MARK }] }] },
      {
        roleRulesOver: [{ match: /has_table_privilege/, rows: [{ ...goodPrivileges, del: true }] }],
      },
    ];
    for (const c of cases) {
      const h = await run(c);
      const e = await failureOf(h.call());
      for (const text of [e.message, String(e), JSON.stringify(e), e.stack ?? '']) {
        expect(text).not.toContain(MARK);
        expect(text).not.toContain(PASSWORD);
        expect(text).not.toMatch(/SELECT|GRANT|CREATE/);
      }
      expect(e.message).toBe(e.code);
      expect(e.proofDetail).toBe('store_unreachable');
      expect((e as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it('reaches every failure code', async () => {
    const seen = new Set<string>();
    const cases: Setup[] = [
      { adminRules: [{ match: /CREATE ROLE/, error: new Error('x') }] },
      { restoreError: new Error('x') },
      { adminRules: [{ match: /datallowconn/, rows: [{ datname: 'o' }] }] },
      {
        roleRulesOver: [
          { match: /has_table_privilege/, rows: [{ ...goodPrivileges, sel: false }] },
        ],
      },
    ];
    for (const c of cases) seen.add((await failureOf((await run(c)).call())).code);
    expect([...seen].sort()).toEqual([
      'store_not_read_only',
      'store_provision_failed',
      'store_restore_failed',
      'store_role_unsafe',
    ]);
  });
});

describe('verifyRetrievalStoreRole', () => {
  const names = privateRagNames(identity());
  const verify = (over: Rule[]) =>
    verifyRetrievalStoreRole(fakeRunner('role', [], roleRules(names, over)), names);

  it('passes on a read-only role', async () => {
    await expect(verify([])).resolves.toBeUndefined();
  });

  it.each([
    [
      'another database',
      {
        match: /su_flag/,
        rows: [{ db: 'postgres', usr: names.role, su: names.role, su_flag: 'off' }],
      },
    ],
    [
      'another user',
      {
        match: /su_flag/,
        rows: [{ db: names.database, usr: 'x', su: names.role, su_flag: 'off' }],
      },
    ],
    [
      'another session user',
      {
        match: /su_flag/,
        rows: [{ db: names.database, usr: names.role, su: 'x', su_flag: 'off' }],
      },
    ],
    [
      'a superuser session',
      {
        match: /su_flag/,
        rows: [{ db: names.database, usr: names.role, su: names.role, su_flag: 'on' }],
      },
    ],
    ['a sibling connect', { match: /datallowconn/, rows: [{ datname: 'postgres' }] }],
  ] as [string, Rule][])('names store_role_unsafe for %s', async (_n, rule) => {
    expect((await failureOf(verify([rule]))).code).toBe('store_role_unsafe');
  });

  it.each([
    'sel',
    'ins',
    'upd',
    'del',
    'trunc',
    'refs',
    'trig',
    'schema_create',
    'db_create',
    'db_temp',
  ])('names store_not_read_only when %s is wrong', async (key) => {
    const rows = [{ ...goodPrivileges, [key]: key === 'sel' ? false : true }];
    expect((await failureOf(verify([{ match: /has_table_privilege/, rows }]))).code).toBe(
      'store_not_read_only',
    );
  });

  it('names store_not_read_only when the role can execute a large-object creator', async () => {
    const rows = [{ f: 'pg_catalog.lo_create(pg_catalog.oid)' }];
    expect((await failureOf(verify([{ match: /has_function_privilege/, rows }]))).code).toBe(
      'store_not_read_only',
    );
  });

  it('treats a missing or non-boolean privilege row as unsafe', async () => {
    expect((await failureOf(verify([{ match: /has_table_privilege/, rows: [] }]))).code).toBe(
      'store_not_read_only',
    );
    const rows = [{ ...goodPrivileges, ins: null }];
    expect((await failureOf(verify([{ match: /has_table_privilege/, rows }]))).code).toBe(
      'store_not_read_only',
    );
  });
});

describe('openRagConnection', () => {
  it('builds an internal connection on the database named, with a bounded connect and close', async () => {
    const adminSecret = randomBytes(8).toString('hex');
    const open = ragConnectionOpener(`postgres://postgres:${adminSecret}@127.0.0.1:1/postgres`);
    const conn = await open('bench_rag_0123456789abcdef0123');
    try {
      expect(conn.mode).toBe('internal');
      expect(conn.embeddingDimensions).toBe(RETRIEVAL_STORE_DIMENSIONS);
      const opts = (
        conn.pg as unknown as {
          options: { database: string; host: string[]; connect_timeout: number };
        }
      ).options;
      expect(opts.database).toBe('bench_rag_0123456789abcdef0123');
      expect(opts.host).toEqual(['127.0.0.1']);
      expect(opts.connect_timeout).toBe(5);
    } finally {
      await conn.close();
    }
    const direct = await openRagConnection(`postgres://u:${adminSecret}@127.0.0.1:1/x`);
    await direct.close();
  });
});
