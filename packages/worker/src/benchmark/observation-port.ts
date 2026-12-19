import type { AuthMode, CacheTtl } from '@haive/shared';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { ensureDirNoFollow, lstatNoFollow } from '@haive/shared/fs-safe';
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
import type { ProbeRunner } from './egress-probe-runner.js';
import { allowlistIdentity, egressProfile, type EgressProfile } from './egress-profile.js';
import { provenEgressScope, type ProvenEgressLimits } from './egress-prove.js';
import { EgressRefusal, EGRESS_REFUSAL_CODES, toProofDetail } from './egress-refusal.js';
import { makeInflight, makeStop } from './egress-scope.js';
import { observationIdentity, SCOPES_DIR } from './observation-identity.js';
import { assertLimitsPinned, LimitsRefusal, type ObservationLimits } from './observation-limits.js';
import {
  buildOwnedSandboxResources,
  SandboxResourcesFailure,
  type SandboxResourcesCode,
} from './observation-resources.js';
import { withObservationScope, type ObservationScope } from './observation-scope.js';
import type { ReplayDeps } from './replay.js';
import type { DockerPort } from './resource-owner.js';
import type {
  ObservationEvidence,
  ObservationPort,
  ObservationProof,
  ObservationRequest,
  ProofRefusalDetail,
} from './run.js';
import { restoreIntoScope } from './scope-repo.js';
import type { SettlementEvidence } from './settlement.js';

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
} as const;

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
}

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
  probe: ProbeRunner;
  loadPack(req: ObservationRequest): Promise<Pack>;
  /** Everything about the contestant that needs no docker and no lease; runs on the restored repository. */
  prepare(
    req: ObservationRequest,
    ctx: { repoPath: string; scopeHome: string },
  ): Promise<PreparedContestant>;
  restoreBase?: ReplayDeps['restoreBase'];
  timeouts?: Partial<Record<keyof typeof OBSERVATION_PORT_TIMEOUTS, number>>;
}

/** What `execute` (a later task) reads from a held proof. */
interface ProofState {
  scope: ObservationScope;
  names: { cli: string; helpers: string[] };
  repoPath: string;
  prepared: PreparedContestant;
  lease: Lease;
}

/** A refusal that is already a proof detail; the code is the whole message. */
class Refused extends Error {
  constructor(readonly detail: ProofRefusalDetail) {
    super(detail);
  }
}

const EGRESS_CODES: ReadonlySet<string> = new Set(EGRESS_REFUSAL_CODES);

function resourcesDetail(code: SandboxResourcesCode): ProofRefusalDetail {
  if (EGRESS_CODES.has(code)) return toProofDetail(code as (typeof EGRESS_REFUSAL_CODES)[number]);
  return code === 'network_unowned' ? 'network_not_isolated' : 'network_create_failed';
}

/** Resolves when `p` settles or after `ms`; never rejects. */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      p.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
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
  const t = { ...OBSERVATION_PORT_TIMEOUTS, ...opts.timeouts };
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
        return own ? await fn() : await Promise.race([fn(), stop.promise]);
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
      const inflight = makeInflight();
      let restore: Awaited<ReturnType<typeof restoreIntoScope>> | undefined;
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
              probe: opts.probe,
              signal: controller.signal,
              limits: opts.callLimits,
            }),
          (e) => (e instanceof EgressRefusal ? e.proof : 'network_create_failed'),
          true,
        );
        await stage(
          'network_create_failed',
          () =>
            buildOwnedSandboxResources({
              docker: opts.docker,
              journal: scope.journal,
              containers: scope.containers,
              proven,
              profile,
              image: opts.sandboxImage,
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
              ? resourcesDetail(e.code)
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
        if (cohort.data.images.agent !== opts.sandboxImage) throw new Refused('image_mismatch');
        clearTimeout(timer);

        // The lease is the last thing taken: nothing above can fail after it.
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
          scope,
          names,
          repoPath: restore.path,
          prepared,
          lease,
        };
        disarm();
        ready.resolve();
        await hold.promise;
      } catch (e) {
        outcome = { ok: false, code: e instanceof Refused ? e.detail : 'store_unreachable' };
      }
      // The lease first, then the restored repository, then the scope's own cleanup.
      if (lease) await finishLease(lease);
      if (restore) await settleWithin(restore.release(), t.releaseMs);
      await settleWithin(inflight.idle(), t.releaseMs);
      return outcome;
    };

    const scopeDone = withObservationScope(
      { parent, identity, docker: opts.docker, cleanup: opts.callLimits?.cleanup },
      work,
    ).then(
      (r) => (r.ok ? r.value : refusal('store_unreachable')),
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
          hold.resolve();
          await scopeDone;
        })()),
    };
    proofs.set(proof, state!);
    return { ok: true, proof };
  }

  return {
    preflight,
    prove,
    async execute(): Promise<ObservationEvidence> {
      throw new Error('execute_unwired');
    },
  };
}
