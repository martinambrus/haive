import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL, networkName as sharedNetworkName } from '@haive/shared';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

/**
 * Opt-in, offline: drives the real createEgressGateway, renderSquidConfig output and
 * reapOrphanedEgress against the pinned squid image that is ALREADY present locally. Never pulls,
 * never builds, never touches the dev stack. Every resource it creates carries the owner label and
 * a nondefault install label and is removed by its exact id (anonymous volumes by exact name).
 * An enabled run without the pinned image FAILS: it never skips.
 */
const enabled = process.env.EGRESS_GATEWAY_DOCKER_TEST === '1';
const OWNER = 't868-test';
const OWNER_LABEL = 'haive.benchmark.owner';
const EGRESS = 'haive.egress';
const FULL_ID = /^[a-f0-9]{64}$/;
const INSTALL = `egr_${randomBytes(6).toString('hex')}`;
const OTHER_INSTALL = `egr_${randomBytes(6).toString('hex')}`;
const hex = (n = 4) => randomBytes(n).toString('hex');

// The probe script runs inside squid's own container with bash only (no nc/curl). It is ONE argv
// element handed to spawn, so no shell ever parses it on the host.
const PROBE_SCRIPT =
  'exec 3<>/dev/tcp/127.0.0.1/3128; printf "CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n" "$1" "$1" >&3; IFS= read -r -t 8 l <&3; echo "${l%$\'\\r\'}"';
const PORT_SCRIPT = 'exec 3<>/dev/tcp/127.0.0.1/3128';
const LISTEN =
  '$|=1; use IO::Socket::INET; $s=IO::Socket::INET->new(Listen=>5,LocalPort=>443,ReuseAddr=>1) or die; while($c=$s->accept){close $c}';

type GatewayModule = typeof import('../src/sandbox/egress-gateway.js');
type ReaperModule = typeof import('../src/sandbox/egress-reaper.js');
type SquidModule = typeof import('../src/sandbox/squid-config.js');
type Gateway = Awaited<ReturnType<GatewayModule['createEgressGateway']>>;

const docker = (args: string[], timeoutMs = 30_000) =>
  spawnAndCollect('docker', args, { timeoutMs });
async function dockerOk(args: string[], timeoutMs = 30_000): Promise<string> {
  const r = await docker(args, timeoutMs);
  if (r.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr.slice(-300)}`);
  return r.stdout.trim();
}
const exists = async (kind: 'container' | 'network' | 'volume', ref: string) =>
  (await docker([kind, 'inspect', ref])).exitCode === 0;

type Kind = 'container' | 'network' | 'volume';
const ledger: { kind: Kind; ref: string }[] = [];
const track = (kind: Kind, ref: string) => ledger.push({ kind, ref });
/** Removes one tracked resource by its exact id (volume: exact name) and proves it is absent. */
async function drop(kind: Kind, ref: string): Promise<void> {
  const at = ledger.findIndex((e) => e.kind === kind && e.ref === ref);
  if (at >= 0) ledger.splice(at, 1);
  if (await exists(kind, ref)) {
    const args =
      kind === 'container'
        ? ['rm', '-f', '-v', ref]
        : kind === 'network'
          ? ['network', 'rm', ref]
          : ['volume', 'rm', ref];
    const r = await docker(args);
    if (r.exitCode !== 0)
      throw new Error(`could not remove ${kind} ${ref}: ${r.stderr.slice(-300)}`);
  }
  if (await exists(kind, ref)) throw new Error(`${kind} ${ref} is still present`);
  process.stdout.write(`removed ${kind} ${ref}\n`);
}

let gw!: GatewayModule;
let reaper!: ReaperModule;
let squid!: SquidModule;
let image = '';
let upstreamName = '';
let upstreamId = '';
let n1 = { id: '', name: '' };
let n2 = { id: '', name: '' };
let t1Ip = '';
let t2Ip = '';
let hostDir = '';
const configVolume = `t868-cfg-${hex()}`;

const baseLabels = (extra: Record<string, string> = {}) =>
  Object.entries({ [OWNER_LABEL]: OWNER, [INSTALL_LABEL]: INSTALL, ...extra }).flatMap(([k, v]) => [
    '--label',
    `${k}=${v}`,
  ]);

async function createNetwork(
  name: string,
  args: string[],
  labels: Record<string, string> = {},
): Promise<string> {
  const id = await dockerOk(['network', 'create', ...args, ...baseLabels(labels), name]);
  expect(id).toMatch(FULL_ID);
  track('network', id);
  return id;
}

async function createContainer(args: string[]): Promise<string> {
  const id = await dockerOk(['create', '--pull', 'never', ...args]);
  expect(id).toMatch(FULL_ID);
  track('container', id);
  return id;
}

const ipOn = (ctr: string, network: string) =>
  dockerOk(['inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, ctr]);

async function probe(squidCtr: string, target: string): Promise<number> {
  const r = await docker(['exec', squidCtr, 'bash', '-c', PROBE_SCRIPT, '_', target], 30_000);
  const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(r.stdout.trim());
  if (!m) throw new Error(`no HTTP status for CONNECT ${target}: ${JSON.stringify(r.stdout)}`);
  return Number(m[1]);
}

async function waitPort(ctr: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const r = await docker(['exec', ctr, 'bash', '-c', PORT_SCRIPT]);
    if (r.exitCode === 0) return;
    if (Date.now() >= deadline) throw new Error(`squid ${ctr} never listened`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

const anonymousVolumes = async (ctr: string): Promise<string[]> => {
  const mounts = JSON.parse(await dockerOk(['inspect', '--format', '{{json .Mounts}}', ctr])) as {
    Type: string;
    Name?: string;
  }[];
  return mounts
    .filter((m) => m.Type === 'volume' && FULL_ID.test(m.Name ?? ''))
    .map((m) => m.Name!);
};

interface Made {
  gateway: Gateway;
  containerId: string;
  networkId: string;
  volumes: string[];
}

async function makeGateway(domains: string[], ips: string[], reach = true): Promise<Made> {
  const gateway = await gw.createEgressGateway({
    domains,
    ips,
    labels: { [OWNER_LABEL]: OWNER },
  });
  const containerId = await dockerOk(['inspect', '--format', '{{.Id}}', gateway.proxyHost]);
  const networkId = await dockerOk([
    'network',
    'inspect',
    '--format',
    '{{.Id}}',
    gateway.networkName,
  ]);
  const volumes = await anonymousVolumes(containerId);
  track('container', containerId);
  track('network', networkId);
  for (const v of volumes) track('volume', v);
  if (reach) {
    await dockerOk(['network', 'connect', n1.id, containerId]);
    await dockerOk(['network', 'connect', n2.id, containerId]);
  }
  return { gateway, containerId, networkId, volumes };
}

/** cleanup() must have removed all of it; whatever it left is removed here by exact id/name. */
async function disposeGateway(m: Made): Promise<void> {
  try {
    await m.gateway.cleanup();
  } finally {
    await drop('container', m.containerId);
    await drop('network', m.networkId);
    for (const v of m.volumes) await drop('volume', v);
  }
  expect(await exists('network', upstreamId)).toBe(true);
}

/** Raw squid with an injected config, probed from inside. */
async function rawSquid(conf: string): Promise<string> {
  const file = join(hostDir, `raw-${hex()}.conf`);
  writeFileSync(file, conf, { mode: 0o644 });
  const id = await createContainer([
    ...baseLabels(),
    '--name',
    `${INSTALL}-raw-${hex()}`,
    '--network',
    n1.id,
    image,
    '-N',
    '-d',
    '1',
    '-f',
    '/tmp/squid.conf',
  ]);
  await dockerOk(['network', 'connect', n2.id, id]);
  await dockerOk(['cp', file, `${id}:/tmp/squid.conf`]);
  rmSync(file, { force: true });
  await dockerOk(['start', id]);
  await waitPort(id);
  return id;
}

const legacyConfig = (n2Name: string) =>
  [
    'http_port 3128',
    '',
    'acl SSL_ports port 443',
    'acl Safe_ports port 80',
    'acl Safe_ports port 443',
    'acl Safe_ports port 8080',
    'acl Safe_ports port 8443',
    'acl CONNECT method CONNECT',
    '',
    `acl allowed_domains dstdomain .allowed.test .${n2Name}`,
    '',
    'http_access deny !Safe_ports',
    'http_access deny CONNECT !SSL_ports',
    'http_access allow allowed_domains',
    'http_access deny all',
    '',
    'cache deny all',
    'pid_filename none',
    'coredump_dir /tmp',
    '',
  ].join('\n');

describe.skipIf(!enabled)(
  'egress gateway hardening against the pinned squid image (offline)',
  () => {
    beforeAll(async () => {
      process.env.HAIVE_INSTALL_ID = INSTALL;
      delete process.env.SANDBOX_SQUID_IMAGE;
      delete process.env.SANDBOX_SQUID_UPSTREAM_NETWORK;
      hostDir = mkdtempSync(join(tmpdir(), 'egr-cfg-'));
      process.env.SANDBOX_SQUID_CONFIG_VOLUME = configVolume;
      process.env.SANDBOX_SQUID_CONFIG_WORKER_PATH = hostDir;

      // PREFLIGHT: nothing docker-side is created before every assertion here has passed.
      const loaded = async <T>(name: string, load: () => Promise<T>): Promise<T> => {
        try {
          return await load();
        } catch (err) {
          throw new Error(`preflight: ${name} cannot be loaded: ${String(err)}`);
        }
      };
      gw = await loaded('egress-gateway', () => import('../src/sandbox/egress-gateway.js'));
      squid = await loaded('squid-config', () => import('../src/sandbox/squid-config.js'));
      reaper = await loaded('egress-reaper', () => import('../src/sandbox/egress-reaper.js'));
      if (typeof reaper.reapOrphanedEgress !== 'function')
        throw new Error('preflight: reapOrphanedEgress is not exported');
      if (typeof gw.EGRESS_LABEL !== 'string' || gw.EGRESS_LABEL !== EGRESS)
        throw new Error('preflight: EGRESS_LABEL is not exported as haive.egress');
      if (!/@sha256:[a-f0-9]{64}$/.test(gw.DEFAULT_SQUID_IMAGE ?? ''))
        throw new Error('preflight: DEFAULT_SQUID_IMAGE is not digest-pinned');
      if (!Array.isArray(squid.PRIVATE_DESTINATIONS) || squid.PRIVATE_DESTINATIONS.length === 0)
        throw new Error('preflight: PRIVATE_DESTINATIONS is not exported');
      const inspected = await docker(
        ['image', 'inspect', '--format', '{{.Id}}', gw.DEFAULT_SQUID_IMAGE],
        15_000,
      );
      if (inspected.exitCode !== 0)
        throw new Error(
          `preflight: ${gw.DEFAULT_SQUID_IMAGE} is not present locally; this row never pulls or builds. Load the image and rerun.`,
        );
      image = gw.DEFAULT_SQUID_IMAGE;

      // Fixtures: two internal networks, one listener on each.
      upstreamName = sharedNetworkName('egress-upstream');
      expect(upstreamName.startsWith(`${INSTALL}-`)).toBe(true);
      n1 = { id: '', name: `t868n1-${hex()}` };
      n2 = { id: '', name: `t868n2-${hex()}` };
      await dockerOk([
        'volume',
        'create',
        ...baseLabels(),
        '--driver',
        'local',
        '--opt',
        'type=none',
        '--opt',
        'o=bind',
        '--opt',
        `device=${hostDir}`,
        configVolume,
      ]);
      track('volume', configVolume);
      upstreamId = await createNetwork(upstreamName, [], { [EGRESS]: 'upstream' });
      n1.id = await createNetwork(n1.name, ['--internal']);
      n2.id = await createNetwork(n2.name, ['--internal', '--subnet', '203.0.113.0/24']);
      const t1 = await createContainer([
        ...baseLabels(),
        '--name',
        `${INSTALL}-t1-${hex()}`,
        '--network',
        n1.id,
        '--network-alias',
        'svc.allowed.test',
        '--entrypoint',
        'perl',
        image,
        '-e',
        LISTEN,
      ]);
      const t2 = await createContainer([
        ...baseLabels(),
        '--name',
        `${INSTALL}-t2-${hex()}`,
        '--network',
        n2.id,
        '--network-alias',
        'pub.allowed.test',
        '--entrypoint',
        'perl',
        image,
        '-e',
        LISTEN,
      ]);
      await dockerOk(['start', t1, t2]);
      t1Ip = await ipOn(t1, n1.name);
      t2Ip = await ipOn(t2, n2.name);

      const priv = new BlockList();
      for (const entry of squid.PRIVATE_DESTINATIONS) {
        const [addr, bits] = entry.split('/');
        priv.addSubnet(addr!, Number(bits), addr!.includes(':') ? 'ipv6' : 'ipv4');
      }
      if (!priv.check(t1Ip, 'ipv4'))
        throw new Error(`precondition: T1 ${t1Ip} is not inside PRIVATE_DESTINATIONS on this host`);
      if (priv.check(t2Ip, 'ipv4'))
        throw new Error(`precondition: T2 ${t2Ip} is inside PRIVATE_DESTINATIONS`);
    }, 120_000);

    afterAll(async () => {
      const failures: string[] = [];
      const order: Kind[] = ['container', 'network', 'volume'];
      for (const kind of order) {
        for (const e of ledger.filter((x) => x.kind === kind)) {
          try {
            await drop(e.kind, e.ref);
          } catch (err) {
            failures.push(String(err));
          }
        }
      }
      if (hostDir) rmSync(hostDir, { recursive: true, force: true });
      expect(failures).toEqual([]);
    }, 180_000);

    it('C1: private destinations are denied, the reverse-lookup bypass is closed, allowed names still pass', async () => {
      const m = await makeGateway(['allowed.test', n2.name], []);
      try {
        const code = (target: string) => probe(m.containerId, target);
        expect(await code('svc.allowed.test:443')).toBe(403);
        expect(await code('pub.allowed.test:443')).toBe(200);
        expect(await code(`${t2Ip}:443`)).toBe(403);
        for (const target of [
          `${t1Ip}:443`,
          '127.0.0.1:443',
          '169.254.169.254:443',
          '[::1]:443',
          '[fd00::1]:443',
          '[::ffff:10.0.0.5]:443',
          '8.8.8.8:443',
          'svc.allowed.test:22',
        ])
          expect(await code(target), target).toBe(403);
      } finally {
        await disposeGateway(m);
      }
    }, 120_000);

    it('C2: an operator range is carved out of the private deny and an IPv4-literal domain keeps working', async () => {
      const [a, b] = t1Ip.split('.');
      const cidr = `${a}.${b}.0.0/16`;
      const privateProbe = ['10.0.0.5', '192.168.77.5', '172.31.200.5'].find(
        (ip) => !ip.startsWith(`${a}.${b}.`),
      )!;
      const b1 = await makeGateway([t1Ip], [cidr]);
      try {
        expect(await probe(b1.containerId, `${t1Ip}:443`)).toBe(200);
        expect(await probe(b1.containerId, 'svc.allowed.test:443')).toBe(200);
        expect(await probe(b1.containerId, `${privateProbe}:443`)).toBe(403);
      } finally {
        await disposeGateway(b1);
      }
      const c = await makeGateway([t1Ip], []);
      try {
        expect(await probe(c.containerId, `${t1Ip}:443`)).toBe(200);
      } finally {
        await disposeGateway(c);
      }
    }, 120_000);

    it('C3: each protection is individually load-bearing (negative controls)', async () => {
      const fresh = squid.renderSquidConfig({ domains: ['allowed.test', n2.name], ips: [] });
      const withoutN = fresh.replaceAll(' -n ', ' ');
      const withoutDeny = fresh.replace('http_access deny private_dst\n', '');
      expect(withoutN).not.toBe(fresh);
      expect(withoutN).not.toContain(' -n ');
      expect(withoutDeny).not.toBe(fresh);
      expect(withoutDeny).not.toContain('http_access deny private_dst');
      expect(fresh).toContain(' -n ');

      const legacy = await rawSquid(legacyConfig(n2.name));
      try {
        expect(await probe(legacy, 'svc.allowed.test:443')).toBe(200);
        expect(await probe(legacy, `${t2Ip}:443`)).toBe(200);
      } finally {
        await drop('container', legacy);
      }
      const noN = await rawSquid(withoutN);
      try {
        expect(await probe(noN, `${t2Ip}:443`)).toBe(200);
        expect(await probe(noN, 'svc.allowed.test:443')).toBe(403);
      } finally {
        await drop('container', noN);
      }
      const noDeny = await rawSquid(withoutDeny);
      try {
        expect(await probe(noDeny, 'svc.allowed.test:443')).toBe(200);
        expect(await probe(noDeny, `${t2Ip}:443`)).toBe(403);
      } finally {
        await drop('container', noDeny);
      }
    }, 120_000);

    it('C4: the per-run network and the gateway carry the install, role and owner labels', async () => {
      const m = await makeGateway(['allowed.test'], [], false);
      try {
        const net = JSON.parse(
          await dockerOk(['network', 'inspect', '--format', '{{json .}}', m.networkId]),
        ) as { Internal: boolean; Labels: Record<string, string> };
        expect(net.Internal).toBe(true);
        expect(net.Labels).toMatchObject({
          [INSTALL_LABEL]: INSTALL,
          [EGRESS]: 'net',
          [OWNER_LABEL]: OWNER,
        });
        const ctr = JSON.parse(
          await dockerOk(['inspect', '--format', '{{json .}}', m.containerId]),
        ) as {
          Config: { Labels: Record<string, string> };
          NetworkSettings: { Networks: Record<string, unknown> };
        };
        expect(ctr.Config.Labels).toMatchObject({
          [INSTALL_LABEL]: INSTALL,
          [EGRESS]: 'gateway',
          [OWNER_LABEL]: OWNER,
        });
        expect(Object.keys(ctr.NetworkSettings.Networks).sort()).toEqual(
          [m.gateway.networkName, upstreamName].sort(),
        );
      } finally {
        await disposeGateway(m);
      }
    }, 120_000);

    it('C5: ready without banner text, and cleanup removes the container, network and anonymous volumes', async () => {
      const m = await makeGateway(['allowed.test'], [], false);
      let gone: string[] = [];
      try {
        expect(await probe(m.containerId, '127.0.0.1:443')).toBe(403);
        expect(m.volumes).toHaveLength(2);
        for (const v of m.volumes) expect(v).toMatch(FULL_ID);
        await m.gateway.cleanup();
        gone = [
          `container ${await exists('container', m.containerId)}`,
          `network ${await exists('network', m.networkId)}`,
          ...(await Promise.all(m.volumes.map(async (v) => `volume ${await exists('volume', v)}`))),
        ];
        expect(
          gone.every((g) => g.endsWith('false')),
          gone.join(', '),
        ).toBe(true);
        expect(await exists('network', upstreamId)).toBe(true);
      } finally {
        await disposeGateway(m);
      }
    }, 120_000);

    it("C6: the boot reaper removes only this install's orphaned gateway and its empty network", async () => {
      const orphan = await makeGateway(['allowed.test'], [], false);
      const controlNet = await createNetwork(`t868c-${hex()}`, ['--internal']);
      const otherInstallNet = await dockerOk([
        'network',
        'create',
        '--internal',
        '--label',
        `${OWNER_LABEL}=${OWNER}`,
        '--label',
        `${INSTALL_LABEL}=${OTHER_INSTALL}`,
        '--label',
        `${EGRESS}=net`,
        `t868o-${hex()}`,
      ]);
      track('network', otherInstallNet);
      const busyNetName = `t868b-${hex()}`;
      const busyNet = await createNetwork(busyNetName, ['--internal'], { [EGRESS]: 'net' });
      const foreign = await createContainer([
        ...baseLabels(),
        '--name',
        `${INSTALL}-foreign-${hex()}`,
        '--network',
        busyNet,
        '--entrypoint',
        'sleep',
        image,
        '600',
      ]);
      await dockerOk(['start', foreign]);

      const snapshot = async () => ({
        containers: (
          await dockerOk([
            'ps',
            '-a',
            '--no-trunc',
            '-q',
            '--filter',
            `label=${OWNER_LABEL}=${OWNER}`,
          ])
        )
          .split('\n')
          .filter(Boolean)
          .sort(),
        networks: (
          await dockerOk([
            'network',
            'ls',
            '--no-trunc',
            '-q',
            '--filter',
            `label=${OWNER_LABEL}=${OWNER}`,
          ])
        )
          .split('\n')
          .filter(Boolean)
          .sort(),
        volumes: (
          await dockerOk(['volume', 'ls', '-q', '--filter', `label=${OWNER_LABEL}=${OWNER}`])
        )
          .split('\n')
          .filter(Boolean)
          .sort(),
      });
      try {
        const before = await snapshot();
        expect(before.containers).toContain(orphan.containerId);
        expect(before.networks).toContain(orphan.networkId);
        const result = await reaper.reapOrphanedEgress();
        expect(result).toEqual({ containers: 1, networks: 1 });
        const after = await snapshot();
        expect(after.containers).toEqual(before.containers.filter((c) => c !== orphan.containerId));
        expect(after.networks).toEqual(before.networks.filter((n) => n !== orphan.networkId));
        expect(after.volumes).toEqual(before.volumes);
        for (const id of [controlNet, otherInstallNet, busyNet, upstreamId])
          expect(await exists('network', id)).toBe(true);
        expect(await exists('container', foreign)).toBe(true);
        expect(await exists('container', orphan.containerId)).toBe(false);
        expect(await exists('network', orphan.networkId)).toBe(false);
        for (const v of orphan.volumes) expect(await exists('volume', v)).toBe(false);
      } finally {
        await drop('container', foreign);
        for (const id of [busyNet, otherInstallNet, controlNet]) await drop('network', id);
        await drop('container', orphan.containerId);
        await drop('network', orphan.networkId);
        for (const v of orphan.volumes) await drop('volume', v);
      }
    }, 120_000);
  },
);
