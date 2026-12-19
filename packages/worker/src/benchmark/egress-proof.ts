import { isIPv4 } from 'node:net';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { checkSquidConformance } from './egress-conformance.js';
import { EgressRefusal, type EgressRefusalCode } from './egress-refusal.js';
import {
  GATEWAY_ENTRYPOINT,
  GATEWAY_ENV,
  GATEWAY_SCRIPT,
  GATEWAY_USER,
  gatewayProxyEnv,
} from './egress-scope.js';
import type { JudgeGatewayNetwork } from './judge-exec.js';
import { ownershipLabels, type OwnerIdentity } from './resource-owner.js';

export interface GatewayViolation {
  code: EgressRefusalCode;
  detail: string;
}

export interface GatewayFacts {
  network: {
    name: string;
    id: string;
    internal: boolean;
    hostAddress: 'inhibited' | 'present';
    enableIPv6: boolean;
    subnet: string;
    /** Absent when docker lists none; the key is omitted then, because the evidence hash takes no undefined. */
    gatewayAddress?: string | undefined;
  };
  upstream: { name: string; id: string; internal: boolean };
  gateway: {
    id: string;
    name: string;
    image: string;
    address: string;
    upstreamAddress: string;
    networks: string[];
    capAdd: string[];
    capDrop: string[];
    readonlyRootfs: boolean;
  };
  configSha256: string;
}

export interface GatewayInspectInput {
  scope: {
    network: { id: string; name: string };
    upstream: { id: string; name: string };
    gateway: { id: string; name: string; address: string };
    proxyEnv: Record<string, string>;
  };
  inspect: { network: unknown; upstream: unknown; gateway: unknown };
  identity: OwnerIdentity;
  expected: {
    gatewayImageId: string;
    config: string;
    configSha256: string;
    extraNoProxy?: string[];
  };
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown): Rec => (isRec(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const HEX64 = /^[0-9a-f]{64}$/;
const INHIBIT_OPTION = 'com.docker.network.bridge.inhibit_ipv4';

const empty = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  (Array.isArray(v) && v.length === 0) ||
  (isRec(v) && Object.keys(v).length === 0);
const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));
const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
const normCap = (c: string): string => c.toUpperCase().replace(/^CAP_/, '');

function verifyAll(input: GatewayInspectInput): GatewayViolation[] | GatewayFacts {
  const found: GatewayViolation[] = [];
  const add = (code: EgressRefusalCode, detail: string): void => {
    if (!found.some((v) => v.code === code && v.detail === detail)) found.push({ code, detail });
  };
  const invalid = (detail: string): void => add('egress_construction_invalid', detail);
  const { scope, identity, expected } = input;
  const gatewayId = scope.gateway.id;

  const checkNet = (
    raw: unknown,
    path: string,
    ref: { id: string; name: string },
    role: string,
  ) => {
    const n = rec(raw);
    if (n.Id !== ref.id) invalid(`${path}.id`);
    if (n.Name !== ref.name) invalid(`${path}.name`);
    if (n.EnableIPv6 !== false) invalid(`${path}.enableIPv6`);
    const labels = rec(n.Labels);
    for (const [k, v] of Object.entries(ownershipLabels(identity, role))) {
      if (labels[k] !== v) invalid(`${path}.labels`);
    }
    if (n.Containers !== undefined && n.Containers !== null) {
      if (!isRec(n.Containers) || Object.keys(n.Containers).some((k) => k !== gatewayId)) {
        invalid(`${path}.containers`);
      }
    }
    return n;
  };

  const net = checkNet(input.inspect.network, 'network', scope.network, 'egress-in');
  if (net.Internal !== true) invalid('network.internal');
  const options = rec(net.Options);
  const inhibited = options[INHIBIT_OPTION] === 'true';
  if (!inhibited) invalid('inhibit_ipv4');
  if (net.Driver !== 'bridge') invalid('network.driver');
  const ipam = Array.isArray(rec(net.IPAM).Config) ? (rec(net.IPAM).Config as unknown[]) : [];
  const ipamEntry = rec(ipam[0]);
  const subnet = str(ipamEntry.Subnet);
  // Docker Desktop lists no Gateway on an inhibit_ipv4 network, older docker does: optional, IPv4 when present.
  const rawGateway = ipamEntry.Gateway;
  const gatewayAddress = typeof rawGateway === 'string' ? rawGateway : undefined;
  if (
    ipam.length !== 1 ||
    subnet === '' ||
    (rawGateway != null && (gatewayAddress === undefined || !isIPv4(gatewayAddress)))
  ) {
    invalid('network.ipam');
  }

  const up = checkNet(input.inspect.upstream, 'upstream', scope.upstream, 'egress-up');
  if (up.Internal !== false) invalid('upstream.internal');

  const gw = rec(input.inspect.gateway);
  const cfg = rec(gw.Config);
  const host = rec(gw.HostConfig);
  if (gw.Id !== gatewayId || !HEX64.test(gatewayId)) invalid('gateway.id');
  if (gw.Name !== `/${scope.gateway.name}` && gw.Name !== scope.gateway.name) {
    invalid('gateway.name');
  }
  if (gw.Image !== expected.gatewayImageId) add('egress_image_unpinned', 'gateway.image');

  const env = strings(cfg.Env) ?? [];
  const confEntries = env.filter((e) => e.startsWith(`${GATEWAY_ENV}=`));
  const value = confEntries.length === 1 ? confEntries[0]!.slice(GATEWAY_ENV.length + 1) : '';
  if (confEntries.length !== 1) add('egress_config_nonconforming', 'env');
  else {
    if (sha256(value) !== expected.configSha256) add('egress_config_nonconforming', 'sha256');
    else if (value !== expected.config) add('egress_config_nonconforming', 'env');
    const conformance = checkSquidConformance(value);
    if (!conformance.ok) {
      for (const v of conformance.violations) add('egress_config_nonconforming', v.code);
    }
  }
  if (JSON.stringify(cfg.Entrypoint) !== JSON.stringify([GATEWAY_ENTRYPOINT])) {
    invalid('gateway.entrypoint');
  }
  if (JSON.stringify(cfg.Cmd) !== JSON.stringify(['-c', GATEWAY_SCRIPT])) invalid('gateway.cmd');
  const labels = rec(cfg.Labels);
  for (const [k, v] of Object.entries(ownershipLabels(identity, 'gateway'))) {
    if (labels[k] !== v) invalid('gateway.labels');
  }

  if (host.Privileged !== false) invalid('gateway.HostConfig.Privileged');
  if (host.ReadonlyRootfs !== true) invalid('gateway.HostConfig.ReadonlyRootfs');
  const capDrop = (strings(host.CapDrop) ?? []).map(normCap).sort();
  const capAdd = (strings(host.CapAdd) ?? []).map(normCap).sort();
  if (strings(host.CapDrop) === undefined || !capDrop.includes('ALL')) {
    invalid('gateway.HostConfig.CapDrop');
  }
  if (!empty(host.CapAdd)) invalid('gateway.HostConfig.CapAdd');
  if (cfg.User !== GATEWAY_USER) invalid('gateway.Config.User');
  for (const key of ['PidMode', 'IpcMode', 'UsernsMode', 'UTSMode']) {
    const v = host[key];
    if (v === 'host' || (v !== undefined && typeof v !== 'string')) {
      invalid(`gateway.HostConfig.${key}`);
    }
  }
  if (host.NetworkMode !== scope.network.id && host.NetworkMode !== scope.network.name) {
    invalid('gateway.HostConfig.NetworkMode');
  }
  const secOpt = strings(host.SecurityOpt);
  if (!secOpt?.some((s) => s.startsWith('no-new-privileges') && !s.endsWith('false'))) {
    invalid('gateway.HostConfig.SecurityOpt');
  }
  for (const key of [
    'PortBindings',
    'Binds',
    'Devices',
    'ExtraHosts',
    'Dns',
    'Links',
    'VolumesFrom',
  ]) {
    if (!empty(host[key])) invalid(`gateway.HostConfig.${key}`);
  }
  const mounts = gw.Mounts;
  if (!(
    mounts === undefined ||
    mounts === null ||
    (Array.isArray(mounts) && mounts.every((m) => isRec(m) && m.Type === 'tmpfs'))
  )) {
    invalid('gateway.Mounts');
  }

  const settings = rec(gw.NetworkSettings);
  const legs = rec(settings.Networks);
  if (!sameSet(Object.keys(legs), [scope.network.name, scope.upstream.name])) {
    invalid('gateway.networks');
  }
  const leg = (name: string, id: string, role: string): string => {
    const l = rec(legs[name]);
    if (l.NetworkID !== id) invalid(`gateway.network.${role}.id`);
    const address = str(l.IPAddress);
    if (!isIPv4(address)) invalid(`gateway.network.${role}.address`);
    const v6 = l.GlobalIPv6Address;
    if (v6 !== undefined && v6 !== null && v6 !== '') invalid(`gateway.network.${role}.ipv6`);
    return address;
  };
  const inAddress = leg(scope.network.name, scope.network.id, 'in');
  const upAddress = leg(scope.upstream.name, scope.upstream.id, 'up');
  const ports = settings.Ports;
  if (
    (ports !== undefined && ports !== null && !isRec(ports)) ||
    Object.values(rec(ports)).some((binding) => !empty(binding))
  ) {
    invalid('gateway.Ports');
  }
  if (rec(gw.State).Running !== true) invalid('gateway.State.Running');
  if (scope.gateway.address !== inAddress) invalid('gateway.address');

  if (isIPv4(inAddress)) {
    let want: Record<string, string> | undefined;
    try {
      want = gatewayProxyEnv(inAddress, expected.extraNoProxy ?? []);
    } catch (e) {
      add(
        'egress_proxy_env_mismatch',
        e instanceof EgressRefusal ? (e.detail ?? 'noProxy') : 'noProxy',
      );
    }
    if (want) {
      const have = isRec(scope.proxyEnv) ? scope.proxyEnv : undefined;
      if (!have) add('egress_proxy_env_mismatch', 'proxyEnv');
      else {
        const keys = [...new Set([...Object.keys(want), ...Object.keys(have)])].sort();
        const differing = keys.find((k) => have[k] !== want![k]);
        if (differing !== undefined) add('egress_proxy_env_mismatch', differing);
      }
    }
  }

  if (found.length > 0) return found;
  return {
    network: {
      name: scope.network.name,
      id: scope.network.id,
      internal: true,
      hostAddress: inhibited ? 'inhibited' : 'present',
      enableIPv6: false,
      subnet,
      ...(gatewayAddress === undefined ? {} : { gatewayAddress }),
    },
    upstream: { name: scope.upstream.name, id: scope.upstream.id, internal: false },
    gateway: {
      id: gatewayId,
      name: scope.gateway.name,
      image: str(gw.Image),
      address: inAddress,
      upstreamAddress: upAddress,
      networks: Object.keys(legs).sort(),
      capAdd,
      capDrop,
      readonlyRootfs: true,
    },
    configSha256: sha256(value),
  };
}

/** What docker reports about the two networks and the gateway, as a verdict; every violation, never a throw. */
export function verifyGatewayInspect(
  input: GatewayInspectInput,
): { ok: true; facts: GatewayFacts } | { ok: false; violations: GatewayViolation[] } {
  let result: GatewayViolation[] | GatewayFacts;
  try {
    result = verifyAll(input);
  } catch {
    result = [{ code: 'egress_construction_invalid', detail: 'input' }];
  }
  return Array.isArray(result) ? { ok: false, violations: result } : { ok: true, facts: result };
}

export function gatewayRefusal(violations: readonly GatewayViolation[]): EgressRefusal {
  const first = violations[0];
  return new EgressRefusal(first?.code ?? 'egress_construction_invalid', first?.detail);
}

export function gatewayNetworkFact(
  facts: GatewayFacts,
  allowlistHash: string,
  proxyEnv: Readonly<Record<string, string>>,
): JudgeGatewayNetwork {
  if (!HEX64.test(facts.gateway.id)) throw new RangeError('gateway container id is not 64 hex');
  if (!HEX64.test(allowlistHash)) throw new RangeError('allowlist hash is not 64 hex');
  return {
    mode: 'gateway',
    network: facts.network.name,
    internal: facts.network.internal,
    hostAddress: facts.network.hostAddress,
    gatewayContainerId: facts.gateway.id,
    allowlistHash,
    proxyEnv,
  };
}

export interface AccessLogRow {
  host: string;
  port: number;
  status: string;
  count: number;
}

/** Rows only: the epoch, client ip, method and squid result vary between runs and are never hashed. */
export function summarizeAccessLog(stdout: string): {
  rows: AccessLogRow[];
  unparsed: number;
  sha256: string;
} {
  const counts = new Map<string, AccessLogRow>();
  let unparsed = 0;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const tokens = line.split(/\s+/);
    const target = tokens[3] ?? '';
    const cut = target.lastIndexOf(':');
    const host = cut > 0 ? target.slice(0, cut) : '';
    const port = target.slice(cut + 1);
    const status = tokens[4] ?? '';
    if (
      tokens.length !== 6 ||
      host === '' ||
      !/^\d{1,5}$/.test(port) ||
      !/^(\d{3}|-)$/.test(status)
    ) {
      unparsed += 1;
      continue;
    }
    const key = JSON.stringify([host, Number(port), status]);
    const row = counts.get(key);
    if (row) row.count += 1;
    else counts.set(key, { host, port: Number(port), status, count: 1 });
  }
  const rows = [...counts.values()].sort(
    (a, b) =>
      (a.host < b.host ? -1 : a.host > b.host ? 1 : 0) ||
      a.port - b.port ||
      (a.status < b.status ? -1 : a.status > b.status ? 1 : 0),
  );
  return { rows, unparsed, sha256: sha256(canonicalJson(rows)) };
}

export interface EvidenceParts {
  allowlistHash: string;
  configSha256: string;
  gatewayImageId: string;
  facts: GatewayFacts;
  proxyEnv: Record<string, string>;
  accessLog?: ReturnType<typeof summarizeAccessLog>;
  probe?: unknown;
  measurements?: unknown;
}

export type EvidenceRecord = EvidenceParts & { version: 1; recordSha256: string };

export function buildEvidenceRecord(parts: EvidenceParts): EvidenceRecord {
  const body = Object.fromEntries(
    Object.entries({ version: 1, ...parts }).filter(([, v]) => v !== undefined),
  );
  return { ...body, recordSha256: sha256(canonicalJson(body)) } as EvidenceRecord;
}

export function verifyEvidenceRecord(record: EvidenceRecord): boolean {
  try {
    const { recordSha256, ...body } = record;
    return recordSha256 === sha256(canonicalJson(body));
  } catch {
    return false;
  }
}
