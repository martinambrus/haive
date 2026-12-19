import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import {
  buildEvidenceRecord,
  gatewayNetworkFact,
  gatewayRefusal,
  summarizeAccessLog,
  verifyEvidenceRecord,
  verifyGatewayInspect,
  type GatewayFacts,
  type GatewayInspectInput,
} from '../src/benchmark/egress-proof.js';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import { buildEgressScope, gatewayProxyEnv } from '../src/benchmark/egress-scope.js';
import { verifyJudgeIsolation } from '../src/benchmark/judge-evidence.js';
import type { JudgeIsolationFacts } from '../src/benchmark/judge-exec.js';
import {
  ResourceJournal,
  containerReservations,
  resolveIdentity,
} from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';

const IMAGE = `sha256:${randomBytes(32).toString('hex')}`;
const profile = egressProfile('claude-code');
const identityOfAllowlist = allowlistIdentity(profile, IMAGE);

let base: GatewayInspectInput;

beforeAll(async () => {
  const identity = resolveIdentity(
    { owner: 't867g-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const journal = new ResourceJournal(identity);
  const fake = new FakeEgressDocker();
  fake.addImage(IMAGE);
  const scope = await buildEgressScope({
    docker: fake.port,
    journal,
    containers: containerReservations(journal),
    gatewayImageId: IMAGE,
    config: identityOfAllowlist.config,
  });
  base = {
    scope: {
      network: scope.network,
      upstream: scope.upstream,
      gateway: scope.gateway,
      proxyEnv: scope.proxyEnv,
    },
    inspect: JSON.parse(JSON.stringify(scope.inspect)) as GatewayInspectInput['inspect'],
    identity,
    expected: {
      gatewayImageId: IMAGE,
      config: identityOfAllowlist.config,
      configSha256: identityOfAllowlist.configSha256,
    },
  };
});

const clone = (): GatewayInspectInput => structuredClone(base);
type Any = Record<string, any>;
const parts = (i: GatewayInspectInput) => ({
  n: i.inspect.network as Any,
  u: i.inspect.upstream as Any,
  g: i.inspect.gateway as Any,
});
const violationsOf = (i: unknown) => {
  const r = verifyGatewayInspect(i as GatewayInspectInput);
  expect(r.ok).toBe(false);
  return r.ok ? [] : r.violations;
};

describe('verifyGatewayInspect good input', () => {
  it('passes the scope the builder made and reports what was measured', () => {
    const r = verifyGatewayInspect(clone());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { scope } = base;
    expect(r.facts.network).toMatchObject({
      name: scope.network.name,
      id: scope.network.id,
      internal: true,
      hostAddress: 'inhibited',
      enableIPv6: false,
    });
    expect(r.facts.network.subnet).toMatch(/^172\.30\.\d+\.0\/24$/);
    expect(r.facts.upstream).toEqual({
      name: scope.upstream.name,
      id: scope.upstream.id,
      internal: false,
    });
    expect(r.facts.gateway).toMatchObject({
      id: scope.gateway.id,
      address: scope.gateway.address,
      networks: [scope.network.name, scope.upstream.name].sort(),
      capAdd: [],
      capDrop: ['ALL'],
      readonlyRootfs: true,
    });
    expect(r.facts.network.gatewayAddress).toBeUndefined();
    expect(r.facts.configSha256).toBe(base.expected.configSha256);
  });

  it('accepts a Name without the slash, CAP_ prefixes and lower case capabilities', () => {
    const i = clone();
    const { g } = parts(i);
    g.Name = base.scope.gateway.name;
    g.HostConfig.CapDrop = ['cap_all'];
    g.HostConfig.CapAdd = [];
    expect(verifyGatewayInspect(i).ok).toBe(true);
  });

  it('accepts the network id or the network name as NetworkMode', () => {
    const byId = clone();
    expect(parts(byId).g.HostConfig.NetworkMode).toBe(base.scope.network.id);
    expect(verifyGatewayInspect(byId).ok).toBe(true);
    const byName = clone();
    parts(byName).g.HostConfig.NetworkMode = base.scope.network.name;
    expect(verifyGatewayInspect(byName).ok).toBe(true);
  });

  it('accepts a CapAdd of null or an empty list, and Ports that list a key with no binding', () => {
    const i = clone();
    expect(parts(i).g.HostConfig.CapAdd).toBeNull();
    expect(parts(i).g.NetworkSettings.Ports).toEqual({ '3128/tcp': null });
    parts(i).g.NetworkSettings.Ports = { '3128/tcp': [], '9/tcp': undefined };
    expect(verifyGatewayInspect(i).ok).toBe(true);
  });

  it('accepts an IPAM entry without a Gateway and reports none', () => {
    const i = clone();
    expect(parts(i).n.IPAM.Config[0].Gateway).toBeUndefined();
    const r = verifyGatewayInspect(i);
    expect(r.ok && r.facts.network.gatewayAddress).toBeUndefined();
  });

  it('accepts an IPAM entry with a Gateway, still inhibited, and reports it', () => {
    const i = clone();
    parts(i).n.IPAM.Config[0].Gateway = '172.30.9.1';
    const r = verifyGatewayInspect(i);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.facts.network.gatewayAddress).toBe('172.30.9.1');
    expect(r.facts.network.hostAddress).toBe('inhibited');
  });
});

interface Row {
  name: string;
  mutate: (i: GatewayInspectInput) => void;
  code: string;
  detail: string;
  single?: boolean;
}
const CONF = 'egress_construction_invalid';
const NONCONF = 'egress_config_nonconforming';
const row = (
  name: string,
  mutate: Row['mutate'],
  code: string,
  detail: string,
  single = true,
): Row => ({ name, mutate, code, detail, single });
const legName = (i: GatewayInspectInput, which: 'network' | 'upstream') => i.scope[which].name;

const rows: Row[] = [
  row('N Internal false', (i) => (parts(i).n.Internal = false), CONF, 'network.internal'),
  row(
    'N inhibit_ipv4 false',
    (i) => (parts(i).n.Options['com.docker.network.bridge.inhibit_ipv4'] = 'false'),
    CONF,
    'inhibit_ipv4',
  ),
  row(
    'N inhibit_ipv4 missing',
    (i) => delete parts(i).n.Options['com.docker.network.bridge.inhibit_ipv4'],
    CONF,
    'inhibit_ipv4',
  ),
  row('N EnableIPv6 true', (i) => (parts(i).n.EnableIPv6 = true), CONF, 'network.enableIPv6'),
  row('N Driver host', (i) => (parts(i).n.Driver = 'host'), CONF, 'network.driver'),
  row('N wrong Id', (i) => (parts(i).n.Id = 'f'.repeat(64)), CONF, 'network.id'),
  row('N wrong Name', (i) => (parts(i).n.Name = 'other'), CONF, 'network.name'),
  row(
    'N foreign owner label',
    (i) => (parts(i).n.Labels['haive.benchmark.owner'] = 'someone-else'),
    CONF,
    'network.labels',
  ),
  row(
    'N two IPAM entries',
    (i) => parts(i).n.IPAM.Config.push({ Subnet: '10.0.0.0/24', Gateway: '10.0.0.1' }),
    CONF,
    'network.ipam',
  ),
  row(
    'N IPAM garbage gateway',
    (i) => (parts(i).n.IPAM.Config[0].Gateway = 'not-an-ip'),
    CONF,
    'network.ipam',
  ),
  row(
    'N IPAM without a subnet',
    (i) => delete parts(i).n.IPAM.Config[0].Subnet,
    CONF,
    'network.ipam',
  ),
  row(
    'N extra member id',
    (i) => (parts(i).n.Containers['e'.repeat(64)] = { Name: 'x' }),
    CONF,
    'network.containers',
  ),
  row('U Internal true', (i) => (parts(i).u.Internal = true), CONF, 'upstream.internal'),
  row(
    'U member other than the gateway',
    (i) => (parts(i).u.Containers['e'.repeat(64)] = { Name: 'x' }),
    CONF,
    'upstream.containers',
  ),
  row('U EnableIPv6 true', (i) => (parts(i).u.EnableIPv6 = true), CONF, 'upstream.enableIPv6'),
  row(
    'U wrong role label',
    (i) => (parts(i).u.Labels['haive.benchmark.role'] = 'egress-in'),
    CONF,
    'upstream.labels',
  ),
  row(
    'G Image differs',
    (i) => (parts(i).g.Image = `sha256:${'a'.repeat(64)}`),
    'egress_image_unpinned',
    'gateway.image',
  ),
  row('G wrong Id', (i) => (parts(i).g.Id = 'c'.repeat(64)), CONF, 'gateway.id'),
  row('G wrong Name', (i) => (parts(i).g.Name = '/other'), CONF, 'gateway.name'),
  row('G env missing', (i) => (parts(i).g.Config.Env = []), NONCONF, 'env'),
  row(
    'G env duplicated',
    (i) => parts(i).g.Config.Env.push(parts(i).g.Config.Env[0]),
    NONCONF,
    'env',
  ),
  row(
    'G env value changed by one byte',
    (i) => {
      const env = parts(i).g.Config.Env as string[];
      const at = env.findIndex((e) => e.startsWith('HAIVE_SQUID_CONF='));
      const domain = profile.domains[0]!;
      const flipped = domain.slice(0, -1) + (domain.endsWith('z') ? 'y' : 'z');
      env[at] = env[at]!.replace(domain, flipped);
    },
    NONCONF,
    'sha256',
  ),
  row(
    'G Entrypoint changed',
    (i) => (parts(i).g.Config.Entrypoint = ['/bin/bash']),
    CONF,
    'gateway.entrypoint',
  ),
  row('G Cmd changed', (i) => parts(i).g.Config.Cmd.push('x'), CONF, 'gateway.cmd'),
  row(
    'G foreign gateway label',
    (i) => (parts(i).g.Config.Labels['haive.benchmark.observation'] = randomUUID()),
    CONF,
    'gateway.labels',
  ),
  row(
    'G Privileged',
    (i) => (parts(i).g.HostConfig.Privileged = true),
    CONF,
    'gateway.HostConfig.Privileged',
  ),
  row(
    'G ReadonlyRootfs false',
    (i) => (parts(i).g.HostConfig.ReadonlyRootfs = false),
    CONF,
    'gateway.HostConfig.ReadonlyRootfs',
  ),
  row(
    'G CapDrop without ALL',
    (i) => (parts(i).g.HostConfig.CapDrop = ['NET_RAW']),
    CONF,
    'gateway.HostConfig.CapDrop',
  ),
  row(
    'G CapAdd gains NET_ADMIN',
    (i) => (parts(i).g.HostConfig.CapAdd = ['NET_ADMIN']),
    CONF,
    'gateway.HostConfig.CapAdd',
  ),
  row('G user root', (i) => (parts(i).g.Config.User = 'root'), CONF, 'gateway.Config.User'),
  row('G user uid 0', (i) => (parts(i).g.Config.User = '0:0'), CONF, 'gateway.Config.User'),
  row('G user by name', (i) => (parts(i).g.Config.User = 'proxy'), CONF, 'gateway.Config.User'),
  row('G user empty', (i) => (parts(i).g.Config.User = ''), CONF, 'gateway.Config.User'),
  row(
    'G PidMode host',
    (i) => (parts(i).g.HostConfig.PidMode = 'host'),
    CONF,
    'gateway.HostConfig.PidMode',
  ),
  row(
    'G IpcMode host',
    (i) => (parts(i).g.HostConfig.IpcMode = 'host'),
    CONF,
    'gateway.HostConfig.IpcMode',
  ),
  row(
    'G UsernsMode host',
    (i) => (parts(i).g.HostConfig.UsernsMode = 'host'),
    CONF,
    'gateway.HostConfig.UsernsMode',
  ),
  row(
    'G NetworkMode other',
    (i) => (parts(i).g.HostConfig.NetworkMode = 'bridge'),
    CONF,
    'gateway.HostConfig.NetworkMode',
  ),
  row(
    'G NetworkMode unrelated id',
    (i) => (parts(i).g.HostConfig.NetworkMode = 'f'.repeat(64)),
    CONF,
    'gateway.HostConfig.NetworkMode',
  ),
  row(
    'G no no-new-privileges',
    (i) => (parts(i).g.HostConfig.SecurityOpt = []),
    CONF,
    'gateway.HostConfig.SecurityOpt',
  ),
  row(
    'G no-new-privileges:false',
    (i) => (parts(i).g.HostConfig.SecurityOpt = ['no-new-privileges:false']),
    CONF,
    'gateway.HostConfig.SecurityOpt',
  ),
  row(
    'G PortBindings',
    (i) => (parts(i).g.HostConfig.PortBindings = { '3128/tcp': [{ HostPort: '1' }] }),
    CONF,
    'gateway.HostConfig.PortBindings',
  ),
  row(
    'G Binds',
    (i) => (parts(i).g.HostConfig.Binds = ['/:/host']),
    CONF,
    'gateway.HostConfig.Binds',
  ),
  row(
    'G Devices',
    (i) => (parts(i).g.HostConfig.Devices = [{ PathOnHost: '/dev/kvm' }]),
    CONF,
    'gateway.HostConfig.Devices',
  ),
  row('G Links', (i) => (parts(i).g.HostConfig.Links = ['a:b']), CONF, 'gateway.HostConfig.Links'),
  row(
    'G VolumesFrom',
    (i) => (parts(i).g.HostConfig.VolumesFrom = ['x']),
    CONF,
    'gateway.HostConfig.VolumesFrom',
  ),
  row(
    'G Mounts bind',
    (i) => (parts(i).g.Mounts = [{ Type: 'bind', Source: '/', Destination: '/h' }]),
    CONF,
    'gateway.Mounts',
  ),
  row(
    'G Mounts volume',
    (i) => (parts(i).g.Mounts = [{ Type: 'volume', Name: 'v' }]),
    CONF,
    'gateway.Mounts',
  ),
  row(
    'G ExtraHosts',
    (i) => (parts(i).g.HostConfig.ExtraHosts = ['a:1.2.3.4']),
    CONF,
    'gateway.HostConfig.ExtraHosts',
  ),
  row('G Dns', (i) => (parts(i).g.HostConfig.Dns = ['8.8.8.8']), CONF, 'gateway.HostConfig.Dns'),
  row(
    'G extra default bridge network',
    (i) =>
      (parts(i).g.NetworkSettings.Networks.bridge = {
        IPAddress: '172.17.0.2',
        NetworkID: 'b'.repeat(64),
        GlobalIPv6Address: '',
      }),
    CONF,
    'gateway.networks',
  ),
  row(
    'G wrong NetworkID on the inner leg',
    (i) => (parts(i).g.NetworkSettings.Networks[legName(i, 'network')].NetworkID = 'd'.repeat(64)),
    CONF,
    'gateway.network.in.id',
  ),
  row(
    'G IPv6 address on a leg',
    (i) =>
      (parts(i).g.NetworkSettings.Networks[legName(i, 'upstream')].GlobalIPv6Address = 'fd00::2'),
    CONF,
    'gateway.network.up.ipv6',
  ),
  row(
    'G Ports non-empty',
    (i) => (parts(i).g.NetworkSettings.Ports = { '3128/tcp': [{ HostPort: '1' }] }),
    CONF,
    'gateway.Ports',
  ),
  row('G not running', (i) => (parts(i).g.State.Running = false), CONF, 'gateway.State.Running'),
  row(
    'scope address mismatch',
    (i) => (i.scope.gateway.address = '10.9.9.9'),
    CONF,
    'gateway.address',
  ),
  row(
    'proxyEnv extra NO_PROXY host',
    (i) => (i.scope.proxyEnv.NO_PROXY += ',evil.test'),
    'egress_proxy_env_mismatch',
    'NO_PROXY',
  ),
  row(
    'proxyEnv port 3129',
    (i) => {
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
        i.scope.proxyEnv[k] = i.scope.proxyEnv[k]!.replace(':3128', ':3129');
      }
    },
    'egress_proxy_env_mismatch',
    'HTTPS_PROXY',
  ),
  row(
    'G missing upstream leg',
    (i) => delete parts(i).g.NetworkSettings.Networks[legName(i, 'upstream')],
    CONF,
    'gateway.networks',
    false,
  ),
  row(
    'G no inner IPv4',
    (i) => (parts(i).g.NetworkSettings.Networks[legName(i, 'network')].IPAddress = ''),
    CONF,
    'gateway.network.in.address',
    false,
  ),
];

describe('verifyGatewayInspect mutation table', () => {
  it.each(rows)('$name', ({ mutate, code, detail, single }) => {
    const i = clone();
    mutate(i);
    expect(JSON.stringify(i)).not.toBe(JSON.stringify(base));
    const found = violationsOf(i);
    expect(found).toContainEqual({ code, detail });
    if (single) expect(found).toEqual([{ code, detail }]);
  });

  it('a config whose hash was kept consistent but allows all before deny all is nonconforming', () => {
    const i = clone();
    const config = identityOfAllowlist.config;
    const at = config.lastIndexOf('http_access deny all');
    expect(at).toBeGreaterThan(0);
    const bad = `${config.slice(0, at)}http_access allow all\n${config.slice(at)}`;
    expect(bad).not.toBe(config);
    parts(i).g.Config.Env = [`HAIVE_SQUID_CONF=${bad}`];
    i.expected.config = bad;
    i.expected.configSha256 = sha256(bad);
    const found = violationsOf(i);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((v) => v.code === NONCONF)).toBe(true);
    expect(found.some((v) => v.detail === 'allow_unconditional')).toBe(true);
    expect(found.some((v) => v.detail === 'sha256' || v.detail === 'env')).toBe(false);
  });

  it('an extra NO_PROXY host passed as expected makes that env the right one', () => {
    const i = clone();
    i.expected.extraNoProxy = ['broker'];
    expect(violationsOf(i)).toEqual([{ code: 'egress_proxy_env_mismatch', detail: 'NO_PROXY' }]);
    i.scope.proxyEnv = gatewayProxyEnv(i.scope.gateway.address, ['broker']);
    expect(verifyGatewayInspect(i).ok).toBe(true);
  });

  it('an invalid extra NO_PROXY entry is a proxy env violation, not a throw', () => {
    const i = clone();
    i.expected.extraNoProxy = ['a,b'];
    expect(violationsOf(i)).toEqual([{ code: 'egress_proxy_env_mismatch', detail: 'noProxy' }]);
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['an empty object', {}],
    ['null parts', { ...base, inspect: { network: null, upstream: 'x', gateway: [] } }],
    ['no scope', { ...base, scope: null }],
    ['no identity', { ...base, identity: undefined }],
  ])('garbage input (%s) is a violation and never throws', (_label, input) => {
    const found = violationsOf(input);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((v) => typeof v.detail === 'string' && v.detail !== '')).toBe(true);
  });

  it('reports every code when several fields are wrong at once', () => {
    const i = clone();
    parts(i).g.Image = `sha256:${'a'.repeat(64)}`;
    parts(i).n.Internal = false;
    parts(i).g.Config.Env = [];
    i.scope.proxyEnv.HTTP_PROXY = 'http://1.1.1.1:3128';
    const codes = new Set(violationsOf(i).map((v) => v.code));
    expect(codes).toEqual(
      new Set([CONF, NONCONF, 'egress_image_unpinned', 'egress_proxy_env_mismatch']),
    );
  });

  it('orders violations N, U, G, proxy env and the refusal takes the first', () => {
    const i = clone();
    i.scope.proxyEnv.HTTP_PROXY = 'x';
    parts(i).g.Image = `sha256:${'a'.repeat(64)}`;
    parts(i).n.Internal = false;
    const found = violationsOf(i);
    expect(found[0]).toEqual({ code: CONF, detail: 'network.internal' });
    expect(found[found.length - 1]!.code).toBe('egress_proxy_env_mismatch');
    const refusal = gatewayRefusal(found);
    expect(refusal).toBeInstanceOf(EgressRefusal);
    expect([refusal.code, refusal.detail]).toEqual([CONF, 'network.internal']);
  });
});

const isolation = (network: unknown, imageId: string): JudgeIsolationFacts =>
  ({
    scratch: { cwd: 'a', home: 'b', session: 'c', empty: true },
    steering: { steerable: false, stdinInitial: false, interactive: false },
    mcp: { configured: [] },
    network,
    mounts: [],
    delivered: { promptSha256: 'p' },
    created: { containers: ['one'], volumes: [] },
    removed: { containers: [], volumes: [] },
    image: { id: imageId, configSha256: 'cfg' },
  }) as unknown as JudgeIsolationFacts;

describe('gatewayNetworkFact', () => {
  const hash = randomBytes(32).toString('hex');
  let facts: GatewayFacts;
  beforeAll(() => {
    const r = verifyGatewayInspect(clone());
    if (!r.ok) throw new Error('base is good');
    facts = r.facts;
  });
  const judge = (network: unknown, egressHash: string = hash) =>
    verifyJudgeIsolation(isolation(network, 'img'), {
      profile: { imageIdentity: 'img', configSha256: 'cfg', egressHash },
      usedScratch: new Set(),
      sharedReadOnlyVolumes: [],
      promptSha256: 'p',
    });

  it('builds from measured fields only and the judge validator finds nothing', () => {
    const env = gatewayProxyEnv(facts.gateway.address);
    const fact = gatewayNetworkFact(facts, hash, env);
    expect(fact).toEqual({
      mode: 'gateway',
      network: facts.network.name,
      internal: true,
      hostAddress: 'inhibited',
      gatewayContainerId: facts.gateway.id,
      allowlistHash: hash,
      proxyEnv: env,
    });
    expect(judge(fact)).toEqual([]);
  });

  it('a network that was measured open is network_open', () => {
    const open = structuredClone(facts);
    open.network.internal = false;
    expect(judge(gatewayNetworkFact(open, hash, {}))).toEqual(['network_open']);
  });

  it('a missing inhibit option, measured as present, is host_reachable', () => {
    const present = structuredClone(facts);
    present.network.hostAddress = 'present';
    expect(judge(gatewayNetworkFact(present, hash, {}))).toEqual(['host_reachable']);
  });

  it('throws RangeError for an id or a hash that is not 64 hex', () => {
    const shortId = structuredClone(facts);
    shortId.gateway.id = 'abc';
    expect(() => gatewayNetworkFact(shortId, hash, {})).toThrow(RangeError);
    expect(() => gatewayNetworkFact(facts, 'abc', {})).toThrow(RangeError);
    expect(() => gatewayNetworkFact(facts, hash.toUpperCase(), {})).toThrow(RangeError);
  });
});

const line = (
  ts: string,
  ip: string,
  method: string,
  target: string,
  status: string,
  result: string,
) => [ts, ip, method, target, status, result].join(' ');

describe('summarizeAccessLog', () => {
  const log = [
    line('1700000001.100', '172.30.1.5', 'CONNECT', 'b.example.test:443', '200', 'TCP_TUNNEL'),
    line('1700000002.200', '172.30.1.5', 'GET', 'a.example.test:80', '200', 'TCP_MISS'),
    line('1700000003.300', '172.30.1.6', 'CONNECT', 'b.example.test:443', '200', 'TCP_TUNNEL'),
    line('1700000004.400', '172.30.1.5', 'CONNECT', 'b.example.test:8443', '403', 'TCP_DENIED'),
    line('1700000005.500', '172.30.1.5', 'CONNECT', 'b.example.test:443', '403', 'TCP_DENIED'),
    line('1700000006.600', '172.30.1.5', 'CONNECT', 'b.example.test:99', '-', 'NONE'),
  ].join('\n');

  it('aggregates by host, port and status and sorts by host, numeric port, status', () => {
    const s = summarizeAccessLog(`${log}\n\n`);
    expect(s.unparsed).toBe(0);
    expect(s.rows).toEqual([
      { host: 'a.example.test', port: 80, status: '200', count: 1 },
      { host: 'b.example.test', port: 99, status: '-', count: 1 },
      { host: 'b.example.test', port: 443, status: '200', count: 2 },
      { host: 'b.example.test', port: 443, status: '403', count: 1 },
      { host: 'b.example.test', port: 8443, status: '403', count: 1 },
    ]);
  });

  it('hashes the rows only: other epochs, client ips, methods and results give the same hash', () => {
    const other = log
      .split('\n')
      .map((l, n) => {
        const t = l.split(' ');
        return line(
          `${1800000000 + n}.001`,
          '10.9.9.9',
          n % 2 ? 'GET' : 'CONNECT',
          t[3]!,
          t[4]!,
          'X_RESULT',
        );
      })
      .join('\n');
    expect(summarizeAccessLog(other).sha256).toBe(summarizeAccessLog(log).sha256);
  });

  it('a changed status changes the hash', () => {
    const changed = log.replace('200 TCP_MISS', '403 TCP_MISS');
    expect(changed).not.toBe(log);
    expect(summarizeAccessLog(changed).sha256).not.toBe(summarizeAccessLog(log).sha256);
  });

  it('counts noise, a five-token line, a non-numeric port and a bad status as unparsed', () => {
    const noisy = [
      '2026/12/19 10:00:00 kid1| Set Current Directory to /var/spool/squid',
      '1700000001.1 172.30.1.5 CONNECT b.example.test:443 200',
      line('1700000001.1', '172.30.1.5', 'CONNECT', 'b.example.test:https', '200', 'TCP_TUNNEL'),
      line('1700000001.1', '172.30.1.5', 'CONNECT', 'b.example.test', '200', 'TCP_TUNNEL'),
      line('1700000001.1', '172.30.1.5', 'CONNECT', ':443', '200', 'TCP_TUNNEL'),
      line('1700000001.1', '172.30.1.5', 'CONNECT', 'b.example.test:443', '20', 'TCP_TUNNEL'),
      line('1700000001.1', '172.30.1.5', 'GET', 'ok.example.test:80', '200', 'TCP_MISS'),
      '',
    ].join('\n');
    const s = summarizeAccessLog(noisy);
    expect(s.unparsed).toBe(6);
    expect(s.rows).toEqual([{ host: 'ok.example.test', port: 80, status: '200', count: 1 }]);
  });

  it('an empty log is no rows and a stable hash', () => {
    expect(summarizeAccessLog('')).toEqual({
      rows: [],
      unparsed: 0,
      sha256: sha256('[]'),
    });
  });
});

describe('evidence record', () => {
  const make = () => {
    const r = verifyGatewayInspect(clone());
    if (!r.ok) throw new Error('base is good');
    return buildEvidenceRecord({
      allowlistHash: randomBytes(32).toString('hex'),
      configSha256: base.expected.configSha256,
      gatewayImageId: IMAGE,
      facts: r.facts,
      proxyEnv: base.scope.proxyEnv,
      accessLog: summarizeAccessLog('1 2 CONNECT a.test:443 200 X'),
      probe: { reached: ['a.test'] },
      measurements: { ms: 12 },
    });
  };

  it('carries version 1 and verifies', () => {
    const r = make();
    expect(r.version).toBe(1);
    expect(r.recordSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyEvidenceRecord(r)).toBe(true);
  });

  it('flipping any field makes it fail', () => {
    const r = make();
    const flips: Array<(x: any) => void> = [
      (x) => (x.version = 2),
      (x) => (x.allowlistHash = '0'.repeat(64)),
      (x) => (x.configSha256 = '0'.repeat(64)),
      (x) => (x.gatewayImageId = 'sha256:x'),
      (x) => (x.facts.network.internal = false),
      (x) => (x.facts.gateway.address = '1.1.1.1'),
      (x) => (x.proxyEnv.NO_PROXY = 'x'),
      (x) => (x.accessLog.rows[0].count = 9),
      (x) => (x.accessLog.unparsed = 1),
      (x) => (x.probe.reached = []),
      (x) => (x.measurements.ms = 13),
      (x) => delete x.probe,
      (x) => (x.recordSha256 = '0'.repeat(64)),
      (x) => (x.extra = 1),
    ];
    for (const flip of flips) {
      const copy = structuredClone(r);
      flip(copy);
      expect(JSON.stringify(copy)).not.toBe(JSON.stringify(r));
      expect(verifyEvidenceRecord(copy)).toBe(false);
    }
  });

  it('key order does not change the hash and optional parts may be absent', () => {
    const r = make();
    const reordered = Object.fromEntries(Object.entries(r).reverse()) as typeof r;
    expect(verifyEvidenceRecord(reordered)).toBe(true);
    const {
      accessLog: _a,
      probe: _p,
      measurements: _m,
      recordSha256: _h,
      version: _v,
      ...rest
    } = r;
    const bare = buildEvidenceRecord(rest);
    expect('probe' in bare).toBe(false);
    expect(verifyEvidenceRecord(bare)).toBe(true);
  });
});
