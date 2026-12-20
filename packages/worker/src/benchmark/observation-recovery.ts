import path from 'node:path';
import { installId } from '@haive/shared/naming';
import { lstatNoFollow, removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { OWNED_CLEANUP_TIMEOUT_MS, OWNED_LOCAL_DEADLINE_MS } from '../sandbox/owned-container.js';
import { BrokerRefusal, CredentialBroker, type BrokerOutcome } from './credential-broker.js';
import { productionDockerPort } from './docker-context.js';
import { EgressRefusal } from './egress-refusal.js';
import { bounded, makeInflight, makeStop, type Inflight, type Stop } from './egress-scope.js';
import { observationIdentity } from './observation-identity.js';
import { JOURNAL_FILE, recoverObservationScope, scratchName } from './observation-scope.js';
import { StoreVerificationError } from './private-database.js';
import { ResourceRefusal } from './resource-guards.js';
import type { DockerPort } from './resource-owner.js';
import {
  forgetRuntimeProbe,
  listRuntimeProbes,
  RUNTIME_PROBE_LIFETIME_MS,
  type InvalidRuntimeProbe,
} from './runtime-probe-journal.js';

const UNVERIFIED = 'recover_unverified';

/** One scope, or the credential: a docker call and a journal write get this long together. */
export const RECOVERY_SCOPE_MS = OWNED_LOCAL_DEADLINE_MS + OWNED_CLEANUP_TIMEOUT_MS;

export interface RecoveryProblem {
  run: string;
  status: 'unverified' | 'failed';
  code: string;
}

export interface ResourceRecovery {
  complete: boolean;
  checked: number;
  absent: number;
  recovered: number;
  problems: RecoveryProblem[];
  credential: null | { ref: string; status: 'recovered' | 'unverified' | 'failed'; code?: string };
}

export interface RecoveryRequest {
  experimentId: string;
  runIds: string[];
  scopesParent: string;
  accountRef?: string;
  registryDir?: string;
  helperImageId?: string;
  stampedBefore?: string;
  probeRoot?: string;
  probeExperimentId?: string;
}

export interface RecoveryInput extends RecoveryRequest {
  docker: DockerPort;
  liveInstallId: string;
  broker?: { recover(ref: string): Promise<BrokerOutcome> };
  limits?: {
    commandTimeoutMs?: number;
    scopeMs?: number;
    cleanup?: { commandTimeoutMs?: number; totalMs?: number };
  };
  recover?: typeof recoverObservationScope;
}

type ScopeOutcome = 'absent' | 'recovered' | Omit<RecoveryProblem, 'run'>;

const DEADLINE = 'recover_deadline';
const isDeadline = (e: unknown): boolean =>
  e instanceof EgressRefusal && e.code === 'egress_deadline';

/** `work` raced against the deadline; what the race gave up on stays tracked, and the stop makes it call docker no more. */
async function withinDeadline<T>(
  ms: number,
  work: (stop: Stop, inflight: Inflight) => Promise<T>,
): Promise<T> {
  const stop = makeStop();
  const inflight = makeInflight();
  const timer = setTimeout(() => stop.abort(new EgressRefusal('egress_deadline', 'recover')), ms);
  try {
    const running = work(stop, inflight);
    inflight.track(running);
    return await Promise.race([running, stop.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function recoverScope(input: RecoveryInput, run: string): Promise<ScopeOutcome> {
  const limits = input.limits ?? {};
  const recover = input.recover ?? recoverObservationScope;
  try {
    return await withinDeadline(
      limits.scopeMs ?? RECOVERY_SCOPE_MS,
      async (stop, inflight): Promise<ScopeOutcome> => {
        const identity = observationIdentity(
          { experiment: input.experimentId, observation: run },
          input.liveInstallId,
        );
        const name = scratchName(identity);
        const found = await lstatNoFollow(input.scopesParent, name, { strict: true });
        if (found === null) return 'absent';
        const dir = path.join(input.scopesParent, name);
        // A crash before the first intent wrote no journal, and by the intend-before-create rule created nothing.
        if (
          found.kind === 'directory' &&
          (await lstatNoFollow(dir, JOURNAL_FILE, { strict: true })) === null
        ) {
          await writeFileNoFollow(dir, JOURNAL_FILE, '[]\n', {
            mode: 'create-exclusive',
            fileMode: 0o600,
          });
        }
        const cleanup = await recover({
          parent: input.scopesParent,
          identity,
          docker: bounded(
            input.docker,
            limits.commandTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS,
            stop,
            inflight,
          ),
          cleanup: limits.cleanup,
        });
        return cleanup.scratch === 'removed'
          ? 'recovered'
          : { status: 'unverified', code: UNVERIFIED };
      },
    );
  } catch (e) {
    if (isDeadline(e)) return { status: 'unverified', code: DEADLINE };
    return {
      status: 'failed',
      code:
        e instanceof ResourceRefusal || e instanceof StoreVerificationError
          ? e.code
          : 'journal_invalid',
    };
  }
}

async function recoverCredential(
  input: RecoveryInput,
  ref: string,
): Promise<NonNullable<ResourceRecovery['credential']>> {
  const { broker } = input;
  if (!broker) return { ref, status: 'failed', code: 'credentials_unwired' };
  try {
    const outcome = await withinDeadline(input.limits?.scopeMs ?? RECOVERY_SCOPE_MS, () =>
      broker.recover(ref),
    );
    return outcome.ok
      ? { ref, status: 'recovered' }
      : { ref, status: 'unverified', code: outcome.reason };
  } catch (e) {
    if (isDeadline(e)) return { ref, status: 'unverified', code: DEADLINE };
    return {
      ref,
      status: 'failed',
      code: e instanceof BrokerRefusal ? e.code : 'credential_failed',
    };
  }
}

/** Every run's scope, one after the other, then the credential when a ref was given. Reports codes only. */
export async function recoverExperimentResources(input: RecoveryInput): Promise<ResourceRecovery> {
  const report: ResourceRecovery = {
    complete: false,
    checked: 0,
    absent: 0,
    recovered: 0,
    problems: [],
    credential: null,
  };
  const cutoff = input.stampedBefore === undefined ? null : Date.parse(input.stampedBefore);
  if (cutoff !== null && !Number.isFinite(cutoff)) {
    report.problems.push({ run: 'runtime_probe', status: 'failed', code: 'cutoff_invalid' });
    return report;
  }
  for (const run of input.runIds) {
    report.checked += 1;
    const outcome = await recoverScope(input, run);
    if (outcome === 'absent') report.absent += 1;
    else if (outcome === 'recovered') report.recovered += 1;
    else report.problems.push({ run, ...outcome });
  }
  if (input.probeRoot !== undefined)
    try {
      const root = input.probeRoot;
      const invalid: InvalidRuntimeProbe[] = [];
      const probes = await withinDeadline(input.limits?.scopeMs ?? RECOVERY_SCOPE_MS, () =>
        listRuntimeProbes(root, (entry) => invalid.push(entry)),
      );
      for (const probe of probes) {
        if (input.probeExperimentId !== undefined && probe.experimentId !== input.probeExperimentId)
          continue;
        report.checked += 1;
        if (
          Date.now() - Date.parse(probe.startedAt) <= RUNTIME_PROBE_LIFETIME_MS ||
          (cutoff !== null && Date.parse(probe.startedAt) >= cutoff)
        ) {
          report.problems.push({
            run: probe.observationId,
            status: 'unverified',
            code: 'recover_live',
          });
          continue;
        }
        const outcome = await recoverScope(
          {
            ...input,
            experimentId: probe.experimentId,
            scopesParent: root,
          },
          probe.observationId,
        );
        if (outcome === 'absent' || outcome === 'recovered') {
          try {
            await withinDeadline(input.limits?.scopeMs ?? RECOVERY_SCOPE_MS, () =>
              forgetRuntimeProbe(root, probe),
            );
            if (outcome === 'absent') report.absent += 1;
            else report.recovered += 1;
          } catch (e) {
            report.problems.push({
              run: probe.observationId,
              status: 'failed',
              code: isDeadline(e) ? DEADLINE : 'probe_forget_failed',
            });
          }
        } else report.problems.push({ run: probe.observationId, ...outcome });
      }
      for (const entry of invalid) {
        report.checked += 1;
        if (entry.modifiedAt === null || !Number.isFinite(entry.modifiedAt)) {
          report.problems.push({
            run: 'runtime_probe',
            status: 'failed',
            code: 'probe_journal_invalid',
          });
        } else if (
          Date.now() - entry.modifiedAt <= RUNTIME_PROBE_LIFETIME_MS ||
          (cutoff !== null && entry.modifiedAt >= cutoff)
        ) {
          report.problems.push({
            run: 'runtime_probe',
            status: 'unverified',
            code: 'recover_live',
          });
        } else {
          try {
            await withinDeadline(input.limits?.scopeMs ?? RECOVERY_SCOPE_MS, () =>
              removeNoFollow(root, entry.file),
            );
            report.recovered += 1;
          } catch (e) {
            report.problems.push({
              run: 'runtime_probe',
              status: 'failed',
              code: isDeadline(e) ? DEADLINE : 'probe_forget_failed',
            });
          }
        }
      }
    } catch (e) {
      report.problems.push({
        run: 'runtime_probe',
        status: 'failed',
        code: isDeadline(e) ? DEADLINE : 'probe_journal_invalid',
      });
    }
  if (input.accountRef !== undefined) {
    report.credential = await recoverCredential(input, input.accountRef);
  }
  report.complete =
    report.problems.length === 0 &&
    (report.credential === null || report.credential.status === 'recovered');
  return report;
}

/**
 * What `bench recover` runs: the real docker, the live install id, and the real credential broker when a ref is given.
 * Docker is asked for on the first call only, so a recovery with no scope on disk never needs it and
 * a refused selection surfaces as an unverified scope, not a crash, and the refusal's code is
 * reported in place of `recover_unverified`.
 */
export async function recoverProductionResources(
  request: RecoveryRequest,
): Promise<ResourceRecovery> {
  let port: Promise<DockerPort> | undefined;
  let refusal: string | undefined;
  const docker: DockerPort = async (args, opts) => {
    let ready: DockerPort;
    try {
      ready = await (port ??= productionDockerPort());
    } catch (e) {
      if (e instanceof ResourceRefusal) refusal = e.code;
      throw e;
    }
    return ready(args, opts);
  };
  const liveInstallId = installId(process.env);
  const { registryDir = '', helperImageId = '' } = request;
  const report = await recoverExperimentResources({
    ...request,
    docker,
    liveInstallId,
    ...(request.accountRef === undefined
      ? {}
      : {
          broker: {
            recover: (ref: string) =>
              new CredentialBroker({ registryDir, docker, liveInstallId, helperImageId }).recover(
                ref,
              ),
          },
        }),
  });
  if (refusal !== undefined) {
    for (const p of report.problems) if (p.code === UNVERIFIED) p.code = refusal;
  }
  return report;
}
