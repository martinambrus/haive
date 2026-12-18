import { posix } from 'node:path';
import { DEFAULT_INSTALL_ID, INSTALL_LABEL } from '@haive/shared/naming';
import type { OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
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
