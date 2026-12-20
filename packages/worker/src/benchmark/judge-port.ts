import { ChildExecutionRefusal, childExecutionRefusal } from './child-execution-refusal.js';
import { createHash } from 'node:crypto';
import type { LivePriceRow } from '@haive/shared';
import { benchmarkModelKey, benchmarkPrice } from './pricing.js';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { ensureDirNoFollow, lstatNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import type { CliCommandSpec } from '../cli-adapters/types.js';
import { OWNED_CLEANUP_TIMEOUT_MS } from '../sandbox/owned-container.js';
import { NPM_CACHE_BASE_DIR, npmCacheMount } from '../sandbox/npm-cache.js';
import type { OwnedSandboxResources } from '../sandbox/owned-resources.js';
import { settleWithin, within } from './bounded-wait.js';
import {
  CHILD_OUT_DIR,
  CHILD_OUTCOME_FILE,
  CHILD_RAW_FILE,
  CHILD_RUN_KIND,
  encodeRunFrame,
  parseResultFrame,
  type ResultFile,
  type ResultFrame,
  type RunFrame,
} from './child-protocol.js';
import {
  BROKER_SPECS,
  BrokerRefusal,
  type BrokerCli,
  type BrokerOutcome,
  type CredentialBroker,
  type Lease,
} from './credential-broker.js';
import { routingHashFor } from './credential-registry.js';
import { dockerProbeRunner, type ProbeRunner } from './egress-probe-runner.js';
import { allowlistIdentity, egressProfile, type EgressProfile } from './egress-profile.js';
import { provenEgressScope, type ProvenEgressLimits } from './egress-prove.js';
import { EgressRefusal } from './egress-refusal.js';
import { bounded, makeInflight, makeStop } from './egress-scope.js';
import {
  assertJudgeSpec,
  JUDGE_TRANSPORTS,
  JUDGE_PROOF_RELEASE_MS,
  JudgeSpecRefusal,
  type JudgeExecEvidence,
  type JudgeCleanupCode,
  type JudgeExecRequest,
  type JudgeGatewayNetwork,
  type JudgeIsolationFacts,
  type JudgePort,
  type JudgePreflightRequest,
  type JudgeProfile,
  type JudgeProof,
  type JudgeTransport,
} from './judge-exec.js';
import { observationIdentity, SCOPES_DIR } from './observation-identity.js';
import { parseOutcomeDocument } from './observation-outcome.js';
import { OBSERVATION_PORT_TIMEOUTS, type ObservationPortOptions } from './observation-port.js';
import type { ObservationStores, StartStoresInput } from './observation-stores.js';
import {
  buildOwnedSandboxResources,
  resourcesProofDetail,
  SandboxResourcesFailure,
  toRunResources,
} from './observation-resources.js';
import { withObservationScope, type ObservationScope } from './observation-scope.js';
import type { DockerPort, JournalEntry } from './resource-owner.js';
import type { SettledOutcome } from './settlement.js';
import { PROOF_REFUSAL_DETAILS, type ProofRefusalDetail } from './run.js';

/** The deadline of each phase of the port, in ms. VOLATILE tuning, pinned together by one test. */
export const JUDGE_PORT_TIMEOUTS = {
  /** One read-only broker check or image inspect in a preflight. */
  checkMs: 10_000,
  /** The stages before the lease: reserve, egress proof, resources, image inspect, store start. */
  proveMs: 300_000,
  /** The broker acquire. */
  leaseMs: 120_000,
  /** The dispatch stamp may be slow; an unused proof still expires after five minutes. */
  holdMs: 300_000,
  /** The lease finish, and each local release step. */
  releaseMs: JUDGE_PROOF_RELEASE_MS,
  /** The isolated child must be ready within this startup budget. */
  childReadyMs: OBSERVATION_PORT_TIMEOUTS.childReadyMs,
  /** The isolated child's teardown reserve after its run window. */
  childCleanupMs: OBSERVATION_PORT_TIMEOUTS.childCleanupMs,
} as const;

export const JUDGE_OUTCOME_MAX_BYTES = 1024 * 1024;

export interface JudgePortOptions {
  artifactRoot: string;
  liveInstallId: string;
  /** A uuid; this port instance serves one experiment (identity labels). */
  experimentId: string;
  docker: DockerPort;
  broker: Pick<CredentialBroker, 'check' | 'acquire' | 'finish'>;
  gatewayImageId: string;
  probe?: ProbeRunner;
  priceLookup?(
    providerName: string,
    modelKey: string,
    req: JudgeExecRequest,
  ): Promise<LivePriceRow | null>;
  sandbox: { caps: OwnedSandboxResources['caps']; tmpfsBytes: number };
  callLimits?: ProvenEgressLimits;
  outcomeMaxBytes?: number;
  /** Runs the frame in the isolated child (production) or in process (a test). Never retried. */
  runChild?: ObservationPortOptions['runChild'];
  /** Starts private stores before the lease; their handle closes after the child stops. */
  startStores?(input: StartStoresInput): Promise<ObservationStores>;
  timeouts?: Partial<Record<keyof typeof JUDGE_PORT_TIMEOUTS, number>>;
  /** Milliseconds from a monotonic clock, used for the model span. */
  monotonic?: () => number;
}

/** The code is the whole message: no secret and no child or docker text reaches it. */
export class JudgePortRefusal extends Error {
  constructor(
    readonly code: string,
    readonly cleanupCode?: JudgeCleanupCode,
  ) {
    super(code);
    this.name = 'JudgePortRefusal';
  }
}

/** The ONE production path of `JudgeProfile.egressHash`. */
export function judgeEgressHash(transport: JudgeTransport, gatewayImageId: string): string {
  return allowlistIdentity(egressProfile(transport), gatewayImageId).hash;
}

/** The configuration digest without the delivered prompt, so it is the same for argv and stdin delivery. */
export function judgeConfigSha256(spec: CliCommandSpec, promptSha256: string): string {
  const body: Record<string, unknown> = {
    command: spec.command,
    args: spec.args.filter((a) => sha256(a) !== promptSha256),
    env: spec.env,
    outputFormat: spec.outputFormat,
    autoCompactLever: spec.autoCompactLever,
    claudeFamily: spec.claudeFamily,
    transportPolicy: spec.transportPolicy,
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return sha256(canonicalJson(body));
}

const VERSION = /^[0-9A-Za-z._+-]{1,64}$/;

/** The version of the first stream-json init line; structural fields only, never throws. */
export function observedCliVersionOf(raw: Buffer): string | null {
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof doc !== 'object' || doc === null) continue;
    const d = doc as Record<string, unknown>;
    if (d.type !== 'system' || d.subtype !== 'init') continue;
    const v = d.claude_code_version;
    return typeof v === 'string' && VERSION.test(v) ? v : null;
  }
  return null;
}

/** A child's code is untrusted text: only a plain token reaches an error. */
const safeCode = (code: unknown): string =>
  typeof code === 'string' && /^[a-z0-9_.-]{1,64}$/.test(code) ? code : 'invalid';

/** What the work function hands back after its teardown. */
interface Done {
  childRefusal?: ChildExecutionRefusal | null;
  code: string | null;
  parts?: {
    outcome: SettledOutcome;
    raw: Buffer;
    cliId: string;
    cliName: string;
    imageId: string;
    fact: JudgeGatewayNetwork;
    frame: RunFrame;
    prompt: string;
    cli: BrokerCli;
  };
  snapshot: JournalEntry[];
  lease?: Lease;
  /** Whether the broker verified the finish (`ok: true`): only then are the lease volumes removed. */
  leaseFinished: boolean;
}

export function createJudgePort(opts: JudgePortOptions): JudgePort {
  const t = { ...JUDGE_PORT_TIMEOUTS, ...opts.timeouts };
  const outcomeMax = opts.outcomeMaxBytes ?? JUDGE_OUTCOME_MAX_BYTES;
  /** Given-up acquires that may still settle with a lease: kept referenced, finished when they do. */
  const late = new Set<Promise<void>>();
  const proofs = new WeakMap<
    JudgeProof,
    {
      binding: string;
      controller: AbortController;
      send(value: boolean): void;
      result: Promise<JudgeExecEvidence>;
      executed: boolean;
      released: boolean;
    }
  >();

  const bindingOf = (req: JudgeExecRequest): string => sha256(JSON.stringify(req));

  async function prove(
    req: JudgeExecRequest,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<
    | { ok: true; proof: JudgeProof }
    | { ok: false; code: ProofRefusalDetail; cleanupCode?: JudgeCleanupCode }
  > {
    let snapshot: JudgeExecRequest;
    let binding: string;
    try {
      snapshot = structuredClone(req);
      binding = bindingOf(snapshot);
    } catch {
      return { ok: false, code: 'prepare_failed' };
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let ready!: () => void;
    const prepared = new Promise<'ready'>((resolve) => {
      ready = () => resolve('ready');
    });
    let send!: (value: boolean) => void;
    const decision = new Promise<boolean>((resolve) => {
      send = resolve;
    });
    const result = perform(snapshot, { signal: controller.signal }, { ready, decision }).finally(
      () => signal?.removeEventListener('abort', abort),
    );
    const first = await Promise.race([
      prepared,
      result.then(
        () => ({ ok: false as const, code: 'prepare_failed' as const }),
        (e: unknown) => ({
          ok: false as const,
          ...(e instanceof JudgePortRefusal && e.cleanupCode !== undefined
            ? { cleanupCode: e.cleanupCode }
            : {}),
          code:
            e instanceof JudgePortRefusal &&
            (PROOF_REFUSAL_DETAILS as readonly string[]).includes(e.code)
              ? (e.code as ProofRefusalDetail)
              : ('prepare_failed' as const),
        }),
      ),
    ]);
    if (first !== 'ready') return first;
    const state = { binding, controller, send, result, executed: false, released: false };
    let released: Promise<void> | undefined;
    const proof: JudgeProof = {
      release: () =>
        (released ??= (async () => {
          state.released = true;
          send(false);
          await settleWithin(result, t.releaseMs);
        })()),
    };
    proofs.set(proof, state);
    return { ok: true, proof };
  }

  async function execute(
    req: JudgeExecRequest,
    { signal, proof }: { signal?: AbortSignal; proof?: JudgeProof } = {},
  ): Promise<JudgeExecEvidence> {
    if (proof === undefined) return perform(req, { signal });
    const state = proofs.get(proof);
    if (!state) throw new JudgePortRefusal('proof_unknown');
    if (state.released) throw new JudgePortRefusal('proof_released');
    if (state.executed) throw new JudgePortRefusal('proof_consumed');
    if (state.binding !== bindingOf(req)) throw new JudgePortRefusal('proof_mismatch');
    state.executed = true;
    const abort = () => state.controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    state.send(true);
    try {
      return await state.result;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /** True only when the broker returned `ok: true`; a throw, hang, malformed or `ok: false` result is false. */
  const finishBounded = async (lease: Lease): Promise<boolean> => {
    const r = await within(async () => {
      const value = await opts.broker.finish(lease);
      return (value as BrokerOutcome | undefined)?.ok === true;
    }, t.releaseMs);
    return r.ok && r.value;
  };

  /** Steps 1-3 of the preflight; also the guard of `execute`. */
  function checkProfile(profile: JudgeProfile): string | null {
    if (!(JUDGE_TRANSPORTS as readonly string[]).includes(profile.transport)) {
      return 'transport_unknown';
    }
    try {
      egressProfile(profile.transport);
    } catch {
      return 'transport_unknown';
    }
    if (
      !Object.hasOwn(BROKER_SPECS, profile.adapter) ||
      BROKER_SPECS[profile.adapter as BrokerCli].file !== undefined
    ) {
      return 'adapter_unsupported';
    }
    if (profile.adapter !== egressProfile(profile.transport).adapter) return 'adapter_unsupported';
    try {
      if (
        profile.egressHash === undefined ||
        judgeEgressHash(profile.transport, opts.gatewayImageId) !== profile.egressHash
      ) {
        return 'egress_pin_mismatch';
      }
    } catch (e) {
      if (e instanceof EgressRefusal) return 'egress_pin_mismatch';
      throw e;
    }
    return null;
  }

  /** Exit code and exact-id equality decide, never the words of docker's output. */
  const imageIs = async (id: string, ms: number): Promise<boolean> => {
    const r = await within(
      () => opts.docker(['image', 'inspect', id, '--format', '{{.Id}}'], { timeoutMs: ms }),
      ms,
    );
    return r.ok && r.value.exitCode === 0 && !r.value.timedOut && r.value.stdout.trim() === id;
  };

  async function preflight(
    req: JudgePreflightRequest,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    const refused = checkProfile(req.profile);
    if (refused !== null) return { ok: false, code: refused };
    for (const id of [req.profile.imageIdentity, opts.gatewayImageId]) {
      if (!(await imageIs(id, t.checkMs))) return { ok: false, code: 'image_unavailable' };
    }
    const check = Promise.resolve().then(() => opts.broker.check(req.profile.credentialRef));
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
      return { ok: false, code: e instanceof BrokerRefusal ? e.code : 'credentials_unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The delivered prompt: the stdin prompt, or the one argv element that carries `promptSha256`; never both, none or several. */
  function deliveredPrompt(spec: CliCommandSpec, promptSha256: string): string {
    const inArgv = spec.args.filter((a) => sha256(a) === promptSha256);
    if (typeof spec.stdinPrompt === 'string') {
      if (inArgv.length === 0 && sha256(spec.stdinPrompt) === promptSha256) return spec.stdinPrompt;
    } else if (spec.stdinPrompt === undefined && inArgv.length === 1) return inArgv[0]!;
    throw new JudgePortRefusal('prompt_not_delivered');
  }

  async function perform(
    req: JudgeExecRequest,
    { signal }: { signal?: AbortSignal } = {},
    handoff?: { ready(): void; decision: Promise<boolean> },
  ): Promise<JudgeExecEvidence> {
    if (!opts.runChild) throw new JudgePortRefusal('execute_unwired');
    const now = opts.monotonic ?? (() => performance.now());
    let startedAt: number | undefined;
    if (!opts.startStores) throw new JudgePortRefusal('stores_unwired');
    if (signal?.aborted) throw new JudgePortRefusal('aborted');
    const { profile } = req;
    const refused = checkProfile(profile);
    if (refused !== null) throw new JudgePortRefusal(refused);
    let limitsEqual = false;
    try {
      limitsEqual = canonicalJson(req.limits) === canonicalJson(profile.limits);
    } catch {
      limitsEqual = false;
    }
    if (!limitsEqual) throw new JudgePortRefusal('limits_mismatch');
    const prompt = deliveredPrompt(req.spec, req.promptSha256);
    try {
      assertJudgeSpec(req.spec, { prompt, promptSha256: req.promptSha256 }, profile);
    } catch (e) {
      throw e instanceof JudgeSpecRefusal ? new JudgePortRefusal(e.code) : e;
    }
    let identity;
    try {
      identity = observationIdentity(
        { experiment: opts.experimentId, observation: req.observationId },
        opts.liveInstallId,
      );
    } catch {
      throw new JudgePortRefusal('identity_invalid');
    }

    const egress: EgressProfile = egressProfile(profile.transport);
    const allowedHost = egress.domains.find((d) => !d.startsWith('*'));
    if (allowedHost === undefined) throw new JudgePortRefusal('egress_mismatch');
    const cli = profile.adapter as BrokerCli;

    const parent = `${opts.artifactRoot}/${SCOPES_DIR}`;
    const prepared = await within(
      async () => {
        await ensureDirNoFollow(opts.artifactRoot, SCOPES_DIR, { mode: 0o700 });
        const found = await lstatNoFollow(opts.artifactRoot, SCOPES_DIR, { strict: true });
        return found?.kind === 'directory' && (found.stats.mode & 0o077) === 0;
      },
      t.releaseMs,
      signal,
    );
    if (!prepared.ok || !prepared.value) throw new JudgePortRefusal('store_unreachable');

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
    /** Work the port gave up on: the teardown waits for it before it lists or removes anything. */
    const inflight = makeInflight();

    /** Races one stage against the stop; any failure of it becomes the stage's own detail. */
    const stage = async <T>(
      code: string,
      fn: () => Promise<T>,
      map?: (e: unknown) => string,
      /** A stage that owns its own deadline and abort and tears itself down is awaited, not raced. */
      own = false,
    ): Promise<T> => {
      try {
        if (stop.reason()) throw new JudgePortRefusal(code);
        if (own) return await fn();
        const work = fn();
        inflight.track(work);
        return await Promise.race([work, stop.promise]);
      } catch (e) {
        if (e instanceof JudgePortRefusal) throw e;
        throw new JudgePortRefusal(
          e instanceof EgressRefusal && e.code === 'egress_deadline' ? code : (map?.(e) ?? code),
        );
      }
    };

    const work = async (scope: ObservationScope): Promise<Done> => {
      let lease: Lease | undefined;
      let stores: ObservationStores | undefined;
      let code: string | null = null;
      let childRefusal: ChildExecutionRefusal | null = null;
      let parts: Done['parts'];
      let snapshot: JournalEntry[] = [];
      let leaseFinished = false;
      try {
        const cliName = await stage('reservation_exhausted', () => scope.containers.reserve('cli'));
        const proven = await stage(
          'network_create_failed',
          () =>
            provenEgressScope({
              docker: opts.docker,
              journal: scope.journal,
              containers: scope.containers,
              gatewayImageId: opts.gatewayImageId,
              profile: egress,
              plan: { allowedHost },
              probe:
                opts.probe ??
                dockerProbeRunner({
                  docker: opts.docker,
                  journal: scope.journal,
                  containers: scope.containers,
                  imageId: profile.imageIdentity,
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
            }),
          (e) => (e instanceof EgressRefusal ? e.proof : 'network_create_failed'),
          true,
        );
        // MEASURED pin, right after the proof and before any resource is built: the authoritative check.
        if (proven.proof.fact.allowlistHash !== profile.egressHash) {
          throw new JudgePortRefusal('egress_mismatch');
        }
        const built = await stage(
          'network_create_failed',
          () =>
            buildOwnedSandboxResources({
              docker: opts.docker,
              journal: scope.journal,
              containers: scope.containers,
              proven,
              profile: egress,
              image: profile.imageIdentity,
              scopeDir: scope.dir,
              liveInstallId: opts.liveInstallId,
              caps: opts.sandbox.caps,
              tmpfsBytes: opts.sandbox.tmpfsBytes,
              gatewayImageId: opts.gatewayImageId,
              signal: controller.signal,
              limits: opts.callLimits,
              bindless: true,
            }),
          (e) =>
            e instanceof SandboxResourcesFailure
              ? resourcesProofDetail(e.code)
              : 'network_create_failed',
          true,
        );
        // MEASURED: docker's id for the pinned reference at proof time, compared by exact equality. The child
        // creates the container from this exact id with pull never, so the id cannot resolve to another image.
        const imageId = await stage('image_mismatch', async () => {
          const r = await opts.docker(
            ['image', 'inspect', profile.imageIdentity, '--format', '{{.Id}}'],
            { timeoutMs: t.checkMs },
          );
          if (r.exitCode !== 0 || r.timedOut) throw new Error('inspect_failed');
          return r.stdout.trim();
        });
        if (imageId !== profile.imageIdentity) throw new JudgePortRefusal('image_mismatch');

        // The frame without the lease, checked before anything is taken.
        const resources = toRunResources(built.resources);
        const network = resources.networks.sandbox;
        const frame: RunFrame = {
          kind: CHILD_RUN_KIND,
          projectSettingsPolicy: 'benchmark-managed',
          spec: req.spec as unknown as Record<string, unknown>,
          image: profile.imageIdentity,
          names: { cli: cliName, helpers: [] },
          leaseEnv: {},
          limits: {
            timeoutMs: profile.limits.timeoutMs,
            maxRawBytes: profile.limits.maxOutputBytes,
          },
          resources,
          authMounts: [],
        };
        try {
          if (
            'repo' in frame ||
            frame.names.helpers.length !== 0 ||
            network === undefined ||
            Object.keys(resources.networks).join() !== 'sandbox' ||
            resources.owned.networks.length !== 1 ||
            resources.owned.networks[0] !== network ||
            resources.owned.bindRoots.some((r) => /(^|\/)repos$/.test(r)) ||
            frame.spec !== (req.spec as unknown)
          ) {
            throw new Error('self_check');
          }
          encodeRunFrame(frame);
        } catch {
          throw new JudgePortRefusal('frame_invalid');
        }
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
          if (starting) inflight.track(starting.then((s) => within(() => s.close(), t.releaseMs)));
          throw e;
        }
        if (!stores?.child || stop.reason()) throw new JudgePortRefusal('store_unreachable');
        clearTimeout(timer);

        // THE LEASE IS TAKEN LAST. After it: pure frame assembly, encodeRunFrame, the one send.
        const acquiring = Promise.resolve().then(() =>
          opts.broker.acquire({
            credentialRef: profile.credentialRef,
            observationId: req.observationId,
            cli,
            authMode: BROKER_SPECS[cli].mode,
            routingHash: routingHashFor(profile.transport),
          }),
        );
        let leaseTimer: NodeJS.Timeout | undefined;
        try {
          lease = await Promise.race([
            acquiring,
            new Promise<never>((_, reject) => {
              leaseTimer = setTimeout(
                () => reject(new JudgePortRefusal('lease_unavailable')),
                t.leaseMs,
              );
            }),
            stop.promise,
          ]);
        } catch {
          // An acquire given up on may still settle with a lease: finish it when it does.
          const tracked: Promise<void> = acquiring
            .then(
              (l) => finishBounded(l).then(() => undefined),
              () => undefined,
            )
            .finally(() => late.delete(tracked));
          late.add(tracked);
          throw new JudgePortRefusal('lease_unavailable');
        } finally {
          clearTimeout(leaseTimer);
        }
        const held = lease;
        if (
          held.mounts.length === 0 ||
          !held.mounts.every((m) => held.ownedVolumes.includes(m.source))
        ) {
          throw new JudgePortRefusal('frame_invalid');
        }
        const sent: RunFrame = {
          ...frame,
          leaseEnv: { ...held.delivery().env },
          authMounts: held.mounts.map((m) => ({ source: m.source, target: m.target })),
          resources: {
            ...resources,
            owned: {
              ...resources.owned,
              volumes: [...resources.owned.volumes, ...held.ownedVolumes],
            },
          },
        };
        try {
          encodeRunFrame(sent);
        } catch {
          throw new JudgePortRefusal('frame_invalid');
        }
        if (handoff) {
          handoff.ready();
          const decision = await within(() => handoff.decision, t.holdMs, signal);
          if (!decision.ok || !decision.value) throw new JudgePortRefusal('proof_released');
        }
        if (signal?.aborted) throw new JudgePortRefusal('child_aborted');

        const deadlineMs = profile.limits.timeoutMs + t.releaseMs;
        const spanMs = t.childReadyMs + deadlineMs + t.childCleanupMs;
        const childStop = new AbortController();
        // The single send: one call, never in a loop, a catch or a retry.
        const fed = (async (): Promise<ResultFrame | null> => {
          const raw = await opts.runChild!(sent, {
            signal: signal ? AbortSignal.any([signal, childStop.signal]) : childStop.signal,
            scopeDir: scope.dir,
            deadlineMs,
            readyMs: t.childReadyMs,
            cleanupMs: t.childCleanupMs,
            onRunFrameSent: () => {
              startedAt ??= now();
            },
            home: scope.home,
            identity,
            stores: stores.child,
          });
          const parsed = parseResultFrame(raw);
          if (!parsed.ok) return null;
          // Even a refused or failed run: the scope cleanup must know what the child created.
          for (const c of parsed.frame.created) scope.containers.created(c.name, c.id);
          for (const c of parsed.frame.cleaned) scope.containers.cleaned(c);
          return parsed.frame;
        })();
        inflight.track(fed);
        let deadline: NodeJS.Timeout | undefined;
        let abortChild: (() => void) | undefined;
        let result: ResultFrame | null;
        try {
          result = await Promise.race([
            fed,
            new Promise<never>((_, reject) => {
              deadline = setTimeout(() => reject(new JudgePortRefusal('child_deadline')), spanMs);
              abortChild = () => reject(new JudgePortRefusal('child_aborted'));
              if (signal?.aborted) abortChild();
              else signal?.addEventListener('abort', abortChild, { once: true });
            }),
          ]);
        } catch (e) {
          childStop.abort();
          throw (
            childExecutionRefusal(e) ??
            (e instanceof JudgePortRefusal ? e : new JudgePortRefusal('child_error'))
          );
        } finally {
          clearTimeout(deadline);
          if (abortChild) signal?.removeEventListener('abort', abortChild);
        }
        if (result === null) throw new JudgePortRefusal('child_result_invalid');
        // A container the scope never reserved would never be journalled or cleaned.
        if (result.created.length > 1 || result.created.some((c) => c.name !== cliName)) {
          throw new JudgePortRefusal('child_result_invalid');
        }
        if (result.status === 'refused') throw new ChildExecutionRefusal('child_refused');
        if (result.status !== 'executed') {
          throw new JudgePortRefusal(`child_${result.status}:${safeCode(result.code)}`);
        }
        const executed = result.outcome;
        const created = result.created.find((c) => c.name === cliName);
        if (!executed || !created) throw new JudgePortRefusal('child_result_invalid');

        const readOut = async (name: string, cap: number, want: ResultFile): Promise<Buffer> => {
          if (want.bytes > cap) throw new JudgePortRefusal('out_too_large');
          const read = await within(
            () =>
              readFileNoFollow(scope.dir, `${CHILD_OUT_DIR}/${name}`, {
                strict: true,
                maxBytes: cap,
              }),
            t.releaseMs,
            signal,
          );
          if (!read.ok || read.value === null) throw new JudgePortRefusal('out_unreadable');
          const { data, truncated } = read.value;
          if (truncated) throw new JudgePortRefusal('out_too_large');
          const digest = createHash('sha256').update(data).digest('hex');
          if (data.length !== want.bytes || digest !== want.sha256) {
            throw new JudgePortRefusal('out_digest_mismatch');
          }
          return data;
        };
        const raw = await readOut(
          CHILD_RAW_FILE,
          profile.limits.maxOutputBytes,
          executed.files.raw,
        );
        const doc = await readOut(CHILD_OUTCOME_FILE, outcomeMax, executed.files.outcome);
        let outcome: SettledOutcome;
        try {
          outcome = parseOutcomeDocument(doc.toString('utf8'), raw);
        } catch {
          throw new JudgePortRefusal('outcome_invalid');
        }
        parts = {
          outcome,
          raw,
          cliId: created.id,
          cliName,
          imageId,
          fact: proven.proof.fact,
          frame: sent,
          prompt,
          cli,
        };
      } catch (e) {
        childRefusal = childExecutionRefusal(e);
        code = childRefusal?.code ?? (e instanceof JudgePortRefusal ? e.code : 'store_unreachable');
      } finally {
        try {
          await settleWithin(inflight.idle(), t.releaseMs);
          snapshot = scope.journal.entries().filter((e) => e.status === 'created');
        } catch {
          code ??= 'store_unreachable';
        } finally {
          disarm();
          if (lease) leaseFinished = await finishBounded(lease);
          if (stores) await within(() => stores!.close(), t.releaseMs);
        }
      }
      return { code, childRefusal, parts, snapshot, lease, leaseFinished };
    };

    const run = await withObservationScope(
      {
        parent,
        identity,
        // Each cleanup command is raced against its own deadline: a hung one is unverified, never a hang.
        docker: bounded(
          opts.docker,
          opts.callLimits?.cleanup?.commandTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS,
          makeStop(),
        ),
        cleanup: opts.callLimits?.cleanup,
      },
      work,
    ).catch(() => null);
    disarm();
    if (run === null || !run.ok)
      throw new JudgePortRefusal('store_unreachable', 'recover_required');
    const done = run.value;
    if (done.childRefusal)
      throw new ChildExecutionRefusal(
        done.childRefusal.code,
        done.childRefusal.paths,
        run.cleanup.scratch !== 'removed'
          ? 'recover_required'
          : done.lease && !done.leaseFinished
            ? 'lease_finish_unverified'
            : undefined,
      );
    if (done.code !== null)
      throw new JudgePortRefusal(
        done.code,
        run.cleanup.scratch !== 'removed'
          ? 'recover_required'
          : done.lease && !done.leaseFinished
            ? 'lease_finish_unverified'
            : undefined,
      );
    const { parts, lease, snapshot } = done;
    if (!parts || !lease) throw new JudgePortRefusal('store_unreachable', 'recover_required');
    if (startedAt === undefined) throw new JudgePortRefusal('child_run_timing_missing');

    // MEASURED: the journal's created entries and the scope cleanup's removals, by exact id.
    const removedNames = new Set(run.cleanup.report.removed.map((e) => e.name));
    const present = (xs: Array<string | undefined>): string[] =>
      xs.filter((x): x is string => x !== undefined);
    // The gateway (and any container but the cli) is listed only when it was created and not verified removed.
    const strayContainers = snapshot.filter(
      (e) => e.kind === 'container' && e.name !== parts.cliName && !removedNames.has(e.name),
    );
    const leaseGone = done.leaseFinished ? [...lease.ownedVolumes] : [];
    const networks = snapshot.filter((e) => e.kind === 'network');
    const volumes = snapshot.filter((e) => e.kind === 'volume');
    const created = {
      containers: [parts.cliId, ...present(strayContainers.map((e) => e.id))],
      volumes: [...volumes.map((e) => e.name), ...lease.ownedVolumes],
      networks: present(networks.map((e) => e.id)),
    };
    const removed = {
      containers: removedNames.has(parts.cliName) ? [parts.cliId] : [],
      volumes: [
        ...volumes.filter((e) => removedNames.has(e.name)).map((e) => e.name),
        ...leaseGone,
      ],
      networks: present(networks.filter((e) => removedNames.has(e.name)).map((e) => e.id)),
    };

    // DERIVED FROM THE GUARDED FRAME, not measured: the mounts, steering, MCP inventory, delivered
    // prompt hash and config digest are what the checked frame and spec carry; the scratch is fresh
    // because the container is new, the lease home is a fresh env-only volume and there is no repo.
    const npm = npmCacheMount(parts.frame.resources.npmCacheVolume);
    const isolation: JudgeIsolationFacts = {
      scratch: {
        cwd: `${parts.cliId}:cwd`,
        home: lease.mounts[0]!.source,
        session: `${parts.cliId}:session`,
        empty: true,
      },
      steering: { steerable: false, stdinInitial: false, interactive: false },
      mcp: { configured: [] },
      network: parts.fact,
      mounts: [
        ...lease.mounts.map((m) => ({
          kind: 'volume' as const,
          source: m.source,
          target: m.target,
          readOnly: m.readOnly,
        })),
        { kind: 'volume' as const, source: npm.source, target: NPM_CACHE_BASE_DIR, readOnly: true },
      ],
      delivered: { promptSha256: sha256(parts.prompt) },
      sandboxContainers: [parts.cliId],
      created,
      removed,
      image: {
        id: parts.imageId,
        configSha256: judgeConfigSha256(
          parts.frame.spec as unknown as CliCommandSpec,
          req.promptSha256,
        ),
      },
    };
    const modelKey = benchmarkModelKey(
      parts.outcome.modelIdentity?.served,
      profile.requestedModel,
      profile.servedModel,
    );
    const price =
      opts.priceLookup && modelKey !== null
        ? await within(() => opts.priceLookup!(profile.adapter, modelKey, req), t.checkMs, signal)
        : null;
    return {
      durationMs: Math.max(0, now() - startedAt),
      outcome: parts.outcome,
      observedCliVersion: observedCliVersionOf(parts.raw),
      effortDecision: null,
      provider: {
        name: profile.adapter,
        authMode: BROKER_SPECS[parts.cli].mode,
        cacheTtl: '5m',
        chosen: price?.ok ? benchmarkPrice(price.value) : null,
      },
      isolation,
    };
  }

  return { preflight, prove, execute };
}
