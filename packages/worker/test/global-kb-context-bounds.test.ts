import net from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { CONFIG_KEYS, SECRET_KEYS, configService, secretsService } from '@haive/shared';

vi.mock('@haive/shared/global-kb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/global-kb')>();
  return { ...actual, resolveTaskFacets: async () => actual.emptyProjectFacetSet() };
});

import { resolveGlobalKbContext } from '../src/orchestrator/global-kb-context.js';

const USER = 'kbuser';
const PASSWORD = 'kb-secret-password';

interface FakeServer {
  port: number;
  connections: () => { total: number; open: number };
  stop: () => Promise<void>;
}

/** A TCP server standing in for a global KB store. `greet` decides how far a connection gets. */
async function listen(greet: (socket: net.Socket) => void): Promise<FakeServer> {
  const sockets = new Set<net.Socket>();
  let total = 0;
  const server = net.createServer((socket) => {
    total += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
    greet(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    connections: () => ({ total, open: sockets.size }),
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Whether a connection to `port` is accepted now. */
function somethingListens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Int32 length, a tag byte and a body: the only postgres messages a handshake needs. */
function message(tag: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(tag, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

/** Authenticates anyone, says ready for query, and never answers another word. */
const goesSilentAfterReady = (socket: net.Socket): void => {
  socket.once('data', () => {
    const ok = Buffer.alloc(4);
    socket.write(Buffer.concat([message('R', ok), message('Z', Buffer.from('I'))]));
  });
};

const neverSpeaks = (): void => {};

async function settle(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000 && !condition(); i++) {
    await setImmediate();
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(condition()).toBe(true);
}

describe('resolveGlobalKbContext against a store that does not answer', () => {
  let server: FakeServer | null = null;

  const pointAt = (port: number) => {
    const values: Record<string, string> = {
      [CONFIG_KEYS.GLOBAL_KB_MODE]: 'external',
      [CONFIG_KEYS.GLOBAL_KB_NAMESPACE]: 'default',
    };
    vi.spyOn(configService, 'get').mockImplementation(async (key: string) => values[key] ?? null);
    vi.spyOn(configService, 'getFresh').mockImplementation(
      async (key: string) => values[key] ?? null,
    );
    vi.spyOn(secretsService, 'get').mockImplementation(async (key: string) =>
      key === SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING
        ? `postgres://${USER}:${PASSWORD}@127.0.0.1:${port}/kb`
        : null,
    );
  };

  beforeEach(() => {
    server = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    vi.spyOn(globalThis, 'setTimeout');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.stop();
    vi.useRealTimers();
  });

  const read = async (bounds: Parameters<typeof resolveGlobalKbContext>[3]) => {
    let settled = false;
    const work = resolveGlobalKbContext(
      {} as Database,
      'task-1',
      { houseRules: true },
      bounds,
    ).then((out) => {
      settled = true;
      return { out };
    });
    // Real socket callbacks interleave with explicitly advanced driver/backoff timers.
    for (let i = 0; i < 1_000 && !settled; i++) {
      await setImmediate();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(settled).toBe(true);
    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), bounds!.deadlineMs);
    return work;
  };

  it('stops waiting for a socket that accepts and never answers, after the connect timeout', async () => {
    server = await listen(neverSpeaks);
    pointAt(server.port);
    const { out } = await read({
      connectTimeoutSeconds: 1,
      statementTimeoutMs: 1000,
      deadlineMs: 5000,
    });

    expect(out).toMatchObject({
      status: 'unavailable',
      errorClass: 'timeout',
      rules: [],
      refused: [],
    });
    expect(out.digest.entries).toEqual([]);

    expect(server.connections().total).toBeGreaterThanOrEqual(1);
    await settle(() => server!.connections().open === 0);
  });

  it('stops waiting for a socket that goes silent after the connection was made, at the deadline', async () => {
    server = await listen(goesSilentAfterReady);
    pointAt(server.port);
    const { out } = await read({
      connectTimeoutSeconds: 30,
      statementTimeoutMs: 30_000,
      deadlineMs: 1200,
    });

    expect(out).toMatchObject({ status: 'unavailable', errorClass: 'timeout' });

    await settle(() => server!.connections().open === 0);
  });

  it('says a store nothing listens on refused the connection', async () => {
    // A freed port can be taken by another test's listener before the dial (seen once on a
    // loaded run). Such a run says nothing about refusal, so it alone is retried on a new port.
    for (let attempt = 1; ; attempt += 1) {
      server = await listen(neverSpeaks);
      const port = server.port;
      await server.stop();
      server = null;
      pointAt(port);
      const { out } = await read({
        connectTimeoutSeconds: 5,
        statementTimeoutMs: 1000,
        deadlineMs: 5000,
      });
      if (out.errorClass !== 'refused' && attempt < 3 && (await somethingListens(port))) continue;
      expect(out).toMatchObject({ status: 'unavailable', errorClass: 'refused' });
      return;
    }
  });

  it('names neither the host nor the credentials of the store in what it returns', async () => {
    server = await listen(neverSpeaks);
    pointAt(server.port);
    const { out } = await read({
      connectTimeoutSeconds: 1,
      statementTimeoutMs: 1000,
      deadlineMs: 3000,
    });

    const everything = JSON.stringify(out);
    for (const secret of ['127.0.0.1', String(server.port), USER, PASSWORD]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('leaves no rejection nobody awaits when the deadline destroys a pool mid-handshake', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      server = await listen(goesSilentAfterReady);
      pointAt(server.port);
      await read({ connectTimeoutSeconds: 30, statementTimeoutMs: 30_000, deadlineMs: 600 });
      await vi.advanceTimersByTimeAsync(300);
      await setImmediate();
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(unhandled).toEqual([]);
  });
});
