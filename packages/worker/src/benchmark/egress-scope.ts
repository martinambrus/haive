import { isIPv4 } from 'node:net';
import { OWNED_CLEANUP_TIMEOUT_MS, OWNED_LOCAL_DEADLINE_MS } from '../sandbox/owned-container.js';
import { EgressRefusal } from './egress-refusal.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedNetwork,
  ownershipLabels,
  type ContainerReservations,
  type DockerPort,
  type JournalEntry,
} from './resource-owner.js';

export const GATEWAY_PORT = 3128;
export const GATEWAY_ENTRYPOINT = '/bin/sh';
export const GATEWAY_SCRIPT =
  'printf "%s\\n" "$HAIVE_SQUID_CONF" > /tmp/squid.conf && exec squid -N -d 1 -f /tmp/squid.conf';
/** The image's squid account (proxy). Measured: it runs with no capabilities at all. */
export const GATEWAY_USER = '13:13';
export const GATEWAY_ENV = 'HAIVE_SQUID_CONF';

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_MS = OWNED_LOCAL_DEADLINE_MS;
/** The production gateway's readiness defaults (sandbox/egress-gateway.ts), copied: that module spawns docker itself. */
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 250;
const LOOPBACK_BYPASS = ['localhost', '127.0.0.1', '::1'];
const EXTRA_HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const DOCKER_ID = /^[0-9a-f]{64}$/;
const READY_PROBE = ['bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${GATEWAY_PORT}`];
const [GATEWAY_UID, GATEWAY_GID] = GATEWAY_USER.split(':');
const TMPFS_BASE = 'rw,noexec,nosuid,size=16m';
const TMPFS = [
  `/tmp:${TMPFS_BASE}`,
  ...['/var/log/squid', '/var/spool/squid'].map(
    (path) => `${path}:${TMPFS_BASE},uid=${GATEWAY_UID},gid=${GATEWAY_GID}`,
  ),
];

export type Inspected = Record<string, unknown>;

export interface EgressTeardown {
  status: 'verified-absent' | 'egress_cleanup_unverified';
  removed: string[];
  unverified: string[];
}

export interface EgressScope {
  network: { id: string; name: string };
  upstream: { id: string; name: string };
  gateway: { id: string; name: string; address: string };
  proxyEnv: Record<string, string>;
  inspect: { network: Inspected; upstream: Inspected; gateway: Inspected };
  teardown(): Promise<EgressTeardown>;
}

export interface EgressScopeLimits {
  commandTimeoutMs?: number;
  totalMs?: number;
  readyTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  cleanup?: { commandTimeoutMs?: number; totalMs?: number };
}

export interface EgressScopeInput {
  docker: DockerPort;
  journal: ResourceJournal;
  containers: ContainerReservations;
  gatewayImageId: string;
  config: string;
  extraNoProxy?: readonly string[];
  signal?: AbortSignal;
  limits?: EgressScopeLimits;
}

/** The build's original refusal, plus what the teardown of everything it had created found. */
export class EgressBuildFailure extends EgressRefusal {
  constructor(
    original: EgressRefusal,
    readonly cleanup: EgressTeardown,
  ) {
    super(original.code, original.detail, original.proof);
    this.name = 'EgressBuildFailure';
  }
}

export function gatewayProxyEnv(
  address: string,
  extraNoProxy: readonly string[] = [],
): Record<string, string> {
  if (!isIPv4(address)) throw new EgressRefusal('egress_proxy_env_mismatch', 'address');
  if (extraNoProxy.some((h) => !EXTRA_HOST.test(h))) {
    throw new EgressRefusal('egress_proxy_env_mismatch', 'noProxy');
  }
  const url = `http://${address}:${GATEWAY_PORT}`;
  const noProxy = [...LOOPBACK_BYPASS, ...extraNoProxy].join(',');
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

export interface Stop {
  promise: Promise<never>;
  reason(): EgressRefusal | undefined;
  abort(reason: EgressRefusal): void;
}

export function makeStop(): Stop {
  let reject!: (e: EgressRefusal) => void;
  let why: EgressRefusal | undefined;
  const promise = new Promise<never>((_, r) => {
    reject = r;
  });
  promise.catch(() => undefined);
  return {
    promise,
    reason: () => why,
    abort(reason) {
      if (why) return;
      why = reason;
      reject(reason);
    },
  };
}

/** Work a caller gave up on that may still take effect: a teardown waits for it before it lists. */
export interface Inflight {
  track(work: Promise<unknown>): void;
  idle(): Promise<void>;
}

export function makeInflight(): Inflight {
  const pending = new Set<Promise<void>>();
  return {
    track(work) {
      const done: Promise<void> = work
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          pending.delete(done);
        });
      pending.add(done);
    },
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/**
 * Each call is raced against its own timer and the stop signal, so no peer can hold the run. A call
 * the race gave up on is tracked in `inflight` until docker settles it.
 */
export function bounded(
  docker: DockerPort,
  commandTimeoutMs: number,
  stop: Stop,
  inflight?: Inflight,
): DockerPort {
  return async (args, opts) => {
    const stopped = stop.reason();
    if (stopped) throw stopped;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<Awaited<ReturnType<DockerPort>>>((resolve) => {
      timer = setTimeout(
        () => resolve({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
        commandTimeoutMs,
      );
    });
    try {
      const call = docker(args, {
        ...opts,
        timeoutMs: Math.min(opts?.timeoutMs ?? commandTimeoutMs, commandTimeoutMs),
      });
      inflight?.track(call);
      return await Promise.race([call, timeout, stop.promise]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const record = (v: unknown): Inspected | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Inspected) : undefined;

const invalid = (detail: string) => new EgressRefusal('egress_construction_invalid', detail);

export async function inspectOne(docker: DockerPort, args: string[]): Promise<Inspected> {
  const r = await docker(args);
  if (r.exitCode !== 0 || r.timedOut) throw invalid('inspect');
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw invalid('inspect');
  }
  const one = Array.isArray(parsed) && parsed.length === 1 ? record(parsed[0]) : undefined;
  if (!one) throw invalid('inspect');
  return one;
}

export async function teardownEntries(
  docker: DockerPort,
  journal: ResourceJournal,
  entries: JournalEntry[] | (() => JournalEntry[]),
  limits: { commandTimeoutMs?: number; totalMs?: number } = {},
  abandoned?: Inflight,
): Promise<EgressTeardown> {
  const entriesNow = () => (typeof entries === 'function' ? entries() : entries);
  const commandMs = limits.commandTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS;
  const totalMs = limits.totalMs ?? OWNED_LOCAL_DEADLINE_MS;
  const stop = makeStop();
  const timer = setTimeout(
    () => stop.abort(new EgressRefusal('egress_deadline', 'cleanup')),
    totalMs,
  );
  try {
    if (abandoned) await Promise.race([abandoned.idle(), stop.promise]);
    const sub = ResourceJournal.restore(journal.identity, entriesNow());
    await cleanupJournalled(sub, bounded(docker, commandMs, stop), {
      commandTimeoutMs: commandMs,
      totalMs,
    });
    const settled = sub.entries();
    for (const e of settled) {
      try {
        await Promise.race([journal.mark(e.name, e.status, e.id), stop.promise]);
      } catch {
        /* the sub-journal result below is the authority */
      }
    }
    const removed = settled.filter((e) => e.status === 'removed').map((e) => e.name);
    const unverified = settled.filter((e) => e.status !== 'removed').map((e) => e.name);
    return {
      status: unverified.length === 0 ? 'verified-absent' : 'egress_cleanup_unverified',
      removed,
      unverified,
    };
  } catch {
    return {
      status: 'egress_cleanup_unverified',
      removed: [],
      unverified: entriesNow().map((e) => e.name),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function buildEgressScope(input: EgressScopeInput): Promise<EgressScope> {
  const { journal, containers } = input;
  const limits = input.limits ?? {};
  const stop = makeStop();
  const totalTimer = setTimeout(
    () => stop.abort(new EgressRefusal('egress_deadline', 'total')),
    limits.totalMs ?? DEFAULT_TOTAL_MS,
  );
  const onAbort = () => stop.abort(new EgressRefusal('egress_deadline', 'aborted'));
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const inflight = makeInflight();
  const docker = bounded(
    input.docker,
    limits.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    stop,
    inflight,
  );
  const known = new Set(journal.entries().map((e) => e.name));
  const ids = new Map<string, string>();

  const scopeEntries = (): JournalEntry[] =>
    journal
      .entries()
      .filter((e) => !known.has(e.name) && (e.kind === 'network' || e.kind === 'container'))
      .map((e) => (e.id === undefined && ids.has(e.name) ? { ...e, id: ids.get(e.name) } : e));
  // Read when the teardown runs, so an intent an abandoned stage journals late is covered.
  const teardownOf = (entries: () => JournalEntry[]): (() => Promise<EgressTeardown>) => {
    let once: Promise<EgressTeardown> | undefined;
    return () =>
      (once ??= teardownEntries(input.docker, journal, entries, limits.cleanup, inflight));
  };

  const stage = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const stopped = stop.reason();
    if (stopped) throw stopped;
    try {
      const work = fn();
      inflight.track(work);
      return await Promise.race([work, stop.promise]);
    } catch (e) {
      if (e instanceof EgressRefusal) throw e;
      throw new EgressRefusal('egress_network_create_failed', name);
    }
  };
  const ok = (r: Awaited<ReturnType<DockerPort>>): boolean => r.exitCode === 0 && !r.timedOut;

  try {
    if (input.signal?.aborted) onAbort();
    const stopped = stop.reason();
    if (stopped) throw stopped;

    const image = await docker(['image', 'inspect', input.gatewayImageId, '--format', '{{.Id}}']);
    if (!ok(image)) throw new EgressRefusal('egress_image_missing');
    if (image.stdout.trim() !== input.gatewayImageId)
      throw new EgressRefusal('egress_image_unpinned');

    const upstream = await stage('upstream', () =>
      createOwnedNetwork(docker, journal, 'egress-up', { internal: false }),
    );
    ids.set(upstream.name, upstream.id);
    const network = await stage('network', () =>
      createOwnedNetwork(docker, journal, 'egress-in', { inhibitHostAddress: true }),
    );
    ids.set(network.name, network.id);

    const name = await stage('gateway_reserve', () => containers.reserve('gateway'));
    const labels = Object.entries(ownershipLabels(journal.identity, 'gateway')).flatMap(
      ([k, v]) => ['--label', `${k}=${v}`],
    );
    const gatewayId = await stage('gateway_create', async () => {
      const r = await docker([
        'create',
        '--pull',
        'never',
        '--name',
        name,
        '--network',
        network.name,
        ...labels,
        '--read-only',
        '--user',
        GATEWAY_USER,
        ...TMPFS.flatMap((t) => ['--tmpfs', t]),
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        '256m',
        '--pids-limit',
        '128',
        '--ulimit',
        'nofile=4096:4096',
        '--sysctl',
        'net.ipv6.conf.all.disable_ipv6=1',
        '--log-driver',
        'json-file',
        '--log-opt',
        'max-size=1m',
        '--log-opt',
        'max-file=1',
        '--env',
        `${GATEWAY_ENV}=${input.config}`,
        '--entrypoint',
        GATEWAY_ENTRYPOINT,
        input.gatewayImageId,
        '-c',
        GATEWAY_SCRIPT,
      ]);
      const id = r.stdout.trim();
      if (!ok(r) || !DOCKER_ID.test(id)) throw new Error('create');
      return id;
    });
    ids.set(name, gatewayId);
    containers.created(name, gatewayId);

    await stage('gateway_connect', async () => {
      if (!ok(await docker(['network', 'connect', upstream.name, gatewayId])))
        throw new Error('connect');
    });
    await stage('gateway_start', async () => {
      if (!ok(await docker(['start', gatewayId]))) throw new Error('start');
    });

    await waitReady(docker, gatewayId, stop, limits);

    const inspect = {
      network: await inspectOne(docker, ['network', 'inspect', network.id]),
      upstream: await inspectOne(docker, ['network', 'inspect', upstream.id]),
      gateway: await inspectOne(docker, ['inspect', '--type', 'container', gatewayId]),
    };
    const address = record(
      record(record(inspect.gateway.NetworkSettings)?.Networks)?.[network.name],
    )?.IPAddress;
    if (typeof address !== 'string' || !isIPv4(address)) throw invalid('gateway.address');
    const proxyEnv = gatewayProxyEnv(address, input.extraNoProxy);

    const mine = new Set(scopeEntries().map((e) => e.name));
    return {
      network,
      upstream,
      gateway: { id: gatewayId, name, address },
      proxyEnv,
      inspect,
      // The journal is shared with later work (probes, the run's sandbox): own only what this build wrote.
      teardown: teardownOf(() => scopeEntries().filter((e) => mine.has(e.name))),
    };
  } catch (e) {
    const original =
      e instanceof EgressRefusal ? e : new EgressRefusal('egress_network_create_failed');
    const cleanup = await teardownOf(scopeEntries)();
    throw new EgressBuildFailure(original, cleanup);
  } finally {
    clearTimeout(totalTimer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

async function waitReady(
  docker: DockerPort,
  id: string,
  stop: Stop,
  limits: EgressScopeLimits,
): Promise<void> {
  const unready = () => new EgressRefusal('egress_gateway_unready');
  const pollMs = limits.pollMs ?? DEFAULT_POLL_MS;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
  }, limits.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
  const sleep = async (): Promise<void> => {
    if (limits.sleep) {
      await Promise.race([limits.sleep(pollMs), stop.promise]);
      return;
    }
    let t: NodeJS.Timeout | undefined;
    try {
      await Promise.race([new Promise<void>((r) => (t = setTimeout(r, pollMs))), stop.promise]);
    } finally {
      clearTimeout(t);
    }
  };
  try {
    for (;;) {
      const state = await docker(['inspect', '--format', '{{.State.Running}}', id]);
      if (state.exitCode === 0 && !state.timedOut && state.stdout.trim() === 'false')
        throw unready();
      const probe = await docker(['exec', id, ...READY_PROBE]);
      if (probe.exitCode === 0 && !probe.timedOut) return;
      if (expired) throw unready();
      await sleep();
    }
  } finally {
    clearTimeout(timer);
  }
}
