import { posix } from 'node:path';
import { ensureDirNoFollow } from '@haive/shared/fs-safe';
import { INSTALL_LABEL } from '@haive/shared/naming';
import {
  assertOwnedSandboxResources,
  type OwnedContainerHooks,
  type OwnedSandboxResources,
} from '../sandbox/owned-resources.js';
import { wrapperWorkerRoot } from '../sandbox/wrapper-paths.js';
import type { RunResources } from './child-protocol.js';
import { allowlistIdentity, canonicalDomains, type EgressProfile } from './egress-profile.js';
import {
  EGRESS_REFUSAL_CODES,
  EgressRefusal,
  toProofDetail,
  type EgressRefusalCode,
} from './egress-refusal.js';
import type { EgressTeardown } from './egress-scope.js';
import type { JudgeGatewayNetwork } from './judge-exec.js';
import { ownedCall, type OwnedCallLimits } from './owned-call.js';
import { ResourceRefusal, type RefusalCode } from './resource-guards.js';
import {
  createOwnedVolume,
  ownershipLabels,
  type DockerPort,
  type ResourceJournal,
} from './resource-owner.js';
import type { ProofRefusalDetail } from './run.js';

/** The sandbox resources of one observation, over an egress scope that was already proven: the two owned volumes and the structure the runtime guard checks. */

export const WRAPPERS_SANDBOX_PATH = '/haive/wrappers';
const RESERVED_LABELS: readonly string[] = [INSTALL_LABEL, 'haive.task.id', 'haive.invocation.id'];

const EGRESS_CODES: ReadonlySet<string> = new Set(EGRESS_REFUSAL_CODES);

/** The proof detail a sandbox resources failure is reported as. */
export function resourcesProofDetail(code: SandboxResourcesCode): ProofRefusalDetail {
  if (EGRESS_CODES.has(code)) return toProofDetail(code as (typeof EGRESS_REFUSAL_CODES)[number]);
  return code === 'network_unowned' ? 'network_not_isolated' : 'network_create_failed';
}

/** What a real ProvenEgressScope offers: the proven network, its proxy variables, and the measured fact. */
export interface ProvenForResources {
  scope: { network: { name: string }; proxyEnv: Record<string, string> };
  proof: { fact: JudgeGatewayNetwork };
}

export type SandboxResourcesCode =
  RefusalCode | EgressRefusalCode | 'resources_deadline' | 'resources_failed';

/** The code is the contract. Never carries a path or a secret. */
export class SandboxResourcesFailure extends Error {
  constructor(
    readonly code: SandboxResourcesCode,
    readonly cleanup: EgressTeardown,
  ) {
    super(code);
    this.name = 'SandboxResourcesFailure';
  }
}

export interface BuiltSandboxResources {
  resources: OwnedSandboxResources;
  /** Removes exactly the volumes this build created. */
  teardown(): Promise<EgressTeardown>;
}

export interface BuildSandboxResourcesInput {
  docker: DockerPort;
  journal: ResourceJournal;
  containers: OwnedContainerHooks;
  proven: ProvenForResources;
  profile: EgressProfile;
  /** The gateway image the proof was measured with: the allowlist hash covers it. */
  gatewayImageId: string;
  image: string;
  /** The private scope directory (0700); the wrappers directory below it is public. */
  scopeDir: string;
  liveInstallId: string;
  caps: OwnedSandboxResources['caps'];
  tmpfsBytes: number;
  signal?: AbortSignal;
  limits?: OwnedCallLimits;
  /** No host path backs the wrappers volume and no repos root is owned: for a run with no repository. */
  bindless?: boolean;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const sameEnv = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean => {
  const keys = Object.keys(a).sort();
  return sameList(keys, Object.keys(b).sort()) && keys.every((k) => a[k] === b[k]);
};

/** The run's network, allowlist (its domains and the proof's allowlist hash) and proxy variables are exactly what the proof measured. */
export function assertResourcesMatchProof(
  resources: OwnedSandboxResources,
  proven: ProvenForResources,
  profile: EgressProfile,
  gatewayImageId: string,
): void {
  const { fact } = proven.proof;
  const network = proven.scope.network.name;
  if (fact.mode !== 'gateway') throw new EgressRefusal('egress_mismatch', 'mode');
  if (fact.internal !== true) throw new EgressRefusal('egress_construction_invalid', 'internal');
  if (fact.network !== network)
    throw new ResourceRefusal('network_unowned', 'the proof names another network');
  const { networks, egress, owned } = resources;
  if (Object.keys(networks).join() !== 'sandbox' || networks.sandbox !== network) {
    throw new ResourceRefusal('network_unowned', 'the sandbox network is not the proven one');
  }
  if (egress === undefined) throw new EgressRefusal('egress_mismatch', 'egress');
  if (egress.network !== network) throw new EgressRefusal('egress_mismatch', 'network');
  if (!sameList(egress.domains, canonicalDomains(profile.domains))) {
    throw new EgressRefusal('egress_mismatch', 'domains');
  }
  if (allowlistIdentity(profile, gatewayImageId).hash !== fact.allowlistHash) {
    throw new EgressRefusal('egress_mismatch', 'allowlistHash');
  }
  if (
    !sameEnv(egress.proxyEnv, proven.scope.proxyEnv) ||
    !sameEnv(egress.proxyEnv, fact.proxyEnv)
  ) {
    throw new EgressRefusal('egress_proxy_env_mismatch', 'proxyEnv');
  }
  if (!sameList(owned.networks, [network])) {
    throw new ResourceRefusal(
      'network_unowned',
      'the owned networks are not exactly the proven one',
    );
  }
  if (Object.keys(resources.labels).some((k) => RESERVED_LABELS.includes(k))) {
    throw new ResourceRefusal('label_conflict', 'a reserved label');
  }
}

const codeOf = (e: unknown): SandboxResourcesCode => {
  if (e instanceof EgressRefusal)
    return e.code === 'egress_deadline' ? 'resources_deadline' : e.code;
  if (e instanceof ResourceRefusal) return e.code;
  return 'resources_failed';
};

export async function buildOwnedSandboxResources(
  input: BuildSandboxResourcesInput,
): Promise<BuiltSandboxResources> {
  const { journal, proven, scopeDir } = input;
  const call = ownedCall({
    docker: input.docker,
    journal,
    signal: input.signal,
    limits: input.limits,
  });
  const { stage } = call;
  try {
    const wrappersDir = posix.join(scopeDir, 'wrappers');
    // Public wrapper scripts the sandbox reads; the scope directory above stays private.
    if (!input.bindless) {
      await stage(() => ensureDirNoFollow(scopeDir, 'wrappers', { mode: 0o755 }), { track: false });
    }
    // A journal write creates no docker object, so a hung one must not hold the teardown (untracked).
    const journalStage = <T>(write: () => Promise<T>) => stage(write, { track: false });
    const wrappers = await stage(() =>
      createOwnedVolume(call.docker, journal, 'wrappers', {
        ...(input.bindless ? {} : { bind: { device: wrappersDir, root: scopeDir } }),
        journalStage,
      }),
    );
    const npmCacheVolume = await stage(() =>
      createOwnedVolume(call.docker, journal, 'npm', { journalStage }),
    );
    const network = proven.scope.network.name;
    const labels = ownershipLabels(journal.identity, 'sandbox');
    delete labels[INSTALL_LABEL];
    const resources: OwnedSandboxResources = {
      installId: journal.identity.installId,
      liveInstallId: input.liveInstallId,
      labels,
      wrappers: { volume: wrappers, workerPath: wrappersDir, sandboxPath: WRAPPERS_SANDBOX_PATH },
      npmCacheVolume,
      networks: { sandbox: network },
      egress: {
        network,
        domains: canonicalDomains(input.profile.domains),
        proxyEnv: { ...proven.scope.proxyEnv },
      },
      caps: input.caps,
      tmpfsBytes: input.tmpfsBytes,
      owned: {
        volumes: [wrappers, npmCacheVolume],
        networks: [network],
        bindRoots: input.bindless ? [wrappersDir] : [wrappersDir, posix.join(scopeDir, 'repos')],
      },
      containers: input.containers,
    };
    assertResourcesMatchProof(resources, proven, input.profile, input.gatewayImageId);
    assertOwnedSandboxResources(resources, {
      image: input.image,
      supervisionInstallId: resources.installId,
      defaultWrapperWorkerRoot: wrapperWorkerRoot(),
    });
    return { resources, teardown: call.freeze() };
  } catch (e) {
    throw new SandboxResourcesFailure(codeOf(e), await call.teardown());
  } finally {
    call.end();
  }
}

/** What crosses to the child: no install ids and no pool, both are rebuilt there. */
export function toRunResources(resources: OwnedSandboxResources): RunResources {
  const { labels, wrappers, npmCacheVolume, networks, caps, tmpfsBytes, owned, egress } = resources;
  return {
    labels: { ...labels },
    wrappers: { ...wrappers },
    npmCacheVolume,
    networks: { ...networks },
    caps: { ...caps },
    tmpfsBytes,
    owned: {
      volumes: [...owned.volumes],
      networks: [...owned.networks],
      bindRoots: [...owned.bindRoots],
    },
    ...(egress
      ? {
          egress: {
            network: egress.network,
            domains: [...egress.domains],
            proxyEnv: { ...egress.proxyEnv },
          },
        }
      : {}),
  };
}
