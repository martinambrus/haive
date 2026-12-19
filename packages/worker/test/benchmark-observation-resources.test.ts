import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { allowlistIdentity, canonicalDomains } from '../src/benchmark/egress-profile.js';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import {
  SandboxResourcesFailure,
  assertResourcesMatchProof,
  buildOwnedSandboxResources,
  toRunResources,
  type ProvenForResources,
} from '../src/benchmark/observation-resources.js';
import { ResourceRefusal } from '../src/benchmark/resource-guards.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedVolume,
  resolveIdentity,
  type JournalEntry,
} from '../src/benchmark/resource-owner.js';
import { assertOwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import { wrapperWorkerRoot } from '../src/sandbox/wrapper-paths.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  removeTempDirs();
});

const LIVE = 'live_a';
const hex = (n = 16) => randomBytes(n).toString('hex');
const IMAGE = `sha256:${hex(32)}`;
const GATEWAY_IMAGE = `sha256:${hex(32)}`;
const PROFILE = {
  version: 1,
  transport: 'claude-code',
  adapter: 'claude-code',
  domains: ['API.example.com', 'b.example.com', 'api.example.com'],
};
const CANONICAL = ['api.example.com', 'b.example.com'];
const CAPS = { memoryMb: 512, cpus: 1, pidsLimit: 64 };
const PROXY_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

const flush = () => vi.advanceTimersByTimeAsync(0);
/** A real 1 ms wait of the event loop, so file io can settle, kept before the fake clock replaces it. */
const realTurn = (
  (fn) => () =>
    new Promise<void>((resolve) => fn(resolve, 1))
)(setTimeout);
/** Real file work is not on the fake clock: yield to the io loop until the awaited point is observed. */
async function reached(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 6000; i += 1) {
    if (predicate()) return;
    await realTurn();
    await flush();
  }
  throw new Error('the awaited point was never reached');
}
const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

function world() {
  const identity = resolveIdentity(
    { owner: 't867p5-test', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
  const journal = new ResourceJournal(identity);
  const fake = new FakeEgressDocker();
  const upstream = `${identity.installId}-upstream-${hex(8)}`;
  const network = `${identity.installId}-sandbox-${hex(8)}`;
  const proxyEnv = Object.fromEntries(
    PROXY_NAMES.map((k) => [
      k,
      k.toLowerCase().startsWith('no') ? 'localhost' : 'http://10.0.0.2:3128',
    ]),
  );
  const proven: ProvenForResources = {
    scope: { network: { name: network }, proxyEnv: { ...proxyEnv } },
    proof: {
      fact: {
        mode: 'gateway',
        network,
        internal: true,
        hostAddress: 'inhibited',
        gatewayContainerId: hex(32),
        allowlistHash: allowlistIdentity(PROFILE, GATEWAY_IMAGE).hash,
        proxyEnv: { ...proxyEnv },
      },
    },
  };
  const pool = {
    reserve: async () => `${identity.installId}-cli-${hex(8)}`,
    created: () => undefined,
    cleaned: () => undefined,
  };
  const scopeDir = tempDir('bench-resources-');
  const build = (over: Partial<Parameters<typeof buildOwnedSandboxResources>[0]> = {}) =>
    buildOwnedSandboxResources({
      docker: fake.port,
      journal,
      containers: pool,
      proven,
      profile: PROFILE,
      gatewayImageId: GATEWAY_IMAGE,
      image: IMAGE,
      scopeDir,
      liveInstallId: LIVE,
      caps: CAPS,
      tmpfsBytes: 4096,
      ...over,
    });
  return { identity, journal, fake, upstream, network, proxyEnv, proven, pool, scopeDir, build };
}
type World = ReturnType<typeof world>;

const volumeCreates = (w: World) =>
  w.fake.calls.filter((c) => c[0] === 'volume' && c[1] === 'create');
const ctxOf = (w: World) => ({
  image: IMAGE,
  supervisionInstallId: w.identity.installId,
  defaultWrapperWorkerRoot: wrapperWorkerRoot(),
});

describe('buildOwnedSandboxResources', () => {
  it('builds resources the runtime guard accepts, exactly as specified', async () => {
    const w = world();
    const built = await w.build();
    const { resources } = built;
    expect(() => assertOwnedSandboxResources(resources, ctxOf(w))).not.toThrow();
    expect(() =>
      assertResourcesMatchProof(resources, w.proven, PROFILE, GATEWAY_IMAGE),
    ).not.toThrow();

    const wrappersDir = path.join(w.scopeDir, 'wrappers');
    expect(resources.installId).toBe(w.identity.installId);
    expect(resources.liveInstallId).toBe(LIVE);
    expect(resources.wrappers).toEqual({
      volume: resources.wrappers.volume,
      workerPath: wrappersDir,
      sandboxPath: '/haive/wrappers',
    });
    expect(resources.networks).toEqual({ sandbox: w.network });
    expect(resources.egress).toEqual({
      network: w.network,
      domains: CANONICAL,
      proxyEnv: w.proxyEnv,
    });
    expect(resources.egress!.proxyEnv).not.toBe(w.proven.scope.proxyEnv);
    expect(resources.owned).toEqual({
      volumes: [resources.wrappers.volume, resources.npmCacheVolume],
      networks: [w.network],
      bindRoots: [wrappersDir, path.join(w.scopeDir, 'repos')],
    });
    expect(resources.owned.networks).not.toContain(w.upstream);
    expect(resources.caps).toEqual(CAPS);
    expect(resources.tmpfsBytes).toBe(4096);
    expect(resources.containers).toBe(w.pool);
    expect(Object.keys(resources.labels)).not.toContain(INSTALL_LABEL);
    expect(Object.keys(resources.labels).every((k) => k.startsWith('haive.benchmark.'))).toBe(true);
    expect(resources.labels['haive.benchmark.owner']).toBe('t867p5-test');
    expect(statSync(wrappersDir).mode & 0o777).toBe(0o755);
    expect(canonicalDomains(PROFILE.domains)).toEqual(CANONICAL);
  });

  it('creates the wrappers volume bind-backed and the npm volume plain, both journalled created', async () => {
    const w = world();
    const { resources } = await w.build();
    const creates = volumeCreates(w);
    expect(creates).toHaveLength(2);
    const wrappersArgv = creates.find((a) => a.includes(resources.wrappers.volume))!;
    const npmArgv = creates.find((a) => a.includes(resources.npmCacheVolume))!;
    const device = path.join(w.scopeDir, 'wrappers');
    expect(wrappersArgv).toEqual(expect.arrayContaining(['--driver', 'local', `device=${device}`]));
    expect(wrappersArgv.filter((a) => a.startsWith('device='))).toHaveLength(1);
    expect(wrappersArgv).toContain('o=bind');
    expect(npmArgv.some((a) => a.startsWith('device=') || a === '--driver')).toBe(false);
    const fakeWrappers = w.fake.volumes.find((v) => v.name === resources.wrappers.volume)!;
    expect(fakeWrappers.options).toEqual({ type: 'none', o: 'bind', device });
    expect(fakeWrappers.labels[INSTALL_LABEL]).toBe(w.identity.installId);
    const entries = w.journal.entries();
    expect(entries.map((e) => [e.kind, e.role, e.status])).toEqual([
      ['volume', 'wrappers', 'created'],
      ['volume', 'npm', 'created'],
    ]);
  });

  it('never puts a secret in a docker argv', async () => {
    const w = world();
    const secret = hex(24);
    const withSecret = `http://bench:${secret}@10.0.0.2:3128`;
    w.proven.scope.proxyEnv.HTTP_PROXY = withSecret;
    (w.proven.proof.fact.proxyEnv as Record<string, string>).HTTP_PROXY = withSecret;
    await w.build();
    const flat = w.fake.calls.flat().join('\n');
    expect(flat).not.toContain(secret);
    expect(flat).not.toContain(w.proxyEnv.HTTP_PROXY!);
    for (const opts of w.fake.callOpts) expect(opts?.env).toBeUndefined();
  });

  it('teardown removes only its own two volumes and a foreign journalled volume survives', async () => {
    const w = world();
    const foreign = await createOwnedVolume(w.fake.port, w.journal, 'foreign');
    const built = await w.build();
    expect(w.fake.volumes).toHaveLength(3);
    const report = await built.teardown();
    expect(report.status).toBe('verified-absent');
    expect([...report.removed].sort()).toEqual(
      [built.resources.wrappers.volume, built.resources.npmCacheVolume].sort(),
    );
    expect(w.fake.volumes.map((v) => v.name)).toEqual([foreign]);
    expect(w.journal.entries().find((e) => e.name === foreign)!.status).toBe('created');
    await built.teardown();
    expect(w.fake.calls.filter((c) => c[0] === 'volume' && c[1] === 'rm')).toHaveLength(2);
  });

  it('a refused build tears the volumes down by name and carries the code', async () => {
    const w = world();
    w.proven.proof.fact.internal = false;
    const e = (await caught(w.build())) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('egress_construction_invalid');
    expect(e.cleanup.status).toBe('verified-absent');
    expect(e.cleanup.removed).toHaveLength(2);
    expect(w.fake.volumes).toEqual([]);
    expect(e.message).not.toContain(w.scopeDir);
  });

  it('a runtime refusal maps to its own code', async () => {
    const w = world();
    const e = (await caught(w.build({ image: 'latest' }))) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('resources_failed');
    expect(w.fake.volumes).toEqual([]);
    const f = world();
    const g = (await caught(
      f.build({ liveInstallId: f.identity.installId }),
    )) as SandboxResourcesFailure;
    expect(g.code).toBe('install_live');
  });
});

describe('assertResourcesMatchProof', () => {
  async function valid() {
    const w = world();
    const { resources } = await w.build();
    const copy = (): OwnedSandboxResources =>
      structuredClone({ ...resources, containers: undefined }) as never;
    return { w, resources, copy };
  }

  const refuse = (fn: () => unknown): { name: string; code: string } => {
    try {
      fn();
    } catch (e) {
      if (e instanceof EgressRefusal || e instanceof ResourceRefusal) {
        return { name: e.name, code: e.code };
      }
      throw e;
    }
    throw new Error('expected a refusal');
  };

  type Mutation = [
    string,
    (r: OwnedSandboxResources, w: World) => void,
    string,
    ((w: World) => void)?,
  ];
  const mutations: Mutation[] = [
    [
      'the upstream network as sandbox',
      (r, w) => void (r.networks.sandbox = w.upstream),
      'network_unowned',
    ],
    [
      'a foreign network name',
      (r) => void (r.networks.sandbox = `foreign-${hex(4)}`),
      'network_unowned',
    ],
    ['no sandbox network', (r) => void (r.networks = {}), 'network_unowned'],
    [
      'an extra network key',
      (r) => void ((r.networks as Record<string, string>).other = 'x'),
      'network_unowned',
    ],
    ['missing egress', (r) => void delete r.egress, 'egress_mismatch'],
    [
      'egress on another network',
      (r, w) => void (r.egress!.network = w.upstream),
      'egress_mismatch',
    ],
    [
      'a proxyEnv value changed',
      (r) => void ((r.egress!.proxyEnv as Record<string, string>).HTTP_PROXY = 'http://10.9.9.9:1'),
      'egress_proxy_env_mismatch',
    ],
    [
      'a proxyEnv key missing',
      (r) => void delete (r.egress!.proxyEnv as Record<string, string>).no_proxy,
      'egress_proxy_env_mismatch',
    ],
    [
      'a proxyEnv key extra',
      (r) => void ((r.egress!.proxyEnv as Record<string, string>).ALL_PROXY = 'x'),
      'egress_proxy_env_mismatch',
    ],
    [
      'proxyEnv that differs only from the proof fact',
      () => undefined,
      'egress_proxy_env_mismatch',
      (w) => void (w.proven.proof.fact.proxyEnv = { ...w.proxyEnv, NO_PROXY: 'elsewhere' }),
    ],
    [
      'proxyEnv that differs only from the scope',
      () => undefined,
      'egress_proxy_env_mismatch',
      (w) => void (w.proven.scope.proxyEnv.HTTPS_PROXY = 'http://10.8.8.8:1'),
    ],
    [
      'domains unsorted',
      (r) => void (r.egress!.domains = [...CANONICAL].reverse()),
      'egress_mismatch',
    ],
    [
      'domains different',
      (r) => void (r.egress!.domains = [...CANONICAL, 'c.example.com']),
      'egress_mismatch',
    ],
    [
      'owned networks with the upstream',
      (r, w) => void (r.owned.networks = [w.network, w.upstream]),
      'network_unowned',
    ],
    ['owned networks empty', (r) => void (r.owned.networks = []), 'network_unowned'],
    [
      'an install label in labels',
      (r, w) => void (r.labels = { ...r.labels, [INSTALL_LABEL]: w.identity.installId }),
      'label_conflict',
    ],
    [
      'a task label in labels',
      (r) => void (r.labels = { ...r.labels, 'haive.task.id': 'x' }),
      'label_conflict',
    ],
    [
      'an invocation label in labels',
      (r) => void (r.labels = { ...r.labels, 'haive.invocation.id': 'x' }),
      'label_conflict',
    ],
    [
      'fact.internal false',
      () => undefined,
      'egress_construction_invalid',
      (w) => void (w.proven.proof.fact.internal = false),
    ],
    [
      'fact.mode not gateway',
      () => undefined,
      'egress_mismatch',
      (w) => void ((w.proven.proof.fact as { mode: string }).mode = 'none'),
    ],
    [
      'fact.network differs',
      () => undefined,
      'network_unowned',
      (w) => void (w.proven.proof.fact.network = w.upstream),
    ],
  ];

  it.each(mutations)('refuses %s', async (_name, mutate, code, prove) => {
    const { w, copy } = await valid();
    const resources = copy();
    mutate(resources, w);
    prove?.(w);
    expect(
      refuse(() => assertResourcesMatchProof(resources, w.proven, PROFILE, GATEWAY_IMAGE)).code,
    ).toBe(code);
  });

  it('refuses profile domains that differ from the egress domains', async () => {
    const { w, copy } = await valid();
    expect(
      refuse(() =>
        assertResourcesMatchProof(
          copy(),
          w.proven,
          { ...PROFILE, domains: ['other.example.com'] },
          GATEWAY_IMAGE,
        ),
      ).code,
    ).toBe('egress_mismatch');
  });

  it('refuses a proof built for a widened profile', async () => {
    const { w, copy } = await valid();
    const widened = { ...PROFILE, domains: [...PROFILE.domains, 'extra.example.com'] };
    w.proven.proof.fact.allowlistHash = allowlistIdentity(widened, GATEWAY_IMAGE).hash;
    const e = refuse(() => assertResourcesMatchProof(copy(), w.proven, PROFILE, GATEWAY_IMAGE));
    expect(e.code).toBe('egress_mismatch');
  });

  it('refuses a proof built for a different gateway image', async () => {
    const { w, copy } = await valid();
    w.proven.proof.fact.allowlistHash = allowlistIdentity(PROFILE, `sha256:${hex(32)}`).hash;
    const e = refuse(() => assertResourcesMatchProof(copy(), w.proven, PROFILE, GATEWAY_IMAGE));
    expect(e.code).toBe('egress_mismatch');
  });

  it('refuses when the caller names a different gateway image than the proof', async () => {
    const { w, copy } = await valid();
    const e = refuse(() =>
      assertResourcesMatchProof(copy(), w.proven, PROFILE, `sha256:${hex(32)}`),
    );
    expect(e.code).toBe('egress_mismatch');
  });

  it('the build fails with egress_mismatch for a mismatched proof and tears down what it made', async () => {
    const w = world();
    w.proven.proof.fact.allowlistHash = hex(32);
    const e = (await caught(w.build())) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('egress_mismatch');
    expect(e.cleanup.status).toBe('verified-absent');
    expect(w.fake.volumes).toEqual([]);
  });

  it('the runtime guard refuses an unjournalled volume and a bind root outside the scope dir', async () => {
    const { w, copy } = await valid();
    const a = copy();
    a.owned.volumes = [a.npmCacheVolume];
    expect(refuse(() => assertOwnedSandboxResources(a, ctxOf(w))).code).toBe('volume_unowned');
    const b = copy();
    b.owned.bindRoots = ['/somewhere/else'];
    expect(refuse(() => assertOwnedSandboxResources(b, ctxOf(w))).code).toBe(
      'mount_bind_arbitrary',
    );
  });
});

describe('toRunResources', () => {
  it('drops the install ids and the pool, keeps egress and copies it', async () => {
    const w = world();
    const { resources } = await w.build();
    const run = toRunResources(resources);
    expect(Object.keys(run).sort()).toEqual(
      [
        'caps',
        'egress',
        'labels',
        'networks',
        'npmCacheVolume',
        'owned',
        'tmpfsBytes',
        'wrappers',
      ].sort(),
    );
    expect(run.egress).toEqual(resources.egress);
    expect(run.egress!.proxyEnv).not.toBe(resources.egress!.proxyEnv);
    expect(JSON.stringify(run)).not.toContain(LIVE);
    const bare = toRunResources({ ...resources, egress: undefined });
    expect('egress' in bare).toBe(false);
  });
});

describe('deadline and crash', () => {
  it('a never-settling volume create settles at totalMs with resources_deadline', async () => {
    const w = world();
    w.fake.hooks.push({ match: (a) => a[0] === 'volume' && a[1] === 'create', action: 'hang' });
    const p = caught(
      w.build({
        limits: {
          totalMs: 5_000,
          commandTimeoutMs: 600_000,
          cleanup: { totalMs: 1_000, commandTimeoutMs: 500 },
        },
      }),
    );
    await reached(() => volumeCreates(w).length === 1);
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    // teardown waits for the abandoned call until its own deadline
    await vi.advanceTimersByTimeAsync(1_000);
    const e = (await p) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('resources_deadline');
    expect(e.cleanup.status).toBe('egress_cleanup_unverified');
  });

  it('waits for a late completion before listing, then removes the volume by exact name', async () => {
    const w = world();
    const hook = {
      match: (a: string[]) => a[0] === 'volume' && a[1] === 'create',
      action: 'late' as const,
    };
    w.fake.hooks.push(hook);
    const p = caught(
      w.build({
        limits: {
          totalMs: 5_000,
          commandTimeoutMs: 600_000,
          cleanup: { totalMs: 60_000, commandTimeoutMs: 5_000 },
        },
      }),
    );
    await reached(() => volumeCreates(w).length === 1);
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(w.fake.calls.some((c) => c[0] === 'volume' && c[1] !== 'create')).toBe(false);
    expect(w.fake.volumes).toEqual([]);
    (hook as { release?: () => void }).release!();
    const e = (await p) as SandboxResourcesFailure;
    expect(e.code).toBe('resources_deadline');
    expect(e.cleanup.status).toBe('verified-absent');
    expect(w.fake.volumes).toEqual([]);
    const lsAt = w.fake.calls.findIndex((c) => c[0] === 'volume' && c[1] === 'ls');
    const createAt = w.fake.calls.findIndex((c) => c[0] === 'volume' && c[1] === 'create');
    expect(lsAt).toBeGreaterThan(createAt);
    expect(w.fake.created.filter((c) => c.kind === 'volume')).toHaveLength(1);
  });

  it('a crash after the effect leaves a journal that cleanup empties by exact name', async () => {
    const w = world();
    w.fake.hooks.push({ match: (a) => a[0] === 'volume' && a[1] === 'create', action: 'crash' });
    // the build's own teardown cannot remove it, so only the journal knows the volume
    w.fake.hooks.push({ match: (a) => a[0] === 'volume' && a[1] === 'rm', action: 'fail' });
    const saved: JournalEntry[][] = [];
    const journal = new ResourceJournal(
      w.identity,
      async (entries) => void saved.push([...entries]),
    );
    const e = (await caught(
      w.build({ journal, limits: { cleanup: { totalMs: 5_000, commandTimeoutMs: 1_000 } } }),
    )) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('resources_failed');
    expect(e.cleanup.status).toBe('egress_cleanup_unverified');
    expect(w.fake.volumes).toHaveLength(1);

    const restored = ResourceJournal.restore(w.identity, saved[saved.length - 1]);
    w.fake.hooks.length = 0;
    const report = await cleanupJournalled(restored, w.fake.port);
    expect(report.unverified).toEqual([]);
    expect(report.removed.map((r) => r.name)).toEqual([w.fake.created[0]!.name]);
    expect(w.fake.volumes).toEqual([]);
  });

  it('a journal created-write that never settles does not hold the teardown off the created volume', async () => {
    const w = world();
    class HungCreated extends ResourceJournal {
      override created(): Promise<void> {
        return new Promise<void>(() => undefined);
      }
    }
    const journal = new HungCreated(w.identity);
    const p = caught(
      w.build({
        journal,
        limits: { totalMs: 5_000, cleanup: { totalMs: 60_000, commandTimeoutMs: 5_000 } },
      }),
    );
    await reached(() => w.fake.volumes.length === 1);
    const name = w.fake.volumes[0]!.name;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    const e = (await p) as SandboxResourcesFailure;
    expect(e).toBeInstanceOf(SandboxResourcesFailure);
    expect(e.code).toBe('resources_deadline');
    expect(e.cleanup.status).toBe('verified-absent');
    expect(e.cleanup.removed).toEqual([name]);
    expect(w.fake.volumes).toEqual([]);
  });

  it('a hanging volume rm yields egress_cleanup_unverified and the call still settles', async () => {
    const w = world();
    const built = await w.build({ limits: { cleanup: { totalMs: 2_000, commandTimeoutMs: 500 } } });
    w.fake.hooks.push({ match: (a) => a[0] === 'volume' && a[1] === 'rm', action: 'hang' });
    const p = built.teardown();
    await reached(() => w.fake.calls.some((c) => c[0] === 'volume' && c[1] === 'rm'));
    await vi.advanceTimersByTimeAsync(2_000);
    const report = await p;
    expect(report.status).toBe('egress_cleanup_unverified');
    expect(report.unverified.length).toBeGreaterThan(0);
  });

  it('the caller signal stops the build with resources_deadline', async () => {
    const w = world();
    const ac = new AbortController();
    w.fake.hooks.push({ match: (a) => a[0] === 'volume' && a[1] === 'create', action: 'hang' });
    const p = caught(
      w.build({
        signal: ac.signal,
        limits: { cleanup: { totalMs: 1_000, commandTimeoutMs: 500 } },
      }),
    );
    await reached(() => volumeCreates(w).length === 1);
    ac.abort();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(((await p) as SandboxResourcesFailure).code).toBe('resources_deadline');
  });

  it('leaves only the wrappers directory in the scope dir', async () => {
    const w = world();
    await w.build();
    expect(readdirSync(w.scopeDir)).toEqual(['wrappers']);
  });
});
