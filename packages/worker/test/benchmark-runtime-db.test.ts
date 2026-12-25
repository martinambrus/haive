import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  StoreVerificationError,
  migratePrivateDatabase,
  openSqlRunner,
  journalledDatabaseStep,
  privateDatabaseNames,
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
  CHILD_READY_KIND,
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  scopeLayout,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { resolveChildEntry } from '../src/benchmark/child-entry.js';
import {
  ChildLaunchError,
  launchObservationChild,
  type LaunchedChild,
  type PreparedChildEnv,
  planObservationDeadlines,
  prepareChildEnv,
} from '../src/benchmark/isolated-runtime.js';
import {
  recoverObservationScope,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedNetwork,
  createOwnedVolume,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import type { ObservationScope } from '../src/benchmark/observation-scope.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const url = process.env.BENCHMARK_RUNTIME_TEST_URL;
const redisUrl = process.env.BENCHMARK_RUNTIME_REDIS_URL;
if (url && new URL(url).pathname !== '/benchmark_runtime_test')
  throw new Error('scratch database required: benchmark_runtime_test');

const OWNER = 's3d1-test';
const IMAGE = 'redis:8.4-alpine';
const MINUTE = 120_000;
const CHILD_LIFECYCLE_MS = 660_000;
const dbPolicy = { forbidden: [], resolve: async () => [] as string[] };

const newIdentity = (): OwnerIdentity =>
  resolveIdentity({ owner: OWNER, experiment: randomUUID(), observation: randomUUID() }, 'live_a');

describe.skipIf(!url || !redisUrl)('benchmark observation runtime stores', () => {
  // Collection runs this body even when skipped: nothing here may read the env.
  let endpoint: { host: string; port: number };
  let companionPort: number;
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
    const db = await provisionPrivateDatabase({
      admin,
      identity,
      endpoint,
      disposableServer,
      endpointPolicy: dbPolicy,
    });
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
    const adminUrl = new URL(url!);
    endpoint = { host: adminUrl.hostname, port: Number(adminUrl.port || 5432) };
    companionPort = Number(new URL(redisUrl!).port || 6379);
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
            endpointPolicy: dbPolicy,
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
      await admin.unsafe(`COMMENT ON ROLE "${c.role}" IS 'another'`);
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'unknown',
        role: 'unknown',
      });
      expect(await present(c)).toEqual({ database: 1, role: 1 });
      await admin.unsafe(`COMMENT ON ROLE "${c.role}" IS 'haive.benchmark.nonce=${c.nonce}'`);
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

  it(
    'denies the role the marker and any escalation, whatever it does to its database',
    async () => {
      const c = await provision(newIdentity());
      const sql = await asRole(c);
      const sqlState = async (text: string): Promise<unknown> => {
        try {
          await sql.unsafe(text);
        } catch (e) {
          return (e as { code?: string }).code;
        }
        return undefined;
      };
      expect(await sqlState(`COMMENT ON ROLE "${c.role}" IS 'mine'`)).toBe('42501');
      expect(await sqlState(`ALTER ROLE "${c.role}" SUPERUSER`)).toBe('42501');
      expect(await sqlState(`ALTER ROLE "${c.role}" CREATEROLE`)).toBe('42501');
      // The role owns its database, so it can overwrite that comment: the marker is not there.
      expect(await sqlState(`COMMENT ON DATABASE "${c.database}" IS 'mine'`)).toBeUndefined();
      await verifyPrivateDatabase(sql, c);
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'absent',
        role: 'absent',
      });
    },
    MINUTE,
  );

  it(
    'verification ignores every object the role can create and its own search_path',
    async () => {
      const c = await provision(newIdentity());
      const wrong = randomBytes(16).toString('hex');
      const forged = `haive.benchmark.nonce=${wrong}`;
      const sibling = `bench_core_${randomBytes(10).toString('hex')}`;
      const own = await asRole(c);
      await own.unsafe(
        `CREATE FUNCTION public.shobj_description(oid, text) RETURNS text LANGUAGE sql AS $$ SELECT '${forged}'::text $$`,
      );
      await own.unsafe(
        `CREATE FUNCTION public.current_setting(text) RETURNS text LANGUAGE sql AS $$ SELECT 'on'::text $$`,
      );
      await own.unsafe(
        `CREATE FUNCTION public.has_database_privilege(name, oid, text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$`,
      );
      await own.unsafe(`ALTER ROLE "${c.role}" SET search_path = public, pg_catalog`);
      try {
        await admin.unsafe(`CREATE DATABASE "${sibling}"`);
        await admin.unsafe(`REVOKE ALL ON DATABASE "${sibling}" FROM PUBLIC`);
        await admin.unsafe(`GRANT CONNECT ON DATABASE "${sibling}" TO "${c.role}"`);
        const fresh = await asRole(c);
        expect(await codeOf(verifyPrivateDatabase(fresh, { ...c, nonce: wrong }))).toBe('db_nonce');
        expect(await codeOf(verifyPrivateDatabase(fresh, c))).toBe('db_sibling_connect');
        await admin.unsafe(`REVOKE CONNECT ON DATABASE "${sibling}" FROM "${c.role}"`);
        await verifyPrivateDatabase(await asRole(c), c);
      } finally {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${sibling}" WITH (FORCE)`);
      }
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'absent',
        role: 'absent',
      });
    },
    MINUTE,
  );

  it.each([
    ['IS_TEMPLATE true', 'IS_TEMPLATE true'],
    ['CONNECTION LIMIT 0', 'CONNECTION LIMIT 0'],
  ])(
    'tears down a database whose role set %s',
    async (_name, options) => {
      const c = await provision(newIdentity());
      await (await asRole(c)).unsafe(`ALTER DATABASE "${c.database}" WITH ${options}`);
      expect(await teardownPrivateDatabase(admin, c)).toEqual({
        database: 'absent',
        role: 'absent',
      });
      expect(await present(c)).toEqual({ database: 0, role: 0 });
    },
    MINUTE,
  );

  it(
    'leaves a template database the marked role does not own untouched',
    async () => {
      const names = privateDatabaseNames(newIdentity());
      const nonce = randomBytes(16).toString('hex');
      await admin.unsafe(`CREATE ROLE "${names.role}" NOLOGIN`);
      await admin.unsafe(`COMMENT ON ROLE "${names.role}" IS 'haive.benchmark.nonce=${nonce}'`);
      await admin.unsafe(`CREATE DATABASE "${names.database}"`);
      await admin.unsafe(`ALTER DATABASE "${names.database}" WITH IS_TEMPLATE true`);
      try {
        expect(await teardownPrivateDatabase(admin, { ...names, nonce })).toEqual({
          database: 'unknown',
          role: 'absent',
        });
        const rows = await admin.unsafe(
          `SELECT datistemplate FROM pg_database WHERE datname = '${names.database}'`,
        );
        expect(rows).toEqual([{ datistemplate: true }]);
      } finally {
        await admin.unsafe(`ALTER DATABASE "${names.database}" WITH IS_TEMPLATE false`);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${names.database}" WITH (FORCE)`);
        await admin.unsafe(`DROP ROLE IF EXISTS "${names.role}"`);
      }
    },
    MINUTE,
  );

  it(
    'recovers a real crash window by exact name and leaves a decoy alone',
    async () => {
      const decoy = await provision(newIdentity());
      const docker: DockerPort = async () => ({
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
      });
      for (const crashFrom of [/^CREATE DATABASE/, /^REVOKE ALL/]) {
        const identity = newIdentity();
        const names = privateDatabaseNames(identity);
        const parent = mkdtempSync(join(tmpdir(), 'bench-obs-parent-'));
        try {
          let down = false;
          const crashing: SqlRunner = {
            unsafe: async (text) => {
              if (crashFrom.test(text)) down = true;
              if (down) throw new Error('connection lost');
              return await admin.unsafe(text);
            },
            end: async () => {},
          };
          const first = await withObservationScope(
            { parent, identity, docker, extra: [journalledDatabaseStep(crashing)] },
            async (scope) =>
              await provisionPrivateDatabase({
                admin: crashing,
                identity,
                endpoint,
                disposableServer: true,
                endpointPolicy: dbPolicy,
                journal: scope.journal,
              }),
          );
          expect(first.ok).toBe(false);
          expect(first.cleanup.scratch).toBe('kept');
          expect((await present(names)).role).toBe(1);

          const recovered = await recoverObservationScope({
            parent,
            identity,
            docker,
            extra: [journalledDatabaseStep(admin)],
          });
          expect(recovered.scratch).toBe('removed');
          expect(await present(names)).toEqual({ database: 0, role: 0 });
          expect(await present(decoy)).toEqual({ database: 1, role: 1 });
        } finally {
          await teardownPrivateDatabase(admin, {
            ...names,
            nonce: 'f'.repeat(32),
          }).catch(() => undefined);
          rmSync(parent, { recursive: true, force: true });
        }
      }
    },
    MINUTE,
  );

  describe('private redis and owned docker resources', () => {
    const identity = newIdentity();
    const journal = new ResourceJournal(identity);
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

  describe('observation child lifecycle and crash recovery', () => {
    const LIVE = 'live_a';
    const commandEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const dockerFor =
      (identity: OwnerIdentity): DockerPort =>
      (args, opts) =>
        spawnAndCollect('docker', args, {
          timeoutMs: opts?.timeoutMs ?? 30_000,
          env: opts?.env,
          supervision: { installId: identity.installId, commandEnv },
        });
    const listingFor = async (docker: DockerPort, args: string[]): Promise<string[]> => {
      const r = await docker(args, { timeoutMs: 30_000 });
      expect(r.exitCode).toBe(0);
      return r.stdout.split('\n').filter((l) => l !== '');
    };
    const policy = (forbiddenPort: number) => ({
      forbidden: [{ host: '127.0.0.1', port: forbiddenPort }],
      resolve: async () => [] as string[],
    });

    interface ExchangeContext {
      scope: ObservationScope;
      identity: OwnerIdentity;
      childEnv: PreparedChildEnv;
      stdinWritable: () => NodeJS.WritableStream;
      stdout: () => string[];
    }

    /** One whole observation: stores, child, stop, cleanup. `tamper` edits the launch config; `exchange` runs between ready and stop. */
    async function lifecycle<T = undefined>(
      tamper?: (c: { db: { nonce: string } }) => void,
      exchange?: (child: LaunchedChild, ctx: ExchangeContext) => Promise<T>,
    ) {
      const identity = newIdentity();
      const docker = dockerFor(identity);
      const parent = mkdtempSync(join(tmpdir(), 'bench-obs-parent-'));
      let db: PrivateDatabase | undefined;
      let redisId = '';
      try {
        const result = await withObservationScope(
          {
            parent,
            identity,
            docker,
            extra: [journalledDatabaseStep(admin)],
          },
          async (scope) => {
            const redis = await startPrivateRedis({
              docker,
              journal: scope.journal,
              image: IMAGE,
              forbiddenPorts: [companionPort],
              connect: connectRedis,
            });
            redisId = redis.id;
            db = await provisionPrivateDatabase({
              admin,
              identity,
              endpoint,
              disposableServer: true,
              endpointPolicy: dbPolicy,
              journal: scope.journal,
            });
            await migratePrivateDatabase(db, { installId: identity.installId });
            const endpoints = { database: policy(0), redis: policy(companionPort) };
            let rawStdout = '';
            let stdinWritable: NodeJS.WritableStream | undefined;
            const childEnv = await prepareChildEnv({
              installId: identity.installId,
              liveInstallId: LIVE,
              home: scope.home,
              databaseUrl: db.url,
              redisUrl: redis.url,
              repoStorageRoot: scopeLayout(scope.home).repos,
              endpoints,
            });
            const launchConfig = {
              observation: identity.observation,
              liveInstallId: LIVE,
              db: {
                database: db.database,
                role: db.role,
                nonce: db.nonce,
                startedAt: db.startedAt,
              },
              redis: { nonce: redis.nonce, runId: redis.runId, forbiddenPorts: [companionPort] },
            };
            tamper?.(launchConfig);
            const child = launchObservationChild({
              installId: identity.installId,
              liveInstallId: LIVE,
              ...resolveChildEntry(),
              env: childEnv,
              endpoints,
              launchConfig,
              collect: (cmd, args, opts) =>
                spawnAndCollect(cmd, args, {
                  ...opts,
                  onStdoutChunk: (chunk) => {
                    rawStdout += chunk;
                    opts.onStdoutChunk?.(chunk);
                  },
                  onStdinWritable: (w) => {
                    stdinWritable = w;
                    opts.onStdinWritable?.(w);
                  },
                }),
              deadlines: planObservationDeadlines({
                totalMs: 640_000,
                readyMs: 600_000,
                cleanupMs: 20_000,
              }),
            });
            let ready: Awaited<typeof child.ready> | undefined;
            let readyError: unknown;
            try {
              ready = await child.ready;
            } catch (e) {
              readyError = e;
            }
            let exchanged: T | undefined;
            let exchangeError: unknown;
            if (ready && exchange) {
              try {
                exchanged = await exchange(child, {
                  scope,
                  identity,
                  childEnv,
                  stdinWritable: () => stdinWritable!,
                  stdout: () => rawStdout.split('\n').filter((l) => l !== ''),
                });
              } catch (e) {
                exchangeError = e;
              }
            }
            const stopped = await child.stop();
            return {
              ready,
              readyError,
              stopped,
              envKeys: Object.keys(childEnv),
              repoRoot: childEnv.REPO_STORAGE_ROOT,
              expectedRepoRoot: join(scope.dir, 'repos'),
              exchanged,
              exchangeError,
              stdout: rawStdout.split('\n').filter((l) => l !== ''),
            };
          },
        );
        const after = {
          db: db ? await present(db) : undefined,
          containers: await listingFor(docker, [
            'ps',
            '-a',
            '-q',
            '--filter',
            `label=haive.benchmark.observation=${identity.observation}`,
          ]),
        };
        return { identity, result, redisId, after };
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    }

    it(
      'E1 runs the whole lifecycle through the scope and leaves nothing behind',
      async () => {
        const { identity, result, redisId, after } = await lifecycle();
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const { ready, stopped } = result.value;
        expect(ready?.installId).toBe(identity.installId);
        expect(ready?.observation).toBe(identity.observation);
        expect(ready?.node.version).toBe(process.version);
        expect(ready?.node.platform).toBe(process.platform);
        expect(ready?.node.arch).toBe(process.arch);
        expect(stopped.exitCode).toBe(0);
        expect(result.cleanup.report.removed.some((e) => e.id === redisId)).toBe(true);
        expect(result.cleanup.report.unverified).toEqual([]);
        expect(result.cleanup.report.refused).toEqual([]);
        expect(result.cleanup.extra).toEqual([{ name: 'database', status: 'verified' }]);
        expect(result.cleanup.scratch).toBe('removed');
        expect(after.db).toEqual({ database: 0, role: 0 });
        expect(after.containers).toEqual([]);
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E2 refuses a wrong database nonce in the child and still cleans up',
      async () => {
        const { result, after } = await lifecycle((c) => {
          c.db.nonce = 'f'.repeat(32);
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.readyError).toBeInstanceOf(ChildLaunchError);
        expect(result.value.readyError).toMatchObject({
          code: 'child_refused',
          detail: 'db_nonce',
        });
        expect(result.value.stopped.exitCode).toBe(64);
        expect(result.cleanup.report.unverified).toEqual([]);
        expect(result.cleanup.extra).toEqual([{ name: 'database', status: 'verified' }]);
        expect(result.cleanup.scratch).toBe('removed');
        expect(after.db).toEqual({ database: 0, role: 0 });
        expect(after.containers).toEqual([]);
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E3 gives the child exactly the constructed env, whatever the controller holds',
      async () => {
        const names = [
          'DATABASE_URL',
          'REDIS_URL',
          'ANTHROPIC_API_KEY',
          'NODE_OPTIONS',
          'PGPASSWORD',
        ];
        const saved = names.map((n) => [n, process.env[n]] as const);
        for (const n of names)
          process.env[n] = n === 'NODE_OPTIONS' ? '' : randomBytes(12).toString('hex');
        try {
          const { result } = await lifecycle();
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const keys = result.value.ready?.envKeys;
          expect(keys).toEqual([...result.value.envKeys].sort());
          expect(keys).toContain('REPO_STORAGE_ROOT');
          expect(result.value.repoRoot).toBe(result.value.expectedRepoRoot);
          expect(keys).not.toContain('ANTHROPIC_API_KEY');
          expect(keys).not.toContain('PGPASSWORD');
          expect(keys).not.toContain('NODE_OPTIONS');
        } finally {
          for (const [n, v] of saved) {
            if (v === undefined) delete process.env[n];
            else process.env[n] = v;
          }
        }
      },
      CHILD_LIFECYCLE_MS,
    );

    const frameLine = (
      over: Partial<RunFrame> & { leaseEnv?: Record<string, string> },
    ): RunFrame => ({
      kind: CHILD_RUN_KIND,
      spec: { command: 'tool', args: ['-p', 'x'], env: {}, steerable: false },
      image: `sha256:${randomBytes(32).toString('hex')}`,
      names: { cli: 'foreign-cli', helpers: [] },
      leaseEnv: { CLAUDE_CODE_OAUTH_TOKEN: randomBytes(16).toString('hex') },
      leaseSeal: [],
      leaseSealRead: null,
      limits: { timeoutMs: 60_000, maxRawBytes: 1024 },
      resources: {
        labels: { 'haive.benchmark.owner': OWNER },
        wrappers: { volume: 'vol-1', workerPath: '/w/path', sandboxPath: '/s/path' },
        npmCacheVolume: 'npm-vol',
        networks: {},
        caps: { memoryMb: 512, cpus: 1, pidsLimit: 256 },
        tmpfsBytes: 1024,
        owned: { volumes: [], networks: [], bindRoots: [] },
      },
      ...over,
    });

    const expectCleanAfter = <T>(run: Awaited<ReturnType<typeof lifecycle<T>>>) => {
      const { result, after } = run;
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('scope failed');
      expect(result.value.exchangeError).toBeUndefined();
      expect(result.cleanup.report.unverified).toEqual([]);
      expect(result.cleanup.report.refused).toEqual([]);
      expect(result.cleanup.extra).toEqual([{ name: 'database', status: 'verified' }]);
      expect(result.cleanup.scratch).toBe('removed');
      expect(after.db).toEqual({ database: 0, role: 0 });
      expect(after.containers).toEqual([]);
      return { value: result.value };
    };

    const kinds = (lines: string[]): unknown[] =>
      lines.map((l) => (JSON.parse(l) as { kind?: unknown }).kind);

    /** Writes one raw line, bypassing the controller codec, and waits for the child to finish. */
    const rawExchange = (line: string) => async (child: LaunchedChild, ctx: ExchangeContext) => {
      ctx.stdinWritable().write(`${line}\n`);
      const exit = await child.result;
      return { exit, lines: ctx.stdout() };
    };

    it(
      'E6 answers a run frame with exactly one result frame and nothing else on stdout',
      async () => {
        const run = await lifecycle(undefined, (child) => child.send(frameLine({})));
        const { exchanged, stdout } = expectCleanAfter(run).value;
        expect(exchanged?.frame).toMatchObject({
          kind: CHILD_RESULT_KIND,
          status: 'refused',
          code: 'resource_foreign',
          created: [],
          cleaned: [],
        });
        expect(exchanged?.exit).toMatchObject({
          exitCode: 0,
          outputLimited: false,
          timedOut: false,
          stderrTail: '',
        });
        expect(kinds(stdout)).toEqual([CHILD_READY_KIND, CHILD_RESULT_KIND]);
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E7 refuses a poisoned, garbled or oversized raw frame in the real child without running it',
      async () => {
        const poison = randomBytes(12).toString('hex');
        const cases: Array<[string, string]> = [
          [
            'env_poison',
            JSON.stringify(
              frameLine({
                leaseEnv: {
                  CLAUDE_CODE_OAUTH_TOKEN: randomBytes(8).toString('hex'),
                  NODE_OPTIONS: poison,
                },
              }),
            ),
          ],
          ['frame_invalid', `not json ${randomBytes(6).toString('hex')}`],
        ];
        for (const [code, line] of cases) {
          const run = await lifecycle(undefined, (child, ctx) => rawExchange(line)(child, ctx));
          const { exchanged, stdout } = expectCleanAfter(run).value;
          expect(exchanged?.exit).toMatchObject({
            exitCode: 0,
            outputLimited: false,
            timedOut: false,
          });
          expect(kinds(stdout)).toEqual([CHILD_READY_KIND, CHILD_RESULT_KIND]);
          expect(JSON.parse(stdout[1]!)).toMatchObject({
            kind: CHILD_RESULT_KIND,
            status: 'refused',
            code,
            created: [],
            cleaned: [],
          });
          expect(stdout.join('\n')).not.toContain(poison);
          expect(exchanged?.exit.stderrTail).not.toContain(poison);
        }
      },
      CHILD_LIFECYCLE_MS * 3,
    );

    it(
      'E8 never echoes the lease value, and the scan can see a planted marker',
      async () => {
        const lease = randomBytes(24).toString('hex');
        const marker = randomBytes(24).toString('hex');
        const run = await lifecycle(undefined, async (child, ctx) => {
          const sent = await child.send(
            frameLine({ leaseEnv: { CLAUDE_CODE_OAUTH_TOKEN: lease } }),
          );
          const journal = readFileSync(join(ctx.scope.dir, 'journal.json'), 'utf8');
          return { sent, journal, stdout: ctx.stdout() };
        });
        const { exchanged } = expectCleanAfter(run).value;
        const seen: Array<[string, string]> = [
          ['stdout', exchanged!.stdout.join('\n')],
          ['stderr', exchanged!.sent.exit.stderrTail],
          ['result', JSON.stringify(exchanged!.sent.frame)],
          ['journal', exchanged!.journal],
        ];
        const leaks = (needle: string, hay: Array<[string, string]>) =>
          hay.filter(([, text]) => text.includes(needle)).map(([name]) => name);
        expect(exchanged!.journal).not.toBe('');
        expect(leaks(lease, seen)).toEqual([]);
        expect(leaks(marker, [...seen, ['planted', `x${marker}x`]])).toEqual(['planted']);
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E9 ends 0 on stop when no run frame was ever sent',
      async () => {
        const run = await lifecycle(undefined, async (_child, ctx) => ctx.stdout());
        const { ready, stopped, exchanged } = expectCleanAfter(run).value;
        expect(ready?.node.version).toBe(process.version);
        expect(stopped).toMatchObject({ exitCode: 0, outputLimited: false, timedOut: false });
        expect(kinds(exchanged!)).toEqual([CHILD_READY_KIND]);
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E4 recovers a container and a network that were journalled but never recorded as created',
      async () => {
        const identity = newIdentity();
        const docker = dockerFor(identity);
        const journal = new ResourceJournal(identity);
        const labels = Object.entries(ownershipLabels(identity, 'probe')).flatMap(([k, v]) => [
          '--label',
          `${k}=${v}`,
        ]);
        const container = `${identity.installId}-probe-${randomBytes(8).toString('hex')}`;
        const network = `${identity.installId}-probe-${randomBytes(8).toString('hex')}`;
        const made: string[] = [];
        try {
          await journal.intend('container', container, 'probe');
          const c = await docker([
            'run',
            '-d',
            '--pull',
            'never',
            '--network',
            'none',
            '--name',
            container,
            ...labels,
            IMAGE,
            'sleep',
            '300',
          ]);
          expect(c.exitCode).toBe(0);
          made.push(c.stdout.trim());
          await journal.intend('network', network, 'probe');
          const n = await docker(['network', 'create', '--internal', ...labels, network]);
          expect(n.exitCode).toBe(0);
          made.push(n.stdout.trim());

          const report = await cleanupJournalled(journal, docker);
          expect(report.removed.map((e) => e.name).sort()).toEqual([container, network].sort());
          expect(report.unverified).toEqual([]);
          expect(report.refused).toEqual([]);
          expect(
            journal
              .entries()
              .map((e) => e.id)
              .sort(),
          ).toEqual([...made].sort());
          expect(
            await listingFor(docker, ['ps', '-a', '-q', '--no-trunc', '--filter', `id=${made[0]}`]),
          ).toEqual([]);
          expect(
            await listingFor(docker, [
              'network',
              'ls',
              '-q',
              '--no-trunc',
              '--filter',
              `id=${made[1]}`,
            ]),
          ).toEqual([]);
        } finally {
          await cleanupJournalled(journal, docker);
        }
      },
      CHILD_LIFECYCLE_MS,
    );

    it(
      'E5 refuses a journalled name that belongs to another observation and leaves it alone',
      async () => {
        const identity = newIdentity();
        const docker = dockerFor(identity);
        const journal = new ResourceJournal(identity);
        const foreign = { ...identity, observation: randomUUID() };
        const labels = Object.entries(ownershipLabels(foreign, 'probe')).flatMap(([k, v]) => [
          '--label',
          `${k}=${v}`,
        ]);
        const name = `${identity.installId}-probe-${randomBytes(8).toString('hex')}`;
        let id = '';
        try {
          await journal.intend('container', name, 'probe');
          const c = await docker([
            'run',
            '-d',
            '--pull',
            'never',
            '--network',
            'none',
            '--name',
            name,
            ...labels,
            IMAGE,
            'sleep',
            '300',
          ]);
          expect(c.exitCode).toBe(0);
          id = c.stdout.trim();

          const report = await cleanupJournalled(journal, docker);
          expect(report.refused.map((e) => e.name)).toEqual([name]);
          expect(report.removed).toEqual([]);
          expect(
            await listingFor(docker, ['ps', '-a', '-q', '--no-trunc', '--filter', `id=${id}`]),
          ).toEqual([id]);
        } finally {
          if (id !== '') await docker(['rm', '-f', '-v', id]);
        }
        expect(
          await listingFor(docker, ['ps', '-a', '-q', '--no-trunc', '--filter', `id=${id}`]),
        ).toEqual([]);
      },
      CHILD_LIFECYCLE_MS,
    );
  });
});
