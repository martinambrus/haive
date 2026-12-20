import path from 'node:path';
import { installId } from '@haive/shared/naming';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, readPackDirectory } from '@haive/module-benchmarks/pack-codec';
import type { CliProviderName } from '../cli-adapters/types.js';
import { loadFeedGate, loadLivePrices } from '../queues/cli-exec/invocation-cost.js';
import type { spawnAndCollect } from '../sandbox/docker-runner.js';
import type { ArtifactStore } from './artifacts.js';
import { createContestant, type ContestantProfile } from './contestant-composition.js';
import { CredentialBroker } from './credential-broker.js';
import { productionDockerPort } from './docker-context.js';
import { egressProfile } from './egress-profile.js';
import { limitsIdentity, type ObservationLimits } from './observation-limits.js';
import { createChildRunner } from './observation-child-runner.js';
import { createObservationPort, type ObservationPortOptions } from './observation-port.js';
import { startObservationStores } from './observation-stores-production.js';
import { ResourceRefusal } from './resource-guards.js';
import type { ObservationPort, ObservationRequest, RunStore } from './run.js';
import type { DockerPort } from './resource-owner.js';
import type { RunPricing } from './run-pricing.js';

export const PRODUCTION_PORT_REFUSAL_CODES = [
  'artifact_root_invalid',
  'registry_dir_invalid',
  'verification_dir_invalid',
  'image_id_invalid',
  'image_missing',
  'transport_unknown',
  'limits_invalid',
  'install_id_invalid',
  'docker_unavailable',
  'prices_unavailable',
] as const;
export type ProductionPortRefusalCode = (typeof PRODUCTION_PORT_REFUSAL_CODES)[number];

/** The code is the message; `detail` is only a fixed key name or a resource refusal code, never a value. */
export class ProductionPortRefusal extends Error {
  constructor(
    readonly code: ProductionPortRefusalCode,
    readonly detail?: string,
  ) {
    super(code);
    this.name = 'ProductionPortRefusal';
  }
}

export const PACK_LOAD_CODES = ['pack_unavailable', 'pack_mismatch'] as const;
export type PackLoadCode = (typeof PACK_LOAD_CODES)[number];

/** The code is the message; never a path or a cause's text. */
export class PackLoadError extends Error {
  constructor(readonly code: PackLoadCode) {
    super(code);
    this.name = 'PackLoadError';
  }
}

export interface ProductionPortImages {
  gateway: string;
  sandbox: string;
  retrieval: string;
  helper: string;
  postgres: string;
  redis: string;
}

export interface ProductionPortInput {
  /** The caller's already-open artifact store; its root is the port's artifact root and a Docker-visible bind source. */
  artifacts: Pick<ArtifactStore, 'root' | 'packLocation'>;
  store: Pick<RunStore, 'getPack'>;
  registryDir: string;
  transport: string;
  images: ProductionPortImages;
  limits: ObservationLimits;
  /** The pinned vendor tree an isolated-once unit is verified against; absent, no unit is verified. */
  verification?: { vendorDir: string };
  contestant(req: ObservationRequest): Promise<ContestantProfile>;
  priceDb: Parameters<typeof loadLivePrices>[0];
  pricing?: Pick<RunPricing, 'chosen'>;
  env?: NodeJS.ProcessEnv;
}

/** Test seams only; each defaults to its production implementation. */
export interface ProductionPortDeps {
  docker?: DockerPort;
  broker?: ObservationPortOptions['broker'];
  collect?: typeof spawnAndCollect;
  createContestant?: typeof createContestant;
  startObservationStores?: typeof startObservationStores;
  createChildRunner?: typeof createChildRunner;
  loadFeedGate?: typeof loadFeedGate;
  loadLivePrices?: typeof loadLivePrices;
  /**
   * Overrides for the port's own tuning. `restoreBase` is never set by the factory (the port defaults
   * to `restoreBaseFromPack`); it is here only for the later docker row.
   */
  options?: Partial<
    Pick<
      ObservationPortOptions,
      'timeouts' | 'callLimits' | 'retrievalLimits' | 'readLimits' | 'restoreBase'
    >
  >;
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_KEYS = ['gateway', 'sandbox', 'retrieval', 'helper', 'postgres', 'redis'] as const;

const absolute = (p: unknown): boolean =>
  typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) !== path.parse(p).root;

/** Reads the pack the experiment pins; any failure is `pack_unavailable`, a changed manifest is `pack_mismatch`. */
export function createPackLoader(input: {
  store: Pick<RunStore, 'getPack'>;
  artifacts: Pick<ArtifactStore, 'packLocation'>;
}): (req: ObservationRequest) => Promise<Pack> {
  return async (req) => {
    const exp = req.experiment;
    let pack: Pack;
    let stored: unknown;
    try {
      const row = await input.store.getPack(exp.packId, exp.inputHash, exp.keyHash);
      if (!row) throw new PackLoadError('pack_unavailable');
      stored = row.manifest;
      const loc = input.artifacts.packLocation(row.artifactRef);
      pack = await readPackDirectory(loc.anchor, loc.rel);
    } catch {
      throw new PackLoadError('pack_unavailable');
    }
    if (canonicalJson(pack.manifest) !== canonicalJson(stored))
      throw new PackLoadError('pack_mismatch');
    return pack;
  };
}

export async function buildProductionOptions(
  input: ProductionPortInput,
  deps: ProductionPortDeps = {},
): Promise<ObservationPortOptions> {
  const env = input.env ?? process.env;
  const { images, artifacts } = input;

  if (!absolute(artifacts.root)) throw new ProductionPortRefusal('artifact_root_invalid');
  if (!absolute(input.registryDir)) throw new ProductionPortRefusal('registry_dir_invalid');
  if (input.verification && !absolute(input.verification.vendorDir))
    throw new ProductionPortRefusal('verification_dir_invalid');
  for (const key of IMAGE_KEYS) {
    if (typeof images[key] !== 'string' || !IMAGE_ID.test(images[key]))
      throw new ProductionPortRefusal('image_id_invalid', key);
  }
  let adapter: string;
  try {
    adapter = egressProfile(input.transport).adapter;
  } catch {
    throw new ProductionPortRefusal('transport_unknown');
  }
  try {
    limitsIdentity(input.limits);
  } catch {
    throw new ProductionPortRefusal('limits_invalid');
  }
  let liveInstallId: string;
  try {
    liveInstallId = installId(env);
  } catch {
    throw new ProductionPortRefusal('install_id_invalid');
  }

  let docker;
  try {
    docker =
      deps.docker ??
      (await productionDockerPort({
        env,
        ...(deps.collect ? { collect: deps.collect } : {}),
      }));
  } catch (e) {
    throw new ProductionPortRefusal(
      'docker_unavailable',
      e instanceof ResourceRefusal ? e.code : undefined,
    );
  }

  for (const key of IMAGE_KEYS) {
    let seen: Awaited<ReturnType<typeof docker>> | undefined;
    try {
      seen = await docker(['image', 'inspect', '--format', '{{.Id}}', images[key]]);
    } catch {
      seen = undefined;
    }
    if (!seen || seen.exitCode !== 0 || seen.timedOut || seen.stdout.trim() !== images[key])
      throw new ProductionPortRefusal('image_missing', key);
  }

  let priceGate: NonNullable<ObservationPortOptions['priceGate']>;
  try {
    priceGate = input.pricing
      ? { autoUpdateEnabled: false, preferredFeed: null }
      : await (deps.loadFeedGate ?? loadFeedGate)(input.priceDb, adapter as CliProviderName);
  } catch {
    throw new ProductionPortRefusal('prices_unavailable');
  }

  const broker =
    deps.broker ??
    new CredentialBroker({
      registryDir: input.registryDir,
      docker,
      liveInstallId,
      helperImageId: images.helper,
    });
  const loadPack = createPackLoader({ store: input.store, artifacts });
  const { prepare, finish } = (deps.createContestant ?? createContestant)({
    loadPack,
    contestant: input.contestant,
    ...(input.verification
      ? { verification: { vendorDir: input.verification.vendorDir, docker } }
      : {}),
  });
  const livePrices = deps.loadLivePrices ?? loadLivePrices;

  return {
    docker,
    broker,
    gatewayImageId: images.gateway,
    sandboxImage: images.sandbox,
    probeImageId: images.sandbox,
    retrievalImageId: images.retrieval,
    limits: input.limits,
    transport: input.transport,
    artifactRoot: artifacts.root,
    liveInstallId,
    loadPack,
    prepare,
    finish,
    startStores: (start) =>
      (deps.startObservationStores ?? startObservationStores)({
        ...start,
        images: { postgres: images.postgres, redis: images.redis },
      }),
    runChild: (deps.createChildRunner ?? createChildRunner)({ liveInstallId }),
    priceRows: (providerName, modelKey) =>
      livePrices(input.priceDb, providerName as CliProviderName, modelKey),
    priceGate,
    ...(input.pricing ? { priceLookup: input.pricing.chosen } : {}),
    ...deps.options,
  };
}

/**
 * No production caller yet: the G3 command of a later PR builds the port here; `productionBenchDeps` stays port-less.
 * The price gate is read once when the options are built, so a port that outlives a change of the admin's feed switch must be rebuilt to see it.
 */
export async function createProductionObservationPort(
  input: ProductionPortInput,
  deps: ProductionPortDeps = {},
): Promise<ObservationPort> {
  return createObservationPort(await buildProductionOptions(input, deps));
}
