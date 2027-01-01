import { ChildExecutionRefusal, childExecutionRefusal } from './child-execution-refusal.js';
import { createHash } from 'node:crypto';
import type { AuthMode, CacheTtl, LivePriceRow } from '@haive/shared';
import type { CliCommandSpec, CliProviderName } from '../cli-adapters/types.js';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { ensureDirNoFollow, lstatNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import { benchmarkModelKey, benchmarkPrice } from './pricing.js';
import { SANDBOX_WORKDIR } from '../sandbox/sandbox-runner.js';
import type { OwnedSandboxResources } from '../sandbox/owned-resources.js';
import {
  CHILD_OUT_DIR,
  CHILD_RUN_KIND,
  CHILD_OUTCOME_FILE,
  CHILD_RAW_FILE,
  encodeRunFrame,
  parseResultFrame,
  type ResultFile,
  type ResultFrame,
  type RunFrame,
} from './child-protocol.js';
import { within, settleWithin } from './bounded-wait.js';
import { cohortSchema } from './cohort.js';
import {
  BROKER_SPECS,
  BrokerRefusal,
  type BrokerCli,
  type CredentialBroker,
  type Lease,
} from './credential-broker.js';
import { routingHashFor } from './credential-registry.js';
import { assertEndpointAllowlisted } from './egress-endpoint.js';
import { dockerProbeRunner, type ProbeRunner } from './egress-probe-runner.js';
import { allowlistIdentity, egressProfile, type EgressProfile } from './egress-profile.js';
import { provenEgressScope, type ProvenEgressLimits } from './egress-prove.js';
import { EgressRefusal } from './egress-refusal.js';
import { bounded, inspectOne, makeInflight, makeStop, type Inflight } from './egress-scope.js';
import type { JudgeGatewayNetwork } from './judge-exec.js';
import { observationIdentity, SCOPES_DIR } from './observation-identity.js';
import {
  assertLimitsPinned,
  limitsIdentity,
  LimitsRefusal,
  type ObservationLimits,
} from './observation-limits.js';
import { parseOutcomeDocument } from './observation-outcome.js';
import {
  hasCliVersionProbe,
  probeCliVersion,
  observedVersionWithProbe,
  type CliVersionProbeEvidence,
} from './cli-version-probe.js';
import {
  buildOwnedSandboxResources,
  resourcesProofDetail,
  SandboxResourcesFailure,
  toRunResources,
} from './observation-resources.js';
import {
  withObservationScope,
  type ObservationScope,
  type ScopeCleanup,
} from './observation-scope.js';
import type {
  ChildStores,
  ObservationStores,
  RetrievalMaterial,
  StartStoresInput,
} from './observation-stores.js';
import type { CandidateTree } from './mutation.js';
import type { ReplayDeps } from './replay.js';
import type { DockerPort, JournalEntry, OwnerIdentity, ResourceJournal } from './resource-owner.js';
import { RETRIEVAL_ALIAS, RETRIEVAL_URL } from './retrieval-config.js';
import { DRY_DELIVERY_TOKEN, withRetrievalDelivery } from './retrieval-delivery.js';
import {
  buildRetrievalScope,
  RetrievalScopeFailure,
  type RetrievalScope,
  type RetrievalScopeInput,
} from './retrieval-scope.js';
import type {
  ObservationEvidence,
  ObservationPort,
  ObservationProof,
  ObservationRequest,
  ProofRefusalDetail,
} from './run.js';
import { RUN_MEMBER } from './run-bundle.js';
import { restoreIntoScope } from './scope-repo.js';
import type { SettledOutcome, SettlementEvidence } from './settlement.js';

/** The deadline of each phase of the port, in ms. VOLATILE tuning, pinned together by one test. */
export const OBSERVATION_PORT_TIMEOUTS = {
  /** The stages before the lease: reserve, restore, prepare, egress proof, resources. */
  proveMs: 300_000,
  /** One read-only broker check in a preflight. */
  checkMs: 10_000,
  /** The broker acquire. */
  leaseMs: 120_000,
  /** The lease finish, and each local release step. */
  releaseMs: 60_000,
  /** The finish seam (answer, apply, verifier). VOLATILE: must stay above `verifyMs`. */
  finishMs: 900_000,
  /** The verification inside finish, bounded through `FinishScope.bounded`. VOLATILE: must stay below `finishMs`. */
  verifyMs: 600_000,
  /** Startup includes a full installation scan before ready (about 160 s measured under load, over 300 s at load
   * average 22 on 16 cores); the run window starts afterwards. VOLATILE tuning. */
  childReadyMs: 600_000,
  /** The isolated child's teardown reserve after its run window. */
  childCleanupMs: 30_000,
} as const;

/** The verifier a unit is graded by, as prepare resolved it; the cohort pins the same image and hash. */
export interface PreparedVerification {
  image: string;
  verifierHash: string;
}

/** What `finish` gets to run a verifier inside the observation's own scope. */
export interface FinishScope {
  docker: DockerPort;
  /** The observation scope's journal: share it with a role-limited cleanup. */
  journal: ResourceJournal;
  scopeDir: string;
  /** Runs `work` for at most `verifyMs`; given up (deadline, throw, run abort) it is told to stop through its signal and stays tracked until it settles. */
  bounded<T>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }>;
}

export interface PreparedContestant {
  /** The frame.spec shape; its env carries no lease value. */
  spec: Record<string, unknown>;
  prompts: { source: Buffer; final: Buffer };
  delivery: Buffer | null;
  effortDecision: NonNullable<SettlementEvidence['effortDecision']> | null;
  provider: {
    name: string | null;
    authMode: AuthMode;
    cacheTtl: CacheTtl;
    modelKey: string | null;
  };
  /** Present exactly when the unit retrieves: what the observation's retrieval store is built from. */
  retrieval?: RetrievalMaterial | null;
  /** The pre-run tree of an isolated-once unit (the model edits the restored repository in place); handed back to `finish`. */
  preRunTree?: CandidateTree | null;
  /** The verifier the unit is graded by; when set, the cohort must pin the same image and hash. */
  verification?: PreparedVerification | null;
}

type FinishedMembers = Partial<
  Pick<
    ObservationEvidence,
    | 'answer'
    | 'parse'
    | 'candidate'
    | 'postApplyHash'
    | 'apply'
    | 'verifier'
    | 'verifierEvidence'
    | 'incomplete'
  >
>;

export interface ObservationPortOptions {
  artifactRoot: string;
  liveInstallId: string;
  transport: string;
  docker: DockerPort;
  broker: Pick<CredentialBroker, 'check' | 'acquire' | 'finish'>;
  gatewayImageId: string;
  sandboxImage: string;
  limits: ObservationLimits;
  callLimits?: ProvenEgressLimits;
  /** A fixed runner (a test); without it `probeImageId` builds the docker runner inside `prove`, on the scope's own journal. */
  probe?: ProbeRunner;
  /** The image the docker probe runner starts its container from: the SANDBOX image (it has bash, getent and timeout). */
  probeImageId?: string;
  loadPack(req: ObservationRequest): Promise<Pack>;
  /** Everything about the contestant that needs no docker and no lease; runs on the restored repository. */
  prepare(
    req: ObservationRequest,
    ctx: { repoPath: string; scopeHome: string },
  ): Promise<PreparedContestant>;
  restoreBase?: ReplayDeps['restoreBase'];
  /** Runs the frame in the isolated child (production) or in process (a test). Never given a lease. */
  runChild?(
    frame: RunFrame,
    ctx: {
      signal: AbortSignal;
      scopeDir: string;
      /** The run window: it starts when the child is ready and excludes startup and cleanup. */
      deadlineMs: number;
      /** The startup budget before the run window. */
      readyMs: number;
      /** The teardown reserve after the run window. */
      cleanupMs: number;
      /** Called once after verified ready, when the run frame is written to the child. */
      onRunFrameSent(): void;
      home: string;
      identity: OwnerIdentity;
      stores?: ChildStores;
    },
  ): Promise<ResultFrame>;
  /** The retrieval container's image (`sha256:<64 hex>`); required when a unit retrieves. */
  retrievalImageId?: string;
  /** Starts the observation's private stores; required when a unit retrieves. */
  startStores?(input: StartStoresInput): Promise<ObservationStores>;
  retrievalLimits?: RetrievalScopeInput['limits'];
  /** The approved price of one (provider, model key); a failure or a hang prices nothing. */
  priceLookup?(providerName: string, modelKey: string): Promise<LivePriceRow | null>;
  /** Builds the answer, candidate, apply and verifier members from the settled outcome. */
  finish?(
    req: ObservationRequest,
    ctx: {
      outcome: SettledOutcome | null;
      repoPath: string;
      preRunTree: CandidateTree | null;
      verification?: PreparedVerification | null;
      scope?: FinishScope;
    },
  ): Promise<FinishedMembers>;
  timeouts?: Partial<Record<keyof typeof OBSERVATION_PORT_TIMEOUTS, number>>;
  readLimits?: { outcomeOverheadBytes?: number };
  /** Milliseconds from a monotonic clock; the model's own duration is read from it. */
  monotonic?: () => number;
}

/** What `execute` reads from a held proof. */
interface ProofState {
  image: string;
  cliVersionProbe: CliVersionProbeEvidence | null;
  scope: ObservationScope;
  names: { cli: string; helpers: string[] };
  repoPath: string;
  prepared: PreparedContestant;
  lease: Lease;
  resources: OwnedSandboxResources;
  fact: JudgeGatewayNetwork;
  identity: OwnerIdentity;
  retrieval: RetrievalScope | undefined;
  stores: ObservationStores | undefined;
  material: RetrievalMaterial | undefined;
  /** Work the scope cleanup waits for. */
  inflight: Inflight;
  executed: boolean;
  /** Set by the first `release()`: the lease is finished and the scope removed, nothing may run on this proof. */
  released: boolean;
  recordCleanup?: (cleanup: ScopeCleanup, snapshot: JournalEntry[]) => void;
}

/** The retrieval token outlives the child's whole span (startup, run, cleanup) by this much (seconds). */
const RETRIEVAL_TOKEN_SLACK_SECONDS = 300;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const DEFAULT_MEMBER_CHECK_MS = 30_000;

/** JSON escaping turns one raw byte into up to six (`\u00XX`). */
export const OUTCOME_EXPANSION = 6;
export const OUTCOME_OVERHEAD_BYTES = 1024 * 1024;
/** The outcome document carries the model's whole raw output, escaped. */
export function outcomeReadCap(
  maxRawBytes: number,
  overheadBytes: number = OUTCOME_OVERHEAD_BYTES,
): number {
  return OUTCOME_EXPANSION * maxRawBytes + overheadBytes;
}
/** Members `finish` would have filled: all are published incomplete when it fails. */
const FINISH_MEMBERS = [
  RUN_MEMBER.answer,
  RUN_MEMBER.parse,
  RUN_MEMBER.apply,
  RUN_MEMBER.verifier,
  RUN_MEMBER.verifierEvidence,
];

/** A wait the port gave up on; the message is the whole code. */
class GaveUp extends Error {}

/** A refusal that is already a proof detail; the code is the whole message. */
class Refused extends Error {
  constructor(readonly detail: ProofRefusalDetail) {
    super(detail);
  }
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function createObservationPort(opts: ObservationPortOptions): ObservationPort {
  if (!opts.probe && opts.probeImageId === undefined) throw new Error('probe_unwired');
  const t = { ...OBSERVATION_PORT_TIMEOUTS, ...opts.timeouts };
  const now = opts.monotonic ?? (() => performance.now());
  const proofs = new WeakMap<ObservationProof, ProofState>();
  /** Work the port gave up on that may still hold a lease: kept referenced until it settles. */
  const late = new Set<Promise<void>>();

  const finishLease = (lease: Lease): Promise<void> =>
    settleWithin(
      Promise.resolve().then(() => opts.broker.finish(lease)),
      t.releaseMs,
    );

  async function preflight(
    req: ObservationRequest,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    let profile;
    try {
      profile = egressProfile(opts.transport);
    } catch {
      return { ok: false, code: 'transport_unknown' };
    }
    const cohort = cohortSchema.safeParse(req.experiment.cohort);
    if (!cohort.success) return { ok: false, code: 'cohort_invalid' };
    try {
      if (
        allowlistIdentity(profile, opts.gatewayImageId).hash !== cohort.data.transport.egressHash
      ) {
        return { ok: false, code: 'egress_pin_mismatch' };
      }
    } catch (e) {
      if (e instanceof EgressRefusal) return { ok: false, code: 'egress_pin_mismatch' };
      throw e;
    }
    try {
      assertLimitsPinned(opts.limits, cohort.data.implementation.limitsHash);
    } catch (e) {
      if (e instanceof LimitsRefusal) return { ok: false, code: 'limits_mismatch' };
      throw e;
    }
    if (cohort.data.images.agent !== opts.sandboxImage)
      return { ok: false, code: 'image_mismatch' };

    const check = Promise.resolve().then(() => opts.broker.check(req.accountRef));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        check,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('check_deadline')), t.checkMs);
        }),
      ]);
      return { ok: true };
    } catch (e) {
      check.catch(() => undefined);
      return {
        ok: false,
        code: e instanceof BrokerRefusal ? e.code : 'credentials_unavailable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function prove(
    req: ObservationRequest,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<{ ok: true; proof: ObservationProof } | { ok: false; code: ProofRefusalDetail }> {
    const run = req.run;
    const image = opts.sandboxImage;
    if (run === null) throw new Error('prove_needs_a_reserved_run');
    const refusal = (code: ProofRefusalDetail) => ({ ok: false, code }) as const;

    let resolved: { profile: EgressProfile; allowedHost: string };
    try {
      const profile = egressProfile(opts.transport);
      const allowedHost = profile.domains.find((d) => !d.startsWith('*'));
      if (allowedHost === undefined) return refusal('egress_mismatch');
      resolved = { profile, allowedHost };
    } catch (e) {
      return refusal(e instanceof EgressRefusal ? e.proof : 'egress_mismatch');
    }
    const { profile, allowedHost } = resolved;

    const parent = `${opts.artifactRoot}/${SCOPES_DIR}`;
    try {
      await ensureDirNoFollow(opts.artifactRoot, SCOPES_DIR, { mode: 0o700 });
      const found = await lstatNoFollow(opts.artifactRoot, SCOPES_DIR, { strict: true });
      if (found?.kind !== 'directory' || (found.stats.mode & 0o077) !== 0) {
        return refusal('store_unreachable');
      }
    } catch {
      return refusal('store_unreachable');
    }

    const identity = observationIdentity(
      { experiment: req.experiment.id, observation: run.id },
      opts.liveInstallId,
    );
    const stop = makeStop();
    const controller = new AbortController();
    const expire = (reason: EgressRefusal): void => {
      stop.abort(reason);
      controller.abort();
    };
    const timer = setTimeout(
      () => expire(new EgressRefusal('egress_deadline', 'prove')),
      t.proveMs,
    );
    const onAbort = () => expire(new EgressRefusal('egress_deadline', 'aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const disarm = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const ready = deferred();
    const hold = deferred();
    let state: ProofState | undefined;
    /** Work the port gave up on: the cleanup waits for it before it lists or removes anything. */
    const inflight = makeInflight();

    /** Races one stage against the stop; any failure of it becomes the stage's own detail. */
    const stage = async <T>(
      code: ProofRefusalDetail,
      fn: () => Promise<T>,
      map?: (e: unknown) => ProofRefusalDetail,
      /** A stage that owns its own deadline and abort and tears itself down is awaited, not raced. */
      own = false,
    ): Promise<T> => {
      try {
        if (stop.reason()) throw new Refused(code);
        if (own) return await fn();
        const work = fn();
        inflight.track(work);
        return await Promise.race([work, stop.promise]);
      } catch (e) {
        if (e instanceof Refused) throw e;
        throw new Refused(
          e instanceof EgressRefusal && e.code === 'egress_deadline' ? code : (map?.(e) ?? code),
        );
      }
    };

    const work = async (
      scope: ObservationScope,
    ): Promise<{ ok: true } | { ok: false; code: ProofRefusalDetail }> => {
      let restore: Awaited<ReturnType<typeof restoreIntoScope>> | undefined;
      let stores: ObservationStores | undefined;
      let retrieval: RetrievalScope | undefined;
      let lease: Lease | undefined;
      let outcome: { ok: true } | { ok: false; code: ProofRefusalDetail } = { ok: true };
      try {
        const names = await stage('reservation_exhausted', async () => {
          const cli = await scope.containers.reserve('cli');
          const helpers: string[] = [];
          for (let i = 0; i < opts.limits.helperCount; i += 1) {
            helpers.push(await scope.containers.reserve('helper'));
          }
          return { cli, helpers };
        });

        const restoring = (async () => {
          const pack = await opts.loadPack(req);
          return restoreIntoScope({
            scopeDir: scope.dir,
            pack,
            unitId: run.snapshot.unitId,
            restoreBase: opts.restoreBase,
          });
        })();
        inflight.track(restoring);
        try {
          restore = await stage('store_unreachable', () => restoring);
        } catch (e) {
          // A restore given up on may still settle with a descriptor: release it when it does.
          inflight.track(restoring.then((r) => r.release()));
          throw e;
        }

        const prepared = await stage('prepare_failed', () =>
          opts.prepare(req, { repoPath: restore!.path, scopeHome: scope.home }),
        );
        // The spec must run on the transport the cohort pinned: an app-server pick prepared as exec is refused here.
        if (
          (opts.transport === 'codex-app-server') !==
          (prepared.spec.outputFormat === 'codex-app-server')
        ) {
          throw new Refused('prepare_failed');
        }
        // Retrieval is on exactly when prepare returned material; the cohort's pins must say the same.
        const material = prepared.retrieval ?? undefined;
        const pins = cohortSchema.safeParse(req.experiment.cohort);
        const pinned = pins.success && pins.data.retrieval.snapshotHash !== null;
        if ((material !== undefined) !== pinned) throw new Refused('prepare_failed');
        // The verifier prepare resolved must be the one the cohort pinned, before any docker object.
        if (prepared.verification) {
          if (!pins.success) throw new Refused('prepare_failed');
          if (pins.data.images.verifier !== prepared.verification.image) {
            throw new Refused('image_mismatch');
          }
          if (pins.data.implementation.verifierHash !== prepared.verification.verifierHash) {
            throw new Refused('prepare_failed');
          }
        }
        if (material) {
          if (
            opts.retrievalImageId === undefined ||
            !IMAGE_ID.test(opts.retrievalImageId) ||
            !opts.startStores
          ) {
            throw new Refused('prepare_failed');
          }
          // A dry run of the delivery the child will get: a CLI that cannot take it is refused before any docker object.
          try {
            withRetrievalDelivery(
              prepared.spec as unknown as CliCommandSpec,
              { url: RETRIEVAL_URL, token: DRY_DELIVERY_TOKEN },
              {
                cli: profile.adapter as CliProviderName,
                ragEnabled: true,
                lspAvailable: material.lspAvailable,
              },
            );
          } catch {
            throw new Refused('prepare_failed');
          }
        }
        await stage('egress_mismatch', async () =>
          assertEndpointAllowlisted(
            (prepared.spec.env ?? {}) as Record<string, string>,
            profile.domains,
          ),
        );

        const proven = await stage(
          'network_create_failed',
          () =>
            provenEgressScope({
              docker: opts.docker,
              journal: scope.journal,
              containers: scope.containers,
              gatewayImageId: opts.gatewayImageId,
              profile,
              plan: { allowedHost },
              probe:
                opts.probe ??
                dockerProbeRunner({
                  docker: opts.docker,
                  journal: scope.journal,
                  containers: scope.containers,
                  imageId: opts.probeImageId!,
                  limits: {
                    ...(opts.callLimits?.commandTimeoutMs === undefined
                      ? {}
                      : { commandTimeoutMs: opts.callLimits.commandTimeoutMs }),
                    ...(opts.callLimits?.cleanup === undefined
                      ? {}
                      : { cleanup: opts.callLimits.cleanup }),
                  },
                }),
              signal: controller.signal,
              limits: opts.callLimits,
              ...(material ? { extraNoProxy: [RETRIEVAL_ALIAS] } : {}),
            }),
          (e) => (e instanceof EgressRefusal ? e.proof : 'network_create_failed'),
          true,
        );
        if (opts.startStores) {
          let starting: Promise<ObservationStores> | undefined;
          try {
            stores = await stage(
              'store_unreachable',
              () =>
                (starting = Promise.resolve().then(() =>
                  opts.startStores!({
                    docker: opts.docker,
                    journal: scope.journal,
                    identity,
                    signal: controller.signal,
                  }),
                )),
            );
          } catch (e) {
            // A start given up on may still settle with stores: close them when it does.
            if (starting) inflight.track(starting.then((s) => s.close()));
            throw e;
          }
        }
        if (material) {
          retrieval = await stage(
            'network_create_failed',
            () =>
              buildRetrievalScope({
                docker: opts.docker,
                journal: scope.journal,
                image: opts.retrievalImageId!,
                network: proven.scope.network,
                proxyEnv: proven.scope.proxyEnv,
                postgres: stores!.postgres,
                provision: () => stores!.provisionRetrieval(material),
                repositoryId: material.repositoryId,
                settings: material.settings,
                taskId: run.id,
                signal: controller.signal,
                limits: opts.retrievalLimits,
              }),
            (e) => (e instanceof RetrievalScopeFailure ? e.proofDetail : 'network_create_failed'),
            true,
          );
          // The retrieval container must be the only thing beside the gateway on the observation network.
          const members = retrieval;
          await stage('member_set_mismatch', async () => {
            const inspect = bounded(
              opts.docker,
              opts.callLimits?.commandTimeoutMs ?? DEFAULT_MEMBER_CHECK_MS,
              stop,
            );
            const net = await inspectOne(inspect, ['network', 'inspect', proven.scope.network.id]);
            const listed = net.Containers;
            const ids =
              typeof listed === 'object' && listed !== null && !Array.isArray(listed)
                ? Object.keys(listed).sort()
                : [];
            const want = [proven.scope.gateway.id, members.container.id].sort();
            if (ids.length !== want.length || ids.some((id, i) => id !== want[i])) {
              throw new Refused('member_set_mismatch');
            }
          });
        }
        const built = await stage(
          'network_create_failed',
          () =>
            buildOwnedSandboxResources({
              docker: opts.docker,
              journal: scope.journal,
              containers: scope.containers,
              proven,
              profile,
              image,
              scopeDir: scope.dir,
              liveInstallId: opts.liveInstallId,
              caps: opts.limits.caps,
              tmpfsBytes: opts.limits.tmpfsBytes,
              gatewayImageId: opts.gatewayImageId,
              signal: controller.signal,
              limits: opts.callLimits,
            }),
          (e) =>
            e instanceof SandboxResourcesFailure
              ? resourcesProofDetail(e.code)
              : 'network_create_failed',
          true,
        );

        // The measured scope against the plan.
        const cohort = cohortSchema.safeParse(req.experiment.cohort);
        if (!cohort.success) throw new Refused('egress_mismatch');
        if (proven.proof.fact.allowlistHash !== cohort.data.transport.egressHash) {
          throw new Refused('egress_mismatch');
        }
        try {
          assertLimitsPinned(opts.limits, cohort.data.implementation.limitsHash);
        } catch {
          throw new Refused('limits_mismatch');
        }
        if (cohort.data.images.agent !== image) throw new Refused('image_mismatch');
        const cliVersionProbe = hasCliVersionProbe(profile.adapter)
          ? await stage(
              'prepare_failed',
              () =>
                probeCliVersion({
                  cli: profile.adapter,
                  executable: prepared.spec.command,
                  image,
                  docker: opts.docker,
                  journal: scope.journal,
                  containers: scope.containers,
                  signal: controller.signal,
                  cleanup: opts.callLimits?.cleanup,
                  inflight,
                }),
              undefined,
              true,
            )
          : null;
        if (cliVersionProbe !== null && stop.reason()) throw new Refused('prepare_failed');
        if (
          req.snapshot.cliVersion != null &&
          cliVersionProbe !== null &&
          cliVersionProbe.version === null
        ) {
          throw new Refused('prepare_failed');
        }
        clearTimeout(timer);

        // The lease is the last thing taken: nothing above can fail after it.
        if (stop.reason()) throw new Refused('lease_unavailable');
        const cli = profile.adapter as BrokerCli;
        const acquiring = Promise.resolve().then(() =>
          opts.broker.acquire({
            credentialRef: req.accountRef,
            observationId: run.id,
            cli,
            authMode: BROKER_SPECS[cli].mode,
            routingHash: routingHashFor(opts.transport),
          }),
        );
        let leaseTimer: NodeJS.Timeout | undefined;
        try {
          lease = await Promise.race([
            acquiring,
            new Promise<never>((_, reject) => {
              leaseTimer = setTimeout(() => reject(new Refused('lease_unavailable')), t.leaseMs);
            }),
            stop.promise,
          ]);
        } catch {
          // An acquire given up on may still settle with a lease: finish it when it does.
          const tracked: Promise<void> = acquiring
            .then(
              (l) => finishLease(l),
              () => undefined,
            )
            .finally(() => late.delete(tracked));
          late.add(tracked);
          throw new Refused('lease_unavailable');
        } finally {
          clearTimeout(leaseTimer);
        }

        state = {
          image,
          cliVersionProbe,
          scope,
          names,
          repoPath: restore.path,
          prepared,
          lease,
          resources: built.resources,
          fact: proven.proof.fact,
          identity,
          retrieval,
          stores,
          material,
          inflight,
          executed: false,
          released: false,
        };
        disarm();
        ready.resolve();
        await hold.promise;
      } catch (e) {
        outcome = { ok: false, code: e instanceof Refused ? e.detail : 'store_unreachable' };
      }
      // Work given up on first (a child may still hold the lease's volumes: finishing the lease under it
      // would block the credential), then the lease, then the restored repository, then the scope's cleanup.
      await settleWithin(inflight.idle(), t.releaseMs);
      if (lease) await finishLease(lease);
      if (retrieval)
        await settleWithin(
          Promise.resolve().then(() => retrieval!.teardown()),
          t.releaseMs,
        );
      if (stores)
        await settleWithin(
          Promise.resolve().then(() => stores!.close()),
          t.releaseMs,
        );
      if (restore) await settleWithin(restore.release(), t.releaseMs);
      return outcome;
    };

    let snapshot: JournalEntry[] = [];
    const scopeDone = withObservationScope(
      { parent, identity, docker: opts.docker, cleanup: opts.callLimits?.cleanup },
      async (scope) => {
        const result = await work(scope);
        snapshot = scope.journal.entries();
        return result;
      },
    ).then(
      (r) => {
        state?.recordCleanup?.(r.cleanup, snapshot);
        return r.ok ? r.value : refusal('store_unreachable');
      },
      () => refusal('store_unreachable'),
    );

    const first = await Promise.race([ready.promise.then(() => 'ready' as const), scopeDone]);
    if (first !== 'ready') {
      disarm();
      return first.ok ? refusal('store_unreachable') : first;
    }
    let released: Promise<void> | undefined;
    const proof: ObservationProof = {
      release: () =>
        (released ??= (async () => {
          state!.released = true;
          hold.resolve();
          await scopeDone;
        })()),
    };
    proofs.set(proof, state!);
    return { ok: true, proof };
  }

  async function execute(
    req: ObservationRequest,
    { signal, proof }: { signal?: AbortSignal; proof?: ObservationProof } = {},
  ): Promise<ObservationEvidence> {
    if (!opts.runChild) throw new Error('execute_unwired');
    const state = proof ? proofs.get(proof) : undefined;
    if (!state) throw new Error('proof_unknown');
    if (state.released) throw new Error('proof_released');
    if (state.executed) throw new Error('execute_twice');
    state.executed = true;
    let startedAt: number | undefined;
    const { scope, lease, prepared, inflight } = state;
    if (signal?.aborted) throw new GaveUp('child_aborted');

    const resources = toRunResources(state.resources);
    resources.owned.volumes.push(...lease.ownedVolumes);
    const deadlineMs = opts.limits.timeoutMs + t.releaseMs;
    // The outer bound covers startup, the run window and cleanup of the child.
    const spanMs = t.childReadyMs + deadlineMs + t.childCleanupMs;
    // The url and token go into a copy for the frame only: the frozen spec, and the delivery it hashes to, stay as prepared.
    let spec = prepared.spec;
    if (state.retrieval && state.material) {
      try {
        spec = withRetrievalDelivery(
          prepared.spec as unknown as CliCommandSpec,
          state.retrieval.delivery(Math.ceil(spanMs / 1000) + RETRIEVAL_TOKEN_SLACK_SECONDS),
          {
            cli: egressProfile(opts.transport).adapter as CliProviderName,
            ragEnabled: true,
            lspAvailable: state.material.lspAvailable,
          },
        ) as unknown as Record<string, unknown>;
      } catch {
        throw new Error('retrieval_delivery_failed');
      }
    }
    const leaseSealRead = lease.sealFile
      ? { file: lease.sealFile, name: await state.scope.containers.reserve('helper') }
      : null;
    const frame: RunFrame = {
      kind: CHILD_RUN_KIND,
      projectSettingsPolicy: 'benchmark-managed',
      spec,
      image: state.image,
      names: { cli: state.names.cli, helpers: [...state.names.helpers] },
      leaseEnv: { ...lease.delivery().env },
      leaseSeal: lease.sealValues(),
      leaseSealRead,
      limits: { timeoutMs: opts.limits.timeoutMs, maxRawBytes: opts.limits.maxRawBytes },
      resources,
      repo: { source: state.repoPath, target: SANDBOX_WORKDIR },
      authMounts: lease.mounts.map((m) => ({ source: m.source, target: m.target })),
    };
    try {
      encodeRunFrame(frame);
    } catch {
      throw new Error('frame_invalid');
    }

    const stop = new AbortController();
    const fed = Promise.resolve()
      .then(() =>
        opts.runChild!(frame, {
          signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
          scopeDir: scope.dir,
          deadlineMs,
          readyMs: t.childReadyMs,
          cleanupMs: t.childCleanupMs,
          onRunFrameSent: () => {
            startedAt ??= now();
          },
          home: scope.home,
          identity: state.identity,
          stores: state.stores?.child,
        }),
      )
      .then((raw) => {
        const parsed = parseResultFrame(raw);
        if (!parsed.ok) return null;
        // Even a refused or failed run: the scope cleanup must know what the child created.
        for (const c of parsed.frame.created) scope.containers.created(c.name, c.id);
        for (const c of parsed.frame.cleaned) scope.containers.cleaned(c);
        return parsed.frame;
      });
    // A call the race gives up on stays tracked: its late result is fed before the cleanup lists.
    inflight.track(fed);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let result: ResultFrame | null;
    try {
      result = await Promise.race([
        fed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new GaveUp('child_deadline')), spanMs);
          onAbort = () => reject(new GaveUp('child_aborted'));
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (e) {
      stop.abort();
      throw childExecutionRefusal(e) ?? (e instanceof GaveUp ? e : new Error('child_error'));
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    if (result === null) throw new Error('child_result_invalid');
    if (result.status === 'refused') throw new ChildExecutionRefusal('child_refused');
    if (result.status !== 'executed') throw new Error(`child_${result.status}:${result.code}`);
    if (startedAt === undefined) throw new Error('child_run_timing_missing');
    const executed = result.outcome!;

    const readOut = async (name: string, cap: number, want: ResultFile): Promise<Buffer> => {
      if (want.bytes > cap) throw new Error('out_too_large');
      const read = await within(
        () =>
          readFileNoFollow(scope.dir, `${CHILD_OUT_DIR}/${name}`, { strict: true, maxBytes: cap }),
        t.releaseMs,
        signal,
        inflight,
      );
      if (!read.ok || read.value === null) throw new Error('out_unreadable');
      const { data, truncated } = read.value;
      if (truncated) throw new Error('out_too_large');
      const sha256 = createHash('sha256').update(data).digest('hex');
      if (data.length !== want.bytes || sha256 !== want.sha256) {
        throw new Error('out_digest_mismatch');
      }
      return data;
    };
    const raw = await readOut(CHILD_RAW_FILE, opts.limits.maxRawBytes, executed.files.raw);
    const doc = await readOut(
      CHILD_OUTCOME_FILE,
      outcomeReadCap(opts.limits.maxRawBytes, opts.readLimits?.outcomeOverheadBytes),
      executed.files.outcome,
    );
    const outcome = parseOutcomeDocument(doc.toString('utf8'), raw);
    // These frames are re-sliced from the digest-checked raw file; stderr is not CLI init data.
    const stdout = Buffer.concat(
      outcome.evidence!.raw.frames.filter((f) => f.stream === 'stdout').map((f) => f.bytes),
    );

    const { provider } = prepared;
    const modelKey = benchmarkModelKey(
      outcome.modelIdentity?.served,
      req.snapshot.requestedModel,
      provider.modelKey,
      provider.name,
    );
    let chosen: LivePriceRow | null = null;
    if (opts.priceLookup && provider.name !== null && modelKey !== null) {
      const price = await within(
        () => opts.priceLookup!(provider.name!, modelKey),
        t.checkMs,
        signal,
      );
      if (price.ok) chosen = benchmarkPrice(price.value);
    }
    // The model's span ends here: finish (the verifier) is not model time.
    const durationMs = Math.max(0, now() - startedAt);
    const finishScope: FinishScope = {
      docker: opts.docker,
      journal: scope.journal,
      scopeDir: scope.dir,
      bounded: async (work) => {
        const controller = new AbortController();
        const r = await within(
          () => work(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal),
          t.verifyMs,
          signal,
          inflight,
        );
        if (!r.ok) controller.abort();
        return r;
      },
    };
    const finished = opts.finish
      ? await within(
          () =>
            opts.finish!(req, {
              outcome,
              repoPath: state.repoPath,
              preRunTree: prepared.preRunTree ?? null,
              verification: prepared.verification ?? null,
              scope: finishScope,
            }),
          t.finishMs,
          // Not the run's signal: the model work is paid for. An abort stops the verification
          // through `bounded`, and finish still returns the answer and the candidate.
          undefined,
          inflight,
        )
      : null;

    const limitsHash = limitsIdentity(opts.limits).hash;
    const { fact } = state;
    const isolation = canonicalJson({
      schema: 1,
      network: {
        mode: fact.mode,
        internal: fact.internal,
        hostAddress: fact.hostAddress,
        allowlistHash: fact.allowlistHash,
      },
      image: state.image,
      ...(state.retrieval ? { retrieval: { image: opts.retrievalImageId } } : {}),
      limitsHash,
      helperCount: state.names.helpers.length,
      // Kinds and targets only: no host path and no volume name is published.
      mounts: [
        { kind: 'bind', target: SANDBOX_WORKDIR },
        ...lease.mounts.map((m) => ({ kind: 'volume', target: m.target })),
      ],
      containers: {
        created: result.created.map((c) => c.id),
        removed: result.cleaned
          .filter((c) => c.status === 'verified-absent' && c.id)
          .map((c) => c.id),
      },
    });
    const evidence: ObservationEvidence = {
      durationMs,
      outcome,
      observedCliVersion: observedVersionWithProbe(stdout, state.cliVersionProbe, frame.image),
      effortDecision: prepared.effortDecision,
      prompts: prepared.prompts,
      delivery: prepared.delivery,
      answer: null,
      parse: null,
      candidate: null,
      evidenceJson: {
        schema: 1,
        status: result.status,
        exitCode: executed.exitCode,
        termination: executed.termination,
        rawComplete: executed.rawComplete,
        ...(state.cliVersionProbe ? { cliVersionProbe: state.cliVersionProbe } : {}),
        files: {
          rawSha256: executed.files.raw.sha256,
          outcomeSha256: executed.files.outcome.sha256,
        },
        limitsHash,
        ...(state.retrieval ? { retrievalImage: opts.retrievalImageId } : {}),
      },
      provider: {
        name: provider.name,
        authMode: provider.authMode,
        cacheTtl: provider.cacheTtl,
        chosen,
      },
      postApplyHash: null,
      apply: null,
      isolation: Buffer.from(isolation),
      ...(finished?.ok ? finished.value : {}),
      ...(finished && !finished.ok ? { incomplete: FINISH_MEMBERS } : {}),
    };
    state.recordCleanup = (cleanup, snapshot) => {
      const containers = snapshot.filter((e) => e.kind === 'container' && e.id !== undefined);
      const removed = new Set(cleanup.report.removed.map((e) => e.name));
      evidence.isolation = Buffer.from(
        canonicalJson({
          ...JSON.parse(isolation),
          containers: {
            created: containers.map((e) => e.id),
            removed: containers
              .filter((e) => e.status === 'removed' || removed.has(e.name))
              .map((e) => e.id),
          },
        }),
      );
    };
    return evidence;
  }

  return {
    preflight,
    prove,
    execute,
  };
}
