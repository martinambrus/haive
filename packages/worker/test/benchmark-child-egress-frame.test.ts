import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dashPrefix } from '@haive/shared';
import {
  CHILD_RUN_KIND,
  encodeRunFrame,
  parseRunFrameLine,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { assertOwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import { wrapperWorkerRoot } from '../src/sandbox/wrapper-paths.js';

const hex = (n: number): string => randomBytes(n).toString('hex');
const INSTALL = `bench_${hex(6)}`;
const LIVE = 'live_a';
const PREFIX = dashPrefix({ HAIVE_INSTALL_ID: INSTALL });
const NETWORK = `${INSTALL}-sandbox-${hex(8)}`;
const PROXY_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];
const EGRESS = {
  network: NETWORK,
  domains: ['api.example.com', 'b.example.com'],
  proxyEnv: Object.fromEntries(
    PROXY_NAMES.map((k) => [
      k,
      k.toLowerCase().startsWith('no') ? 'localhost' : 'http://10.0.0.2:3128',
    ]),
  ),
};

function frame(withEgress: boolean): RunFrame {
  const bind = `/var/lib/bench-${hex(4)}`;
  const wrappers = `${INSTALL}_wrappers_${hex(4)}`;
  const npm = `${INSTALL}_npm_${hex(4)}`;
  return {
    kind: CHILD_RUN_KIND,
    spec: { command: 'tool', args: [], env: {}, steerable: false },
    image: `sha256:${hex(32)}`,
    names: { cli: `${PREFIX}cli-${randomUUID()}`, helpers: [] },
    leaseEnv: {},
    leaseSeal: [],
    leaseSealRead: null,
    limits: { timeoutMs: 1000, maxRawBytes: 4096 },
    resources: {
      labels: { 'haive.benchmark.owner': 't867p5-test' },
      wrappers: {
        volume: wrappers,
        workerPath: `${bind}/wrappers`,
        sandboxPath: '/haive/wrappers',
      },
      npmCacheVolume: npm,
      networks: withEgress ? { sandbox: NETWORK } : {},
      caps: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
      tmpfsBytes: 1024,
      owned: {
        volumes: [wrappers, npm],
        networks: withEgress ? [NETWORK] : [],
        bindRoots: [`${bind}/wrappers`, `${bind}/repos`],
      },
      ...(withEgress ? { egress: structuredClone(EGRESS) } : {}),
    },
  };
}

const parse = (text: string) => parseRunFrameLine(text);
const withEgress = (egress: unknown): string => {
  const f = JSON.parse(JSON.stringify(frame(true)));
  f.resources.egress = egress;
  return JSON.stringify(f);
};

describe('run frame egress carriage', () => {
  it('round trips egress through encode and parse', () => {
    const f = frame(true);
    const parsed = parse(encodeRunFrame(f));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.frame.resources.egress).toEqual(EGRESS);
    expect(parsed.frame).toEqual(f);
  });

  it('an old frame without egress still parses and carries no egress key', () => {
    const f = frame(false);
    expect('egress' in f.resources).toBe(false);
    const parsed = parse(encodeRunFrame(f));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect('egress' in parsed.frame.resources).toBe(false);
  });

  const bad: Array<[string, unknown]> = [
    ['null', null],
    ['an array', []],
    ['a string', 'x'],
    ['an unknown key', { ...EGRESS, extra: 'x' }],
    ['a missing network', { domains: EGRESS.domains, proxyEnv: EGRESS.proxyEnv }],
    ['a missing domains', { network: NETWORK, proxyEnv: EGRESS.proxyEnv }],
    ['a missing proxyEnv', { network: NETWORK, domains: EGRESS.domains }],
    ['an empty network', { ...EGRESS, network: '' }],
    ['a long network', { ...EGRESS, network: 'n'.repeat(513) }],
    ['a numeric network', { ...EGRESS, network: 5 }],
    ['a NUL in the network', { ...EGRESS, network: 'a\0b' }],
    ['domains not a list', { ...EGRESS, domains: 'a.example.com' }],
    [
      'too many domains',
      { ...EGRESS, domains: Array.from({ length: 65 }, (_, i) => `d${i}.example.com`) },
    ],
    ['an empty domain', { ...EGRESS, domains: [''] }],
    ['a long domain', { ...EGRESS, domains: ['a'.repeat(254)] }],
    ['a non string domain', { ...EGRESS, domains: [1] }],
    ['proxyEnv as a list', { ...EGRESS, proxyEnv: [] }],
    [
      'seven proxyEnv entries',
      { ...EGRESS, proxyEnv: { ...EGRESS.proxyEnv, ALL_PROXY: 'http://x:1' } },
    ],
    ['a proxyEnv key with a digit', { ...EGRESS, proxyEnv: { HTTP_PROXY1: 'x' } }],
    ['a proxyEnv key with a dash', { ...EGRESS, proxyEnv: { 'HTTP-PROXY': 'x' } }],
    ['a long proxyEnv key', { ...EGRESS, proxyEnv: { ['A'.repeat(33)]: 'x' } }],
    ['an empty proxyEnv value', { ...EGRESS, proxyEnv: { HTTP_PROXY: '' } }],
    ['a long proxyEnv value', { ...EGRESS, proxyEnv: { HTTP_PROXY: 'x'.repeat(1025) } }],
    ['a numeric proxyEnv value', { ...EGRESS, proxyEnv: { HTTP_PROXY: 1 } }],
  ];
  it.each(bad)('refuses %s as frame_invalid', (_name, egress) => {
    expect(parse(withEgress(egress))).toEqual({ ok: false, code: 'frame_invalid' });
  });

  it('refuses an egress sitting beside the resources instead of inside them', () => {
    const f = JSON.parse(JSON.stringify(frame(false)));
    f.egress = EGRESS;
    expect(parse(JSON.stringify(f))).toEqual({ ok: false, code: 'frame_invalid' });
  });

  it('encode refuses a frame whose egress is malformed', () => {
    const f = frame(true);
    f.resources.egress!.domains = [''];
    expect(() => encodeRunFrame(f)).toThrow();
  });

  it('a decoded __proto__ key cannot reach the prototype', () => {
    const text = withEgress({ ...EGRESS, proxyEnv: { ['__proto__']: 'x' } });
    expect(text).toContain('"__proto__":"x"');
    const parsed = parse(text);
    if (parsed.ok) {
      expect(Object.getPrototypeOf(parsed.frame.resources.egress!.proxyEnv)).toBe(null);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } else expect(parsed.code).toBe('frame_invalid');
  });

  it('rebuilt resources from a decoded frame pass the real runtime guard', () => {
    const parsed = parse(encodeRunFrame(frame(true)));
    if (!parsed.ok) throw new Error('frame must parse');
    const resources = {
      ...parsed.frame.resources,
      installId: INSTALL,
      liveInstallId: LIVE,
      containers: { reserve: async () => 'n', created: () => undefined, cleaned: () => undefined },
    };
    expect(() =>
      assertOwnedSandboxResources(resources, {
        image: parsed.frame.image,
        supervisionInstallId: INSTALL,
        defaultWrapperWorkerRoot: wrapperWorkerRoot(),
      }),
    ).not.toThrow();
  });
});
