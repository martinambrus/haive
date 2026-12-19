import {
  GATEWAY_PROBE_PORT,
  PROBE_ENV_CHECKS,
  PROBE_ENV_PROXY,
  PROBE_SCRIPT,
  serializeChecks,
  type ProbeCheck,
} from './egress-probe.js';
import { EgressRefusal } from './egress-refusal.js';
import { bounded, makeInflight, makeStop, teardownEntries } from './egress-scope.js';
import {
  ownershipLabels,
  type ContainerReservations,
  type DockerPort,
  type ResourceJournal,
} from './resource-owner.js';

export const DEFAULT_PROBE_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DOCKER_ID = /^[0-9a-f]{64}$/;

export interface ProbeRun {
  network: { id: string; name: string };
  proxyAddress: string;
  proxyEnv: Readonly<Record<string, string>>;
  checks: readonly ProbeCheck[];
  /** Aborted when the proof stops: the runner abandons its probe and removes its container before it settles. */
  signal?: AbortSignal;
}

export type ProbeRunner = (run: ProbeRun) => Promise<{ stdout: string }>;

export interface ProbeRunnerLimits {
  commandTimeoutMs?: number;
  probeMs?: number;
  signal?: AbortSignal;
  cleanup?: { commandTimeoutMs?: number; totalMs?: number };
}

export interface DockerProbeRunnerInput {
  docker: DockerPort;
  journal: ResourceJournal;
  containers: ContainerReservations;
  imageId: string;
  limits?: ProbeRunnerLimits;
}

const unavailable = (detail: string): EgressRefusal =>
  new EgressRefusal('egress_probe_unavailable', detail);
const ok = (r: Awaited<ReturnType<DockerPort>>): boolean => r.exitCode === 0 && !r.timedOut;

/** Runs the fixed probe script from a throwaway container on the observation's network. */
export function dockerProbeRunner(input: DockerProbeRunnerInput): ProbeRunner {
  const { journal, containers } = input;
  const limits = input.limits ?? {};
  return async (run) => {
    const checks = serializeChecks(run.checks);
    const stop = makeStop();
    const inflight = makeInflight();
    const known = new Set(journal.entries().map((e) => e.name));
    const timer = setTimeout(
      () => stop.abort(new EgressRefusal('egress_deadline', 'probe')),
      limits.probeMs ?? DEFAULT_PROBE_MS,
    );
    const onAbort = () => stop.abort(new EgressRefusal('egress_deadline', 'aborted'));
    limits.signal?.addEventListener('abort', onAbort, { once: true });
    run.signal?.addEventListener('abort', onAbort, { once: true });
    const docker = bounded(
      input.docker,
      limits.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      stop,
      inflight,
    );
    let name: string | undefined;
    let id: string | undefined;
    let failure: unknown;
    let stdout = '';
    try {
      if (limits.signal?.aborted || run.signal?.aborted) onAbort();
      const stopped = stop.reason();
      if (stopped) throw stopped;
      try {
        const reserving = containers.reserve('probe');
        inflight.track(reserving);
        name = await Promise.race([reserving, stop.promise]);
      } catch (e) {
        throw e instanceof EgressRefusal ? e : unavailable('reserve');
      }
      const labels = Object.entries(ownershipLabels(journal.identity, 'probe')).flatMap(
        ([k, v]) => ['--label', `${k}=${v}`],
      );
      const envKeys = Object.keys(run.proxyEnv).sort();
      let created: Awaited<ReturnType<DockerPort>>;
      try {
        created = await docker([
          'create',
          '--pull',
          'never',
          '--name',
          name,
          '--network',
          run.network.name,
          ...labels,
          '--read-only',
          '--tmpfs',
          '/tmp:rw,noexec,nosuid,size=4m',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--memory',
          '256m',
          '--pids-limit',
          '512',
          '--sysctl',
          'net.ipv6.conf.all.disable_ipv6=1',
          ...envKeys.flatMap((k) => ['--env', `${k}=${run.proxyEnv[k]}`]),
          '--env',
          `${PROBE_ENV_PROXY}=${run.proxyAddress}:${GATEWAY_PROBE_PORT}`,
          '--env',
          `${PROBE_ENV_CHECKS}=${checks}`,
          '--entrypoint',
          '/bin/bash',
          input.imageId,
          '-c',
          PROBE_SCRIPT,
        ]);
      } catch (e) {
        throw e instanceof EgressRefusal ? e : unavailable('create');
      }
      const created0 = created.stdout.trim();
      if (!ok(created) || !DOCKER_ID.test(created0)) throw unavailable('create');
      id = created0;
      containers.created(name, id);
      let started: Awaited<ReturnType<DockerPort>>;
      try {
        started = await docker(['start', '-a', id]);
      } catch (e) {
        throw e instanceof EgressRefusal ? e : unavailable('start');
      }
      if (!ok(started) || typeof started.stdout !== 'string') throw unavailable('start');
      stdout = started.stdout;
    } catch (e) {
      failure = e;
    } finally {
      clearTimeout(timer);
      limits.signal?.removeEventListener('abort', onAbort);
      run.signal?.removeEventListener('abort', onAbort);
    }
    // Read after the wait for abandoned calls: an intent or create that lands late is still cleaned up.
    const owned = () =>
      journal
        .entries()
        .filter((e) => e.kind === 'container' && e.role === 'probe' && !known.has(e.name));
    if (owned().length > 0) {
      const td = await teardownEntries(input.docker, journal, owned, limits.cleanup, inflight);
      if (td.status !== 'verified-absent') {
        throw new EgressRefusal('egress_cleanup_unverified', 'probe');
      }
    }
    if (failure !== undefined) throw failure;
    return { stdout };
  };
}
