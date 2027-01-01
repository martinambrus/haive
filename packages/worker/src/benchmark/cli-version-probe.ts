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

// Only the measured agy --version format is admitted. Add other CLIs after capturing their output.
export const AGY_VERSION_OUTPUT = /^([0-9]+\.[0-9]+\.[0-9]+)\n$/;
export const CLI_VERSION_PROBE_BYTES = 256;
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

export interface CliVersionProbeEvidence {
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
  const evidence: CliVersionProbeEvidence = {
    cli: input.cli,
    executable: typeof input.executable === 'string' ? input.executable : '',
    image: input.image,
    version: null,
    exitCode: null,
    outputSha256: null,
  };
  if (
    !IMAGE_ID.test(input.image) ||
    !probe.executables.includes(evidence.executable) ||
    input.signal?.aborted
  )
    return evidence;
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
    )
      return evidence;
    input.containers.created(name, id);
    const result = await docker(['start', '-a', id], { maxOutputBytes });
    evidence.exitCode = result.exitCode;
    const stdout = Buffer.from(result.stdout);
    evidence.outputSha256 = createHash('sha256')
      .update(stdout.subarray(0, maxOutputBytes))
      .digest('hex');
    if (
      result.exitCode === 0 &&
      !result.timedOut &&
      !result.outputLimited &&
      !stop.reason() &&
      !input.signal?.aborted &&
      stdout.length <= maxOutputBytes
    ) {
      const parsed = probe.format.exec(result.stdout);
      evidence.version = parsed?.[0] === result.stdout ? parsed[1]! : null;
    }
  } catch {
    evidence.version = null;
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
    if (cleanup.status !== 'verified-absent' || input.signal?.aborted) evidence.version = null;
  }
  return evidence;
}

export function observedVersionWithProbe(
  stdout: Buffer,
  probe: CliVersionProbeEvidence | null,
  image: string,
): string | null {
  return observedCliVersionOf(stdout) ?? (probe?.image === image ? probe.version : null);
}
