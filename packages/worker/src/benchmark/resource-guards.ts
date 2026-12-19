import { isIP } from 'node:net';
import { posix } from 'node:path';
import {
  DEFAULT_INSTALL_ID,
  INSTALL_LABEL,
  InvalidInstallIdError,
  dashPrefix,
  installId as parseInstallId,
} from '@haive/shared/naming';

/** Pure refusal rules for the benchmark observation runtime. No IO: DNS goes through the policy. */

export const REFUSAL_CODES = [
  'install_missing',
  'install_invalid',
  'install_default',
  'install_live',
  'identity_invalid',
  'label_conflict',
  'endpoint_missing',
  'endpoint_default',
  'endpoint_socket',
  'endpoint_multi_host',
  'endpoint_ambiguous',
  'endpoint_forbidden',
  'endpoint_alias_forbidden',
  'credentials_default',
  'volume_default_family',
  'volume_unowned',
  'resource_unlabelled',
  'resource_foreign',
  'mount_bind_arbitrary',
  'mount_socket',
  'network_unowned',
  'docker_context_named',
  'env_poison',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** The message names the code, the rule and a non-secret fact; never a password or a raw URL. */
export class ResourceRefusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, rule: string) {
    super(`${code}: ${rule}`);
    this.name = 'ResourceRefusal';
    this.code = code;
  }
}

export const BENCHMARK_LABEL = {
  owner: 'haive.benchmark.owner',
  experiment: 'haive.benchmark.experiment',
  observation: 'haive.benchmark.observation',
  role: 'haive.benchmark.role',
  version: 'haive.benchmark.version',
} as const;

export interface OwnerIdentityLike {
  owner: string;
  experiment: string;
  observation: string;
  installId: string;
}

/* Install ids */

export function assertBenchmarkInstall(id: string | undefined, liveInstallId: string): void {
  if (id === undefined || id === '') throw new ResourceRefusal('install_missing', 'no install id');
  let parsed: string | undefined;
  try {
    parsed = parseInstallId({ HAIVE_INSTALL_ID: id });
  } catch (e) {
    if (!(e instanceof InvalidInstallIdError)) throw e;
  }
  if (parsed !== id)
    throw new ResourceRefusal('install_invalid', 'install id breaks the naming rules');
  if (id === DEFAULT_INSTALL_ID)
    throw new ResourceRefusal('install_default', 'the default install');
  if (id === liveInstallId) throw new ResourceRefusal('install_live', 'the live install');
}

/* Endpoints */

export interface EndpointPolicy {
  forbidden: readonly { host: string; port: number }[];
  resolve(host: string): Promise<readonly string[]>;
  allow?: { host: string; port: number; database?: string };
}

export interface ParsedEndpoint {
  protocol: string;
  host: string;
  port: number;
  database?: string;
  user?: string;
}

const DEFAULT_PORTS: Record<string, number> = {
  postgres: 5432,
  postgresql: 5432,
  redis: 6379,
  rediss: 6379,
};
const DEFAULT_SERVICES = ['postgres', 'redis', 'api'];
const DEFAULT_DATABASES = [DEFAULT_INSTALL_ID, 'postgres', 'template1'];
const DEFAULT_CREDENTIALS = [
  DEFAULT_INSTALL_ID,
  'postgres',
  'default',
  'redis',
  'root',
  `${DEFAULT_INSTALL_ID}_dev_password`,
  'password',
];

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Canonical host: WHATWG IPv4 spellings (2130706433, 0x7f.1, 127.1), one trailing dot and the whole local-host class (127/8, 0.0.0.0, ::, ::1, localhost) fold to one. */
function canonicalHost(raw: string): string | undefined {
  let host: string;
  try {
    // A resolver answers IPv6 bare (`::1`); URL parses it only in brackets.
    host = new URL(`http://${isIP(raw) === 6 ? `[${raw}]` : raw}`).hostname;
  } catch {
    return undefined;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const [hi, lo] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    host = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  const local = host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0';
  return local || /^127\.\d+\.\d+\.\d+$/.test(host) ? '127.0.0.1' : host;
}

export async function assertEndpoint(
  raw: string | undefined,
  policy: EndpointPolicy,
): Promise<ParsedEndpoint> {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(raw ?? '');
  if (!m) throw new ResourceRefusal('endpoint_missing', 'no parseable endpoint');
  const scheme = m[1]!.toLowerCase();
  const authority = m[2]!;
  const text = raw!;
  const afterScheme = text.slice(text.indexOf('://') + 3);
  const rawAuthority = afterScheme.slice(0, afterScheme.search(/[/?]|$/));
  const queryKeys = [...new URLSearchParams(m[4] ?? '').keys()];
  if (
    text.includes('#') ||
    rawAuthority.split('@').length > 2 ||
    queryKeys.some((k) => k !== 'host')
  ) {
    throw new ResourceRefusal('endpoint_ambiguous', 'the client could read this URL differently');
  }
  const at = authority.lastIndexOf('@');
  const userinfo = at < 0 ? '' : authority.slice(0, at);
  const hostList = authority.slice(at + 1);
  const queryHosts = new URLSearchParams(m[4] ?? '').getAll('host');

  if (hostList.includes(',') || queryHosts.length > 1) {
    throw new ResourceRefusal('endpoint_multi_host', 'more than one host');
  }
  if (
    scheme.includes('unix') ||
    decode(hostList).startsWith('/') ||
    queryHosts[0]?.startsWith('/')
  ) {
    throw new ResourceRefusal('endpoint_socket', 'socket endpoints are not allowed');
  }

  const hostPort = queryHosts[0] ?? hostList;
  const portAt = hostPort.endsWith(']') ? -1 : hostPort.lastIndexOf(':');
  const rawHost = portAt < 0 ? hostPort : hostPort.slice(0, portAt);
  const rawPort = portAt < 0 ? undefined : hostPort.slice(portAt + 1);
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_PORTS[scheme] : Number(rawPort);
  const host = rawHost === '' ? undefined : canonicalHost(rawHost);
  if (
    host === undefined ||
    port === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new ResourceRefusal('endpoint_missing', 'no usable host and port');
  }

  const sameHost = (f: { host: string; port: number }): boolean =>
    f.port === port && canonicalHost(f.host) === host;
  if (policy.forbidden.some(sameHost)) {
    throw new ResourceRefusal('endpoint_forbidden', `${host}:${port} is a live endpoint`);
  }
  const forbiddenHosts = policy.forbidden.filter((f) => f.port === port);
  if (forbiddenHosts.length > 0) {
    const resolveAll = async (name: string): Promise<string[]> => {
      const canonical = canonicalHost(name);
      if (canonical !== undefined && isIP(canonical) !== 0) return [canonical];
      return (await policy.resolve(name)).map((a) => canonicalHost(a) ?? a);
    };
    const forbiddenAddresses = new Set<string>();
    let resolved: readonly string[];
    try {
      for (const f of forbiddenHosts)
        for (const a of await resolveAll(f.host)) forbiddenAddresses.add(a);
      resolved = await resolveAll(host);
    } catch {
      throw new ResourceRefusal('endpoint_alias_forbidden', `${host} could not be resolved`);
    }
    if (resolved.some((a) => forbiddenAddresses.has(a))) {
      throw new ResourceRefusal('endpoint_alias_forbidden', `${host} resolves to a live endpoint`);
    }
  }

  const database = decode(m[3]!.split('/')[1] ?? '') || undefined;
  const allowed =
    policy.allow !== undefined &&
    canonicalHost(policy.allow.host) === host &&
    policy.allow.port === port &&
    (policy.allow.database === undefined || policy.allow.database === database);
  const defaultHosts = [DEFAULT_INSTALL_ID, dashPrefix().slice(0, -1)].flatMap((p) =>
    DEFAULT_SERVICES.flatMap((s) => [s, `${p}-${s}`]),
  );
  if (!allowed && (defaultHosts.includes(host) || DEFAULT_DATABASES.includes(database ?? ''))) {
    throw new ResourceRefusal('endpoint_default', `${host}:${port} names a default resource`);
  }

  const colon = userinfo.indexOf(':');
  const user = decode(colon < 0 ? userinfo : userinfo.slice(0, colon)).toLowerCase();
  const password = colon < 0 ? '' : decode(userinfo.slice(colon + 1)).toLowerCase();
  if (
    password === '' ||
    DEFAULT_CREDENTIALS.includes(password) ||
    DEFAULT_CREDENTIALS.includes(user)
  ) {
    throw new ResourceRefusal('credentials_default', 'empty or default credentials');
  }
  return {
    protocol: scheme,
    host,
    port,
    ...(database ? { database } : {}),
    ...(user ? { user: decode(userinfo.slice(0, colon)) } : {}),
  };
}

/* Volumes, mounts, networks */

export function assertVolumeSource(
  name: string,
  identity: { installId: string },
  liveInstallId: string,
): void {
  if ([DEFAULT_INSTALL_ID, liveInstallId].some((id) => name.startsWith(`${id}_`))) {
    throw new ResourceRefusal('volume_default_family', 'a default or live install volume');
  }
  if (!name.startsWith(`${identity.installId}_`)) {
    throw new ResourceRefusal('volume_unowned', 'a volume outside the benchmark install');
  }
}

export interface MountLike {
  source: string;
  target: string;
  readOnly?: boolean;
  subpath?: string;
  tmpfs?: true;
}

const DEVICE_CHARS = /^[A-Za-z0-9._/-]+$/;

/** The host path a bind-backed volume points at: strictly inside its root, in an alphabet docker's comma-separated mount options cannot be split by. */
export function assertVolumeDevice(device: string, root: string): void {
  const refuse = (rule: string): never => {
    throw new ResourceRefusal('mount_bind_arbitrary', rule);
  };
  if (!posix.isAbsolute(device) || !posix.isAbsolute(root))
    refuse('a volume device that is not absolute');
  if (!DEVICE_CHARS.test(device)) refuse('a volume device with a character outside the safe set');
  const base = posix.normalize(root).replace(/\/+$/, '');
  if (base === '' || base.split('/').includes('..'))
    refuse('a volume device root that is not private');
  if (posix.normalize(device) !== device || device.split('/').includes('..')) {
    refuse('a volume device that is not normalised');
  }
  if (device.endsWith('/') || !device.startsWith(`${base}/`)) {
    refuse('a volume device outside its root');
  }
}

export function assertMounts(
  mounts: readonly MountLike[],
  policy: { ownedVolumes: ReadonlySet<string>; bindRoots: readonly string[] },
): void {
  for (const { source, tmpfs } of mounts) {
    if (tmpfs) continue;
    if (source.endsWith('.sock')) throw new ResourceRefusal('mount_socket', 'a socket mount');
    if (!source.includes('/') && !source.startsWith('.')) {
      if (policy.ownedVolumes.has(source)) continue;
      if (source.startsWith(`${DEFAULT_INSTALL_ID}_`)) {
        throw new ResourceRefusal('volume_default_family', 'a default install volume');
      }
      throw new ResourceRefusal('volume_unowned', 'a volume the benchmark does not own');
    }
    const path = posix.normalize(source);
    const inside = policy.bindRoots.some((root) => {
      const r = posix.normalize(root);
      return path === r || path.startsWith(r.endsWith('/') ? r : `${r}/`);
    });
    if (!source.startsWith('/') || !inside) {
      throw new ResourceRefusal('mount_bind_arbitrary', 'a bind mount outside the allowed roots');
    }
  }
}

export function assertNetwork(
  name: string | undefined,
  policy: { ownedNetworks: ReadonlySet<string>; liveInstallId: string },
): void {
  if (name === undefined || name === 'none') return;
  const reserved = [DEFAULT_INSTALL_ID, policy.liveInstallId].some((id) =>
    name.startsWith(`${id}-`),
  );
  if (reserved || !policy.ownedNetworks.has(name)) {
    throw new ResourceRefusal('network_unowned', 'a network the benchmark does not own');
  }
}

/* Docker selection, existing resources, harness environment */

export function assertDockerSelection(
  env: Record<string, string | undefined>,
  contextShow?: string,
): void {
  const named = ['DOCKER_CONTEXT', 'DOCKER_HOST', 'DOCKER_CONFIG'].some(
    (k) => (env[k] ?? '') !== '',
  );
  if (named || (contextShow !== undefined && contextShow.trim() !== 'default')) {
    throw new ResourceRefusal('docker_context_named', 'a non-default docker context or host');
  }
}

export function assertExistingResourceOwned(
  found: { name: string; labels: Record<string, string> } | undefined,
  identity: OwnerIdentityLike,
): void {
  if (!found) return;
  const { labels } = found;
  if (!labels[INSTALL_LABEL]) {
    throw new ResourceRefusal('resource_unlabelled', 'the resource carries no install label');
  }
  const expected: Record<string, string> = {
    [INSTALL_LABEL]: identity.installId,
    [BENCHMARK_LABEL.owner]: identity.owner,
    [BENCHMARK_LABEL.experiment]: identity.experiment,
    [BENCHMARK_LABEL.observation]: identity.observation,
  };
  if (Object.entries(expected).some(([k, v]) => labels[k] !== v)) {
    throw new ResourceRefusal('resource_foreign', 'the resource belongs to another owner');
  }
}

/** Keys a benchmark harness child may receive. Everything else is refused, whatever its case. */
export const HARNESS_ENV_ALLOWLIST: readonly string[] = ['LOG_LEVEL'];

export function assertHarnessEnv(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (!HARNESS_ENV_ALLOWLIST.includes(key)) {
      throw new ResourceRefusal(
        'env_poison',
        `${key.toUpperCase()} is not allowed in the harness environment`,
      );
    }
  }
}
