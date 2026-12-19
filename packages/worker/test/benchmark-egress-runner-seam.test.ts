import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  createEgressGateway: vi.fn(async (): Promise<never> => {
    throw new Error('an owned egress run must not build a production gateway');
  }),
  resolveRunnerCaps: vi.fn(async (): Promise<never> => {
    throw new Error('resolveRunnerCaps must not be called under owned resources');
  }),
}));
vi.mock('../src/sandbox/egress-gateway.js', () => ({
  createEgressGateway: stubs.createEgressGateway,
}));
vi.mock('../src/sandbox/runtime-caps.js', () => ({ resolveRunnerCaps: stubs.resolveRunnerCaps }));

import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import { ResourceRefusal } from '../src/benchmark/resource-guards.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
import {
  assertOwnedSandboxResources,
  type OwnedEgressScope,
  type OwnedSandboxResources,
} from '../src/sandbox/owned-resources.js';
import {
  runInSandbox,
  type SandboxRunnerOptions,
  type SandboxRunSpec,
} from '../src/sandbox/sandbox-runner.js';
import { OLLAMA_THINKING_PROXY_HOST } from '../src/cli-adapters/ollama-thinking-proxy.js';
import { OPENROUTER_COMPAT_PROXY_HOST } from '../src/cli-adapters/openrouter-proxy.js';

const hex = (n: number): string => randomBytes(n).toString('hex');
const INSTALL = `bench_${hex(8)}`;
const LIVE = 'haive';
const IMAGE = `sha256:${hex(32)}`;
const ran = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
const NET = `${INSTALL}-egress-in-${hex(16)}`;
const DOMAINS = ['api.anthropic.com'];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'haive-egress-seam-'));
  stubs.createEgressGateway.mockClear();
  stubs.resolveRunnerCaps.mockClear();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const proxyEnv = (address = '172.30.1.2', noProxy = 'localhost,127.0.0.1,::1') => ({
  HTTP_PROXY: `http://${address}:3128`,
  HTTPS_PROXY: `http://${address}:3128`,
  http_proxy: `http://${address}:3128`,
  https_proxy: `http://${address}:3128`,
  NO_PROXY: noProxy,
  no_proxy: noProxy,
});
const scope = (over: Partial<OwnedEgressScope> = {}): OwnedEgressScope => ({
  network: NET,
  domains: DOMAINS,
  proxyEnv: proxyEnv(),
  ...over,
});
const resources = (over: Partial<OwnedSandboxResources> = {}): OwnedSandboxResources => {
  const volumes = [`${INSTALL}_wrappers_${hex(4)}`, `${INSTALL}_npm_${hex(4)}`];
  return {
    installId: INSTALL,
    liveInstallId: LIVE,
    labels: { 'haive.benchmark.owner': hex(8), 'haive.benchmark.observation': hex(4) },
    wrappers: { volume: volumes[0]!, workerPath: root, sandboxPath: '/haive/wrappers' },
    npmCacheVolume: volumes[1]!,
    networks: { sandbox: NET },
    egress: scope(),
    caps: { memoryMb: 2048, cpus: 1, pidsLimit: 128 },
    containers: {
      reserve: async (role) => `${INSTALL}-${role}-${hex(4)}`,
      created: () => {},
      cleaned: () => {},
    },
    tmpfsBytes: 64 * 1024 * 1024,
    owned: { volumes, networks: [NET], bindRoots: [root] },
    ...over,
  };
};
const recording = (calls: DockerRunOpts[]): DockerRunner =>
  ({
    run: async (opts: DockerRunOpts) => {
      calls.push(opts);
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
const egressOpts = (over: SandboxRunnerOptions = {}): SandboxRunnerOptions => ({
  ...noneOpts,
  egressDomains: DOMAINS,
  ...over,
});

const refusal = async (
  run: () => Promise<unknown>,
): Promise<{ type: string; code?: string; message: string }> => {
  try {
    await run();
  } catch (e) {
    const code = (e as { code?: string }).code;
    return {
      type:
        e instanceof EgressRefusal ? 'egress' : e instanceof ResourceRefusal ? 'resource' : 'other',
      code,
      message: (e as Error).message,
    };
  }
  return { type: 'none', message: '' };
};

describe('an owned run with a proven egress scope', () => {
  it('runs on the scope network with exactly the scope proxy env and builds no gateway of its own', async () => {
    const calls: DockerRunOpts[] = [];
    const r = resources();
    await runInSandbox(supervised({ env: { ANTHROPIC_MODEL: 'm', KEEP: '1' } }), {
      image: IMAGE,
      docker: recording(calls),
      ...egressOpts(),
      resources: r,
    });
    expect(calls).toHaveLength(1);
    const run = calls[0]!;
    expect(run.network).toBe(NET);
    expect(run.connectNetworks).toEqual([]);
    expect(run.pull).toBe('never');
    expect(run.env).toEqual({ ANTHROPIC_MODEL: 'm', KEEP: '1', ...proxyEnv() });
    expect(stubs.createEgressGateway).not.toHaveBeenCalled();
    expect(stubs.resolveRunnerCaps).not.toHaveBeenCalled();
  });

  it('carries none of the production NO_PROXY extras', async () => {
    const calls: DockerRunOpts[] = [];
    await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...egressOpts(),
      resources: resources(),
    });
    const noProxy = calls[0]!.env!.NO_PROXY!;
    expect(noProxy).toBe('localhost,127.0.0.1,::1');
    for (const production of ['api', OLLAMA_THINKING_PROXY_HOST, OPENROUTER_COMPAT_PROXY_HOST])
      expect(noProxy.split(',')).not.toContain(production);
  });

  it('accepts the same allowlist in another order and with duplicates', async () => {
    const calls: DockerRunOpts[] = [];
    const domains = ['*.ollama.com', 'ollama.com'];
    await runInSandbox(supervised(), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      egressDomains: ['ollama.com', '*.ollama.com', 'ollama.com'],
      resources: resources({ egress: scope({ domains }) }),
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses before anything is created', async () => {
    const poisoned: [string, Partial<SandboxRunSpec>, SandboxRunnerOptions, string, string][] = [
      [
        'allowlist policy',
        {},
        { networkPolicy: { mode: 'allowlist', domains: ['a.example'], ips: [] } },
        'resource',
        'network_unowned',
      ],
      [
        'full policy',
        {},
        { networkPolicy: { mode: 'full', domains: [], ips: [] } },
        'resource',
        'network_unowned',
      ],
      ['no policy', {}, { networkPolicy: undefined }, 'resource', 'network_unowned'],
      [
        'none with policy domains',
        {},
        { networkPolicy: { mode: 'none', domains: ['x.example'], ips: [] } },
        'resource',
        'network_unowned',
      ],
      [
        'none with policy ips',
        {},
        { networkPolicy: { mode: 'none', domains: [], ips: ['1.2.3.4'] } },
        'resource',
        'network_unowned',
      ],
      [
        'a wider allowlist',
        {},
        { egressDomains: [...DOMAINS, 'extra.example'] },
        'egress',
        'egress_mismatch',
      ],
      ['a narrower allowlist', {}, { egressDomains: [] }, 'egress', 'egress_mismatch'],
      [
        'a different allowlist',
        {},
        { egressDomains: ['other.example'] },
        'egress',
        'egress_mismatch',
      ],
      ['addHosts', {}, { addHosts: ['host.example:10.0.0.1'] }, 'egress', 'egress_mismatch'],
      ['noProxyHosts', {}, { noProxyHosts: ['retrieval'] }, 'egress', 'egress_proxy_env_mismatch'],
      [
        'HTTPS_PROXY in the env',
        { env: { HTTPS_PROXY: 'http://evil:1' } },
        {},
        'resource',
        'env_poison',
      ],
      ['no_proxy in the env', { env: { no_proxy: 'evil' } }, {}, 'resource', 'env_poison'],
      [
        'ALL_PROXY in the env',
        { env: { ALL_PROXY: 'http://evil:1' } },
        {},
        'resource',
        'env_poison',
      ],
      [
        'Http_Proxy in the env',
        { env: { Http_Proxy: 'http://evil:1' } },
        {},
        'resource',
        'env_poison',
      ],
    ];
    for (const [label, spec, options, type, code] of poisoned) {
      const calls: DockerRunOpts[] = [];
      const got = await refusal(() =>
        runInSandbox(supervised(spec), {
          image: IMAGE,
          docker: recording(calls),
          ...egressOpts(),
          ...options,
          resources: resources(),
        }),
      );
      expect({ label, type: got.type, code: got.code }).toEqual({ label, type, code });
      expect(calls).toHaveLength(0);
      expect(readdirSync(root)).toEqual([]);
    }
    expect(stubs.createEgressGateway).not.toHaveBeenCalled();
  });
});

describe("an owned run without an egress scope keeps today's refusal", () => {
  const cases: [string, SandboxRunnerOptions][] = [
    ['allowlist', { networkPolicy: { mode: 'allowlist', domains: ['a.example'], ips: [] } }],
    ['full', { networkPolicy: { mode: 'full', domains: [], ips: [] } }],
    ['no policy', {}],
    ['none with egress domains', { ...noneOpts, egressDomains: ['api.example'] }],
  ];
  it.each(cases)('refuses %s verbatim', async (_name, options) => {
    const calls: DockerRunOpts[] = [];
    const r = resources();
    delete r.egress;
    const got = await refusal(() =>
      runInSandbox(supervised(), {
        image: IMAGE,
        docker: recording(calls),
        ...options,
        resources: r,
      }),
    );
    expect(got).toEqual({
      type: 'resource',
      code: 'network_unowned',
      message: 'network_unowned: an owned sandbox runs only with network none',
    });
    expect(calls).toHaveLength(0);
  });

  it('still runs on network none', async () => {
    const calls: DockerRunOpts[] = [];
    const r = resources({ networks: {} });
    delete r.egress;
    await runInSandbox(supervised({ env: { KEEP: '1' } }), {
      image: IMAGE,
      docker: recording(calls),
      ...noneOpts,
      resources: r,
    });
    expect(calls[0]!.network).toBe('none');
    expect(calls[0]!.env).toEqual({ KEEP: '1' });
  });
});

describe('assertOwnedSandboxResources checks the egress block', () => {
  const ctx = {
    image: IMAGE,
    supervisionInstallId: INSTALL,
    defaultWrapperWorkerRoot: '/var/lib/haive/wrappers',
  };
  const check = (r: OwnedSandboxResources): string | undefined => {
    try {
      assertOwnedSandboxResources(r, ctx);
    } catch (e) {
      return e instanceof ResourceRefusal ? e.code : (e as Error).name;
    }
    return undefined;
  };

  it('accepts a matching scope', () => {
    expect(check(resources())).toBeUndefined();
  });

  it('refuses a scope network that is not the sandbox network, or no sandbox network', () => {
    expect(check(resources({ egress: scope({ network: `${INSTALL}-other-${hex(4)}` }) }))).toBe(
      'network_unowned',
    );
    expect(check(resources({ networks: {} }))).toBe('network_unowned');
  });

  it('refuses a malformed allowlist', () => {
    for (const domains of [[], ['b.example', 'a.example'], ['a.example', 'a.example'], ['']])
      expect(check(resources({ egress: scope({ domains }) }))).toBe('RangeError');
  });

  it('refuses a proxy env that is not exactly the six variables with values', () => {
    const full = proxyEnv();
    const { HTTPS_PROXY: _gone, ...five } = full;
    for (const env of [five, { ...full, ALL_PROXY: 'http://x:1' }, { ...full, NO_PROXY: '' }, {}])
      expect(check(resources({ egress: scope({ proxyEnv: env }) }))).toBe('RangeError');
  });
});
