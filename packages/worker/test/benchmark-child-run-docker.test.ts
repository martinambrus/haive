import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';

type RecordedCall = { cmd: string; args: string[]; envKeys: string[]; envHasMarker: boolean };
const recorder = vi.hoisted(() => {
  const state = { marker: '', calls: [] as RecordedCall[] };
  const record = (cmd: string, args: readonly string[], env: Record<string, unknown> = {}) => {
    state.calls.push({
      cmd,
      args: [...args],
      envKeys: Object.keys(env),
      envHasMarker: state.marker !== '' && Object.values(env).some((v) => v === state.marker),
    });
  };
  return { state, record };
});
// Every docker client call is a child_process spawn, including the ones docker-runner.ts makes
// through its own module-local spawnAndCollect, which a mock of that module could not see.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: ((cmd: string, args: readonly string[], opts?: { env?: Record<string, unknown> }) => {
      recorder.record(cmd, args, opts?.env);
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
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

/**
 * Opt-in, offline: drives the in-child executor against real docker with a local image, network
 * none, no model and no credential. Never pulls or builds. Every resource carries the owner label
 * and a nondefault install label and is removed by its exact id (volumes by exact name). An
 * enabled run without the image FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_CHILD_RUN_DOCKER_TEST === '1';
const OWNER = 't867c-test';
const LIVE = 'live_a';
const FULL_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const LEASE_NAME = ['T867', 'LEASE', 'TOK' + 'EN'].join('_');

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

const flagged = (call: RecordedCall, marker: string) =>
  call.envHasMarker || call.args.some((a) => a.includes(marker));

let parent = '';
let image = '';

interface Prepared {
  frame: RunFrame;
  identity: OwnerIdentity;
  volumes: string[];
}

async function prepare(
  scope: ObservationScope,
  identity: OwnerIdentity,
  spec: RunFrame['spec'],
  marker: string,
  over: { timeoutMs?: number; cliName?: (reserved: string) => string } = {},
): Promise<Prepared> {
  const port = createDockerPort();
  const wrappers = await createOwnedVolume(port, scope.journal, 'wrappers');
  track('volume', wrappers);
  const npm = await createOwnedVolume(port, scope.journal, 'npm');
  track('volume', npm);
  const cli = await scope.containers.reserve('cli');
  const helpers = [
    await scope.containers.reserve('helper'),
    await scope.containers.reserve('helper'),
  ];
  const labels = ownershipLabels(identity, 'cli');
  delete labels[INSTALL_LABEL];
  const bindRoot = join(scope.dir, 'wrappers');
  return {
    identity,
    volumes: [wrappers, npm],
    frame: {
      kind: CHILD_RUN_KIND,
      spec,
      image,
      names: { cli: over.cliName?.(cli) ?? cli, helpers },
      leaseEnv: { [LEASE_NAME]: marker },
      leaseSeal: [],
      leaseSealRead: null,
      limits: { timeoutMs: over.timeoutMs ?? 60_000, maxRawBytes: 64 * 1024 },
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
        owned: { volumes: [wrappers, npm], networks: [], bindRoots: [bindRoot] },
      },
    },
  };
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

function feedController(scope: ObservationScope, result: ResultFrame): void {
  for (const c of result.created) {
    track('container', c.id);
    scope.containers.created(c.name, c.id);
  }
  for (const evidence of result.cleaned) scope.containers.cleaned(evidence);
}

async function inScope<T>(
  work: (scope: ObservationScope, identity: OwnerIdentity) => Promise<T>,
): Promise<{ value: T; cleanup: Awaited<ReturnType<typeof withObservationScope>>['cleanup'] }> {
  const identity = resolveIdentity(
    { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
  const r = await withObservationScope({ parent, identity, docker: createDockerPort() }, (scope) =>
    work(scope, identity),
  );
  if (!r.ok) throw r.error;
  return { value: r.value, cleanup: r.cleanup };
}

const stubScript = [
  "const net = require('net');",
  "const lease = process.env['" + LEASE_NAME + "'];",
  'const out = (code) => console.log(`ok net=${code} lease=${lease === undefined ? "absent" : "present"} len=${lease === undefined ? 0 : lease.length}`);',
  "const s = net.connect(80, '1.1.1.1');",
  "s.on('connect', () => { out('connected'); process.exit(0); });",
  "s.on('error', (e) => { out(e.code); process.exit(0); });",
  "setTimeout(() => { out('timeout'); process.exit(0); }, 20000);",
].join('\n');

describe.skipIf(!enabled)('benchmark child run against real docker', () => {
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
    parent = mkdtempSync(join(tmpdir(), 't867c-child-run-'));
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

  it('the recorder flags a marker in argv and in env values (positive control)', () => {
    const marker = randomBytes(16).toString('hex');
    recorder.state.marker = marker;
    const before = recorder.state.calls.length;
    recorder.record('docker', ['run', '-e', `X=${marker}`]);
    recorder.record('docker', ['run', '-e', 'X'], { X: marker });
    recorder.record('docker', ['run', '-e', 'X'], { X: 'other' });
    const added = recorder.state.calls.splice(before);
    expect(added.map((c) => flagged(c, marker))).toEqual([true, true, false]);
    recorder.state.marker = '';
  });

  it('runs one stub invocation offline with a leased env and cleans everything by exact id', async () => {
    const marker = randomBytes(16).toString('hex');
    recorder.state.marker = marker;
    recorder.state.calls.length = 0;
    const writes: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof stream.write),
    );
    let observed: {
      result: ResultFrame;
      raw: string;
      outcome: string;
      journal: string;
      volumeInspect: string;
      volumes: string[];
    };
    let cleanup;
    try {
      ({ value: observed, cleanup } = await inScope(async (scope, identity) => {
        const prepared = await prepare(
          scope,
          identity,
          { command: 'node', args: ['-e', stubScript], env: {} },
          marker,
        );
        const result = await run(scope, identity, prepared.frame);
        feedController(scope, result);
        const out = join(scope.dir, CHILD_OUT_DIR);
        const inspected = await docker(['volume', 'inspect', ...prepared.volumes]);
        return {
          result,
          raw: await readFile(join(out, CHILD_RAW_FILE), 'utf8'),
          outcome: await readFile(join(out, CHILD_OUTCOME_FILE), 'utf8'),
          journal: await readFile(join(scope.dir, 'journal.json'), 'utf8'),
          volumeInspect: inspected.stdout,
          volumes: prepared.volumes,
        };
      }));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const { result } = observed;
    expect(result.status).toBe('executed');
    expect(result.outcome).toMatchObject({ exitCode: 0, termination: 'exit', rawComplete: true });
    expect(result.created).toHaveLength(1);
    const [created] = result.created;
    expect(created!.id).toMatch(FULL_ID);
    expect(result.cleaned).toContainEqual(
      expect.objectContaining({ status: 'verified-absent', id: created!.id }),
    );
    expect(await exists('container', created!.id)).toBe(false);
    await drop('container', created!.id);

    expect(observed.raw.trim()).toMatch(/^ok net=E[A-Z]+ lease=present len=32$/);
    expect(JSON.parse(observed.outcome)).toBeTypeOf('object');
    for (const text of [
      JSON.stringify(result),
      observed.raw,
      observed.outcome,
      observed.journal,
      observed.volumeInspect,
      writes.join(''),
    ]) {
      expect(text).not.toContain(marker);
    }

    const calls = recorder.state.calls;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.args[0] === 'run' || c.args[0] === 'create')).toBe(true);
    expect(calls.some((c) => c.envHasMarker && c.envKeys.includes(LEASE_NAME))).toBe(true);
    expect(calls.filter((c) => c.args.some((a) => a.includes(marker)))).toEqual([]);
    recorder.state.marker = '';

    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    expect(cleanup.containers).toContainEqual(
      expect.objectContaining({ status: 'verified-absent', id: created!.id }),
    );
    expect(cleanup.scratch).toBe('removed');
    for (const volume of observed.volumes) await drop('volume', volume);
  }, 120_000);

  it('kills a stub that outlives its deadline and proves the container absent', async () => {
    const marker = randomBytes(16).toString('hex');
    const { value: result, cleanup } = await inScope(async (scope, identity) => {
      const prepared = await prepare(
        scope,
        identity,
        { command: 'node', args: ['-e', 'setTimeout(() => {}, 600000)'], env: {} },
        marker,
        { timeoutMs: 3000 },
      );
      const out = await run(scope, identity, prepared.frame);
      feedController(scope, out);
      return { out, volumes: prepared.volumes };
    }).then((r) => ({ value: r.value, cleanup: r.cleanup }));
    expect(result.out.status).toBe('executed');
    expect(result.out.outcome?.termination).toBe('deadline');
    expect(result.out.created).toHaveLength(1);
    const id = result.out.created[0]!.id;
    expect(id).toMatch(FULL_ID);
    expect(result.out.cleaned).toContainEqual(
      expect.objectContaining({ status: 'verified-absent', id }),
    );
    expect(await exists('container', id)).toBe(false);
    await drop('container', id);
    expect(cleanup.report.unverified).toEqual([]);
    expect(cleanup.report.refused).toEqual([]);
    for (const volume of result.volumes) await drop('volume', volume);
  }, 120_000);

  it('refuses a name outside the install prefix before docker creates anything', async () => {
    const marker = randomBytes(16).toString('hex');
    const { value, cleanup } = await inScope(async (scope, identity) => {
      const prepared = await prepare(
        scope,
        identity,
        { command: 'node', args: ['-e', '0'], env: {} },
        marker,
        { cliName: () => `foreign-${randomUUID()}` },
      );
      const reserved = scope.journal
        .entries()
        .filter((e) => e.kind === 'container')
        .map((e) => e.name);
      const result = await run(scope, identity, prepared.frame);
      feedController(scope, result);
      const present = await Promise.all(reserved.map((name) => exists('container', name)));
      return {
        result,
        reserved,
        present,
        intended: scope.journal.entries().filter((e) => e.kind === 'container'),
        foreign: await exists('container', prepared.frame.names.cli),
        volumes: prepared.volumes,
      };
    });
    expect(value.result).toMatchObject({
      status: 'refused',
      code: 'resource_foreign',
      created: [],
    });
    expect(value.present.every((p) => p === false)).toBe(true);
    expect(value.foreign).toBe(false);
    expect(value.intended.length).toBe(3);
    expect(value.intended.every((e) => e.status === 'intended')).toBe(true);
    const report = cleanup.report;
    for (const name of value.reserved) {
      const hits = [report.removed, report.unverified, report.refused].filter((list) =>
        list.some((e) => e.name === name),
      );
      expect(hits).toHaveLength(1);
    }
    for (const volume of value.volumes) await drop('volume', volume);
  }, 120_000);
});
