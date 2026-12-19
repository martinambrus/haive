import { posix } from 'node:path';
import { DEFAULT_INSTALL_ID, INSTALL_LABEL } from '@haive/shared/naming';
import type { OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
import type { CliNetworkPolicy } from '@haive/shared';
import { EgressRefusal } from '../benchmark/egress-refusal.js';
import {
  ResourceRefusal,
  assertBenchmarkInstall,
  assertNetwork,
  assertVolumeSource,
} from '../benchmark/resource-guards.js';

export interface OwnedContainerHooks {
  /** Mints the exact container name for one container of `role` ('cli' | 'helper'), journals it as intended BEFORE docker create, returns it. A rejection refuses the create. */
  reserve(role: string): Promise<string>;
  /** docker create returned the id. Best effort: errors are swallowed. */
  created(name: string, id: string): void | Promise<void>;
  /** The supervisor's final cleanup evidence for that container. Best effort: errors are swallowed. */
  cleaned(evidence: OwnedCleanupEvidence): void | Promise<void>;
}

/** A proven private egress scope an owned run may use instead of network none. The scope that built
 *  it owns the gateway: the runner starts none and cleans none. */
export interface OwnedEgressScope {
  /** The scope's internal network; it must be the run's `networks.sandbox`. */
  network: string;
  /** The gateway's measured allowlist, sorted and unique; the run's egress domains must equal it. */
  domains: readonly string[];
  /** The exact proxy variables the sandbox gets, in place of the production merge. */
  proxyEnv: Readonly<Record<string, string>>;
}

/**
 * Opt-in ownership of every resource a sandboxed CLI run touches. Absent, the sandbox runs on
 * the live install's defaults; present, `assertOwnedSandboxResources` refuses anything that is
 * not the benchmark install's own before a single resource is created.
 */
export interface OwnedSandboxResources {
  /** The benchmark install; must equal `spec.supervision.installId`. */
  installId: string;
  /** The live install, carried explicitly by the controller; the child's own env names the
   *  benchmark install, so it can never be read back from there. */
  liveInstallId: string;
  /** Extra labels (haive.benchmark.*); never the install, task or invocation labels. */
  labels: Readonly<Record<string, string>>;
  wrappers: { volume: string; workerPath: string; sandboxPath: string };
  /** A controller-made, labelled, usually empty volume, mounted read-only. */
  npmCacheVolume: string;
  /** An owned network; absent means docker network 'none'. */
  networks: { sandbox?: string };
  /** Absent keeps an owned run at network none with no egress. */
  egress?: OwnedEgressScope;
  caps: { memoryMb: number; cpus: number; pidsLimit: number };
  /** Size cap for every writable tmpfs mount. */
  tmpfsBytes: number;
  /** The controller's exact journalled names; a prefix alone proves nothing. */
  owned: {
    volumes: readonly string[];
    networks: readonly string[];
    bindRoots: readonly string[];
  };
  /** The owner names and journals every container before it is created. */
  containers: OwnedContainerHooks;
}

/** Runs a best-effort journal hook: a throw or rejection never reaches the run. */
export async function runOwnedHook(hook: () => void | Promise<void>): Promise<void> {
  try {
    await hook();
  } catch {
    // The journal is advisory after create; the supervisor's own cleanup does not depend on it.
  }
}

const RESERVED_LABELS: readonly string[] = [INSTALL_LABEL, 'haive.task.id', 'haive.invocation.id'];
const IMMUTABLE_IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

const isPositiveInteger = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

const PROXY_ENV_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];
const PROXY_FAMILY = /^(?:https?|all|ftp|no)_proxy$/i;

/** The run's own options must be exactly what the proof measured: its network, its allowlist and its
 *  proxy variables come from the scope, never from the caller. */
export function assertOwnedEgressRun(
  egress: OwnedEgressScope,
  run: {
    networkPolicy: CliNetworkPolicy | null | undefined;
    egressDomains: readonly string[] | undefined;
    env: Readonly<Record<string, string>> | undefined;
    noProxyHosts: readonly string[] | undefined;
    addHosts: readonly string[] | undefined;
  },
): void {
  const policy = run.networkPolicy;
  if (policy?.mode !== 'none' || policy.domains.length > 0 || policy.ips.length > 0) {
    throw new ResourceRefusal(
      'network_unowned',
      'an owned egress run takes its allowlist only from the proven gateway',
    );
  }
  const wanted = [...new Set(run.egressDomains ?? [])].sort();
  if (wanted.join('\n') !== egress.domains.join('\n')) {
    throw new EgressRefusal('egress_mismatch', 'domains');
  }
  if (Object.keys(run.env ?? {}).some((key) => PROXY_FAMILY.test(key))) {
    throw new ResourceRefusal('env_poison', 'a proxy variable in the run env');
  }
  if ((run.noProxyHosts ?? []).length > 0) {
    throw new EgressRefusal('egress_proxy_env_mismatch', 'noProxyHosts');
  }
  if ((run.addHosts ?? []).length > 0) throw new EgressRefusal('egress_mismatch', 'addHosts');
}

function assertOwnedEgress(resources: OwnedSandboxResources): void {
  const egress = resources.egress!;
  if (resources.networks.sandbox === undefined || egress.network !== resources.networks.sandbox) {
    throw new ResourceRefusal('network_unowned', 'the egress network is not the sandbox network');
  }
  const domains = egress.domains;
  if (
    !Array.isArray(domains) ||
    domains.length === 0 ||
    domains.some((d) => typeof d !== 'string' || d === '') ||
    domains.join('\n') !== [...new Set(domains)].sort().join('\n')
  ) {
    throw new RangeError('egress domains must be a sorted, unique, non-empty list');
  }
  const env = egress.proxyEnv;
  if (
    typeof env !== 'object' ||
    env === null ||
    Object.keys(env).sort().join(',') !== [...PROXY_ENV_NAMES].sort().join(',') ||
    Object.values(env).some((v) => typeof v !== 'string' || v === '')
  ) {
    throw new RangeError('egress proxyEnv must set exactly the six proxy variables');
  }
}

export function assertOwnedSandboxResources(
  resources: OwnedSandboxResources,
  ctx: {
    image: string;
    supervisionInstallId?: string;
    defaultWrapperWorkerRoot: string;
  },
): void {
  const { installId, liveInstallId } = resources;
  if (typeof liveInstallId !== 'string' || liveInstallId === '') {
    throw new ResourceRefusal('install_missing', 'no explicit live install id');
  }
  assertBenchmarkInstall(installId, liveInstallId);
  if (ctx.supervisionInstallId !== installId) {
    throw new ResourceRefusal(
      'label_conflict',
      'the supervision install differs from the owned one',
    );
  }
  for (const key of Object.keys(resources.labels)) {
    if (RESERVED_LABELS.includes(key)) {
      throw new ResourceRefusal('label_conflict', `the reserved label ${key}`);
    }
  }
  assertVolumeSource(resources.wrappers.volume, { installId }, liveInstallId);
  assertVolumeSource(resources.npmCacheVolume, { installId }, liveInstallId);

  const ownedVolumes = new Set(resources.owned.volumes);
  for (const volume of [resources.wrappers.volume, resources.npmCacheVolume]) {
    if (!ownedVolumes.has(volume)) {
      throw new ResourceRefusal('volume_unowned', 'a volume that is not journalled as owned');
    }
  }
  for (const root of resources.owned.bindRoots) {
    if (
      !posix.isAbsolute(root) ||
      posix.normalize(root) === '/' ||
      root.split('/').includes('..')
    ) {
      throw new ResourceRefusal('mount_bind_arbitrary', 'a bind root that is not a private path');
    }
  }

  const { workerPath, sandboxPath } = resources.wrappers;
  if (!posix.isAbsolute(workerPath)) {
    throw new ResourceRefusal('mount_bind_arbitrary', 'the wrapper worker path is not absolute');
  }
  const root = posix.normalize(ctx.defaultWrapperWorkerRoot).replace(/\/+$/, '');
  const path = posix.normalize(workerPath).replace(/\/+$/, '');
  if (path === root || path.startsWith(`${root}/`)) {
    throw new ResourceRefusal('mount_bind_arbitrary', 'the default wrapper worker root');
  }
  const inside = (dir: string): boolean => {
    const base = posix.normalize(dir).replace(/\/+$/, '');
    return path === base || path.startsWith(`${base}/`);
  };
  if (workerPath.split('/').includes('..') || !resources.owned.bindRoots.some(inside)) {
    throw new ResourceRefusal(
      'mount_bind_arbitrary',
      'the wrapper worker path is not in an owned root',
    );
  }
  if (!posix.isAbsolute(sandboxPath)) {
    throw new ResourceRefusal('mount_bind_arbitrary', 'the wrapper sandbox path is not absolute');
  }

  const network = resources.networks.sandbox;
  if (network !== undefined) {
    const foreign = [DEFAULT_INSTALL_ID, liveInstallId].some((id) => network.startsWith(`${id}-`));
    if (foreign || !network.startsWith(`${installId}-`)) {
      throw new ResourceRefusal('network_unowned', 'a network outside the benchmark install');
    }
    assertNetwork(network, {
      ownedNetworks: new Set(resources.owned.networks),
      liveInstallId: liveInstallId,
    });
  }

  if (resources.egress !== undefined) assertOwnedEgress(resources);

  if (!IMMUTABLE_IMAGE_ID.test(ctx.image)) {
    throw new RangeError('an owned sandbox needs an immutable image id (sha256:<64 hex>)');
  }
  const { memoryMb, pidsLimit } = resources.caps;
  const { cpus } = resources.caps;
  if (!isPositiveInteger(memoryMb) || !isPositiveInteger(pidsLimit)) {
    throw new RangeError('memoryMb and pidsLimit must be positive integers');
  }
  if (!Number.isFinite(cpus) || cpus <= 0) throw new RangeError('cpus must be positive');
  const hooks = resources.containers;
  if (
    typeof hooks?.reserve !== 'function' ||
    typeof hooks.created !== 'function' ||
    typeof hooks.cleaned !== 'function'
  ) {
    throw new RangeError('containers needs reserve, created and cleaned functions');
  }
  if (!isPositiveInteger(resources.tmpfsBytes)) {
    throw new RangeError('tmpfsBytes must be a positive integer');
  }
}
