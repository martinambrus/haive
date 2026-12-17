import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  StoreVerificationError,
  migratePrivateDatabase,
  privateDatabaseNames,
  provisionPrivateDatabase,
  teardownPrivateDatabase,
  verifyPrivateDatabase,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import { resolveIdentity, type OwnerIdentity } from '../src/benchmark/resource-owner.js';
import type { EndpointPolicy } from '../src/benchmark/resource-guards.js';

type Row = Record<string, unknown>;
type Rule = { match: RegExp; rows?: Row[]; error?: Error };

/** Records every statement; answers by the first matching rule, an empty result otherwise. */
function fakeSql(rules: Rule[] = []): SqlRunner & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    async unsafe(text) {
      log.push(text);
      const rule = rules.find((r) => r.match.test(text));
      if (rule?.error) throw rule.error;
      return rule?.rows ?? [];
    },
    async end() {},
  };
}

const identity = (): OwnerIdentity =>
  resolveIdentity(
    { owner: 's3d1-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
const endpoint = { host: '127.0.0.1', port: 55432 };
const STARTED = '2026-01-02T03:04:05.123456';
const policy: EndpointPolicy = { forbidden: [], resolve: async () => [] };
const NONCE = 'c'.repeat(32);
const fixedRandom = (n: number): string => 'c'.repeat(n * 2);
const MARKER = `haive.benchmark.nonce=${NONCE}`;

const goodFlags: Rule = {
  match: /rolsuper/,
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
const provisionRules = (offenders: string[] = [], id?: OwnerIdentity): Rule[] => [
  // a teardown inside provisioning finds the role it just marked, owning the database it created
  { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [{ c: MARKER }] },
  {
    match: /FROM pg_database d JOIN pg_roles r/,
    rows: id ? [{ owner: privateDatabaseNames(id).role }] : [],
  },
  { match: /AS started/, rows: [{ started: STARTED }] },
  goodFlags,
  { match: /pg_auth_members/, rows: [{ n: 0 }] },
  { match: /has_database_privilege/, rows: offenders.map((datname) => ({ datname })) },
];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StoreVerificationError);
    return (e as StoreVerificationError).code;
  }
  throw new Error('expected a throw');
}

describe('provisionPrivateDatabase', () => {
  it('derives names from the observation and issues one statement per call in order', async () => {
    const id = identity();
    const sql = fakeSql(provisionRules([], id));
    const db = await provisionPrivateDatabase({
      admin: sql,
      identity: id,
      endpoint,
      disposableServer: false,
      endpointPolicy: policy,
    });
    const hex = id.observation.replace(/-/g, '').slice(0, 20);
    expect(db.database).toBe(`bench_core_${hex}`);
    expect(db.role).toBe(`bench_role_${hex}`);
    expect(privateDatabaseNames(id)).toEqual({ database: db.database, role: db.role });
    expect(db.startedAt).toBe(STARTED);
    expect(db.nonce).toMatch(/^[0-9a-f]{32}$/);
    const verbs = sql.log.map((s) => s.split(/\s+/).slice(0, 2).join(' '));
    expect(verbs.slice(0, 4)).toEqual([
      'CREATE ROLE',
      'CREATE DATABASE',
      'REVOKE ALL',
      'GRANT CONNECT',
    ]);
    expect(sql.log[0]).toMatch(/; COMMENT ON ROLE /);
    expect(sql.log.some((s) => /COMMENT ON DATABASE/.test(s))).toBe(false);
    expect(sql.log[0]).toContain(
      'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 20',
    );
    expect(sql.log[2]).toContain('FROM PUBLIC');
    for (const s of sql.log.slice(1)) expect(s.trim().replace(/;$/, '')).not.toContain(';');
    expect(sql.log.some((s) => /has_database_privilege/.test(s))).toBe(true);
    const url = new URL(db.url);
    expect(url.username).toBe(db.role);
    expect(url.pathname).toBe(`/${db.database}`);
    expect(url.password).toMatch(/^[0-9a-f]{48}$/);
  });

  it('refuses an injected identifier before any statement', async () => {
    const id = { ...identity(), observation: 'x"; DROP' };
    const sql = fakeSql(provisionRules());
    await expect(
      provisionPrivateDatabase({
        admin: sql,
        identity: id,
        endpoint,
        disposableServer: true,
        endpointPolicy: policy,
      }),
    ).rejects.toThrow(/malformed/);
    expect(sql.log).toEqual([]);
  });

  it('refuses a non-hex password or nonce before any statement', async () => {
    const sql = fakeSql(provisionRules());
    await expect(
      provisionPrivateDatabase({
        admin: sql,
        identity: identity(),
        endpoint,
        disposableServer: true,
        endpointPolicy: policy,
        random: () => "zz'; DROP",
      }),
    ).rejects.toThrow(/non-hex/);
    expect(sql.log).toEqual([]);
  });

  it('with disposableServer false refuses on offenders, names only, and tears down', async () => {
    const id = identity();
    const sql = fakeSql(provisionRules(['postgres', 'template1'], id));
    const code = await codeOf(
      provisionPrivateDatabase({
        admin: sql,
        random: fixedRandom,
        identity: id,
        endpoint,
        disposableServer: false,
        endpointPolicy: policy,
      }),
    );
    expect(code).toBe('db_sibling_connect');
    expect(sql.log.some((s) => /^DROP DATABASE/.test(s))).toBe(true);
    expect(sql.log.some((s) => /^DROP ROLE/.test(s))).toBe(true);
    expect(sql.log.some((s) => /^REVOKE CONNECT/.test(s))).toBe(false);
  });

  it('with disposableServer true revokes exactly the offenders then passes', async () => {
    let offenderCalls = 0;
    const sql = fakeSql();
    const base = sql.unsafe.bind(sql);
    sql.unsafe = async (text) => {
      if (/has_database_privilege/.test(text)) {
        offenderCalls += 1;
        sql.log.push(text);
        return offenderCalls === 1 ? [{ datname: 'postgres' }, { datname: 'template1' }] : [];
      }
      if (/AS started/.test(text)) return base(text).then(() => [{ started: STARTED }]);
      if (/rolsuper/.test(text)) return base(text).then(() => goodFlags.rows!);
      if (/pg_auth_members/.test(text)) return base(text).then(() => [{ n: 0 }]);
      return base(text);
    };
    await provisionPrivateDatabase({
      admin: sql,
      identity: identity(),
      endpoint,
      disposableServer: true,
      endpointPolicy: policy,
    });
    const revokes = sql.log.filter((s) => /^REVOKE CONNECT/.test(s));
    expect(revokes).toEqual([
      'REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC',
      'REVOKE CONNECT ON DATABASE "template1" FROM PUBLIC',
    ]);
    expect(offenderCalls).toBe(2);
  });

  it('refuses to revoke on a database name that is not plain, and tears down', async () => {
    const sql = fakeSql(provisionRules(['a"; DROP DATABASE x; --']));
    const code = await codeOf(
      provisionPrivateDatabase({
        admin: sql,
        identity: identity(),
        endpoint,
        disposableServer: true,
        endpointPolicy: policy,
      }),
    );
    expect(code).toBe('db_sibling_connect');
    expect(sql.log.some((s) => /^REVOKE CONNECT/.test(s))).toBe(false);
  });

  it('never puts the password in a thrown message', async () => {
    const password = randomBytes(24).toString('hex');
    const sql = fakeSql(provisionRules(['postgres']));
    let message = '';
    try {
      await provisionPrivateDatabase({
        admin: sql,
        identity: identity(),
        endpoint,
        disposableServer: false,
        endpointPolicy: policy,
        random: (n) => (n === 24 ? password : randomBytes(n).toString('hex')),
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(password);
  });

  it('drops only the role when CREATE DATABASE hit a database another role owns', async () => {
    const sql = fakeSql([
      { match: /^CREATE DATABASE/, error: new Error('exists') },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [{ c: MARKER }] },
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [{ owner: 'someone_else' }] },
    ]);
    await expect(
      provisionPrivateDatabase({
        admin: sql,
        random: fixedRandom,
        identity: identity(),
        endpoint,
        disposableServer: true,
        endpointPolicy: policy,
      }),
    ).rejects.toThrow('exists');
    expect(sql.log.some((s) => /^DROP ROLE IF EXISTS/.test(s))).toBe(true);
    expect(sql.log.some((s) => /DROP DATABASE|ALTER DATABASE|terminate/.test(s))).toBe(false);
  });

  it('tears down what it created when a statement fails', async () => {
    const sql = fakeSql([
      { match: /^CREATE DATABASE/, error: new Error('boom') },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [{ c: MARKER }] },
    ]);
    await expect(
      provisionPrivateDatabase({
        admin: sql,
        random: fixedRandom,
        identity: identity(),
        endpoint,
        disposableServer: true,
        endpointPolicy: policy,
      }),
    ).rejects.toThrow('boom');
    expect(sql.log.some((s) => /^DROP ROLE IF EXISTS/.test(s))).toBe(true);
  });
});

describe('verifyPrivateDatabase', () => {
  const expected = {
    database: 'bench_core_' + 'a'.repeat(20),
    role: 'bench_role_' + 'a'.repeat(20),
    nonce: randomBytes(16).toString('hex'),
    startedAt: STARTED,
  };
  const identityRow = (over: Row = {}): Row => ({
    db: expected.database,
    usr: expected.role,
    su: expected.role,
    su_flag: 'off',
    nonce: `haive.benchmark.nonce=${expected.nonce}`,
    started: STARTED,
    ...over,
  });
  const run = (over: Row = {}, offenders: Row[] = []) =>
    verifyPrivateDatabase(
      fakeSql([
        { match: /current_setting/, rows: [identityRow(over)] },
        { match: /has_database_privilege/, rows: offenders },
      ]),
      expected,
    );

  it('passes on a matching identity', async () => {
    await run();
  });

  it.each([
    ['db_identity', { db: 'other' }],
    ['db_user', { usr: 'other' }],
    ['db_user', { su: 'other' }],
    ['db_nonce', { nonce: 'haive.benchmark.nonce=' + 'f'.repeat(32) }],
    ['db_nonce', { nonce: null }],
    ['db_superuser', { su_flag: 'on' }],
    ['db_server', { started: '2000-01-01T00:00:00.000000' }],
  ])('refuses with %s', async (code, over) => {
    expect(await codeOf(run(over as Row))).toBe(code);
  });

  it('refuses with db_sibling_connect and lists names only', async () => {
    const p = run({}, [{ datname: 'postgres' }]);
    expect(await codeOf(p)).toBe('db_sibling_connect');
  });

  it('reads the nonce from the role comment, never the database comment', async () => {
    const sql = fakeSql([
      { match: /current_setting/, rows: [identityRow()] },
      { match: /has_database_privilege/, rows: [] },
    ]);
    await verifyPrivateDatabase(sql, expected);
    expect(sql.log[0]).toMatch(
      /pg_catalog\.shobj_description\(\(SELECT oid FROM pg_catalog\.pg_roles WHERE rolname OPERATOR\(pg_catalog\.=\) current_user\), 'pg_authid'\)/,
    );
    expect(sql.log[0]).not.toMatch(/'pg_database'/);
  });

  it('sends one identity query and one proof query, no secret', async () => {
    const sql = fakeSql([
      { match: /current_setting/, rows: [identityRow()] },
      { match: /has_database_privilege/, rows: [] },
    ]);
    await verifyPrivateDatabase(sql, expected);
    expect(sql.log).toHaveLength(2);
    for (const s of sql.log) expect(s).not.toMatch(/PASSWORD/i);
  });
});

const SQL_WORDS = new Set([
  'select',
  'and',
  'or',
  'in',
  'as',
  'from',
  'where',
  'on',
  'join',
  'not',
]);

/** Function, relation and operator tokens of a statement that do not resolve from pg_catalog. */
function unqualified(sql: string): string[] {
  const text = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/OPERATOR\(pg_catalog\.[^)\s]+\)/g, ' ');
  const found: string[] = [];
  for (const m of text.matchAll(/(?<![\w.])((?:[a-z_]\w*\.)?[a-z_]\w*)\s*\(/gi)) {
    const name = m[1]!;
    if (!name.startsWith('pg_catalog.') && !SQL_WORDS.has(name.toLowerCase())) found.push(name);
  }
  for (const m of text.matchAll(/\b(?:FROM|JOIN)\s+((?:\w+\.)?\w+)/gi)) {
    if (!m[1]!.startsWith('pg_catalog.')) found.push(m[1]!);
  }
  for (const m of text.matchAll(/<>|<=|>=|!=|=/g)) found.push(m[0]);
  return found;
}

describe('verification queries resolve from pg_catalog', () => {
  const expected = {
    database: 'bench_core_' + 'a'.repeat(20),
    role: 'bench_role_' + 'a'.repeat(20),
    nonce: randomBytes(16).toString('hex'),
    startedAt: STARTED,
  };

  it('qualifies every function, relation and operator of both queries', async () => {
    const sql = fakeSql([
      {
        match: /current_setting/,
        rows: [
          {
            db: expected.database,
            usr: expected.role,
            su: expected.role,
            su_flag: 'off',
            nonce: `haive.benchmark.nonce=${expected.nonce}`,
            started: STARTED,
          },
        ],
      },
    ]);
    await verifyPrivateDatabase(sql, expected);
    expect(sql.log).toHaveLength(2);
    for (const text of sql.log) expect(unqualified(text)).toEqual([]);
  });

  it('flags an unqualified sample, so the check can fail', () => {
    const sample =
      `SELECT current_setting('x') AS a, public.shobj_description(1, 'y') AS b ` +
      `FROM pg_roles WHERE rolname = current_user AND pg_catalog.has_database_privilege(1) ` +
      `AND d.datname OPERATOR(pg_catalog.<>) 'z' AND 1 <> 2`;
    expect(unqualified(sample)).toEqual([
      'current_setting',
      'public.shobj_description',
      'pg_roles',
      '=',
      '<>',
    ]);
  });
});

describe('teardownPrivateDatabase', () => {
  const handle = {
    database: 'bench_core_' + 'b'.repeat(20),
    role: 'bench_role_' + 'b'.repeat(20),
    nonce: randomBytes(16).toString('hex'),
  };
  const marker = { c: `haive.benchmark.nonce=${handle.nonce}` };
  const owned = { owner: handle.role };

  it('verifies the nonce, terminates, blocks connections, drops database then role, proves absence', async () => {
    const sql = fakeSql([
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [owned] },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [marker] },
    ]);
    // the presence proofs return rows until the drops ran: model by call order
    const base = sql.unsafe.bind(sql);
    let dropped = false;
    sql.unsafe = async (t) => {
      if (/^DROP DATABASE/.test(t)) dropped = true;
      if (/^SELECT 1 FROM/.test(t)) return dropped ? [] : [{ '?column?': 1 }];
      return base(t);
    };
    const r = await teardownPrivateDatabase(sql, handle);
    expect(r).toEqual({ database: 'absent', role: 'absent' });
    const verbs = sql.log.map((s) => s.split(/\s+/).slice(0, 2).join(' '));
    const at = (v: string) => verbs.findIndex((x) => x === v);
    expect(at('SELECT shobj_description(oid,')).toBeGreaterThanOrEqual(0);
    expect(at('SELECT r.rolname')).toBeGreaterThanOrEqual(0);
    expect(at('SELECT pg_terminate_backend(pid)')).toBeLessThan(at('ALTER DATABASE'));
    expect(at('ALTER DATABASE')).toBeLessThan(at('DROP DATABASE'));
    expect(at('DROP DATABASE')).toBeLessThan(at('DROP ROLE'));
    const terminate = sql.log.find((s) => /pg_terminate_backend/.test(s))!;
    expect(terminate).toContain(`datname = '${handle.database}'`);
    expect(terminate).toContain(`usename = '${handle.role}'`);
    expect(sql.log.find((s) => /^DROP DATABASE/.test(s))).toBe(
      `DROP DATABASE IF EXISTS "${handle.database}" WITH (FORCE)`,
    );
    expect(sql.log.join('\n')).not.toMatch(/bench_core_%|LIKE/);
  });

  it('resets IS_TEMPLATE only after both ownership proofs and before the drop', async () => {
    const sql = fakeSql([
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [owned] },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [marker] },
    ]);
    await teardownPrivateDatabase(sql, handle);
    const reset = sql.log.findIndex((s) => /IS_TEMPLATE/.test(s));
    expect(sql.log[reset]).toBe(`ALTER DATABASE "${handle.database}" WITH IS_TEMPLATE false`);
    expect(sql.log.filter((s) => /IS_TEMPLATE/.test(s))).toHaveLength(1);
    expect(reset).toBeGreaterThan(sql.log.findIndex((s) => /FROM pg_database d JOIN/.test(s)));
    expect(reset).toBeGreaterThan(sql.log.findIndex((s) => /shobj_description/.test(s)));
    expect(reset).toBeLessThan(sql.log.findIndex((s) => /^DROP DATABASE/.test(s)));
  });

  it.each([
    ['a foreign owner', { owner: 'postgres' }, marker],
    ['no marker', owned, { c: null }],
  ])('never resets IS_TEMPLATE for a database not proven ours: %s', async (_n, own, mark) => {
    const sql = fakeSql([
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [own] },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [mark] },
    ]);
    await teardownPrivateDatabase(sql, handle);
    expect(sql.log.some((s) => /IS_TEMPLATE|ALTER DATABASE|DROP DATABASE/.test(s))).toBe(false);
  });

  it('is idempotent: nothing to drop when both are already absent', async () => {
    const sql = fakeSql();
    expect(await teardownPrivateDatabase(sql, handle)).toEqual({
      database: 'absent',
      role: 'absent',
    });
    expect(sql.log.some((s) => /DROP/.test(s))).toBe(false);
  });

  it('leaves both alone when the role carries another nonce', async () => {
    const sql = fakeSql([
      { match: /^SELECT 1 FROM/, rows: [{ one: 1 }] },
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [owned] },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [{ c: 'haive.benchmark.nonce=0' }] },
    ]);
    expect(await teardownPrivateDatabase(sql, handle)).toEqual({
      database: 'unknown',
      role: 'unknown',
    });
    expect(sql.log.some((s) => /DROP|ALTER|terminate/.test(s))).toBe(false);
  });

  it('leaves both alone when the role has no marker', async () => {
    const sql = fakeSql([
      { match: /^SELECT 1 FROM/, rows: [{ one: 1 }] },
      { match: /FROM pg_database d JOIN pg_roles r/, rows: [owned] },
      { match: /shobj_description\(oid, 'pg_authid'\)/, rows: [{ c: null }] },
    ]);
    expect(await teardownPrivateDatabase(sql, handle)).toEqual({
      database: 'unknown',
      role: 'unknown',
    });
    expect(sql.log.some((s) => /DROP|ALTER|terminate/.test(s))).toBe(false);
  });

  it('reports unknown when the proof query fails, absent only on an empty success', async () => {
    const sql = fakeSql([{ match: /^SELECT 1 FROM pg_database/, error: new Error('down') }]);
    expect(await teardownPrivateDatabase(sql, handle)).toEqual({
      database: 'unknown',
      role: 'absent',
    });
  });

  it('never throws, even when every statement fails', async () => {
    const sql = fakeSql([{ match: /./, error: new Error('down') }]);
    expect(await teardownPrivateDatabase(sql, handle)).toEqual({
      database: 'unknown',
      role: 'unknown',
    });
  });

  it('refuses a malformed handle without a statement', async () => {
    const sql = fakeSql();
    const r = await teardownPrivateDatabase(sql, { ...handle, database: 'postgres' });
    expect(r).toEqual({ database: 'unknown', role: 'unknown' });
    expect(sql.log).toEqual([]);
  });
});

describe('migratePrivateDatabase', () => {
  const db = {
    database: 'bench_core_' + 'c'.repeat(20),
    role: 'bench_role_' + 'c'.repeat(20),
    nonce: 'ab',
    startedAt: STARTED,
    url: `postgres://r:${randomBytes(8).toString('hex')}@127.0.0.1:1/x`,
  };
  const result = (exitCode: number | null, stdout: string) => ({
    exitCode,
    stdout,
    stderr: '',
    durationMs: 1,
    timedOut: false,
  });

  it('spawns with a constructed env and reads the done event', async () => {
    let seen: { args: string[]; opts: any } | undefined;
    const out = await migratePrivateDatabase(db, {
      installId: 'bench_x',
      spawn: (async (_c: string, args: string[], opts: unknown) => {
        seen = { args, opts };
        return result(
          0,
          '{"event":"applying"}\nnot json\n{"event":"done","applied":113,"kind":"fresh"}\n',
        );
      }) as never,
    });
    expect(out).toEqual({ applied: 113 });
    expect(seen!.args[0]).toMatch(/migrate\/index\.js$/);
    expect(Object.keys(seen!.opts.supervision.commandEnv).sort()).toEqual(['DATABASE_URL', 'PATH']);
    expect(seen!.opts.supervision.commandEnv.DATABASE_URL).toBe(db.url);
    expect(seen!.opts.supervision.installId).toBe('bench_x');
  });

  it('throws the exit code, not the output', async () => {
    const secret = db.url;
    await expect(
      migratePrivateDatabase(db, {
        installId: 'bench_x',
        spawn: (async () => result(4, secret)) as never,
      }),
    ).rejects.toThrow(/exited with 4$/);
  });
});

describe('openSqlRunner bounds', () => {
  it('bounds connect and query through the URL and leaves the endpoint untouched', async () => {
    const seen: string[] = [];
    vi.resetModules();
    vi.doMock('@haive/database', () => ({
      createDatabase: (url: string) => {
        seen.push(url);
        return { $client: { unsafe: async () => [], end: async () => {} } };
      },
    }));
    try {
      const { openSqlRunner: open } = await import('../src/benchmark/private-database.js');
      const password = randomBytes(8).toString('hex');
      await open(`postgres://admin:${password}@127.0.0.1:5999/maindb`);
    } finally {
      vi.doUnmock('@haive/database');
      vi.resetModules();
    }
    expect(seen).toHaveLength(1);
    const url = new URL(seen[0] as string);
    expect(url.searchParams.get('connect_timeout')).toBe('15');
    expect(url.searchParams.get('query_timeout')).toBe('60');
    expect([url.username, url.hostname, url.port, url.pathname]).toEqual([
      'admin',
      '127.0.0.1',
      '5999',
      '/maindb',
    ]);
  });
});
