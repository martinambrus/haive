import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { OWNED_CREATE_TIMEOUT_MS } from '../sandbox/owned-container.js';
import { StoreVerificationError } from './private-database.js';
import {
  ownershipLabels,
  type DockerPort,
  type OwnerIdentity,
  type ResourceJournal,
} from './resource-owner.js';

/** A separate controller-owned noeviction server per observation, never a database number. */

export interface RedisProbe {
  ping(): Promise<string>;
  dbsize(): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  info(section: string): Promise<string>;
  configGet(name: string): Promise<string>;
  quit(): Promise<void>;
}
export type RedisConnect = (url: string) => Promise<RedisProbe>;

export interface PrivateRedis {
  id: string;
  name: string;
  port: number;
  /** Carries the generated password: a secret. */
  url: string;
  nonce: string;
  runId: string;
}

const NONCE_KEY = 'haive:benchmark:nonce';
const DEFAULT_READY_MS = 10_000;
const READY_STEP_MS = 100;
const COMMAND_TIMEOUT_MS = OWNED_CREATE_TIMEOUT_MS;
/** A local server answers a probe command in milliseconds: 5 s is generous, and bounds a paused one. */
const REDIS_COMMAND_TIMEOUT_MS = 5_000;

export async function connectRedis(
  url: string,
  commandTimeoutMs: number = REDIS_COMMAND_TIMEOUT_MS,
): Promise<RedisProbe> {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: commandTimeoutMs,
    retryStrategy: () => null,
    enableReadyCheck: false,
  });
  // A refused handshake (NOAUTH on HELLO, WRONGPASS) surfaces as an error event and the connect
  // call then only reports a closed connection: keep the server's own reply.
  let reply: Error | undefined;
  client.on('error', (error: Error) => {
    reply = error;
  });
  try {
    await client.connect();
  } catch (error) {
    client.disconnect();
    throw reply ?? error;
  }
  return {
    ping: () => client.ping(),
    dbsize: () => client.dbsize(),
    get: (key) => client.get(key),
    set: (key, value) => client.set(key, value),
    info: (section) => client.info(section),
    configGet: async (name) => String((await client.config('GET', name))[1] ?? ''),
    quit: async () => {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}

const quietly = async (probe: RedisProbe): Promise<void> => {
  try {
    await probe.quit();
  } catch {
    /* a probe that cannot quit is already gone */
  }
};

function portOf(url: string): number {
  const port = Number(new URL(url).port);
  return port === 0 ? 6379 : port;
}

/** A NOAUTH reply is Redis's own error code, the one stable part of the refusal. */
const isNoAuth = (error: unknown): boolean =>
  /^NOAUTH\b/.test(error instanceof Error ? error.message : '');

async function assertRefusesAnonymous(
  connect: RedisConnect,
  url: string,
  limits: { sleep: (ms: number) => Promise<void>; now: () => number; readyMs: number },
): Promise<void> {
  const anonymous = new URL(url);
  anonymous.password = '';
  anonymous.username = '';
  const startedAt = limits.now();
  for (;;) {
    let probe: RedisProbe | undefined;
    try {
      probe = await connect(anonymous.toString());
      await probe.ping();
    } catch (error) {
      if (probe) await quietly(probe);
      if (isNoAuth(error)) return;
      if (limits.now() - startedAt >= limits.readyMs) {
        throw new StoreVerificationError('redis_auth', 'the server never became ready');
      }
      await limits.sleep(READY_STEP_MS);
      continue;
    }
    await quietly(probe);
    throw new StoreVerificationError('redis_unauthenticated', 'an unauthenticated PING succeeded');
  }
}

export async function verifyPrivateRedis(
  connect: RedisConnect,
  url: string,
  expected: { nonce?: string; runId?: string; forbiddenPorts: readonly number[] },
  mode: 'first' | 'child',
  limits: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    readyMs?: number;
  } = {},
): Promise<{ runId: string }> {
  if (expected.forbiddenPorts.includes(portOf(url))) {
    throw new StoreVerificationError('redis_forbidden', 'the port belongs to another server');
  }
  if (mode === 'first') {
    await assertRefusesAnonymous(connect, url, {
      sleep: limits.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
      now: limits.now ?? (() => performance.now()),
      readyMs: limits.readyMs ?? DEFAULT_READY_MS,
    });
  } else {
    await assertRefusesAnonymous(connect, url, { sleep: async () => {}, now: () => 0, readyMs: 0 });
  }

  let probe: RedisProbe;
  try {
    probe = await connect(url);
  } catch {
    throw new StoreVerificationError('redis_auth', 'the server refused the credentials');
  }
  try {
    try {
      if ((await probe.ping()) !== 'PONG') throw new Error('no PONG');
    } catch {
      throw new StoreVerificationError('redis_auth', 'the server refused the credentials');
    }
    if ((await probe.configGet('maxmemory-policy')) !== 'noeviction') {
      throw new StoreVerificationError('redis_policy', 'the eviction policy is not noeviction');
    }
    const runId = /^run_id:([0-9a-f]+)\r?$/m.exec(await probe.info('server'))?.[1];
    if (!runId) throw new StoreVerificationError('redis_run_id', 'the server reported no run id');
    if (mode === 'first') {
      if ((await probe.dbsize()) !== 0) {
        throw new StoreVerificationError('redis_not_fresh', 'the server already holds keys');
      }
      await probe.set(NONCE_KEY, expected.nonce ?? '');
      return { runId };
    }
    if (expected.nonce === undefined || (await probe.get(NONCE_KEY)) !== expected.nonce) {
      throw new StoreVerificationError('redis_nonce', 'the server carries another nonce');
    }
    if (runId !== expected.runId) {
      throw new StoreVerificationError('redis_run_id', 'another server instance');
    }
    return { runId };
  } finally {
    await quietly(probe);
  }
}

interface PortBinding {
  HostIp?: string;
  HostPort?: string;
}

export async function startPrivateRedis(opts: {
  docker: DockerPort;
  journal: ResourceJournal;
  image: string;
  forbiddenPorts: readonly number[];
  connect: RedisConnect;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyMs?: number;
  random?: (bytes: number) => string;
}): Promise<PrivateRedis> {
  const { docker, journal } = opts;
  const identity: OwnerIdentity = journal.identity;
  const random = opts.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const name = `${identity.installId}-redis-${random(16)}`;
  const password = random(24);
  const nonce = random(16);

  await journal.intend('container', name, 'redis');
  const labels = Object.entries(ownershipLabels(identity, 'redis')).flatMap(([k, v]) => [
    '--label',
    `${k}=${v}`,
  ]);
  const run = await docker(
    [
      'run',
      '-d',
      '--pull',
      'never',
      '--name',
      name,
      ...labels,
      '--memory',
      '256m',
      '--cpus',
      '1',
      '--pids-limit',
      '128',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '-p',
      '127.0.0.1::6379',
      '-e',
      'REDIS_PASSWORD',
      opts.image,
      'sh',
      '-c',
      'printf \'requirepass %s\\n\' "$REDIS_PASSWORD" | redis-server - --maxmemory 128mb --maxmemory-policy noeviction --save "" --appendonly no',
    ],
    { timeoutMs: COMMAND_TIMEOUT_MS, env: { REDIS_PASSWORD: password } },
  );
  const id = run.stdout.trim();
  if (run.exitCode !== 0 || run.timedOut || !/^[0-9a-f]{64}$/.test(id)) {
    throw new Error('docker run did not create the redis container');
  }
  await journal.created(name, id);

  const inspect = await docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', id], {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  let bindings: PortBinding[] | null | undefined;
  try {
    bindings = (JSON.parse(inspect.stdout) as Record<string, PortBinding[] | null>)['6379/tcp'];
  } catch {
    bindings = undefined;
  }
  const binding = bindings?.length === 1 ? bindings[0] : undefined;
  const port = Number(binding?.HostPort);
  if (inspect.exitCode !== 0 || binding?.HostIp !== '127.0.0.1' || !Number.isInteger(port)) {
    throw new StoreVerificationError(
      'redis_binding',
      'the port is not published on 127.0.0.1 only',
    );
  }
  if (opts.forbiddenPorts.includes(port)) {
    throw new StoreVerificationError('redis_forbidden', 'the port belongs to another server');
  }

  const url = `redis://:${encodeURIComponent(password)}@127.0.0.1:${port}/0`;
  const { runId } = await verifyPrivateRedis(
    opts.connect,
    url,
    { nonce, forbiddenPorts: opts.forbiddenPorts },
    'first',
    { sleep: opts.sleep, now: opts.now, readyMs: opts.readyMs },
  );
  return { id, name, port, url, nonce, runId };
}
