import { logger } from '@haive/shared';
import { createHash } from 'node:crypto';
import { EgressRefusal } from './egress-refusal.js';
import { bounded, makeInflight, makeStop, teardownEntries, type Inflight } from './egress-scope.js';
import { observedCliVersionOf } from './observed-cli-version.js';
import {
  ownershipLabels,
  type ContainerReservations,
  type DockerPort,
  type ResourceJournal,
} from './resource-owner.js';

/** VOLATILE per agy release: measured numeric agy --version format; re-measure after a bump. */
export const AGY_VERSION_OUTPUT = /^([0-9]+\.[0-9]+\.[0-9]+)\n$/;
export const CLI_VERSION_PROBE_BYTES = 256;
// Five offline create/start measurements peaked at 734 ms (848 ms including removal). A timeout
// refuses the run, so the deadline is about 6x that total to ride out a busy Docker daemon.
export const CLI_VERSION_PROBE_MS = 5_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const PROBES = {
  antigravity: {
    executables: ['agy', '/usr/local/bin/agy'],
    argv: ['--version'],
    format: AGY_VERSION_OUTPUT,
  },
};

export type CliVersionProbeFailure =
  | 'invalid_input'
  | 'create_failed'
  | 'start_failed'
  | 'timeout'
  | 'cancelled'
  | 'non_zero_exit'
  | 'oversized'
  | 'format_mismatch'
  | 'cleanup_unverified';

export interface CliVersionProbeEvidence {
  failure: CliVersionProbeFailure | null;
  /** Stdout bytes the collector kept, at most the cap. The collector drops the chunk that crosses
   *  the cap, so an `oversized` probe can show fewer bytes than it wrote, even 0. */
  outputBytes: number;
  /** Includes reservation, Docker execution and teardown. */
  durationMs: number;
  cli: string;
  executable: string;
  image: string;
  version: string | null;
  exitCode: number | null;
  outputSha256: string | null;
}
interface Input {
  cli: string;
  executable: unknown;
  image: string;
  docker: DockerPort;
  journal: ResourceJournal;
  containers: ContainerReservations;
  signal?: AbortSignal;
  cleanup?: { commandTimeoutMs?: number; totalMs?: number };
  limits?: { timeoutMs?: number; maxOutputBytes?: number };
  inflight?: Inflight;
}

export function hasCliVersionProbe(cli: string): boolean {
  return Object.hasOwn(PROBES, cli);
}

/** An offline measurement held by the observation proof, with its own journalled teardown. */
export async function probeCliVersion(input: Input): Promise<CliVersionProbeEvidence | null> {
  if (!hasCliVersionProbe(input.cli)) return null;
  const probe = PROBES[input.cli as keyof typeof PROBES];
  const started = performance.now();
  const evidence: CliVersionProbeEvidence = {
    failure: null,
    outputBytes: 0,
    durationMs: 0,
    cli: input.cli,
    executable: typeof input.executable === 'string' ? input.executable : '',
    image: input.image,
    version: null,
    exitCode: null,
    outputSha256: null,
  };
  const finish = (): CliVersionProbeEvidence => {
    evidence.durationMs = Math.max(0, performance.now() - started);
    if (evidence.failure) {
      logger.warn(
        {
          cli: input.cli,
          failure: evidence.failure,
          outputSha256: evidence.outputSha256,
          outputBytes: evidence.outputBytes,
        },
        'Benchmark CLI version probe failed',
      );
    }
    return evidence;
  };
  if (
    !IMAGE_ID.test(input.image) ||
    !probe.executables.includes(evidence.executable) ||
    input.signal?.aborted
  ) {
    evidence.failure = input.signal?.aborted ? 'cancelled' : 'invalid_input';
    return finish();
  }
  const timeoutMs = input.limits?.timeoutMs ?? CLI_VERSION_PROBE_MS;
  const maxOutputBytes = input.limits?.maxOutputBytes ?? CLI_VERSION_PROBE_BYTES;
  const stop = makeStop();
  const inflight = input.inflight ?? makeInflight();
  const timer = setTimeout(
    () => stop.abort(new EgressRefusal('egress_deadline', 'version_probe')),
    timeoutMs,
  );
  const onAbort = () => stop.abort(new EgressRefusal('egress_deadline', 'aborted'));
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const docker = bounded(input.docker, timeoutMs, stop, inflight);
  let name: string | undefined;
  let phase: 'create_failed' | 'start_failed' = 'create_failed';
  try {
    const reserving = input.containers.reserve('version-probe');
    inflight.track(reserving);
    name = await Promise.race([reserving, stop.promise]);
    const labels = Object.entries(ownershipLabels(input.journal.identity, 'version-probe')).flatMap(
      ([k, v]) => ['--label', `${k}=${v}`],
    );
    const created = await docker([
      'create',
      '--pull',
      'never',
      '--name',
      name,
      '--network',
      'none',
      ...labels,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=4m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '512m',
      '--pids-limit',
      '64',
      '--user',
      '0:0',
      '--env',
      'HOME=/tmp',
      '--entrypoint',
      evidence.executable,
      input.image,
      ...probe.argv,
    ]);
    const id = created.stdout.trim();
    if (
      created.exitCode !== 0 ||
      created.timedOut ||
      created.outputLimited ||
      !CONTAINER_ID.test(id)
    ) {
      evidence.failure = created.timedOut ? 'timeout' : 'create_failed';
    } else {
      input.containers.created(name, id);
      phase = 'start_failed';
      const result = await docker(['start', '-a', id], { maxOutputBytes });
      evidence.exitCode = result.exitCode;
      const stdout = Buffer.from(result.stdout);
      evidence.outputBytes = stdout.length;
      evidence.outputSha256 = createHash('sha256')
        .update(stdout.subarray(0, maxOutputBytes))
        .digest('hex');
      if (input.signal?.aborted) evidence.failure = 'cancelled';
      else if (result.timedOut || stop.reason()) evidence.failure = 'timeout';
      else if (result.outputLimited || stdout.length > maxOutputBytes)
        evidence.failure = 'oversized';
      else if (result.exitCode !== 0) evidence.failure = 'non_zero_exit';
      else {
        const parsed = probe.format.exec(result.stdout);
        evidence.version = parsed?.[0] === result.stdout ? parsed[1]! : null;
        if (evidence.version === null) evidence.failure = 'format_mismatch';
      }
    }
  } catch {
    evidence.version = null;
    evidence.failure = input.signal?.aborted ? 'cancelled' : stop.reason() ? 'timeout' : phase;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
    // Include a reservation/create that finishes after the deadline; the outer scope retains any unverified intent.
    const cleanup = await teardownEntries(
      input.docker,
      input.journal,
      () => input.journal.entries().filter((e) => e.role === 'version-probe'),
      input.cleanup,
      inflight,
    );
    // Keep the first failure: an unverified cleanup or a late abort must not hide a format change.
    if (cleanup.status !== 'verified-absent') {
      // A valid binary version cannot certify a probe whose owned resource is still unverified.
      evidence.failure ??= 'cleanup_unverified';
      evidence.version = null;
    } else if (input.signal?.aborted) {
      evidence.failure ??= 'cancelled';
      evidence.version = null;
    }
  }
  return finish();
}

export function observedVersionWithProbe(
  stdout: Buffer,
  probe: CliVersionProbeEvidence | null,
  image: string,
): string | null {
  return observedCliVersionOf(stdout) ?? (probe?.image === image ? probe.version : null);
}
