import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';

type RecordedCall = { cmd: string; args: string[] };
const recorder = vi.hoisted(() => ({ calls: [] as RecordedCall[] }));
// Every docker client call is a child_process spawn: the recorder is how a refusal is shown to
// have happened before docker was asked to create anything.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: ((cmd: string, args: readonly string[], opts?: unknown) => {
      recorder.calls.push({ cmd, args: [...args] });
      return (real.spawn as (...a: unknown[]) => unknown)(cmd, args, opts);
    }) as typeof real.spawn,
  };
});

import { createDockerPort } from '../src/benchmark/docker-port.js';
import { resolveChildEntry } from '../src/benchmark/child-entry.js';
import {
  launchObservationChild,
  planObservationDeadlines,
  prepareChildEnv,
} from '../src/benchmark/isolated-runtime.js';
import {
  journalledDatabaseStep,
  migratePrivateDatabase,
  openSqlRunner,
  provisionPrivateDatabase,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import { startPrivatePostgres } from '../src/benchmark/private-postgres.js';
import { connectRedis, startPrivateRedis } from '../src/benchmark/private-redis.js';
import { withObservationScope } from '../src/benchmark/observation-scope.js';
import type { ObservationScope } from '../src/benchmark/observation-scope.js';
import {
  createOwnedVolume,
  ownershipLabels,
  resolveIdentity,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import {
  CHILD_OUTCOME_FILE,
  CHILD_OUT_DIR,
  CHILD_RAW_FILE,
  CHILD_RUN_KIND,
  encodeRunFrame,
  scopeLayout,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { runBenchmarkInvocation } from '../src/benchmark/observation-executor.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';
import { SANDBOX_GID, SANDBOX_UID, SANDBOX_USER_HOME } from '../src/sandbox/sandbox-identity.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { JOURNAL_FILE } from '../src/benchmark/observation-scope.js';

/**
 * Opt-in, offline: the in-child executor against the real docker for what the contestant
 * composition adds to a run frame: the restored repository bind and the lease's auth volume, the
 * endpoint refusal before any container exists, and the secret seal on the out files. A local
 * image, network none, no model, no credential: the lease value is a random marker and the CLI is
 * a stub. Never pulls or builds. Every resource carries the owner label and a nondefault install
 * label and is removed by its exact id (a volume by its exact name). An enabled run without the
 * image FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_OBSERVATION_EXEC_DOCKER_TEST === '1';
const OWNER = 't867p5b-test';
const LIVE = 'live_a';
const FULL_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const LEASE_NAME = ['T867', 'LEASE', 'TOK' + 'EN'].join('_');
const AUTH_TARGET = `${SANDBOX_USER_HOME}/.stub-auth`;

const docker = (args: string[], timeoutMs = 30_000) =>
  spawnAndCollect('docker', args, { timeoutMs });
const exists = async (kind: 'container' | 'volume', ref: string) =>
  (await docker([kind, 'inspect', ref])).exitCode === 0;

const ledger: { kind: 'container' | 'volume'; ref: string }[] = [];
const track = (kind: 'container' | 'volume', ref: string) => ledger.push({ kind, ref });
/** Removes one tracked resource by its exact id (volume: exact name) and proves it is absent. */
async function drop(kind: 'container' | 'volume', ref: string): Promise<void> {
  if (await exists(kind, ref)) {
    const args = kind === 'container' ? ['rm', '-f', '-v', ref] : ['volume', 'rm', ref];
    const r = await docker(args);
    if (r.exitCode !== 0)
      throw new Error(`could not remove ${kind} ${ref}: ${r.stderr.slice(-300)}`);
  }
  if (await exists(kind, ref)) throw new Error(`${kind} ${ref} is still present`);
  const at = ledger.findIndex((e) => e.kind === kind && e.ref === ref);
  if (at >= 0) ledger.splice(at, 1);
}
const dropAll = async () => {
  for (const e of [...ledger]) await drop(e.kind, e.ref);
};

let parent = '';
let image = '';
let pgImage = '';

const identityOf = () =>
  resolveIdentity({ owner: OWNER, experiment: randomUUID(), observation: randomUUID() }, LIVE);

async function inScope<T>(
  work: (scope: ObservationScope, identity: OwnerIdentity) => Promise<T>,
): Promise<{ value: T; cleanup: Awaited<ReturnType<typeof withObservationScope>>['cleanup'] }> {
  const identity = identityOf();
  const r = await withObservationScope({ parent, identity, docker: createDockerPort() }, (scope) =>
    work(scope, identity),
  );
  if (!r.ok) throw r.error;
  return { value: r.value, cleanup: r.cleanup };
}

function feedController(scope: ObservationScope, result: ResultFrame): void {
  for (const c of result.created) {
    track('container', c.id);
    scope.containers.created(c.name, c.id);
  }
  for (const evidence of result.cleaned) scope.containers.cleaned(evidence);
}

interface Prepared {
  frame: RunFrame;
  volumes: string[];
  repoDir: string;
}

/** A frame the way the port builds one: owned wrappers and npm volumes, a repo directory under the scope's repos root. */
async function prepare(
  scope: ObservationScope,
  identity: OwnerIdentity,
  spec: RunFrame['spec'],
  marker: string,
  withMounts: boolean,
): Promise<Prepared> {
  const port = createDockerPort();
  const wrappers = await createOwnedVolume(port, scope.journal, 'wrappers');
  track('volume', wrappers);
  const npm = await createOwnedVolume(port, scope.journal, 'npm');
  track('volume', npm);
  const cli = await scope.containers.reserve('cli');
  const labels = ownershipLabels(identity, 'cli');
  delete labels[INSTALL_LABEL];
  const bindRoot = join(scope.dir, 'wrappers');
  const reposRoot = join(scope.dir, 'repos');
  const repoDir = join(reposRoot, 'r1');
  const volumes = [wrappers, npm];
  const frame: RunFrame = {
    kind: CHILD_RUN_KIND,
    spec,
    image,
    names: { cli, helpers: [] },
    leaseEnv: { [LEASE_NAME]: marker },
    leaseSeal: [],
    leaseSealRead: null,
    limits: { timeoutMs: 60_000, maxRawBytes: 64 * 1024 },
    resources: {
      labels,
      wrappers: {
        volume: wrappers,
        workerPath: join(bindRoot, 'w'),
        sandboxPath: '/haive/wrappers',
      },
      npmCacheVolume: npm,
      networks: {},
      caps: { memoryMb: 256, cpus: 1, pidsLimit: 128 },
      tmpfsBytes: 16 * 1024 * 1024,
      owned: { volumes: [wrappers, npm], networks: [], bindRoots: [bindRoot, reposRoot] },
    },
  };
  if (withMounts) {
    // The restored repository: 0700 directory, 0600 file, owned by the controller's uid.
    mkdirSync(reposRoot, { mode: 0o700 });
    mkdirSync(repoDir, { mode: 0o700 });
    writeFileSync(join(repoDir, 'planted.txt'), 'planted-by-controller', { mode: 0o600 });
    const auth = await createOwnedVolume(port, scope.journal, 'authhome');
    track('volume', auth);
    volumes.push(auth);
    frame.resources.owned.volumes.push(auth);
    frame.repo = { source: repoDir, target: SANDBOX_WORKDIR };
    frame.authMounts = [{ source: auth, target: AUTH_TARGET }];
  }
  return { frame, volumes, repoDir };
}

const run = (scope: ObservationScope, identity: OwnerIdentity, frame: RunFrame) =>
  runBenchmarkInvocation(frame, {
    installId: identity.installId,
    liveInstallId: LIVE,
    scopeDir: scope.dir,
    env: Object.fromEntries(
      ['PATH', 'LANG', 'HOME', 'DOCKER_CONFIG']
        .filter((k) => process.env[k] !== undefined)
        .map((k) => [k, process.env[k] as string]),
    ),
    signal: new AbortController().signal,
  });

const mountScript = [
  "const fs = require('fs');",
  'const out = { uid: process.getuid(), cwd: process.cwd() };',
  "try { out.planted = fs.readFileSync('planted.txt', 'utf8'); } catch (e) { out.planted = e.code; }",
  "try { fs.writeFileSync('written.txt', 'from-sandbox'); out.write = 'ok'; } catch (e) { out.write = e.code; }",
  `try { out.auth = fs.statSync('${AUTH_TARGET}').isDirectory(); } catch (e) { out.auth = e.code; }`,
  `try { fs.accessSync('${AUTH_TARGET}', fs.constants.W_OK); out.authWritable = true; } catch (e) { out.authWritable = e.code; }`,
  `out.lease = process.env['${LEASE_NAME}'] === undefined ? 'absent' : 'present';`,
  'console.log(JSON.stringify(out));',
].join('\n');

/** The stub CLI of the whole-observation row: the mount report plus a fixed marker, never the lease value. */
const stubScript = (stubMarker: string) => `${mountScript}\nconsole.log('${stubMarker}');`;
const PG_IMAGE_REF = 'pgvector/pgvector:pg18';
const REDIS_IMAGE_REF = 'redis:8.4-alpine';
const OBSERVATION_LABEL = 'haive.benchmark.observation';

interface Seen {
  live: string[];
  frame: ResultFrame;
  sendStderr: string;
  files: { raw: Buffer; outcome: Buffer };
  modes: { dir: number; raw: number; outcome: number };
  written: string;
  volumes: string[];
}
interface Tail {
  stopped: { exitCode: number | null; stderrTail: string };
  journalText: string;
}

const readOut = (scope: ObservationScope, file: string) =>
  readFile(join(scope.dir, CHILD_OUT_DIR, file), 'utf8');

describe.skipIf(!enabled)('benchmark executor additions against real docker', () => {
  beforeAll(async () => {
    const wanted = process.env.BENCHMARK_CHILD_RUN_IMAGE ?? 'node:26-bookworm-slim';
    const ids: string[] = [];
    for (const ref of [wanted, PG_IMAGE_REF, REDIS_IMAGE_REF]) {
      const inspected = await docker(['image', 'inspect', '--format', '{{.Id}}', ref], 15_000);
      const id = inspected.stdout.trim();
      if (inspected.exitCode !== 0 || !IMAGE_ID.test(id)) {
        throw new Error(
          `local image ${ref} is absent or docker is unavailable; this row never pulls or builds`,
        );
      }
      ids.push(id);
    }
    image = ids[0]!;
    pgImage = ids[1]!;
    // MEASURED (5a row): Docker Desktop binds a directory under the WSL home; /tmp is not one the daemon sees.
    parent = mkdtempSync(join(homedir(), '.t867p5b-exec-'));
    chmodSync(parent, 0o700);
  });

  afterAll(async () => {
    try {
      await dropAll();
      expect(ledger).toEqual([]);
    } finally {
      if (parent) rmSync(parent, { recursive: true, force: true });
    }
  });

  it('reads the 0700 restored repository as the sandbox uid, writes through the bind and sees the auth volume', async () => {
    const marker = randomBytes(16).toString('hex');
    const { value, cleanup } = await inScope(async (scope, identity) => {
      const prepared = await prepare(
        scope,
        identity,
        { command: 'node', args: ['-e', mountScript], env: {}, steerable: false },
        marker,
        true,
      );
      const result = await run(scope, identity, prepared.frame);
      feedController(scope, result);
      return {
        result,
        raw: await readOut(scope, CHILD_RAW_FILE),
        outcome: await readOut(scope, CHILD_OUTCOME_FILE),
        written: readFileSync(join(prepared.repoDir, 'written.txt'), 'utf8'),
        repoMode: statSync(prepared.repoDir).mode & 0o777,
        volumes: prepared.volumes,
      };
    });
    expect(value.result.status).toBe('executed');
    expect(value.result.outcome).toMatchObject({ exitCode: 0, termination: 'exit' });
    const seen = JSON.parse(value.raw.trim()) as Record<string, unknown>;
    expect(seen).toMatchObject({
      uid: SANDBOX_UID,
      cwd: SANDBOX_WORKDIR,
      planted: 'planted-by-controller',
      write: 'ok',
      auth: true,
      lease: 'present',
    });
    // MEASURED: whether the sandbox uid may write a fresh named volume (the broker's helper chowns the real lease volumes).
    process.stdout.write(`measured authWritable: ${JSON.stringify(seen.authWritable)}\n`);
    expect(value.written).toBe('from-sandbox');
    expect(value.repoMode).toBe(0o700);
    expect(value.raw).not.toContain(marker);
    expect(value.outcome).not.toContain(marker);
    expect(JSON.stringify(value.result)).not.toContain(marker);
    expect(value.result.created).toHaveLength(1);
    const [created] = value.result.created;
    expect(created!.id).toMatch(FULL_ID);
    expect(await exists('container', created!.id)).toBe(false);
    await drop('container', created!.id);
    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    for (const volume of value.volumes) await drop('volume', volume);
  }, 120_000);

  it('refuses an endpoint outside the egress domains before docker is asked for any container', async () => {
    const marker = randomBytes(16).toString('hex');
    const before = recorder.calls.length;
    const { value, cleanup } = await inScope(async (scope, identity) => {
      const prepared = await prepare(
        scope,
        identity,
        {
          command: 'node',
          args: ['-e', '0'],
          env: { ANTHROPIC_BASE_URL: 'http://ollama.internal:11434' },
          steerable: false,
        },
        marker,
        false,
      );
      const network = `${identity.installId}-sandbox-${randomBytes(4).toString('hex')}`;
      prepared.frame.resources.networks = { sandbox: network };
      prepared.frame.resources.owned.networks = [network];
      prepared.frame.resources.egress = {
        network,
        domains: ['example.com'],
        proxyEnv: Object.fromEntries(
          ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'].map(
            (n) => [n, 'http://10.0.0.2:3128'],
          ),
        ),
      };
      const mark = recorder.calls.length;
      const result = await run(scope, identity, prepared.frame);
      return { result, called: recorder.calls.slice(mark), volumes: prepared.volumes };
    });
    expect(value.result).toMatchObject({
      status: 'refused',
      code: 'egress_endpoint_not_allowlisted',
      created: [],
      cleaned: [],
    });
    // Positive control: the recorder does see the docker calls made around the run.
    expect(recorder.calls.slice(before).some((c) => c.args[0] === 'volume')).toBe(true);
    expect(
      value.called.filter((c) => ['run', 'create', 'start', 'exec'].includes(c.args[0] ?? '')),
    ).toEqual([]);
    expect(JSON.stringify(value.result)).not.toContain('ollama.internal');
    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    for (const volume of value.volumes) await drop('volume', volume);
  }, 120_000);

  it('refuses to write a lease value into the out files, and the same stub without the echo writes them', async () => {
    const marker = randomBytes(16).toString('hex');
    const echo = `console.log(process.env['${LEASE_NAME}']);`;
    const quiet = "console.log('no secret here');";
    const { value, cleanup } = await inScope(async (scope, identity) => {
      const hot = await prepare(
        scope,
        identity,
        { command: 'node', args: ['-e', echo], env: {}, steerable: false },
        marker,
        false,
      );
      const refused = await run(scope, identity, hot.frame);
      feedController(scope, refused);
      const outDir = join(scope.dir, CHILD_OUT_DIR);
      const filesAfterRefusal = existsSync(outDir)
        ? [existsSync(join(outDir, CHILD_RAW_FILE)), existsSync(join(outDir, CHILD_OUTCOME_FILE))]
        : [false, false];
      const cold = await prepare(
        scope,
        identity,
        { command: 'node', args: ['-e', quiet], env: {}, steerable: false },
        marker,
        false,
      );
      const executed = await run(scope, identity, cold.frame);
      feedController(scope, executed);
      return {
        refused,
        executed,
        filesAfterRefusal,
        raw: await readOut(scope, CHILD_RAW_FILE),
        outcome: await readOut(scope, CHILD_OUTCOME_FILE),
        volumes: [...hot.volumes, ...cold.volumes],
      };
    });
    expect(value.refused).toMatchObject({ status: 'failed', code: 'secret_in_output' });
    expect(value.filesAfterRefusal).toEqual([false, false]);
    expect(JSON.stringify(value.refused)).not.toContain(marker);
    expect(value.executed.status).toBe('executed');
    expect(value.raw).toContain('no secret here');
    expect(value.raw).not.toContain(marker);
    expect(value.outcome).not.toContain(marker);
    for (const result of [value.refused, value.executed]) {
      for (const c of result.created) {
        expect(c.id).toMatch(FULL_ID);
        expect(await exists('container', c.id)).toBe(false);
        await drop('container', c.id);
      }
    }
    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    for (const volume of value.volumes) await drop('volume', volume);
  }, 180_000);
  it('runs a whole observation: the real child executes a stub CLI in a real sandbox with its own private Postgres and Redis', async () => {
    const lease = randomBytes(16).toString('hex');
    const stubMarker = `stub-${randomBytes(8).toString('hex')}`;
    const identity = identityOf();
    const docker_ = createDockerPort();
    const label = `label=${OBSERVATION_LABEL}=${identity.observation}`;
    const listing = async (args: string[]): Promise<string[]> => {
      const r = await docker(args);
      expect(r.exitCode).toBe(0);
      return r.stdout.split('\n').filter((l) => l !== '');
    };
    const byLabel = async () => [
      ...(await listing(['ps', '-a', '-q', '--no-trunc', '--filter', label])),
      ...(await listing(['volume', 'ls', '-q', '--filter', label])),
      ...(await listing(['network', 'ls', '-q', '--no-trunc', '--filter', label])),
    ];
    const leaks = (texts: Record<string, string>) =>
      Object.keys(texts).filter((k) => texts[k]!.includes(lease));
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    const adminRef: { current?: SqlRunner } = {};
    const dbAfterStep: { counts?: { database: number; role: number } } = {};
    let dbName = { database: '', role: '' };
    let pgId = '';
    let redisId = '';
    const timings: Record<string, number> = {};
    const t0 = Date.now();
    const parentDir = mkdtempSync(join(parent, 'whole-'));
    chmodSync(parentDir, 0o700);
    let stdoutRaw = '';
    let seen!: Seen;

    async function observe(scope: ObservationScope): Promise<Seen & Tail> {
      const pg = await startPrivatePostgres({
        docker: docker_,
        journal: scope.journal,
        image: pgImage,
      });
      pgId = pg.id;
      track('container', pg.id);
      const admin = await openSqlRunner(pg.adminUrl);
      adminRef.current = admin;
      const db = await provisionPrivateDatabase({
        admin,
        identity,
        endpoint: pg.endpoint,
        disposableServer: true,
        endpointPolicy: { forbidden: [], resolve: async () => [] as string[] },
        journal: scope.journal,
      });
      dbName = { database: db.database, role: db.role };
      await migratePrivateDatabase(db, { installId: identity.installId });
      // The dev stack's well-known ports are forbidden to the child, whatever the private ones are.
      const redis = await startPrivateRedis({
        docker: docker_,
        journal: scope.journal,
        image: REDIS_IMAGE_REF,
        forbiddenPorts: [6379],
        connect: connectRedis,
      });
      redisId = redis.id;
      track('container', redis.id);
      // Positive control for the label check: the live observation is found by it while it runs.
      const live = await byLabel();
      const endpoints = {
        database: {
          forbidden: [{ host: '127.0.0.1', port: 5432 }],
          resolve: async () => [] as string[],
        },
        redis: {
          forbidden: [{ host: '127.0.0.1', port: 6379 }],
          resolve: async () => [] as string[],
        },
      };
      const childEnv = await prepareChildEnv({
        installId: identity.installId,
        liveInstallId: LIVE,
        home: scope.home,
        databaseUrl: db.url,
        redisUrl: redis.url,
        repoStorageRoot: scopeLayout(scope.home).repos,
        endpoints,
      });
      const child = launchObservationChild({
        installId: identity.installId,
        liveInstallId: LIVE,
        ...resolveChildEntry(),
        env: childEnv,
        endpoints,
        launchConfig: {
          observation: identity.observation,
          liveInstallId: LIVE,
          db: { database: db.database, role: db.role, nonce: db.nonce, startedAt: db.startedAt },
          redis: { nonce: redis.nonce, runId: redis.runId, forbiddenPorts: [6379] },
        },
        collect: (cmd, args, opts) =>
          spawnAndCollect(cmd, args, {
            ...opts,
            onStdoutChunk: (chunk) => {
              stdoutRaw += chunk;
              opts.onStdoutChunk?.(chunk);
            },
          }),
        deadlines: planObservationDeadlines({
          totalMs: 690_000,
          readyMs: 600_000,
          cleanupMs: 30_000,
        }),
      });
      let runOutcome: Awaited<ReturnType<typeof child.send>> | undefined;
      let failure: unknown;
      try {
        await child.ready;
        timings.readyMs = Date.now() - t0;
        const prepared = await prepare(
          scope,
          identity,
          { command: 'node', args: ['-e', stubScript(stubMarker)], env: {}, steerable: false },
          lease,
          true,
        );
        const frame = prepared.frame;
        encodeRunFrame(frame);
        const sentAt = Date.now();
        runOutcome = await child.send(frame);
        timings.executionMs = Date.now() - sentAt;
        feedController(scope, runOutcome.frame);
        const outDir = join(scope.dir, CHILD_OUT_DIR);
        const mode = (p: string) => statSync(p).mode & 0o777;
        const files = {
          raw: readFileSync(join(outDir, CHILD_RAW_FILE)),
          outcome: readFileSync(join(outDir, CHILD_OUTCOME_FILE)),
        };
        seen = {
          live,
          frame: runOutcome.frame,
          sendStderr: runOutcome.exit.stderrTail,
          files,
          modes: {
            dir: mode(outDir),
            raw: mode(join(outDir, CHILD_RAW_FILE)),
            outcome: mode(join(outDir, CHILD_OUTCOME_FILE)),
          },
          written: readFileSync(join(prepared.repoDir, 'written.txt'), 'utf8'),
          volumes: prepared.volumes,
        };
      } catch (e) {
        failure = e;
      }
      const stopped = await child.stop();
      if (failure) throw failure;
      const journalText = readFileSync(join(scope.dir, JOURNAL_FILE), 'utf8');
      return { ...seen, stopped, journalText };
    }

    const cleanStart = Date.now();
    let outcome: Awaited<ReturnType<typeof withObservationScope<Seen & Tail>>>;
    try {
      outcome = await withObservationScope(
        {
          parent: parentDir,
          identity,
          docker: docker_,
          extra: [
            {
              name: 'database',
              run: async (scope) => {
                const admin = adminRef.current;
                if (!admin) return 'verified';
                const status = await journalledDatabaseStep(admin).run(scope);
                const n = async (text: string) => Number((await admin.unsafe(text))[0]!.n);
                dbAfterStep.counts = {
                  database: await n(
                    `SELECT count(*)::int AS n FROM pg_database WHERE datname = '${dbName.database}'`,
                  ),
                  role: await n(
                    `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${dbName.role}'`,
                  ),
                };
                return status;
              },
            },
          ],
        },
        observe,
      );
    } finally {
      await adminRef.current?.end().catch(() => {});
      rmSync(parentDir, { recursive: true, force: true });
    }
    timings.cleanupMs = Date.now() - cleanStart;
    process.stdout.write(`measured timings: ${JSON.stringify(timings)}\n`);
    if (!outcome.ok) throw outcome.error;
    const v = outcome.value;
    const { cleanup } = outcome;

    expect(v.frame.status).toBe('executed');
    expect(v.frame.outcome).toMatchObject({ exitCode: 0, termination: 'exit', rawComplete: true });
    expect(v.live).toEqual(expect.arrayContaining([pgId, redisId]));
    expect(v.frame.created).toHaveLength(1);
    const [created] = v.frame.created;
    expect(created!.id).toMatch(FULL_ID);
    expect(v.frame.cleaned).toEqual([
      expect.objectContaining({ status: 'verified-absent', id: created!.id }),
    ]);
    expect(await exists('container', created!.id)).toBe(false);
    await drop('container', created!.id);

    // Out files: 0600 in a 0700 dir, counts and digests equal the frame's.
    expect(v.modes).toEqual({ dir: 0o700, raw: 0o600, outcome: 0o600 });
    expect(v.files.raw.length).toBe(v.frame.outcome!.files.raw.bytes);
    expect(sha(v.files.raw)).toBe(v.frame.outcome!.files.raw.sha256);
    expect(v.files.outcome.length).toBe(v.frame.outcome!.files.outcome.bytes);
    expect(sha(v.files.outcome)).toBe(v.frame.outcome!.files.outcome.sha256);
    const raw = v.files.raw.toString('utf8');
    expect(raw).toContain(stubMarker);
    const report = JSON.parse(raw.split('\n').find((l) => l.startsWith('{'))!) as Record<
      string,
      unknown
    >;
    expect(report).toMatchObject({
      uid: SANDBOX_UID,
      cwd: SANDBOX_WORKDIR,
      planted: 'planted-by-controller',
      write: 'ok',
      auth: true,
      lease: 'present',
    });
    expect(v.written).toBe('from-sandbox');

    // The lease value is nowhere, and the scan finds a planted one.
    const scanned = {
      raw,
      outcome: v.files.outcome.toString('utf8'),
      stdout: stdoutRaw,
      stderrTail: `${v.stopped.stderrTail}\n${v.sendStderr}`,
      journal: v.journalText,
      frame: JSON.stringify(v.frame),
    };
    expect(Object.keys(scanned).sort()).toEqual(
      ['frame', 'journal', 'outcome', 'raw', 'stderrTail', 'stdout'].sort(),
    );
    expect(leaks({ ...scanned, planted: `${raw}${lease}` })).toEqual(['planted']);
    expect(leaks(scanned)).toEqual([]);

    expect(v.stopped.exitCode).toBe(0);
    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    expect(cleanup.extra).toEqual([{ name: 'database', status: 'verified' }]);
    expect(cleanup.scratch).toBe('removed');
    expect(dbAfterStep.counts).toEqual({ database: 0, role: 0 });
    expect(cleanup.report.removed.map((e) => e.id)).toEqual(
      expect.arrayContaining([pgId, redisId]),
    );
    expect(await byLabel()).toEqual([]);
    for (const id of [pgId, redisId]) {
      expect(await exists('container', id)).toBe(false);
      await drop('container', id);
    }
    for (const volume of v.volumes) await drop('volume', volume);
  }, 750_000);

  describe('the post-run read of a login file, on a real volume', () => {
    const LOGIN_FILE = 'auth.json';
    const LOGIN_PATH = `${AUTH_TARGET}/${LOGIN_FILE}`;
    const newToken = () => randomBytes(32).toString('hex');
    const loginJson = (token: string) => JSON.stringify({ tokens: { access: token } });

    // Containers first: a volume one of them still holds cannot be removed.
    afterEach(async () => {
      for (const e of [...ledger].sort((a, b) => a.kind.localeCompare(b.kind))) {
        await drop(e.kind, e.ref);
      }
    });

    /** Writes the fixture login into the throwaway volume, owned by the sandbox user, mode 0600. */
    async function seedLogin(volume: string, content: string): Promise<void> {
      const name = `t891-seed-${randomBytes(8).toString('hex')}`;
      track('container', name);
      const owner = `${SANDBOX_UID}:${SANDBOX_GID}`;
      const r = await docker([
        'run',
        '--rm',
        '--name',
        name,
        '--pull',
        'never',
        '--network',
        'none',
        '--user',
        '0:0',
        '-e',
        `CONTENT=${content}`,
        '-v',
        `${volume}:/dst`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        `printf '%s' "$CONTENT" > /dst/${LOGIN_FILE} && chmod 600 /dst/${LOGIN_FILE} && chown ${owner} /dst /dst/${LOGIN_FILE}`,
      ]);
      expect(r.exitCode).toBe(0);
      await drop('container', name);
    }

    /** One run of the stub CLI against a seeded login, framed as the port frames a file login. */
    async function runWithLogin(token: string, script: string, leaseSeal: string[]) {
      const { value, cleanup } = await inScope(async (scope, identity) => {
        const prepared = await prepare(
          scope,
          identity,
          { command: 'node', args: ['-e', script], env: {}, steerable: false },
          newToken(),
          true,
        );
        const { frame } = prepared;
        await seedLogin(frame.authMounts![0]!.source, loginJson(token));
        frame.leaseEnv = {};
        frame.leaseSeal = leaseSeal;
        const readName = await scope.containers.reserve('helper');
        frame.leaseSealRead = { file: LOGIN_FILE, name: readName };
        encodeRunFrame(frame);
        const result = await run(scope, identity, frame);
        feedController(scope, result);
        const outDir = join(scope.dir, CHILD_OUT_DIR);
        const files = [CHILD_RAW_FILE, CHILD_OUTCOME_FILE].map((f) => existsSync(join(outDir, f)));
        const raw = files[0] ? await readOut(scope, CHILD_RAW_FILE) : '';
        return { result, files, raw, readName, volumes: prepared.volumes };
      });

      // The read container was created under its reserved name, and it and the CLI's are gone.
      const { created, cleaned } = value.result;
      expect(created.map((c) => c.name)).toContain(value.readName);
      expect(created).toHaveLength(2);
      for (const c of created) {
        expect(cleaned).toContainEqual(
          expect.objectContaining({ status: 'verified-absent', id: c.id }),
        );
        expect(await exists('container', c.id)).toBe(false);
        await drop('container', c.id);
      }
      expect(await exists('container', value.readName)).toBe(false);
      expect(cleanup.report.unverified).toEqual([]);
      expect(cleanup.report.refused).toEqual([]);
      for (const volume of value.volumes) await drop('volume', volume);
      return value;
    }

    const printLogin = `console.log(JSON.parse(require('fs').readFileSync('${LOGIN_PATH}', 'utf8')).tokens.access);`;

    it('refuses output that prints the token in the file', async () => {
      const token = newToken();
      const seen = await runWithLogin(token, printLogin, []);
      expect(seen.result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
      expect(seen.files).toEqual([false, false]);
      expect(JSON.stringify(seen.result)).not.toContain(token);
    }, 120_000);

    it('refuses output that prints a token the CLI refreshed during the run', async () => {
      const old = newToken();
      const refreshed = newToken();
      const script = [
        "const fs = require('fs');",
        `fs.writeFileSync('${LOGIN_PATH}.new', ${JSON.stringify(loginJson(refreshed))}, { mode: 0o600 });`,
        `fs.renameSync('${LOGIN_PATH}.new', '${LOGIN_PATH}');`,
        printLogin,
      ].join('\n');
      const seen = await runWithLogin(old, script, [old]);
      expect(seen.result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
      expect(seen.files).toEqual([false, false]);
      expect(JSON.stringify(seen.result)).not.toContain(refreshed);
    }, 120_000);

    it('writes the outcome when nothing secret is printed, and leaves no read container', async () => {
      const token = newToken();
      const seen = await runWithLogin(token, "console.log('no secret here');", [token]);
      expect(seen.result.status).toBe('executed');
      expect(seen.files).toEqual([true, true]);
      expect(seen.raw).toContain('no secret here');
    }, 120_000);

    it('writes nothing when the run left a link under the file name', async () => {
      const token = newToken();
      // The link leads to a readable copy of the login: only the link itself can refuse it.
      const script = [
        "const fs = require('fs');",
        `fs.renameSync('${LOGIN_PATH}', '${AUTH_TARGET}/moved.json');`,
        `fs.symlinkSync('moved.json', '${LOGIN_PATH}');`,
        "console.log('no secret here');",
      ].join('\n');
      const seen = await runWithLogin(token, script, [token]);
      expect(seen.result).toMatchObject({ status: 'failed', code: 'seal_unavailable' });
      expect(seen.files).toEqual([false, false]);
    }, 120_000);
  });
});
