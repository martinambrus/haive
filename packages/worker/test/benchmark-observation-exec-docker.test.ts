import { randomBytes, randomUUID } from 'node:crypto';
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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { runBenchmarkInvocation } from '../src/benchmark/observation-executor.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';
import { SANDBOX_UID, SANDBOX_USER_HOME } from '../src/sandbox/sandbox-identity.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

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

const readOut = (scope: ObservationScope, file: string) =>
  readFile(join(scope.dir, CHILD_OUT_DIR, file), 'utf8');

describe.skipIf(!enabled)('benchmark executor additions against real docker', () => {
  beforeAll(async () => {
    const wanted = process.env.BENCHMARK_CHILD_RUN_IMAGE ?? 'node:26-bookworm-slim';
    const inspected = await docker(['image', 'inspect', '--format', '{{.Id}}', wanted], 15_000);
    const id = inspected.stdout.trim();
    if (inspected.exitCode !== 0 || !IMAGE_ID.test(id)) {
      throw new Error(
        `local image ${wanted} is absent or docker is unavailable; this row never pulls or builds`,
      );
    }
    image = id;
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
});
