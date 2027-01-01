import { randomBytes } from 'node:crypto';
import { SANDBOX_GID, SANDBOX_UID } from '../sandbox/sandbox-identity.js';
import { shellQuote } from '../sandbox/shell-quote.js';
import { ownershipLabels, type DockerPort, type ResourceJournal } from './resource-owner.js';

export const LEASE_LABEL = 'haive.benchmark.lease';
export const HELPER_IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
export const EXIT = {
  notNewer: 3,
  absent: 4,
  notRegular: 5,
  emptyHome: 6,
  homeAbsent: 7,
  sourceChanged: 8,
} as const;

export const BROKER_REFUSAL_CODES = [
  'ref_malformed',
  'ref_unknown',
  'observation_mismatch',
  'cli_mismatch',
  'auth_mode_mismatch',
  'routing_malformed',
  'routing_mismatch',
  'lock_held',
  'blocked',
  'registry_invalid',
  'secret_missing',
  'secret_exposed',
  'secret_blank',
  'secret_placeholder',
  'secret_ambiguous',
  'secret_name_forbidden',
  'helper_failed',
  'seal_unavailable',
  'lease_mismatch',
] as const;
export type BrokerRefusalCode = (typeof BROKER_REFUSAL_CODES)[number];

export class BrokerRefusal extends Error {
  constructor(readonly code: BrokerRefusalCode) {
    super(`credential broker refused: ${code}`);
    this.name = 'BrokerRefusal';
  }
}

/** A docker volume name that can never read as a bind path or an option. */
export const PLAIN_VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const HELPER_TIMEOUT_MS = 60_000;
const PS_TIMEOUT_MS = 15_000;
const HELPER_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'] as const;
const OWNER = `${SANDBOX_UID}:${SANDBOX_GID}`;

/** The scripts mount the credential-bearing side `:ro` at /src; only /dst is ever written. */
export const scripts = {
  chown: `chown ${OWNER} /dst`,
  /** Prints the copy, which the broker takes its output seal from. */
  copyIn: (rel: string, allowEmpty = false): string => {
    const f = shellQuote(`/src/${rel}`);
    const t = `${shellQuote(`/dst/${rel}.tmp.`)}$$`;
    const d = shellQuote(`/dst/${rel}`);
    return (
      `set -e; f=${f}; if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then exit ${EXIT.notRegular}; fi; ` +
      `[ -f "$f" ] || exit ${EXIT.absent}; ` +
      (allowEmpty ? '' : `[ -s "$f" ] || exit ${EXIT.emptyHome}; `) +
      `chown ${OWNER} /dst; t=${t}; ` +
      `install -m 600 -o ${SANDBOX_UID} -g ${SANDBOX_GID} "$f" "$t"; mv "$t" ${d}; cat ${d}`
    );
  },
  /** Validate all home names before the first carry writes a source name.
   * The carry-check comment lets FakeDocker classify this script in unit tests. */
  checkCarry: (rel: string, allowEmpty = false): string =>
    `# carry-check\nf=${shellQuote(`/src/${rel}`)}; ` +
    `if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then exit ${EXIT.emptyHome}; fi; ` +
    `[ -e "$f" ] || exit ${EXIT.homeAbsent}; ` +
    (allowEmpty ? '' : `[ -s "$f" ] || exit ${EXIT.emptyHome}; `) +
    'exit 0',
  /** busybox -nt has one-second resolution, so a same-second rewrite with other content must still carry. */
  carry: (rel: string, id: string, allowEmpty = false, preFp?: string): string =>
    `set -e; f=${shellQuote(`/src/${rel}`)}; d=${shellQuote(`/dst/${rel}`)}; ` +
    `if [ -L "$d" ] || { [ -e "$d" ] && [ ! -f "$d" ]; }; then exit ${EXIT.notRegular}; fi; ` +
    `if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then exit ${EXIT.emptyHome}; fi; ` +
    `[ -e "$f" ] || exit ${EXIT.homeAbsent}; ` +
    (allowEmpty ? '' : `[ -s "$f" ] || exit ${EXIT.emptyHome}; `) +
    (preFp === undefined
      ? ''
      : `now=absent; if [ -f "$d" ]; then now=$(md5sum "$d" | cut -c1-32); fi; ` +
        `[ "$now" = ${shellQuote(preFp)} ] || exit ${EXIT.sourceChanged}; `) +
    `if [ -e "$d" ]; then if cmp -s "$f" "$d" || [ "$d" -nt "$f" ]; then exit ${EXIT.notNewer}; fi; fi; ` +
    `t=${shellQuote(`/dst/${rel}.haive-tmp-${id}`)}; trap 'rm -f -- "$t"' EXIT; ` +
    `cp "$f" "$t"; chown ${OWNER} "$t"; chmod 600 "$t"; mv "$t" "$d"`,
  fingerprint: (rel: string): string =>
    `f=${shellQuote(`/src/${rel}`)}; if [ -f "$f" ]; then md5sum "$f" | cut -c1-32; else echo absent; fi`,
};

export interface Helper {
  docker: DockerPort;
  journal: ResourceJournal;
  imageId: string;
  leaseId: string;
}

/** Runs one throwaway root helper, journalled by name before the run. `exitCode` is null when docker gave no answer. */
export async function runHelper(
  h: Helper,
  script: string,
  mounts: { src?: string; dst?: string },
): Promise<{ exitCode: number | null; stdout: string }> {
  for (const m of [mounts.src, mounts.dst]) {
    if (m !== undefined && !PLAIN_VOLUME_NAME.test(m)) throw new BrokerRefusal('helper_failed');
  }
  const name = `${h.journal.identity.installId}-credhelper-${randomBytes(8).toString('hex')}`;
  await h.journal.intend('container', name, 'credhelper');
  const labels = ownershipLabels(h.journal.identity, 'credhelper', { [LEASE_LABEL]: h.leaseId });
  const args = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--network',
    'none',
    '--user',
    '0',
    '--name',
    name,
    // The copy helper prints a login file: the daemon must not keep it.
    '--log-driver',
    'none',
    ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
    '--cap-drop',
    'ALL',
    ...HELPER_CAPS.flatMap((c) => ['--cap-add', c]),
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--pids-limit',
    '64',
    '--memory',
    '128m',
    '--entrypoint',
    'sh',
    ...(mounts.src ? ['-v', `${mounts.src}:/src:ro`] : []),
    ...(mounts.dst ? ['-v', `${mounts.dst}:/dst`] : []),
    h.imageId,
    '-c',
    script,
  ];
  const r = await h.docker(args, { timeoutMs: HELPER_TIMEOUT_MS }).catch(() => undefined);
  await h.journal.created(name);
  if (!r || r.timedOut || r.outputLimited) {
    await h.docker(['rm', '-f', name], { timeoutMs: PS_TIMEOUT_MS }).catch(() => undefined);
    return { exitCode: null, stdout: '' };
  }
  return { exitCode: r.exitCode, stdout: r.stdout };
}

/** `gone` only on successful, parsed, empty listings of every state; any doubt is `unknown`. */
export async function writersGone(
  docker: DockerPort,
  homes: readonly string[],
  leaseId: string,
): Promise<'gone' | 'alive' | 'unknown'> {
  let unknown = false;
  for (const filter of [...homes.map((v) => `volume=${v}`), `label=${LEASE_LABEL}=${leaseId}`]) {
    const r = await docker(
      ['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}\t{{.Names}}'],
      { timeoutMs: PS_TIMEOUT_MS },
    ).catch(() => undefined);
    if (!r || r.exitCode !== 0 || r.timedOut) {
      unknown = true;
      continue;
    }
    const lines = r.stdout.split('\n').filter((l) => l !== '');
    if (lines.some((l) => l.split('\t').length !== 2)) unknown = true;
    else if (lines.length > 0) return 'alive';
  }
  return unknown ? 'unknown' : 'gone';
}
