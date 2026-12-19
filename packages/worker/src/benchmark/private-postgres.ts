import { randomBytes } from 'node:crypto';
import { EgressRefusal } from './egress-refusal.js';
import type { EgressTeardown } from './egress-scope.js';
import { ownedCall, type OwnedCallLimits } from './owned-call.js';
import { openSqlRunner, type SqlRunner } from './private-database.js';
import { ownershipLabels, type DockerPort, type ResourceJournal } from './resource-owner.js';

/** One disposable Postgres per observation, started under the PR 4a rules: pinned image, journalled, bounded, exact-id teardown. */

/** Measured on pgvector/pgvector:pg18 (the docker row): every value that the container argv carries. */
export const POSTGRES_USER = '999:999';
export const POSTGRES_MEMORY = '1g';
export const POSTGRES_CPUS = '1';
export const POSTGRES_PIDS_LIMIT = '256';
const TMPFS_BASE = 'rw,nosuid,nodev,noexec';
const TMPFS_OWNER = `uid=${POSTGRES_USER.split(':')[0]},gid=${POSTGRES_USER.split(':')[1]}`;
export const POSTGRES_TMPFS = [
  `/var/lib/postgresql:${TMPFS_BASE},size=384m,${TMPFS_OWNER},mode=0700`,
  `/var/run/postgresql:${TMPFS_BASE},size=16m,${TMPFS_OWNER}`,
  `/tmp:${TMPFS_BASE},size=64m`,
];
export const POSTGRES_READY_MS = 30_000;
export const POSTGRES_POLL_MS = 250;
const POSTGRES_PORT = 5432;
const POSTGRES_ENV = 'POSTGRES_PASSWORD';
const POSTGRES_SETTINGS = [
  'fsync=off',
  'synchronous_commit=off',
  'full_page_writes=off',
  'shared_buffers=64MB',
  'max_connections=50',
];
const LOOPBACK = '127.0.0.1';
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const DOCKER_ID = /^[0-9a-f]{64}$/;
const TMPFS_TARGETS: ReadonlySet<string> = new Set(POSTGRES_TMPFS.map((t) => t.split(':')[0]!));

export type PrivatePostgresCode =
  | 'postgres_image_unpinned'
  | 'postgres_image_missing'
  | 'postgres_image_volumes'
  | 'postgres_start_failed'
  | 'postgres_binding'
  | 'postgres_unready'
  | 'postgres_deadline';

/** The code is the contract. Never carries the password or the admin url. */
export class PrivatePostgresFailure extends Error {
  readonly proofDetail = 'store_unreachable' as const;
  constructor(
    readonly code: PrivatePostgresCode,
    readonly cleanup: EgressTeardown,
  ) {
    super(code);
    this.name = 'PrivatePostgresFailure';
  }
}

class Refusal extends Error {
  constructor(readonly code: PrivatePostgresCode) {
    super(code);
  }
}

export interface PrivatePostgres {
  id: string;
  name: string;
  port: number;
  endpoint: { host: '127.0.0.1'; port: number };
  /** Carries the generated password: a secret. */
  adminUrl: string;
  teardown(): Promise<EgressTeardown>;
}

export interface PrivatePostgresInput {
  docker: DockerPort;
  journal: ResourceJournal;
  image: string;
  signal?: AbortSignal;
  limits?: OwnedCallLimits & {
    readyMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
  };
  connect?: (url: string) => Promise<SqlRunner>;
  random?: (bytes: number) => string;
}

interface PortBinding {
  HostIp?: unknown;
  HostPort?: unknown;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const ok = (r: Awaited<ReturnType<DockerPort>>): boolean => r.exitCode === 0 && !r.timedOut;

export async function startPrivatePostgres(input: PrivatePostgresInput): Promise<PrivatePostgres> {
  const { journal, image } = input;
  const limits = input.limits ?? {};
  const random = input.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const connect = input.connect ?? openSqlRunner;
  const call = ownedCall({
    docker: input.docker,
    journal,
    signal: input.signal,
    limits,
  });
  const { docker, stage } = call;
  try {
    if (!IMAGE_ID.test(image)) throw new Refusal('postgres_image_unpinned');
    const id = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
    if (!ok(id)) throw new Refusal('postgres_image_missing');
    if (id.stdout.trim() !== image) throw new Refusal('postgres_image_unpinned');
    // A VOLUME no tmpfs covers makes docker create an anonymous, unlabelled volume at run.
    const volumes = await docker([
      'image',
      'inspect',
      image,
      '--format',
      '{{json .Config.Volumes}}',
    ]);
    if (!ok(volumes)) throw new Refusal('postgres_image_missing');
    const declared = parse(volumes.stdout);
    if (declared !== null && !record(declared)) throw new Refusal('postgres_image_volumes');
    if (Object.keys(record(declared) ?? {}).some((path) => !TMPFS_TARGETS.has(path))) {
      throw new Refusal('postgres_image_volumes');
    }

    const name = `${journal.identity.installId}-postgres-${random(16)}`;
    const password = random(24);
    // A journal write creates no docker object, so a hung one must not hold the teardown (untracked).
    await stage(() => journal.intend('container', name, 'postgres'), { track: false });
    const labels = Object.entries(ownershipLabels(journal.identity, 'postgres')).flatMap(
      ([k, v]) => ['--label', `${k}=${v}`],
    );
    const run = await docker(
      [
        'run',
        '-d',
        '--pull',
        'never',
        '--name',
        name,
        ...labels,
        '--read-only',
        '--user',
        POSTGRES_USER,
        '--memory',
        POSTGRES_MEMORY,
        '--cpus',
        POSTGRES_CPUS,
        '--pids-limit',
        POSTGRES_PIDS_LIMIT,
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges:true',
        ...POSTGRES_TMPFS.flatMap((t) => ['--tmpfs', t]),
        '-p',
        `${LOOPBACK}::${POSTGRES_PORT}`,
        '-e',
        POSTGRES_ENV,
        image,
        'postgres',
        ...POSTGRES_SETTINGS.flatMap((s) => ['-c', s]),
      ],
      { env: { [POSTGRES_ENV]: password } },
    );
    const containerId = run.stdout.trim();
    if (!ok(run) || !DOCKER_ID.test(containerId)) throw new Refusal('postgres_start_failed');
    await stage(() => journal.created(name, containerId), { track: false });

    const inspected = await docker([
      'inspect',
      '--format',
      '{{json .NetworkSettings.Ports}}',
      containerId,
    ]);
    const bindings = record(parse(inspected.stdout))?.[`${POSTGRES_PORT}/tcp`];
    const binding = (Array.isArray(bindings) && bindings.length === 1 ? bindings[0] : undefined) as
      PortBinding | undefined;
    const port = typeof binding?.HostPort === 'string' ? Number(binding.HostPort) : NaN;
    if (!ok(inspected) || binding?.HostIp !== LOOPBACK || !Number.isInteger(port)) {
      throw new Refusal('postgres_binding');
    }

    const adminUrl = `postgres://postgres:${encodeURIComponent(password)}@${LOOPBACK}:${port}/postgres`;
    await waitReady(call, connect, adminUrl, limits);
    return {
      id: containerId,
      name,
      port,
      endpoint: { host: LOOPBACK, port },
      adminUrl,
      teardown: call.freeze(),
    };
  } catch (e) {
    const code: PrivatePostgresCode =
      e instanceof Refusal
        ? e.code
        : e instanceof EgressRefusal && e.code === 'egress_deadline'
          ? 'postgres_deadline'
          : 'postgres_start_failed';
    throw new PrivatePostgresFailure(code, await call.teardown());
  } finally {
    call.end();
  }
}

async function waitReady(
  call: ReturnType<typeof ownedCall>,
  connect: (url: string) => Promise<SqlRunner>,
  url: string,
  limits: NonNullable<PrivatePostgresInput['limits']>,
): Promise<void> {
  const pollMs = limits.pollMs ?? POSTGRES_POLL_MS;
  let timer: NodeJS.Timeout | undefined;
  let t: NodeJS.Timeout | undefined;
  // Every probe and every sleep is raced against this, so one that hangs or runs long cannot outlast readyMs.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Refusal('postgres_unready')),
      limits.readyMs ?? POSTGRES_READY_MS,
    );
  });
  deadline.catch(() => undefined);
  // The runner is ended by the attempt itself, so a connect that settles after the stage was abandoned is still closed.
  const attempt = async (): Promise<boolean> => {
    let runner: SqlRunner | undefined;
    try {
      runner = await connect(url);
      await runner.unsafe('SELECT 1');
      return true;
    } catch {
      return false;
    } finally {
      await runner?.end().catch(() => undefined);
    }
  };
  const sleep = (): Promise<void> =>
    call.stage(
      () =>
        limits.sleep?.(pollMs) ??
        new Promise<void>((done) => {
          t = setTimeout(done, pollMs);
        }),
      { track: false },
    );
  try {
    for (;;) {
      if (await Promise.race([call.stage(attempt, { track: false }), deadline])) return;
      await Promise.race([sleep(), deadline]);
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(t);
  }
}
