import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  StoreVerificationError,
  migratePrivateDatabase,
  openSqlRunner,
  provisionPrivateDatabase,
  teardownPrivateDatabase,
  verifyPrivateDatabase,
  type PrivateDatabase,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import {
  connectRedis,
  startPrivateRedis,
  verifyPrivateRedis,
} from '../src/benchmark/private-redis.js';
import { assertDockerSelection } from '../src/benchmark/resource-guards.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedNetwork,
  createOwnedVolume,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const url = process.env.BENCHMARK_RUNTIME_TEST_URL;
const redisUrl = process.env.BENCHMARK_RUNTIME_REDIS_URL;
if (url && new URL(url).pathname !== '/benchmark_runtime_test')
  throw new Error('scratch database required: benchmark_runtime_test');

const OWNER = 's3d1-test';
const IMAGE = 'redis:8.4-alpine';
const MINUTE = 120_000;

const newIdentity = (): OwnerIdentity =>
  resolveIdentity({ owner: OWNER, experiment: randomUUID(), observation: randomUUID() }, 'live_a');

describe.skipIf(!url || !redisUrl)('benchmark observation runtime stores', () => {
  const adminUrl = new URL(url!);
  const endpoint = { host: adminUrl.hostname, port: Number(adminUrl.port || 5432) };
  let admin: SqlRunner;
  const runners: SqlRunner[] = [];
  const provisioned: PrivateDatabase[] = [];
  let a: PrivateDatabase;
  let b: PrivateDatabase;
  let identityA: OwnerIdentity;
  let identityB: OwnerIdentity;

  const open = async (u: string): Promise<SqlRunner> => {
    const r = await openSqlRunner(u);
    runners.push(r);
    return r;
  };
  const asRole = (db: PrivateDatabase, database = db.database): Promise<SqlRunner> => {
    const u = new URL(db.url);
    u.pathname = `/${database}`;
    return open(u.toString());
  };
  const provision = async (identity: OwnerIdentity, disposableServer = true) => {
    const db = await provisionPrivateDatabase({ admin, identity, endpoint, disposableServer });
    provisioned.push(db);
    return db;
  };
  const count = async (sql: SqlRunner, text: string): Promise<number> =>
    Number((await sql.unsafe(text))[0]!.n);
  const present = async (db: { database: string; role: string }) => ({
    database: await count(
      admin,
      `SELECT count(*)::int AS n FROM pg_database WHERE datname = '${db.database}'`,
    ),
    role: await count(
      admin,
      `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${db.role}'`,
    ),
  });
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(StoreVerificationError);
      return (e as StoreVerificationError).code;
    }
    throw new Error('expected a throw');
  };

  beforeAll(async () => {
    admin = await open(url!);
    identityA = newIdentity();
    identityB = newIdentity();
  }, MINUTE);

  afterAll(async () => {
    for (const db of provisioned) await teardownPrivateDatabase(admin, db);
    for (const r of runners) await r.end().catch(() => {});
  }, MINUTE);

  it(
    'provisions two migrated observation databases owned by their own roles',
    async () => {
      a = await provision(identityA);
      b = await provision(identityB);
      expect(a.database).not.toBe(b.database);
      expect(a.role).not.toBe(b.role);
      expect(a.nonce).not.toBe(b.nonce);

      const [ma, mb] = await Promise.all([
        migratePrivateDatabase(a, { installId: identityA.installId }),
        migratePrivateDatabase(b, { installId: identityB.installId }),
      ]);
      const expected = await count(admin, 'SELECT count(*)::int AS n FROM schema_migrations');
      expect(expected).toBeGreaterThan(0);
      expect(ma.applied).toBe(expected);
      expect(mb.applied).toBe(expected);

      for (const db of [a, b]) {
        const sql = await asRole(db);
        expect(await count(sql, 'SELECT count(*)::int AS n FROM schema_migrations')).toBe(expected);
        expect(await sql.unsafe('SELECT extname FROM pg_extension')).toEqual([
          { extname: 'plpgsql' },
        ]);
        const flags = await admin.unsafe(
          `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin ` +
            `FROM pg_roles WHERE rolname = '${db.role}'`,
        );
        expect(Object.values(flags[0]!)).toEqual([false, false, false, false, false, true]);
        expect(
          await count(
            admin,
            `SELECT count(*)::int AS n FROM pg_auth_members WHERE member = ` +
              `(SELECT oid FROM pg_roles WHERE rolname = '${db.role}')`,
          ),
        ).toBe(0);
        expect(
          await admin.unsafe(
            `SELECT d.datname FROM pg_database d WHERE d.datallowconn AND d.datname <> '${db.database}' ` +
              `AND has_database_privilege('${db.role}', d.oid, 'CONNECT')`,
          ),
        ).toEqual([]);
        await verifyPrivateDatabase(sql, db);
      }
    },
    MINUTE,
  );

  it(
    'isolates each role and refuses a wrong identity',
    async () => {
      const connectCode = async (sql: SqlRunner): Promise<unknown> => {
        try {
          await sql.unsafe('SELECT 1');
        } catch (e) {
          return (e as { code?: string }).code;
        }
        return undefined;
      };
      expect(await connectCode(await asRole(a, b.database))).toBe('42501');
      expect(await connectCode(await asRole(a, 'benchmark_runtime_test'))).toBe('42501');

      const sql = await asRole(a);
      expect(await codeOf(verifyPrivateDatabase(sql, { ...a, nonce: 'f'.repeat(32) }))).toBe(
        'db_nonce',
      );
      expect(await codeOf(verifyPrivateDatabase(sql, { ...a, role: b.role }))).toBe('db_user');
      expect(await codeOf(verifyPrivateDatabase(sql, { ...a, database: b.database }))).toBe(
        'db_identity',
      );
      expect(
        await codeOf(verifyPrivateDatabase(sql, { ...a, startedAt: '2000-01-01T00:00:00.000000' })),
      ).toBe('db_server');

      // A database that still grants PUBLIC CONNECT is exactly what a non-disposable server refuses.
      const decoy = `bench_pub_${randomBytes(8).toString('hex')}`;
      await admin.unsafe(`CREATE DATABASE "${decoy}"`);
      try {
        const id = newIdentity();
        let message = '';
        try {
          await provisionPrivateDatabase({
            admin,
            identity: id,
            endpoint,
            disposableServer: false,
          });
        } catch (e) {
          expect(e).toBeInstanceOf(StoreVerificationError);
          expect((e as StoreVerificationError).code).toBe('db_sibling_connect');
          message = (e as Error).message;
        }
        expect(message).toContain(decoy);
        const names = {
          database: `bench_core_${id.observation.replace(/-/g, '').slice(0, 20)}`,
          role: `bench_role_${id.observation.replace(/-/g, '').slice(0, 20)}`,
        };
        expect(await present(names)).toEqual({ database: 0, role: 0 });
      } finally {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${decoy}" WITH (FORCE)`);
      }
    },
    MINUTE,
  );

  it(
    'tears down by exact name, idempotently, and never drops a changed nonce',
    async () => {
      const c = await provision(newIdentity());
      await admin.unsafe(`COMMENT ON DATABASE "${c.database}" IS 'another'`);
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'unknown',
        role: 'unknown',
      });
      expect(await present(c)).toEqual({ database: 1, role: 1 });
      await admin.unsafe(
        `COMMENT ON DATABASE "${c.database}" IS 'haive.benchmark.nonce=${c.nonce}'`,
      );
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'absent',
        role: 'absent',
      });

      for (const db of [a, b]) {
        expect(await teardownPrivateDatabase(admin, db)).toEqual({
          database: 'absent',
          role: 'absent',
        });
        expect(await present(db)).toEqual({ database: 0, role: 0 });
        expect(await teardownPrivateDatabase(admin, db)).toEqual({
          database: 'absent',
          role: 'absent',
        });
      }
    },
    MINUTE,
  );

  describe('private redis and owned docker resources', () => {
    const identity = newIdentity();
    const journal = new ResourceJournal(identity);
    const companionPort = Number(new URL(redisUrl!).port || 6379);
    const commandEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const docker: DockerPort = (args, opts) =>
      spawnAndCollect('docker', args, {
        timeoutMs: opts?.timeoutMs ?? 30_000,
        env: opts?.env,
        supervision: { installId: identity.installId, commandEnv },
      });
    const listing = async (args: string[]): Promise<string[]> => {
      const r = await docker(args, { timeoutMs: 30_000 });
      expect(r.exitCode).toBe(0);
      return r.stdout.split('\n').filter((l) => l !== '');
    };
    const byLabel = `label=haive.benchmark.observation=${identity.observation}`;
    let ids: { container: string; volume: string; network: string };

    beforeAll(() => {
      assertDockerSelection(process.env);
    });

    afterAll(async () => {
      await cleanupJournalled(journal, docker);
    }, MINUTE);

    it(
      'starts a separate authenticated noeviction server and refuses every wrong identity',
      async () => {
        const redis = await startPrivateRedis({
          docker,
          journal,
          image: IMAGE,
          forbiddenPorts: [companionPort],
          connect: connectRedis,
        });
        expect(redis.port).not.toBe(companionPort);
        expect(redis.id).toMatch(/^[0-9a-f]{64}$/);

        const anonymous = new URL(redis.url);
        anonymous.password = '';
        // ioredis opens with HELLO, so the refusal arrives while connecting.
        await expect(connectRedis(anonymous.toString())).rejects.toThrow(/^NOAUTH/);

        const wrong = new URL(redis.url);
        wrong.password = randomBytes(24).toString('hex');
        await expect(connectRedis(wrong.toString())).rejects.toThrow();

        const exp = { nonce: redis.nonce, runId: redis.runId, forbiddenPorts: [companionPort] };
        await verifyPrivateRedis(connectRedis, redis.url, exp, 'child');
        expect(
          await codeOf(
            verifyPrivateRedis(connectRedis, redis.url, { ...exp, nonce: 'f'.repeat(32) }, 'child'),
          ),
        ).toBe('redis_nonce');
        expect(
          await codeOf(
            verifyPrivateRedis(connectRedis, redis.url, { ...exp, runId: 'f'.repeat(40) }, 'child'),
          ),
        ).toBe('redis_run_id');
        expect(
          await codeOf(
            verifyPrivateRedis(
              connectRedis,
              redisUrl!,
              { forbiddenPorts: [companionPort] },
              'first',
            ),
          ),
        ).toBe('redis_forbidden');

        const rows = await listing([
          'ps',
          '-a',
          '--no-trunc',
          '--filter',
          byLabel,
          '--format',
          '{{.ID}}\t{{.Label "haive.install"}}',
        ]);
        expect(rows).toEqual([`${redis.id}\t${identity.installId}`]);

        const volume = await createOwnedVolume(docker, journal, 'scratch');
        const network = await createOwnedNetwork(docker, journal, 'net');
        ids = { container: redis.id, volume, network: network.id };
      },
      MINUTE,
    );

    it(
      'cleans up exactly the journalled resources',
      async () => {
        const report = await cleanupJournalled(journal, docker);
        expect(report.removed).toHaveLength(3);
        expect(report.unverified).toEqual([]);
        expect(report.refused).toEqual([]);
        expect(
          await listing(['ps', '-a', '-q', '--no-trunc', '--filter', `id=${ids.container}`]),
        ).toEqual([]);
        expect(
          await listing(['network', 'ls', '-q', '--no-trunc', '--filter', `id=${ids.network}`]),
        ).toEqual([]);
        expect(await listing(['volume', 'ls', '-q', '--filter', `name=${ids.volume}`])).toEqual([]);
        expect(await listing(['ps', '-a', '-q', '--filter', byLabel])).toEqual([]);
        expect(await listing(['network', 'ls', '-q', '--filter', byLabel])).toEqual([]);
        expect(await listing(['volume', 'ls', '-q', '--filter', byLabel])).toEqual([]);
      },
      MINUTE,
    );
  });
});
