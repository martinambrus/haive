import { randomBytes } from 'node:crypto';
import { OWNED_CLEANUP_TIMEOUT_MS } from '../sandbox/owned-container.js';
import { EgressRefusal } from './egress-refusal.js';
import {
  bounded,
  inspectOne,
  makeStop,
  type EgressTeardown,
  type Inspected,
} from './egress-scope.js';
import { ownedCall, type OwnedCallLimits } from './owned-call.js';
import type { LexicalCorpus } from './payloads.js';
import {
  RETRIEVAL_ALIAS,
  RETRIEVAL_IMAGE_USER,
  RETRIEVAL_STORE_ALIAS,
  RETRIEVAL_URL,
  retrievalEnv,
} from './retrieval-config.js';
import { mintRetrievalToken } from './retrieval-service.js';
import type { RetrievalStore } from './retrieval-store.js';
import {
  createOwnedNetwork,
  ownershipLabels,
  type DockerPort,
  type ResourceJournal,
} from './resource-owner.js';
import type { ProofRefusalDetail } from './run.js';

/** The retrieval service in its own container: on the observation network by alias, on a store network shared only with the PG. */

const STORE_PORT = 5432;
const READY_MS = 30_000;
const POLL_MS = 250;
const DETACH_MS = 30_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const DOCKER_ID = /^[0-9a-f]{64}$/;
const INHIBIT = 'com.docker.network.bridge.inhibit_ipv4';
const READY_PROBE = ['node', '/app/retrieval.mjs', '--ready'];
const HARDENING = [
  '--read-only',
  ...['--user', RETRIEVAL_IMAGE_USER, '--cap-drop', 'ALL'],
  ...['--security-opt', 'no-new-privileges:true', '--memory', '512m', '--cpus', '1'],
  ...['--pids-limit', '128', '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m'],
  ...['--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--log-driver', 'json-file'],
  ...['--log-opt', 'max-size=1m', '--log-opt', 'max-file=1'],
];

const PROOF = {
  retrieval_image_missing: 'image_mismatch',
  retrieval_image_unpinned: 'image_mismatch',
  retrieval_proxy_env: 'proxy_env_mismatch',
  retrieval_store_failed: 'store_unreachable',
  retrieval_network_failed: 'network_create_failed',
  retrieval_create_failed: 'network_create_failed',
  retrieval_connect_failed: 'network_create_failed',
  retrieval_start_failed: 'network_create_failed',
  retrieval_deadline: 'network_create_failed',
  retrieval_unready: 'store_unreachable',
  retrieval_not_isolated: 'network_not_isolated',
  retrieval_member_set: 'member_set_mismatch',
} as const satisfies Record<string, ProofRefusalDetail>;
export type RetrievalScopeCode = keyof typeof PROOF;
export const RETRIEVAL_SCOPE_CODES = Object.keys(PROOF) as RetrievalScopeCode[];

/** The code is the contract. Never carries a secret, a docker message or an inspect field value. */
export class RetrievalScopeFailure extends Error {
  readonly proofDetail: ProofRefusalDetail;
  constructor(
    readonly code: RetrievalScopeCode,
    readonly cleanup: EgressTeardown,
  ) {
    super(code);
    this.name = 'RetrievalScopeFailure';
    this.proofDetail = PROOF[code];
  }
}

class Refusal extends Error {
  constructor(readonly code: RetrievalScopeCode) {
    super(code);
  }
}

export interface RetrievalScope {
  url: string;
  alias: string;
  container: { id: string; name: string };
  network: { id: string; name: string };
  inspect: { network: Inspected; container: Inspected };
  /** The token is a secret: minted on demand from a key this scope never returns. */
  delivery(ttlSeconds: number): { url: string; token: string };
  teardown(): Promise<EgressTeardown>;
}

export interface RetrievalScopeInput {
  docker: DockerPort;
  journal: ResourceJournal;
  image: string;
  network: { id: string; name: string };
  /** The proven egress scope's: it must already bypass the proxy for the alias. */
  proxyEnv: Readonly<Record<string, string>>;
  postgres: { id: string; name: string };
  provision: () => Promise<Pick<RetrievalStore, 'password' | 'storeUrl'>>;
  repositoryId: string;
  settings: LexicalCorpus['settings'];
  taskId: string;
  signal?: AbortSignal;
  limits?: OwnedCallLimits & {
    readyMs?: number;
    pollMs?: number;
    detachMs?: number;
    sleep?: (ms: number) => Promise<void>;
  };
  random?: (bytes: number) => string;
}

const ok = (r: Awaited<ReturnType<DockerPort>>): boolean => r.exitCode === 0 && !r.timedOut;
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const keys = (v: unknown): string[] => Object.keys(record(v) ?? {}).sort();
const sameSet = (found: unknown, want: string[]): boolean =>
  JSON.stringify(keys(found)) === JSON.stringify([...want].sort());
const empty = (v: unknown): boolean =>
  v == null || (Array.isArray(v) && v.length === 0) || (!!record(v) && keys(v).length === 0);
const listed = (v: unknown, one: string): boolean => Array.isArray(v) && v.includes(one);
const bypasses = (list: string | undefined): boolean =>
  (list ?? '').split(',').some((host) => host.trim() === RETRIEVAL_ALIAS);
const isDeadline = (e: unknown): boolean =>
  e instanceof EgressRefusal && e.code === 'egress_deadline';

/** Maps whatever `fn` throws to `code`, except an already classified refusal and the stop's deadline. */
async function step<T>(code: RetrievalScopeCode, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Refusal || isDeadline(e)) throw e;
    throw new Refusal(code);
  }
}

export async function buildRetrievalScope(input: RetrievalScopeInput): Promise<RetrievalScope> {
  const { journal, image, network: observation, postgres } = input;
  const limits = input.limits ?? {};
  const random = input.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const call = ownedCall({ docker: input.docker, journal, signal: input.signal, limits });
  const { docker, stage } = call;
  const signingKey = random(32);
  let store: { id: string; name: string } | undefined;
  let frozen: (() => Promise<EgressTeardown>) | undefined;
  let torn: Promise<EgressTeardown> | undefined;

  // The store network holds the PG's leg, and docker will not remove a network with an endpoint.
  const release = async (): Promise<EgressTeardown> => {
    if (store) {
      let timer: NodeJS.Timeout | undefined;
      const gave = new Promise<void>((done) => {
        timer = setTimeout(done, limits.detachMs ?? DETACH_MS);
      });
      await Promise.race([call.settled(), gave]);
      clearTimeout(timer);
      const cleanup = bounded(
        input.docker,
        limits.cleanup?.commandTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS,
        makeStop(),
      );
      await cleanup(['network', 'disconnect', '--force', store.id, postgres.id]).catch(
        () => undefined,
      );
    }
    return (frozen ?? call.teardown)();
  };
  const teardown = (): Promise<EgressTeardown> => (torn ??= release());

  try {
    if (!IMAGE_ID.test(image)) throw new Refusal('retrieval_image_unpinned');
    if (!bypasses(input.proxyEnv.NO_PROXY) || !bypasses(input.proxyEnv.no_proxy)) {
      throw new Refusal('retrieval_proxy_env');
    }
    if (![observation.id, postgres.id].every((id) => DOCKER_ID.test(id))) {
      throw new Refusal('retrieval_network_failed');
    }
    if (input.taskId === '') throw new Refusal('retrieval_create_failed');

    await step('retrieval_image_missing', async () => {
      const r = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
      if (!ok(r)) throw new Error('inspect');
      if (r.stdout.trim() !== image) throw new Refusal('retrieval_image_unpinned');
    });
    const provisioned = await step('retrieval_store_failed', () => stage(() => input.provision()));
    const s = await step('retrieval_network_failed', () =>
      stage(() => createOwnedNetwork(docker, journal, 'rag-store', { inhibitHostAddress: true })),
    );
    store = s;

    const name = `${journal.identity.installId}-retrieval-${random(16)}`;
    const id = await step('retrieval_create_failed', async () => {
      const env = retrievalEnv({
        storeUrl: provisioned.storeUrl({ host: RETRIEVAL_STORE_ALIAS, port: STORE_PORT }),
        storePassword: provisioned.password,
        signingKey,
        taskId: input.taskId,
        repositoryId: input.repositoryId,
        settings: input.settings,
      });
      await stage(() => journal.intend('container', name, 'retrieval'), { track: false });
      const labels = Object.entries(ownershipLabels(journal.identity, 'retrieval')).flatMap(
        ([k, v]) => ['--label', `${k}=${v}`],
      );
      const r = await docker(
        [
          ...['create', '--pull', 'never', '--name', name],
          ...['--network', observation.name, '--network-alias', RETRIEVAL_ALIAS],
          ...labels,
          ...HARDENING,
          ...Object.keys(env).flatMap((n) => ['-e', n]),
          image,
        ],
        { env },
      );
      const created = r.stdout.trim();
      if (!ok(r) || !DOCKER_ID.test(created)) throw new Error('create');
      await stage(() => journal.created(name, created), { track: false });
      return created;
    });

    await step('retrieval_connect_failed', async () => {
      const legs = [
        ['network', 'connect', s.name, id],
        ['network', 'connect', '--alias', RETRIEVAL_STORE_ALIAS, s.name, postgres.id],
      ];
      for (const args of legs) if (!ok(await docker(args))) throw new Error('connect');
    });
    await step('retrieval_start_failed', async () => {
      if (!ok(await docker(['start', id]))) throw new Error('start');
    });
    await step('retrieval_unready', () => waitReady(call, id, limits));
    const inspect = await verify(docker, { ...input, s, id });

    frozen = call.freeze();
    return {
      url: RETRIEVAL_URL,
      alias: RETRIEVAL_ALIAS,
      container: { id, name },
      network: s,
      inspect,
      delivery: (ttlSeconds) => ({
        url: RETRIEVAL_URL,
        token: mintRetrievalToken({ signingKey, taskId: input.taskId, ttlSeconds }),
      }),
      teardown,
    };
  } catch (e) {
    const code: RetrievalScopeCode =
      e instanceof Refusal
        ? e.code
        : isDeadline(e)
          ? 'retrieval_deadline'
          : 'retrieval_create_failed';
    throw new RetrievalScopeFailure(code, await teardown());
  } finally {
    call.end();
  }
}

async function waitReady(
  call: ReturnType<typeof ownedCall>,
  id: string,
  limits: NonNullable<RetrievalScopeInput['limits']>,
): Promise<void> {
  const pollMs = limits.pollMs ?? POLL_MS;
  let timer: NodeJS.Timeout | undefined;
  let t: NodeJS.Timeout | undefined;
  // Every probe and every sleep is raced against this, so one that hangs cannot outlast readyMs.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Refusal('retrieval_unready')), limits.readyMs ?? READY_MS);
  });
  deadline.catch(() => undefined);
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
      const state = await Promise.race([
        call.docker(['inspect', '--format', '{{.State.Running}}', id]),
        deadline,
      ]);
      if (ok(state) && state.stdout.trim() === 'false') throw new Refusal('retrieval_unready');
      const ready = await Promise.race([call.docker(['exec', id, ...READY_PROBE]), deadline]);
      if (ok(ready)) return;
      await Promise.race([sleep(), deadline]);
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(t);
  }
}

/** Reads the live objects back: the proof is what docker reports, never what this build asked for. */
async function verify(
  docker: DockerPort,
  i: RetrievalScopeInput & { s: { id: string; name: string }; id: string },
): Promise<RetrievalScope['inspect']> {
  return step('retrieval_not_isolated', async () => {
    const net = await inspectOne(docker, ['network', 'inspect', i.s.id]);
    const labels = record(net.Labels) ?? {};
    const labelled = Object.entries(ownershipLabels(i.journal.identity, 'rag-store')).every(
      ([k, v]) => labels[k] === v,
    );
    if (
      net.Internal !== true ||
      record(net.Options)?.[INHIBIT] !== 'true' ||
      net.EnableIPv6 !== false ||
      !labelled
    ) {
      throw new Refusal('retrieval_not_isolated');
    }
    if (!sameSet(net.Containers, [i.id, i.postgres.id])) throw new Refusal('retrieval_member_set');

    const c = await inspectOne(docker, ['inspect', '--type', 'container', i.id]);
    const host = record(c.HostConfig);
    const nets = record(record(c.NetworkSettings)?.Networks);
    if (c.Image !== i.image) throw new Refusal('retrieval_image_unpinned');
    if (!sameSet(nets, [i.network.name, i.s.name])) throw new Refusal('retrieval_member_set');
    const mounts = c.Mounts;
    const hardened =
      record(c.Config)?.User === RETRIEVAL_IMAGE_USER &&
      host?.ReadonlyRootfs === true &&
      listed(host.CapDrop, 'ALL') &&
      host.Privileged === false &&
      empty(host.PortBindings) &&
      empty(host.Binds) &&
      (mounts === null ||
        (Array.isArray(mounts) && mounts.every((m) => record(m)?.Type === 'tmpfs'))) &&
      listed(record(nets?.[i.network.name])?.Aliases, RETRIEVAL_ALIAS) &&
      record(c.State)?.Running === true;
    if (!hardened) throw new Refusal('retrieval_not_isolated');

    const pg = await inspectOne(docker, ['inspect', '--type', 'container', i.postgres.id]);
    const pgNets = record(record(pg.NetworkSettings)?.Networks);
    if (!listed(record(pgNets?.[i.s.name])?.Aliases, RETRIEVAL_STORE_ALIAS)) {
      throw new Refusal('retrieval_not_isolated');
    }
    const config = { ...record(c.Config) };
    delete config.Env;
    return { network: net, container: { ...c, Config: config } };
  });
}
