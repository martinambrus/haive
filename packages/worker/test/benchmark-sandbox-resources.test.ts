import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  resolveRunnerCaps: vi.fn(async (): Promise<never> => {
    throw new Error('resolveRunnerCaps must not be called under owned resources');
  }),
  runInSandbox: vi.fn(),
  watchSupersededRun: vi.fn(),
  rmFail: false,
  logWarn: vi.fn(),
}));
vi.mock('../src/sandbox/runtime-caps.js', () => ({ resolveRunnerCaps: stubs.resolveRunnerCaps }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      if (stubs.rmFail) throw new Error('rm refused');
      return actual.rm(...args);
    }) as typeof actual.rm,
  };
});
vi.mock('@haive/shared', async (original) => {
  const actual = await original<typeof import('@haive/shared')>();
  return {
    ...actual,
    logger: {
      ...actual.logger,
      child: () => ({ ...actual.logger.child({}), warn: stubs.logWarn }),
    },
  };
});

import {
  buildMountArgs,
  type DockerRunner,
  type DockerRunOpts,
  type DockerVolumeMount,
} from '../src/sandbox/docker-runner.js';
import { npmCacheMount, NPM_CACHE_VOLUME } from '../src/sandbox/npm-cache.js';
import {
  assertOwnedSandboxResources,
  type OwnedSandboxResources,
} from '../src/sandbox/owned-resources.js';
import { DEFAULT_INSTALL_ID } from '@haive/shared/naming';
import {
  runInSandbox,
  type SandboxRunnerOptions,
  type SandboxRunSpec,
} from '../src/sandbox/sandbox-runner.js';
import { ResourceRefusal, type RefusalCode } from '../src/benchmark/resource-guards.js';

const hex = (n: number): string => randomBytes(n).toString('hex');
const INSTALL = `bench_${hex(8)}`;
const LIVE = 'haive';
const IMAGE = `sha256:${hex(32)}`;
const DEFAULT_ROOT = '/var/lib/haive/wrappers';
const ran = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'haive-owned-resources-'));
  stubs.rmFail = false;
  stubs.logWarn.mockReset();
  stubs.resolveRunnerCaps.mockClear();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const resources = (over: Partial<OwnedSandboxResources> = {}): OwnedSandboxResources => {
  const built = baseResources(over);
  // The journal lists exactly what the object names, unless a test overrides it.
  return {
    ...built,
    owned: over.owned ?? {
      volumes: [built.wrappers.volume, built.npmCacheVolume],
      networks: built.networks.sandbox ? [built.networks.sandbox] : [],
      bindRoots: [root],
    },
  };
};
const baseResources = (over: Partial<OwnedSandboxResources>): OwnedSandboxResources => ({
  owned: { volumes: [], networks: [], bindRoots: [] },
  installId: INSTALL,
  liveInstallId: LIVE,
  labels: {
    'haive.benchmark.owner': hex(8),
    'haive.benchmark.observation': randomBytes(4).toString('hex'),
  },
  wrappers: {
    volume: `${INSTALL}_wrappers_${hex(4)}`,
    workerPath: root,
    sandboxPath: '/haive/wrappers',
  },
  npmCacheVolume: `${INSTALL}_npm_${hex(4)}`,
  networks: {},
  caps: { memoryMb: 2048, cpus: 1, pidsLimit: 128 },
  containers: {
    reserve: async (role) => `${INSTALL}-${role}-${randomBytes(4).toString('hex')}`,
    created: () => {},
    cleaned: () => {},
  },
  tmpfsBytes: 64 * 1024 * 1024,
  ...over,
});
const ctx = (over: Partial<Parameters<typeof assertOwnedSandboxResources>[1]> = {}) => ({
  image: IMAGE,
  supervisionInstallId: INSTALL,
  defaultWrapperWorkerRoot: DEFAULT_ROOT,
  ...over,
});
const refusal = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResourceRefusal);
    return (e as ResourceRefusal).code;
  }
  return undefined;
};
const code = (r: OwnedSandboxResources, c = ctx()): RefusalCode | string | undefined =>
  refusal(() => assertOwnedSandboxResources(r, c));

describe('Q1 assertOwnedSandboxResources refuses with its own code', () => {
  it('accepts a fully owned object', () => {
    expect(code(resources())).toBeUndefined();
    expect(code(resources({ networks: { sandbox: `${INSTALL}-net-${hex(4)}` } }))).toBeUndefined();
  });

  it('refuses the default, live, invalid and missing install', () => {
    expect(code(resources({ installId: 'haive' }))).toBe('install_default');
    expect(code(resources({ liveInstallId: INSTALL }))).toBe('install_live');
    expect(code(resources({ installId: 'Bad-Id' }))).toBe('install_invalid');
    expect(code(resources({ installId: '' }))).toBe('install_missing');
  });

  it('refuses a missing or different supervision install', () => {
    expect(code(resources(), ctx({ supervisionInstallId: undefined }))).toBe('label_conflict');
    expect(code(resources(), ctx({ supervisionInstallId: `bench_${hex(8)}` }))).toBe(
      'label_conflict',
    );
  });

  it('refuses a reserved label', () => {
    for (const key of ['haive.install', 'haive.task.id', 'haive.invocation.id']) {
      expect(code(resources({ labels: { [key]: 'x' } }))).toBe('label_conflict');
    }
  });

  it('refuses default, live-family and unowned volumes for wrappers and the npm cache', () => {
    const wrappers = (volume: string) =>
      resources().wrappers && { ...resources().wrappers, volume };
    expect(code(resources({ wrappers: wrappers('haive_wrappers') }))).toBe('volume_default_family');
    expect(code(resources({ wrappers: wrappers(`other_${hex(4)}`) }))).toBe('volume_unowned');
    expect(code(resources({ npmCacheVolume: 'haive_npm_cache' }))).toBe('volume_default_family');
    expect(code(resources({ npmCacheVolume: `live_${hex(4)}`, liveInstallId: 'live' }))).toBe(
      'volume_default_family',
    );
    expect(code(resources({ npmCacheVolume: `other_${hex(4)}` }))).toBe('volume_unowned');
  });

  it('refuses the default wrapper worker root, a path inside it and relative paths', () => {
    const w = (workerPath: string, sandboxPath = '/haive/wrappers') => ({
      ...resources().wrappers,
      workerPath,
      sandboxPath,
    });
    expect(code(resources({ wrappers: w(DEFAULT_ROOT) }))).toBe('mount_bind_arbitrary');
    expect(code(resources({ wrappers: w(`${DEFAULT_ROOT}/x/../y`) }))).toBe('mount_bind_arbitrary');
    expect(code(resources({ wrappers: w(`${DEFAULT_ROOT}/${hex(4)}`) }))).toBe(
      'mount_bind_arbitrary',
    );
    expect(code(resources({ wrappers: w('relative/dir') }))).toBe('mount_bind_arbitrary');
    expect(code(resources({ wrappers: w(root, 'relative') }))).toBe('mount_bind_arbitrary');
  });

  it('refuses a wrapper worker path outside every owned bind root', () => {
    const w = (workerPath: string) => ({ ...resources().wrappers, workerPath });
    expect(code(resources({ wrappers: w(`/elsewhere-${hex(4)}/w`) }))).toBe('mount_bind_arbitrary');
    expect(code(resources({ wrappers: w(`${root}/../x`) }))).toBe('mount_bind_arbitrary');
    expect(code(resources({ wrappers: w(`${root}c`) }))).toBe('mount_bind_arbitrary');
    const r = resources();
    expect(code(resources({ ...r, owned: { ...r.owned, bindRoots: [`${root}/sub`] } }))).toBe(
      'mount_bind_arbitrary',
    );
  });

  it('accepts a wrapper worker path equal to or inside an owned bind root', () => {
    const w = (workerPath: string) => ({ ...resources().wrappers, workerPath });
    expect(code(resources({ wrappers: w(root) }))).toBeUndefined();
    expect(code(resources({ wrappers: w(`${root}/${hex(4)}/`) }))).toBeUndefined();
  });

  it('refuses default, live and foreign network names', () => {
    for (const sandbox of ['haive-network', 'live-sandbox', `other-${hex(4)}`, `${INSTALL}_net`]) {
      expect(code(resources({ networks: { sandbox }, liveInstallId: 'live' }))).toBe(
        'network_unowned',
      );
    }
  });

  it('refuses names that pass the prefix rule but are not journalled', () => {
    const r = resources();
    const owned = (over: Partial<OwnedSandboxResources['owned']>) => ({ ...r.owned, ...over });
    expect(code(resources({ owned: owned({ volumes: [r.npmCacheVolume] }) }))).toBe(
      'volume_unowned',
    );
    expect(code(resources({ owned: owned({ volumes: [r.wrappers.volume] }) }))).toBe(
      'volume_unowned',
    );
    const net = `${INSTALL}-net-${hex(4)}`;
    expect(
      code(resources({ ...r, networks: { sandbox: net }, owned: owned({ networks: [] }) })),
    ).toBe('network_unowned');
    expect(
      code(
        resources({
          ...r,
          networks: { sandbox: net },
          owned: owned({ networks: [`${INSTALL}-x`] }),
        }),
      ),
    ).toBe('network_unowned');
  });

  it('refuses relative, root and dotdot bind roots', () => {
    const r = resources();
    for (const bindRoots of [['relative/dir'], ['/'], [`${root}/../escape`]]) {
      expect(code(resources({ ...r, owned: { ...r.owned, bindRoots } }))).toBe(
        'mount_bind_arbitrary',
      );
    }
  });

  it('refuses a mutable image and bad caps or tmpfs size', () => {
    const range = (r: OwnedSandboxResources, c = ctx()) => {
      try {
        assertOwnedSandboxResources(r, c);
      } catch (e) {
        return e instanceof RangeError;
      }
      return false;
    };
    expect(range(resources(), ctx({ image: 'haive-cli-sandbox:latest' }))).toBe(true);
    expect(range(resources(), ctx({ image: `sha256:${hex(8)}` }))).toBe(true);
    const caps = (c: Partial<OwnedSandboxResources['caps']>) => ({ ...resources().caps, ...c });
    expect(range(resources({ caps: caps({ memoryMb: 0 }) }))).toBe(true);
    expect(range(resources({ caps: caps({ memoryMb: 1.5 }) }))).toBe(true);
    expect(range(resources({ caps: caps({ pidsLimit: -1 }) }))).toBe(true);
    expect(range(resources({ caps: caps({ cpus: Number.NaN }) }))).toBe(true);
    expect(range(resources({ caps: caps({ cpus: 0 }) }))).toBe(true);
    expect(range(resources({ tmpfsBytes: 0 }))).toBe(true);
    expect(range(resources({ tmpfsBytes: Number.POSITIVE_INFINITY }))).toBe(true);
    expect(range(resources({ caps: caps({ cpus: 0.5 }) }))).toBe(false);
  });
});

const recording = (calls: DockerRunOpts[], before?: () => void): DockerRunner =>
  ({
    run: async (opts: DockerRunOpts) => {
      calls.push(opts);
      before?.();
      return ran;
    },
  }) as unknown as DockerRunner;

const supervised = (over: Partial<SandboxRunSpec> = {}): SandboxRunSpec => ({
  command: 'claude',
  args: ['-p', 'x'],
  wrapperContent: 'exec "$@"',
  supervision: { installId: INSTALL },
  ...over,
});
const noneOpts: SandboxRunnerOptions = { networkPolicy: { mode: 'none', domains: [], ips: [] } };

describe('Q1b the live install travels explicitly, never from the child env', () => {
  it('runs inside a child-like env and refuses an explicit live id equal to the benchmark install', async () => {
    const before = process.env.HAIVE_INSTALL_ID;
    process.env.HAIVE_INSTALL_ID = INSTALL;
    try {
      const calls: DockerRunOpts[] = [];
      await runInSandbox(supervised(), {
        image: IMAGE,
        docker: recording(calls),
        ...noneOpts,
        resources: resources({ liveInstallId: LIVE }),
      });
      expect(calls).toHaveLength(1);
      await expect(
        runInSandbox(supervised(), {
          image: IMAGE,
          docker: recording([]),
          ...noneOpts,
          resources: resources({ liveInstallId: INSTALL }),
        }),
      ).rejects.toMatchObject({ code: 'install_live' });
    } finally {
      if (before === undefined) delete process.env.HAIVE_INSTALL_ID;
      else process.env.HAIVE_INSTALL_ID = before;
    }
  });

  it('refuses a missing or empty live install id', () => {
    expect(code(resources({ liveInstallId: '' }))).toBe('install_missing');
    expect(code(resources({ liveInstallId: undefined as unknown as string }))).toBe(
      'install_missing',
    );
  });
});

describe('Q2 a valid resources object shapes the single docker run', () => {
  it('uses the owned volume, network, caps, labels, pull never and sized tmpfs', async () => {
    const r = resources({ networks: { sandbox: `${INSTALL}-net-${hex(4)}` } });
    const calls: DockerRunOpts[] = [];
    await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      resources: r,
      taskId: 'task-1',
      wrapperVolumeName: 'ignored_volume',
      wrapperWorkerPath: '/ignored',
      extraMounts: [
        { source: '', target: '/tmp', tmpfs: true },
        { source: '', target: '/ro', tmpfs: true, readOnly: true },
        { source: '', target: '/sized', tmpfs: true, tmpfsSizeBytes: 5 },
      ],
    });
    expect(calls).toHaveLength(1);
    const run = calls[0]!;
    const volumes = run.mounts!.filter((m) => !m.tmpfs).map((m) => m.source);
    expect(volumes).toEqual([r.wrappers.volume]);
    expect(run.network).toBe(r.networks.sandbox);
    expect(run.connectNetworks).toEqual([]);
    expect(run.memoryLimitMb).toBe(r.caps.memoryMb);
    expect(run.cpuLimitMilli).toBe(1000);
    expect(run.pidsLimit).toBe(r.caps.pidsLimit);
    expect(run.labels).toEqual({ ...r.labels, 'haive.task.id': 'task-1' });
    expect(run.pull).toBe('never');
    expect(run.mounts!.find((m) => m.target === '/tmp')!.tmpfsSizeBytes).toBe(r.tmpfsBytes);
    expect(run.mounts!.find((m) => m.target === '/ro')!.tmpfsSizeBytes).toBeUndefined();
    expect(run.mounts!.find((m) => m.target === '/sized')!.tmpfsSizeBytes).toBe(5);
    expect(run.supervision).toEqual({
      installId: INSTALL,
      containerName: expect.stringMatching(new RegExp(`^${INSTALL}-cli-[0-9a-f]{8}$`)),
    });
    expect(stubs.resolveRunnerCaps).not.toHaveBeenCalled();
  });

  it('runs on docker network none without an owned network, even with a task id', async () => {
    const calls: DockerRunOpts[] = [];
    await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      resources: resources(),
      taskId: 'task-1',
    });
    expect(calls[0]!.network).toBe('none');
    expect(calls[0]!.connectNetworks).toEqual([]);
    expect(stubs.resolveRunnerCaps).not.toHaveBeenCalled();
  });
});

describe('Q3 refusals happen before anything is created', () => {
  const cases: [string, Parameters<typeof runInSandbox>[1], SandboxRunSpec][] = [
    [
      'allowlist',
      { networkPolicy: { mode: 'allowlist', domains: ['a.example'], ips: [] } },
      supervised(),
    ],
    ['full', { networkPolicy: { mode: 'full', domains: [], ips: [] } }, supervised()],
    ['no policy', {}, supervised()],
    ['none with egress domains', { ...noneOpts, egressDomains: ['api.example'] }, supervised()],
    ['no supervision', { ...noneOpts }, supervised({ supervision: undefined })],
  ];
  it.each(cases)('refuses %s', async (_name, options, spec) => {
    const calls: DockerRunOpts[] = [];
    await expect(
      runInSandbox(spec, {
        image: IMAGE,
        docker: recording(calls),
        resources: resources(),
        ...options,
      }),
    ).rejects.toBeInstanceOf(ResourceRefusal);
    expect(calls).toHaveLength(0);
    expect(readdirSync(root)).toEqual([]);
  });

  it('refuses a bad resources object before writing the wrapper', async () => {
    const calls: DockerRunOpts[] = [];
    await expect(
      runInSandbox(supervised(), {
        image: IMAGE,
        docker: recording(calls),
        ...noneOpts,
        resources: resources({ installId: 'haive' }),
      }),
    ).rejects.toBeInstanceOf(ResourceRefusal);
    expect(calls).toHaveLength(0);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('Q4 cleanup is awaited under resources', () => {
  it('has removed the wrapper dir by the time runInSandbox resolves', async () => {
    const calls: DockerRunOpts[] = [];
    let during: string[] = [];
    const result = await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls, () => (during = readdirSync(root))),
      ...noneOpts,
      resources: resources(),
    });
    expect(during).toHaveLength(1);
    expect(readdirSync(root)).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it('logs a failing removal and keeps the result', async () => {
    stubs.rmFail = true;
    const result = await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording([]),
      ...noneOpts,
      resources: resources(),
    });
    expect(result).toMatchObject({
      exitCode: 0,
      resolvedCommand: expect.stringContaining('wrapper.sh'),
    });
    expect(stubs.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ wrapperDir: expect.any(String) }),
      'failed to cleanup wrapper dir',
    );
    expect(readdirSync(root)).toHaveLength(1);
  });
});

describe('Q5 production is unchanged without resources', () => {
  it('hands docker exactly the run it handed before', async () => {
    const calls: DockerRunOpts[] = [];
    const result = await runInSandbox(
      { command: 'claude', args: ['-p', 'x'], env: { A: 'b' } },
      {
        image: 'test-image',
        docker: recording(calls),
        wrapperVolumeName: 'haive_wrappers_test',
        wrapperWorkerPath: root,
        extraMounts: [{ source: '', target: '/tmp', tmpfs: true }],
      },
    );
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]!).sort()).toEqual(
      [
        'addHosts',
        'cmd',
        'connectNetworks',
        'env',
        'guardCreate',
        'image',
        'interactive',
        'labels',
        'mounts',
        'network',
        'onStderrChunk',
        'onStdinWritable',
        'onStdoutChunk',
        'signal',
        'stdinInitial',
        'stdinPrompt',
        'timeoutMs',
        'user',
        'workdir',
      ].sort(),
    );
    expect(calls[0]).toMatchObject({
      image: 'test-image',
      cmd: ['claude', '-p', 'x'],
      env: { A: 'b' },
      mounts: [{ source: '', target: '/tmp', tmpfs: true }],
      workdir: '/haive/workdir',
      network: undefined,
      connectNetworks: [],
      labels: undefined,
      user: 'node',
    });
    expect(calls[0]!.mounts![0]).not.toHaveProperty('tmpfsSizeBytes');
    expect(result.exitCode).toBe(0);
    expect(stubs.resolveRunnerCaps).not.toHaveBeenCalled();
  });

  it('renders no tmpfs-size for an unsized tmpfs and keeps the default npm cache mount', () => {
    expect(buildMountArgs([{ source: '', target: '/t', tmpfs: true }])).toEqual([
      '--mount',
      'type=tmpfs,destination=/t',
    ]);
    expect(
      buildMountArgs([{ source: '', target: '/t', tmpfs: true, tmpfsSizeBytes: 4096 }]),
    ).toEqual(['--mount', 'type=tmpfs,destination=/t,tmpfs-size=4096']);
    expect(npmCacheMount()).toEqual({
      source: NPM_CACHE_VOLUME,
      target: '/haive-npm-cache-base',
      readOnly: true,
    });
    expect(npmCacheMount('vol').source).toBe('vol');
  });
});

describe('Q7 the final mount list is checked before docker runs', () => {
  const refused = async (extraMounts: DockerVolumeMount[]) => {
    const calls: DockerRunOpts[] = [];
    const err = await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      resources: resources(),
      extraMounts,
    }).catch((e: unknown) => e);
    expect(calls).toHaveLength(0);
    expect(readdirSync(root)).toEqual([]);
    return err instanceof ResourceRefusal ? err.code : err;
  };

  it('refuses a default-family volume', async () => {
    expect(
      await refused([
        { source: `${DEFAULT_INSTALL_ID}_cli_auth_x`, target: '/auth', kind: 'auth' },
      ]),
    ).toBe('volume_default_family');
  });
  it('refuses a volume the benchmark does not own', async () => {
    expect(await refused([{ source: `other_${hex(4)}`, target: '/v' }])).toBe('volume_unowned');
  });
  it('refuses a host bind outside the roots', async () => {
    expect(await refused([{ source: `/etc/${hex(4)}`, target: '/b' }])).toBe(
      'mount_bind_arbitrary',
    );
  });
  it('refuses a socket bind', async () => {
    expect(await refused([{ source: `${root}/${hex(4)}.sock`, target: '/s' }])).toBe(
      'mount_socket',
    );
  });

  it('lets owned volumes, owned binds and a tmpfs reach docker', async () => {
    const r = resources();
    const volume = `${INSTALL}_repo_${hex(4)}`;
    const calls: DockerRunOpts[] = [];
    await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      resources: { ...r, owned: { ...r.owned, volumes: [...r.owned.volumes, volume] } },
      extraMounts: [
        { source: volume, target: '/repo', subpath: 'w' },
        { source: `${root}/scratch`, target: '/scratch' },
        { source: '', target: '/tmp', tmpfs: true },
      ],
    });
    expect(calls).toHaveLength(1);
    const mounts = calls[0]!.mounts!;
    expect(mounts.find((m) => m.target === '/repo')).toEqual({
      source: volume,
      target: '/repo',
      subpath: 'w',
    });
    expect(mounts.find((m) => m.target === '/scratch')!.source).toBe(`${root}/scratch`);
    expect(mounts.find((m) => m.target === '/tmp')!.tmpfsSizeBytes).toBe(r.tmpfsBytes);
  });
});
