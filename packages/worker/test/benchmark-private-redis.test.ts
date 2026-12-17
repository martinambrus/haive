import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { StoreVerificationError } from '../src/benchmark/private-database.js';
import {
  connectRedis,
  startPrivateRedis,
  verifyPrivateRedis,
  type RedisConnect,
  type RedisProbe,
} from '../src/benchmark/private-redis.js';
import {
  ResourceJournal,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';

const RUN_ID = 'a'.repeat(40);
const ID = 'f'.repeat(64);
const identity = () =>
  resolveIdentity(
    { owner: 's3d1-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );

interface Server {
  password: string;
  policy?: string;
  dbsize?: number;
  runId?: string;
  keys: Map<string, string>;
  unauthenticatedOk?: boolean;
  /** connection attempts that fail before the server is up */
  downFor?: number;
  attempts: number;
}

const noauth = (): Error => new Error('NOAUTH Authentication required.');

function fakeConnect(server: Server): RedisConnect & { urls: string[] } {
  const urls: string[] = [];
  const connect = (async (url: string): Promise<RedisProbe> => {
    urls.push(url);
    server.attempts += 1;
    if (server.attempts <= (server.downFor ?? 0)) throw new Error('ECONNREFUSED');
    const given = decodeURIComponent(new URL(url).password);
    const anonymous = given === '';
    if (!anonymous && given !== server.password) throw new Error('WRONGPASS invalid password');
    const guard = () => {
      if (anonymous && !server.unauthenticatedOk) throw noauth();
    };
    return {
      ping: async () => (guard(), 'PONG'),
      dbsize: async () => (guard(), server.dbsize ?? server.keys.size),
      get: async (k) => (guard(), server.keys.get(k) ?? null),
      set: async (k, v) => (guard(), server.keys.set(k, v)),
      info: async () => (
        guard(),
        `# Server\r\nredis_version:8.4.0\r\nrun_id:${server.runId ?? RUN_ID}\r\n`
      ),
      configGet: async () => (guard(), server.policy ?? 'noeviction'),
      quit: async () => {},
    };
  }) as RedisConnect & { urls: string[] };
  connect.urls = urls;
  return connect;
}
const newServer = (over: Partial<Server> = {}): Server => ({
  password: '',
  keys: new Map(),
  attempts: 0,
  ...over,
});

type Res = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
const ok = (stdout: string): Res => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const ports = (host = '127.0.0.1', port = '49153'): string =>
  JSON.stringify({ '6379/tcp': [{ HostIp: host, HostPort: port }] });

function harness(opts: { inspect?: string; server?: Server; order?: string[] } = {}) {
  const order = opts.order ?? [];
  const calls: { args: string[]; opts?: Parameters<DockerPort>[1] }[] = [];
  const docker: DockerPort = async (args, o) => {
    order.push(`docker ${args[0]}`);
    calls.push({ args, opts: o });
    if (args[0] === 'run') {
      if (opts.server) opts.server.password = o?.env?.REDIS_PASSWORD ?? '';
      return ok(`${ID}\n`);
    }
    return ok(opts.inspect ?? ports());
  };
  const journal = new ResourceJournal(identity(), async () => {
    order.push('journal');
  });
  return { docker, calls, journal, order };
}

const noSleep = async () => {};

describe('startPrivateRedis', () => {
  it('runs exact argv, keeps the password out of argv and journals before docker', async () => {
    const server = newServer();
    const order: string[] = [];
    const h = harness({ server, order });
    const connect = fakeConnect(server);
    const r = await startPrivateRedis({
      docker: h.docker,
      journal: h.journal,
      image: 'redis:8.4-alpine',
      forbiddenPorts: [6379],
      connect,
      sleep: noSleep,
    });
    expect(order[0]).toBe('journal');
    expect(order[1]).toBe('docker run');
    const run = h.calls[0]!;
    const args = run.args;
    expect(args.slice(0, 5)).toEqual(['run', '-d', '--pull', 'never', '--name']);
    expect(args[5]).toMatch(new RegExp(`^${h.journal.identity.installId}-redis-[0-9a-f]{32}$`));
    expect(args).toContain(`haive.install=${h.journal.identity.installId}`);
    expect(args).toContain(`haive.benchmark.role=redis`);
    const pair = (a: string, b: string) => expect(args.join(' ')).toContain(`${a} ${b}`);
    pair('-p', '127.0.0.1::6379');
    pair('--memory', '256m');
    pair('--cpus', '1');
    pair('--pids-limit', '128');
    pair('--cap-drop', 'ALL');
    pair('--security-opt', 'no-new-privileges:true');
    expect(args.indexOf('--cap-drop')).toBe(args.indexOf('--pids-limit') + 2);
    pair('-e', 'REDIS_PASSWORD');
    expect(args.join(' ')).toContain('--maxmemory-policy noeviction');
    const script = args[args.length - 1]!;
    expect(script).toContain('$REDIS_PASSWORD');
    expect(script).toContain('redis-server -');
    expect(script).not.toContain('--requirepass');
    const password = run.opts!.env!.REDIS_PASSWORD!;
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(args.join('\n')).not.toContain(password);
    expect(r.url).toBe(`redis://:${password}@127.0.0.1:49153/0`);
    expect(r).toMatchObject({ id: ID, port: 49153, runId: RUN_ID });
    expect(server.keys.get('haive:benchmark:nonce')).toBe(r.nonce);
    expect(h.journal.entries()[0]).toMatchObject({ status: 'created', id: ID, role: 'redis' });
  });

  it('refuses a binding that is not exactly one 127.0.0.1 entry and keeps the journal entry', async () => {
    for (const inspect of [
      ports('0.0.0.0'),
      ports('::'),
      '{}',
      'not json',
      JSON.stringify({ '6379/tcp': null }),
      JSON.stringify({
        '6379/tcp': [
          { HostIp: '127.0.0.1', HostPort: '1' },
          { HostIp: '0.0.0.0', HostPort: '2' },
        ],
      }),
    ]) {
      const server = newServer();
      const h = harness({ inspect, server });
      await expect(
        startPrivateRedis({
          docker: h.docker,
          journal: h.journal,
          image: 'redis:8.4-alpine',
          forbiddenPorts: [],
          connect: fakeConnect(server),
          sleep: noSleep,
        }),
      ).rejects.toMatchObject({ code: 'redis_binding' });
      expect(h.journal.entries()).toHaveLength(1);
      expect(h.journal.entries()[0]!.status).toBe('created');
    }
  });

  it('refuses a forbidden published port', async () => {
    const server = newServer();
    const h = harness({ inspect: ports('127.0.0.1', '6390'), server });
    const connect = fakeConnect(server);
    await expect(
      startPrivateRedis({
        docker: h.docker,
        journal: h.journal,
        image: 'redis:8.4-alpine',
        forbiddenPorts: [6390],
        connect,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: 'redis_forbidden' });
    expect(connect.urls).toEqual([]);
  });

  it('a docker run failure leaves the intended journal entry', async () => {
    const journal = new ResourceJournal(identity());
    const docker: DockerPort = async () => ({
      exitCode: 125,
      stdout: '',
      stderr: 'x',
      timedOut: false,
    });
    await expect(
      startPrivateRedis({
        docker,
        journal,
        image: 'redis:8.4-alpine',
        forbiddenPorts: [],
        connect: fakeConnect(newServer()),
        sleep: noSleep,
      }),
    ).rejects.toThrow();
    expect(journal.entries()).toMatchObject([{ status: 'intended' }]);
  });

  it('a handshake refusal leaves the journal entry for cleanup', async () => {
    const server = newServer({ policy: 'allkeys-lru' });
    const h = harness({ server });
    await expect(
      startPrivateRedis({
        docker: h.docker,
        journal: h.journal,
        image: 'redis:8.4-alpine',
        forbiddenPorts: [],
        connect: fakeConnect(server),
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: 'redis_policy' });
    expect(h.journal.entries()[0]!.status).toBe('created');
  });
});

describe('verifyPrivateRedis', () => {
  const pw = randomBytes(8).toString('hex');
  const url = `redis://:${pw}@127.0.0.1:49153/0`;
  const nonce = randomBytes(16).toString('hex');
  const run = (server: Server, mode: 'first' | 'child', exp: Record<string, unknown> = {}) =>
    verifyPrivateRedis(
      fakeConnect(server),
      url,
      { nonce, runId: RUN_ID, forbiddenPorts: [], ...exp },
      mode,
      { sleep: noSleep },
    );
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(StoreVerificationError);
      return (e as StoreVerificationError).code;
    }
    throw new Error('expected a throw');
  };

  it('first connect records the nonce and run id on a fresh server', async () => {
    const server = newServer({ password: pw });
    expect(await run(server, 'first')).toEqual({ runId: RUN_ID });
    expect(server.keys.get('haive:benchmark:nonce')).toBe(nonce);
  });

  it('the child accepts the matching nonce and run id', async () => {
    const server = newServer({ password: pw });
    server.keys.set('haive:benchmark:nonce', nonce);
    await run(server, 'child');
  });

  it.each([
    ['redis_unauthenticated', { unauthenticatedOk: true }, 'first'],
    ['redis_policy', { policy: 'allkeys-lru' }, 'first'],
    ['redis_not_fresh', { dbsize: 3 }, 'first'],
    ['redis_nonce', {}, 'child'],
    ['redis_run_id', { runId: 'b'.repeat(40) }, 'child'],
  ] as const)('refuses with %s', async (expectedCode, over, mode) => {
    const server = newServer({ password: pw, ...over });
    if (mode === 'child' && expectedCode === 'redis_run_id') {
      server.keys.set('haive:benchmark:nonce', nonce);
    }
    expect(await code(run(server, mode))).toBe(expectedCode);
  });

  it('refuses a wrong password with redis_auth', async () => {
    const server = newServer({ password: randomBytes(8).toString('hex') });
    expect(await code(run(server, 'first'))).toBe('redis_auth');
  });

  it('refuses a forbidden port before any connection', async () => {
    const server = newServer({ password: pw });
    const connect = fakeConnect(server);
    await expect(
      verifyPrivateRedis(connect, url, { forbiddenPorts: [49153] }, 'first', { sleep: noSleep }),
    ).rejects.toMatchObject({ code: 'redis_forbidden' });
    expect(connect.urls).toEqual([]);
  });

  it('proves the anonymous refusal first: NOAUTH on the url without credentials', async () => {
    const server = newServer({ password: pw });
    const connect = fakeConnect(server);
    await verifyPrivateRedis(connect, url, { nonce, forbiddenPorts: [] }, 'first', {
      sleep: noSleep,
    });
    expect(connect.urls[0]).toBe('redis://127.0.0.1:49153/0');
    expect(connect.urls[1]).toBe(url);
  });

  it('retries only the first connect, in 100 ms steps, up to readyMs', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    };
    const up = newServer({ password: pw, downFor: 3 });
    await verifyPrivateRedis(fakeConnect(up), url, { nonce, forbiddenPorts: [] }, 'first', {
      sleep,
      now: () => clock,
      readyMs: 10_000,
    });
    expect(sleeps).toEqual([100, 100, 100]);

    clock = 0;
    sleeps.length = 0;
    const never = newServer({ password: pw, downFor: 1_000_000 });
    await expect(
      verifyPrivateRedis(fakeConnect(never), url, { nonce, forbiddenPorts: [] }, 'first', {
        sleep,
        now: () => clock,
        readyMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: 'redis_auth' });
    expect(sleeps).toHaveLength(10);
    expect(clock).toBe(1_000);
  });

  it('the child does not wait for a server that is not there', async () => {
    const down = newServer({ password: pw, downFor: 5 });
    await expect(run(down, 'child')).rejects.toMatchObject({ code: 'redis_auth' });
    expect(down.attempts).toBe(1);
  });
});

describe('connectRedis bounds', () => {
  const open: { server: NetServer; sockets: Socket[] }[] = [];
  afterEach(async () => {
    for (const { server, sockets } of open.splice(0)) {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    }
  });
  const listen = async (onData?: (socket: Socket) => void): Promise<string> => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      onData?.(socket);
    });
    open.push({ server, sockets });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    return `redis://:${randomBytes(8).toString('hex')}@127.0.0.1:${port}/0`;
  };

  it('a server that answers the handshake and then stalls rejects the first command in bound', async () => {
    // Minimal RESP responder: +OK to AUTH (and HELLO as an error so ioredis falls back), silence after.
    const url = await listen((socket) => {
      socket.on('data', (chunk) => {
        const text = chunk.toString();
        if (/AUTH/i.test(text)) socket.write('+OK\r\n');
      });
    });
    const probe = await connectRedis(url, 50);
    const startedAt = performance.now();
    await expect(probe.info('server')).rejects.toThrow(/timed out/i);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    await probe.quit();
  });
});
