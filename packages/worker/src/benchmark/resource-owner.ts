import { randomBytes, randomUUID } from 'node:crypto';
import { CONTAINER_FAMILY, dashPrefix } from '@haive/shared';
import { INSTALL_LABEL } from '@haive/shared/naming';
import type { OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
import { OWNED_CLEANUP_TIMEOUT_MS, OWNED_LOCAL_DEADLINE_MS } from '../sandbox/owned-container.js';
import {
  BENCHMARK_LABEL,
  ResourceRefusal,
  assertBenchmarkInstall,
  assertExistingResourceOwned,
  assertVolumeDevice,
  type OwnerIdentityLike,
} from './resource-guards.js';

export { BENCHMARK_LABEL };

/** Cleanup bounds shared with the owned-container supervisor, one source for both. */
const DEFAULT_COMMAND_TIMEOUT_MS = OWNED_CLEANUP_TIMEOUT_MS;
const DEFAULT_TOTAL_MS = OWNED_LOCAL_DEADLINE_MS;
const LABEL_VERSION = '1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type OwnerIdentity = OwnerIdentityLike;

/** A secret goes through `env` (merged over the port's own command env), never argv. */
export type DockerPort = (
  args: string[],
  opts?: { timeoutMs?: number; maxOutputBytes?: number; env?: Readonly<Record<string, string>> },
) => Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The daemon's record of the run's container shows it started and stopped with this exit code;
   *  absent means unknown, never "not started". */
  started?: boolean;
  /** The port killed the command because its output passed the cap. */
  outputLimited?: boolean;
}>;

const JOURNAL_KINDS = ['container', 'volume', 'network', 'database', 'role'] as const;
const DOCKER_ID = /^[0-9a-f]{64}$/;
const JOURNAL_STATUSES = ['intended', 'created', 'removed', 'unverified', 'refused'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];
export interface JournalEntry {
  kind: JournalKind;
  name: string;
  id?: string;
  role: string;
  status: (typeof JOURNAL_STATUSES)[number];
  /** A database or role entry carries the marker nonce, so a crashed run's objects can be proven ours. */
  nonce?: string;
}

export interface CleanupReport {
  removed: JournalEntry[];
  unverified: JournalEntry[];
  refused: JournalEntry[];
}

export function benchmarkInstallId(observation: string): string {
  return `bench_${observation.replace(/-/g, '').slice(0, 20)}`;
}

export function resolveIdentity(
  input: { owner: string; experiment: string; observation: string },
  liveInstallId: string,
): OwnerIdentity {
  if (!OWNER.test(input.owner)) throw new ResourceRefusal('identity_invalid', 'owner is malformed');
  if (!UUID.test(input.experiment) || !UUID.test(input.observation)) {
    throw new ResourceRefusal('identity_invalid', 'experiment and observation must be uuids');
  }
  const installId = benchmarkInstallId(input.observation);
  assertBenchmarkInstall(installId, liveInstallId);
  return { ...input, installId };
}

export function ownershipLabels(
  identity: OwnerIdentity,
  role: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const labels: Record<string, string> = {
    [BENCHMARK_LABEL.owner]: identity.owner,
    [BENCHMARK_LABEL.experiment]: identity.experiment,
    [BENCHMARK_LABEL.observation]: identity.observation,
    [BENCHMARK_LABEL.role]: role,
    [BENCHMARK_LABEL.version]: LABEL_VERSION,
    [INSTALL_LABEL]: identity.installId,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (k in labels && labels[k] !== v) {
      throw new ResourceRefusal('label_conflict', `label ${k} is reserved`);
    }
    labels[k] = v;
  }
  return labels;
}

/**
 * Every resource this run creates, written down before the create. `intend` fails closed: when
 * `persist` rejects, the entry is dropped and the error rethrown, so nothing is created without a
 * durable record. `created` and `mark` stay best effort, the in-memory list is the authority.
 * Writes run one at a time and each persists the snapshot taken when it runs, so the last write
 * always carries every entry.
 */
export class ResourceJournal {
  private list: JournalEntry[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    readonly identity: OwnerIdentity,
    private readonly persist: (entries: readonly JournalEntry[]) => Promise<void> = async () => {},
  ) {}

  entries(): JournalEntry[] {
    return this.list.map((e) => ({ ...e }));
  }

  /** Loads a journal read back from disk, entry for entry; a malformed shape refuses the whole load. */
  static restore(
    identity: OwnerIdentity,
    entries: unknown,
    persist?: (entries: readonly JournalEntry[]) => Promise<void>,
  ): ResourceJournal {
    if (!Array.isArray(entries)) throw new Error('journal is not a list');
    const list: JournalEntry[] = [];
    for (const raw of entries as unknown[]) {
      const e = raw as Record<string, unknown> | null;
      const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
      if (
        e === null ||
        typeof e !== 'object' ||
        !JOURNAL_KINDS.includes(e.kind as JournalKind) ||
        !JOURNAL_STATUSES.includes(e.status as JournalEntry['status']) ||
        !str(e.name) ||
        !str(e.role) ||
        (e.id !== undefined && !(typeof e.id === 'string' && DOCKER_ID.test(e.id))) ||
        (e.nonce !== undefined && !str(e.nonce)) ||
        list.some((x) => x.name === e.name)
      ) {
        throw new Error('journal entry is malformed');
      }
      const entry: JournalEntry = {
        kind: e.kind as JournalKind,
        name: e.name,
        role: e.role,
        status: e.status as JournalEntry['status'],
      };
      if (e.id !== undefined) entry.id = e.id as string;
      if (e.nonce !== undefined) entry.nonce = e.nonce as string;
      list.push(entry);
    }
    const journal = new ResourceJournal(identity, persist);
    journal.list = list;
    return journal;
  }

  async intend(
    kind: JournalKind,
    name: string,
    role: string,
    extra: { nonce?: string } = {},
  ): Promise<void> {
    if (this.list.some((e) => e.name === name)) throw new Error(`journal entry exists: ${name}`);
    const entry: JournalEntry = { kind, name, role, status: 'intended' };
    if (extra.nonce !== undefined) entry.nonce = extra.nonce;
    this.list.push(entry);
    try {
      await this.write();
    } catch (e) {
      this.list = this.list.filter((x) => x !== entry);
      throw e;
    }
  }

  async created(name: string, id?: string): Promise<void> {
    await this.mark(name, 'created', id);
  }

  async mark(name: string, status: JournalEntry['status'], id?: string): Promise<JournalEntry> {
    const entry = this.list.find((e) => e.name === name);
    if (!entry) throw new Error(`no journal entry: ${name}`);
    entry.status = status;
    if (id !== undefined) entry.id = id;
    await this.flush();
    return { ...entry };
  }

  private async flush(): Promise<void> {
    try {
      await this.write();
    } catch {
      /* best effort */
    }
  }

  private write(): Promise<void> {
    const run = this.chain.then(() => this.persist(this.entries()));
    this.chain = run.catch(() => {});
    return run;
  }
}

/** Same shape as the supervisor's own container name, so cleanup by exact name and prefix agree. */
export function ownedContainerName(
  identity: OwnerIdentity,
  random: () => string = randomUUID,
): string {
  return `${dashPrefix({ HAIVE_INSTALL_ID: identity.installId })}${CONTAINER_FAMILY.cli}-${random()}`;
}

export interface ContainerReservations {
  reserve(role: string): Promise<string>;
  created(name: string, id: string): void;
  cleaned(evidence: OwnedCleanupEvidence): void;
  evidence(): OwnedCleanupEvidence[];
}

/** The owner names and journals each container before the create; supervisor evidence is kept as given. */
export function containerReservations(journal: ResourceJournal): ContainerReservations {
  const cleaned: OwnedCleanupEvidence[] = [];
  return {
    async reserve(role) {
      const name = ownedContainerName(journal.identity);
      await journal.intend('container', name, role);
      return name;
    },
    created(name, id) {
      journal.created(name, id).catch(() => undefined);
    },
    cleaned(evidence) {
      cleaned.push({ ...evidence });
    },
    evidence: () => cleaned.map((e) => ({ ...e })),
  };
}

const labelArgs = (identity: OwnerIdentity, role: string): string[] =>
  Object.entries(ownershipLabels(identity, role)).flatMap(([k, v]) => ['--label', `${k}=${v}`]);

async function create(docker: DockerPort, args: string[]): Promise<string> {
  const r = await docker(args, { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS });
  if (r.exitCode !== 0 || r.timedOut) throw new Error(`docker ${args[0]} ${args[1]} failed`);
  return r.stdout.trim();
}

/** With `bind` the volume is a local-driver bind of an absolute host directory inside `bind.root`; the device is checked before anything is journalled. */
export async function createOwnedVolume(
  docker: DockerPort,
  journal: ResourceJournal,
  role: string,
  opts: {
    bind?: { device: string; root: string };
    /** Wraps each journal write, so a caller can race it apart from the docker call it must still wait for. */
    journalStage?: <T>(write: () => Promise<T>) => Promise<T>;
  } = {},
): Promise<string> {
  if (opts.bind) assertVolumeDevice(opts.bind.device, opts.bind.root);
  const name = `${journal.identity.installId}_${role}_${randomBytes(16).toString('hex')}`;
  const written = opts.journalStage ?? (<T>(write: () => Promise<T>) => write());
  await written(() => journal.intend('volume', name, role));
  const bind = opts.bind
    ? [
        '--driver',
        'local',
        '--opt',
        'type=none',
        '--opt',
        'o=bind',
        '--opt',
        `device=${opts.bind.device}`,
      ]
    : [];
  await create(docker, ['volume', 'create', ...bind, ...labelArgs(journal.identity, role), name]);
  await written(() => journal.created(name));
  return name;
}

/** `inhibitHostAddress` gives the bridge no host-side IPv4 address, so an internal network cannot reach the host through its own gateway. `internal: false` omits `--internal`, for a network the caller proves is reachable only by its own gateway. */
export async function createOwnedNetwork(
  docker: DockerPort,
  journal: ResourceJournal,
  role: string,
  opts: { inhibitHostAddress?: boolean; internal?: boolean } = {},
): Promise<{ name: string; id: string }> {
  const name = `${journal.identity.installId}-${role}-${randomBytes(16).toString('hex')}`;
  await journal.intend('network', name, role);
  const id = await create(docker, [
    'network',
    'create',
    ...(opts.internal === false ? [] : ['--internal']),
    ...(opts.inhibitHostAddress ? ['--opt', 'com.docker.network.bridge.inhibit_ipv4=true'] : []),
    ...labelArgs(journal.identity, role),
    name,
  ]);
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('docker network create returned no id');
  await journal.created(name, id);
  return { name, id };
}

const FORMAT_LABELS = [
  INSTALL_LABEL,
  BENCHMARK_LABEL.owner,
  BENCHMARK_LABEL.experiment,
  BENCHMARK_LABEL.observation,
];
const labelFormat = (head: string): string =>
  [head, ...FORMAT_LABELS.map((k) => `{{.Label "${k}"}}`)].join('\t');

interface Row {
  id: string;
  name: string;
  labels: Record<string, string>;
}

/**
 * Remove every journalled resource by its exact id (volumes: exact name), one docker command at a
 * time. Only a successful, parsed listing proves anything: every other outcome is unknown and the
 * entry stays `unverified`. With `limits.role` only the entries of that role are settled, the rest
 * are neither listed nor touched. With `limits.removedWithoutId` an entry already `removed` that never
 * had a docker id is settled again, since its create may have landed after that proof. Never throws.
 */
export async function cleanupJournalled(
  journal: ResourceJournal,
  docker: DockerPort,
  limits: {
    commandTimeoutMs?: number;
    totalMs?: number;
    now?: () => number;
    role?: string;
    removedWithoutId?: boolean;
  } = {},
): Promise<CleanupReport> {
  const now = limits.now ?? (() => performance.now());
  const startedAt = now();
  const totalMs = limits.totalMs ?? DEFAULT_TOTAL_MS;
  const commandMs = limits.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const report: CleanupReport = { removed: [], unverified: [], refused: [] };

  /** The command's result, or undefined when the budget is spent or docker rejected. */
  const run = async (args: string[]) => {
    const left = totalMs - (now() - startedAt);
    if (left <= 0) return undefined;
    try {
      return await docker(args, { timeoutMs: Math.min(commandMs, left) });
    } catch {
      return undefined;
    }
  };

  /** Exact matches of a successful listing, or undefined when the listing proves nothing. */
  const list = async (e: JournalEntry): Promise<Row[] | undefined> => {
    const byName = e.kind === 'volume' || e.id === undefined;
    const key = byName ? e.name : e.id;
    const args =
      e.kind === 'container'
        ? ['ps', '-a', '--no-trunc', '--filter', byName ? `name=^/${key}$` : `id=${key}`]
        : e.kind === 'network'
          ? ['network', 'ls', '--no-trunc', '--filter', byName ? `name=^${key}$` : `id=${key}`]
          : ['volume', 'ls', '--filter', `name=${key}`];
    const format = labelFormat(
      e.kind === 'volume'
        ? '{{.Name}}\t{{.Name}}'
        : `{{.ID}}\t{{.${e.kind === 'network' ? 'Name' : 'Names'}}}`,
    );
    const r = await run([...args, '--format', format]);
    if (!r || r.exitCode !== 0 || r.timedOut) return undefined;
    const rows: Row[] = [];
    for (const line of r.stdout.split('\n')) {
      if (line === '') continue;
      const c = line.split('\t');
      if (c.length !== 6) return undefined;
      rows.push({
        id: c[0]!,
        name: c[1]!,
        labels: {
          [INSTALL_LABEL]: c[2]!,
          [BENCHMARK_LABEL.owner]: c[3]!,
          [BENCHMARK_LABEL.experiment]: c[4]!,
          [BENCHMARK_LABEL.observation]: c[5]!,
        },
      });
    }
    return rows.filter((row) => (byName ? row.name === key : row.id === key));
  };

  const owns = (row: Row, e: JournalEntry): boolean => {
    if (e.kind !== 'volume' && row.name !== e.name) return false;
    try {
      assertExistingResourceOwned(row, journal.identity);
      return true;
    } catch {
      return false;
    }
  };

  const settle = async (
    e: JournalEntry,
  ): Promise<{ status: JournalEntry['status']; id?: string }> => {
    const before = await list(e);
    if (!before) return { status: 'unverified' };
    if (before.length === 0) return { status: 'removed' };
    if (before.length > 1) return { status: 'unverified' };
    if (!owns(before[0]!, e)) return { status: 'refused' };
    const id = e.kind === 'volume' ? undefined : before[0]!.id;
    await run(
      e.kind === 'container'
        ? ['rm', '-f', '-v', id!]
        : e.kind === 'network'
          ? ['network', 'rm', id!]
          : ['volume', 'rm', e.name],
    );
    return { status: (await list(e))?.length === 0 ? 'removed' : 'unverified', id };
  };

  try {
    const order: JournalKind[] = ['container', 'network', 'volume'];
    for (const kind of order) {
      for (const e of journal
        .entries()
        .filter(
          (x) =>
            x.kind === kind &&
            (x.status !== 'removed' || (limits.removedWithoutId === true && x.id === undefined)) &&
            (limits.role === undefined || x.role === limits.role),
        )) {
        const { status, id } = await settle(e);
        const done = await journal.mark(e.name, status, e.id === undefined ? id : undefined);
        report[
          status === 'removed' ? 'removed' : status === 'refused' ? 'refused' : 'unverified'
        ].push(done);
      }
    }
  } catch {
    /* cleanup never throws; whatever was not settled stays in the journal */
  }
  return report;
}
