import path from 'node:path';
import type { Database } from '@haive/database';
import { installId } from '@haive/shared/naming';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { ArtifactStore } from './artifacts.js';
import type { BenchStoreHandle } from './bench-commands.js';
import type { BenchPlan } from './bench-plan.js';
import { openProductionModuleStore } from './bench-runtime.js';
import { isCancellation, within } from './bounded-wait.js';
import { RUN_WAITS, type RunWaits } from './run-waits.js';
import { buildCohort } from './cohort.js';
import { verifyAdmission, type CohortAdmission } from './cohort-enforcement.js';
import { CohortMeasurementRefusal, type MeasurementRefusalCode } from './cohort-inventory.js';
import { BrokerRefusal, CredentialBroker, type BrokerRefusalCode } from './credential-broker.js';
import { productionDockerPort } from './docker-context.js';
import { allowlistIdentity, egressProfile } from './egress-profile.js';
import type { JudgePort, JudgeProof } from './judge-exec.js';
import type { JudgeStorePort } from './judge-admission.js';
import { limitsIdentity } from './observation-limits.js';
import { createProductionObservationPort } from './production-observation-port.js';
import { createProductionJudgePort } from './production-judge-port.js';
import type { DockerPort } from './resource-owner.js';
import type { ObservationPort, ObservationProof } from './run.js';
import { createRunPricing, type RunPricing, type RunPricingDeps } from './run-pricing.js';
import { assertDaemonVisibleRoot, RuntimeRootRefusal } from './runtime-bind-root.js';
import { ROOT_CHECK_BOUND_MS, ROOT_CHECK_TEARDOWN_MS } from './runtime-probe-limits.js';

export const RUN_RUNTIME_CODES = [
  'runtime_mismatch',
  'database_unavailable',
  'docker_unavailable',
  'image_missing',
  'artifact_root_unavailable',
  'preflight_refused',
  'prices_unavailable',
  'envelope_invalid',
  'port_construction_failed',
  'runtime_closed',
  'cleanup_unverified',
] as const;
export class RunRuntimeRefusal extends Error {
  cleanupCode?: 'cleanup_unverified';
  constructor(
    readonly code: (typeof RUN_RUNTIME_CODES)[number],
    readonly detail?:
      | MeasurementRefusalCode
      | BrokerRefusalCode
      | 'credentials_unavailable'
      | 'contestant'
      | 'calibration'
      | 'candidate'
      | keyof import('./production-observation-port.js').ProductionPortImages
      | 'verifier'
      | 'judge',
  ) {
    super(code);
    this.name = 'RunRuntimeRefusal';
  }
}
export interface RunRuntimeInput {
  admission?: CohortAdmission;
  plan: BenchPlan;
  planHash: string;
  artifacts: Pick<ArtifactStore, 'root' | 'packLocation'>;
  registryDir: string;
  vendorDir: string;
  signal?: AbortSignal;
  waits?: RunWaits;
}
interface PricingHandle {
  db: Database;
  close(): Promise<void>;
}
export interface RunRuntimeDeps {
  openPricing?: () => Promise<PricingHandle>;
  openStore?: (db: Database) => Promise<BenchStoreHandle>;
  selectDocker?: () => Promise<DockerPort>;
  checkArtifactRoot?: typeof assertDaemonVisibleRoot;
  broker?: Pick<CredentialBroker, 'check' | 'acquire' | 'finish'>;
  contestant?: typeof createProductionObservationPort;
  judge?: typeof createProductionJudgePort;
  pricing?: RunPricingDeps;
  openMs?: number;
  closeMs?: number;
}
export interface RunRuntime extends BenchStoreHandle {
  judges: JudgeStorePort;
  pricing: RunPricing;
  port: ObservationPort;
  judgePort(experimentId: string): Promise<JudgePort>;
}

/** Only this command-scoped opener imports execution. G3-6 owns its approval checks and finally. */
export async function openRunRuntime(
  input: RunRuntimeInput,
  deps: RunRuntimeDeps = {},
): Promise<RunRuntime> {
  input.signal?.throwIfAborted();
  const plan = structuredClone(input.plan);
  const runtime = plan.runtime;
  try {
    if (
      !runtime ||
      sha256(canonicalJson(plan)) !== input.planHash ||
      buildCohort(plan.cohort).hash !== plan.cohortHash ||
      plan.cohort.images.agent !== runtime.images.sandbox ||
      plan.cohort.images.retrieval !== runtime.images.retrieval ||
      !plan.cohort.compositionHash ||
      !plan.cohort.images.verifier ||
      plan.cohort.implementation.limitsHash !== limitsIdentity(runtime.limits).hash ||
      plan.cohort.transport.egressHash !==
        allowlistIdentity(egressProfile(runtime.transport), runtime.images.gateway).hash ||
      plan.cohort.transport.toolPolicyHash !==
        sha256(canonicalJson(runtime.contestant.transportPolicy)) ||
      runtime.contestant.steeringRequested ||
      (runtime.transport === 'gemini' && runtime.limits.helperCount < 1) ||
      [input.artifacts.root, input.registryDir, input.vendorDir].some(
        (p) => !path.isAbsolute(p) || p === path.parse(p).root,
      )
    )
      throw new RunRuntimeRefusal('runtime_mismatch');
  } catch {
    throw new RunRuntimeRefusal('runtime_mismatch');
  }
  await verifyAdmission(input.admission, plan, input.planHash);
  const document = runtime!;
  const openMs = deps.openMs ?? input.waits?.openMs ?? RUN_WAITS.openMs;
  const closeMs = deps.closeMs ?? input.waits?.closeMs ?? RUN_WAITS.closeMs;
  let closed = false;
  let closing: Promise<void> | undefined;
  let rootCleanupFailed = false;
  const handles: Array<{ close(): Promise<void> }> = [];
  const proofs = new Set<ObservationProof | JudgeProof>();
  const controller = new AbortController();
  const onAbort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const active = new Set<Promise<unknown>>();
  function work<T>(fn: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(fn);
    active.add(pending);
    void pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  }
  const signalFor = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const assertOpen = () => {
    if (closed) throw new RunRuntimeRefusal('runtime_closed');
  };
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      closed = true;
      input.signal?.removeEventListener('abort', onAbort);
      controller.abort();
      const results: Array<{ ok: boolean }> = [
        await within(() => Promise.allSettled([...active]), closeMs),
      ];
      results.push(
        ...(await Promise.all([...proofs].map((p) => within(() => p.release(), closeMs)))),
      );
      for (const handle of [...handles].reverse())
        results.push(await within(() => handle.close(), closeMs));
      if (results.some((r) => !r.ok) || (input.signal?.aborted && rootCleanupFailed))
        throw new RunRuntimeRefusal('cleanup_unverified');
    })());
  async function refuse(error: unknown): Promise<never> {
    const primary = isCancellation(error, input.signal)
      ? input.signal!.reason
      : error instanceof RunRuntimeRefusal
        ? error
        : new RunRuntimeRefusal('port_construction_failed');
    try {
      await close();
    } catch {
      if (primary instanceof Error) Object.assign(primary, { cleanupCode: 'cleanup_unverified' });
    }
    throw primary;
  }
  async function opening<T extends { close(): Promise<void> }>(work: () => Promise<T>): Promise<T> {
    controller.signal.throwIfAborted();
    const pending = Promise.resolve().then(work);
    const opened = await within(() => pending, openMs, controller.signal);
    if (!opened.ok) {
      void pending.then(
        (h) => within(() => h.close(), closeMs),
        () => undefined,
      );
      controller.signal.throwIfAborted();
      throw new RunRuntimeRefusal('database_unavailable');
    }
    handles.push(opened.value);
    controller.signal.throwIfAborted();
    return opened.value;
  }
  async function track<T extends ObservationProof | JudgeProof>(proof: T): Promise<T> {
    let released: Promise<void> | undefined;
    const release = proof.release.bind(proof);
    proof.release = () =>
      (released ??= Promise.resolve()
        .then(release)
        .finally(() => proofs.delete(proof)));
    proofs.add(proof);
    if (closed) await proof.release();
    return proof;
  }
  try {
    const pricingHandle = await opening(
      deps.openPricing ??
        (async () => {
          if (!process.env.DATABASE_URL) throw new RunRuntimeRefusal('database_unavailable');
          const { createDatabase } = await import('@haive/database');
          const db = createDatabase(process.env.DATABASE_URL);
          return { db, close: () => db.$client.end({ timeout: 5 }) };
        }),
    );
    const store = await opening(() =>
      (deps.openStore ?? openProductionModuleStore)(pricingHandle.db),
    );
    if (!store.judges) throw new RunRuntimeRefusal('database_unavailable');
    const selected = await within(
      deps.selectDocker ?? (() => productionDockerPort({ env: process.env })),
      openMs,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    if (!selected.ok) throw new RunRuntimeRefusal('docker_unavailable');
    const docker: DockerPort = selected.value;
    const images = {
      ...document.images,
      verifier: plan.cohort.images.verifier!,
      judge: document.judge.profile.imageIdentity,
    };
    for (const [key, id] of Object.entries(images)) {
      const r = await within(
        () => docker(['image', 'inspect', '--format', '{{.Id}}', id], { timeoutMs: openMs }),
        openMs,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      if (
        !/^sha256:[0-9a-f]{64}$/.test(id) ||
        !r.ok ||
        r.value.exitCode !== 0 ||
        r.value.timedOut ||
        r.value.stdout.trim() !== id
      )
        throw new RunRuntimeRefusal('image_missing', key as keyof typeof images);
    }
    const liveInstallId = installId(process.env);
    const visible = await within(
      () =>
        work(async () => {
          try {
            await (deps.checkArtifactRoot ?? assertDaemonVisibleRoot)({
              root: input.artifacts.root,
              docker,
              image: images.sandbox,
              liveInstallId,
              signal: controller.signal,
            });
          } catch (e) {
            rootCleanupFailed = e instanceof RuntimeRootRefusal && e.code === 'cleanup_unverified';
            throw e;
          }
        }),
      Math.min(openMs + ROOT_CHECK_TEARDOWN_MS, ROOT_CHECK_BOUND_MS),
      controller.signal,
    );
    controller.signal.throwIfAborted();
    if (!visible.ok)
      throw new RunRuntimeRefusal(
        rootCleanupFailed ? 'cleanup_unverified' : 'artifact_root_unavailable',
      );
    const broker =
      deps.broker ??
      new CredentialBroker({
        registryDir: input.registryDir,
        docker,
        liveInstallId,
        helperImageId: images.helper,
      });
    const pricing = createRunPricing(pricingHandle.db, plan, deps.pricing);
    async function preflight(signal?: AbortSignal): Promise<
      | { ok: true }
      | {
          ok: false;
          code:
            | MeasurementRefusalCode
            | BrokerRefusalCode
            | 'credentials_unavailable'
            | 'prices_unavailable'
            | 'envelope_invalid';
          role?: 'contestant' | 'calibration' | 'candidate';
        }
    > {
      assertOpen();
      try {
        await verifyAdmission(input.admission, plan, input.planHash);
      } catch (error) {
        if (error instanceof CohortMeasurementRefusal) return { ok: false, code: error.code };
        throw error;
      }
      for (const ref of [plan.providerRef, document.judge.profile.credentialRef]) {
        let detail: BrokerRefusalCode | 'credentials_unavailable' = 'credentials_unavailable';
        const check = await within(
          async () => {
            try {
              await broker.check(ref);
            } catch (e) {
              if (e instanceof BrokerRefusal) detail = e.code;
              throw e;
            }
          },
          openMs,
          signal,
        );
        signal?.throwIfAborted();
        if (!check.ok) return { ok: false, code: detail };
      }
      for (const role of ['contestant', 'calibration', 'candidate'] as const) {
        const checked = await within(() => pricing.check(role), openMs, signal);
        signal?.throwIfAborted();
        if (!checked.ok) return { ok: false, code: 'prices_unavailable', role };
        const check = checked.value;
        if (!check.ok) return { ok: false, code: check.code, role };
      }
      return { ok: true };
    }
    // Both accounts and every role are checked before even constructing the contestant port.
    const checked = await preflight(controller.signal);
    if (!checked.ok) {
      if (checked.code === 'prices_unavailable' || checked.code === 'envelope_invalid') {
        throw new RunRuntimeRefusal(checked.code, checked.role);
      }
      throw new RunRuntimeRefusal('preflight_refused', checked.code);
    }
    async function portPreflight() {
      assertOpen();
      if (controller.signal.aborted) return { ok: true as const };
      try {
        return await preflight(controller.signal);
      } catch (error) {
        // Admission reads the signal before reserving; an abort is not a readiness refusal.
        if (isCancellation(error, controller.signal)) return { ok: true as const };
        throw error;
      }
    }
    async function innerPreflight<T>(fn: () => Promise<T>) {
      const checked = await within(
        () =>
          work(async () => {
            try {
              return { ok: true as const, value: await fn() };
            } catch (error) {
              return { ok: false as const, error };
            }
          }),
        openMs,
        controller.signal,
      );
      // Admission reads cancellation before reserving; close still owns the abandoned work.
      if (controller.signal.aborted) return { ok: true as const };
      if (!checked.ok) return { ok: false as const, code: 'preflight_refused' };
      if (!checked.value.ok) throw checked.value.error;
      return checked.value.value;
    }
    let base: ObservationPort;
    try {
      const made = await within(
        () =>
          (deps.contestant ?? createProductionObservationPort)(
            {
              childRuntime: input.admission!,
              artifacts: input.artifacts,
              store: store.store,
              registryDir: input.registryDir,
              transport: document.transport,
              images: document.images,
              limits: document.limits,
              verification: { vendorDir: input.vendorDir },
              contestant: async () => structuredClone(document.contestant),
              pricing,
              env: process.env,
            },
            { docker, broker },
          ),
        openMs,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      if (!made.ok) throw new RunRuntimeRefusal('port_construction_failed');
      base = made.value;
    } catch {
      controller.signal.throwIfAborted();
      throw new RunRuntimeRefusal('port_construction_failed');
    }
    const port: ObservationPort = {
      preflight: async (req) => {
        const ready = await portPreflight();
        if (!ready.ok || controller.signal.aborted) return ready;
        if (
          req.accountRef !== plan.providerRef ||
          canonicalJson(req.experiment.cohort) !== canonicalJson(plan.cohort)
        )
          return { ok: false, code: 'runtime_mismatch' };
        return innerPreflight(() => base.preflight(req));
      },
      prove: base.prove
        ? (req, opts) =>
            work(async () => {
              assertOpen();
              const r = await base.prove!(req, { signal: signalFor(opts?.signal) });
              return r.ok ? { ok: true, proof: await track(r.proof) } : r;
            })
        : undefined,
      execute: (req, opts) =>
        work(() => {
          assertOpen();
          return base.execute(req, { ...opts, signal: signalFor(opts?.signal) });
        }),
    };
    return {
      ...store,
      judges: store.judges,
      pricing,
      port,
      close,
      async judgePort(experimentId) {
        assertOpen();
        try {
          const judge = (deps.judge ?? createProductionJudgePort)({
            childRuntime: input.admission!,
            artifactRoot: input.artifacts.root,
            liveInstallId,
            experimentId,
            docker,
            broker,
            gatewayImageId: images.gateway,
            images: { postgres: images.postgres, redis: images.redis },
            sandbox: { caps: document.judge.caps, tmpfsBytes: document.judge.tmpfsBytes },
            priceLookup: async (provider, model, req) => {
              const role = plan.judgeSlots?.find((slot) => slot.id === req.slotId)?.kind;
              return role ? pricing.chosen(provider, model, role) : null;
            },
          });
          return {
            preflight: async (req) => {
              const ready = await portPreflight();
              if (!ready.ok || controller.signal.aborted) return ready;
              if (canonicalJson(req.profile) !== canonicalJson(document.judge.profile))
                return { ok: false, code: 'runtime_mismatch' };
              return innerPreflight(() => judge.preflight(req));
            },
            prove: judge.prove
              ? (req, opts) =>
                  work(async () => {
                    assertOpen();
                    const r = await judge.prove!(req, { signal: signalFor(opts.signal) });
                    return r.ok ? { ok: true, proof: await track(r.proof) } : r;
                  })
              : undefined,
            execute: (req, opts) =>
              work(() => {
                assertOpen();
                return judge.execute(req, { ...opts, signal: signalFor(opts?.signal) });
              }),
          };
        } catch (error) {
          return refuse(error);
        }
      },
    };
  } catch (error) {
    return refuse(error);
  }
}
