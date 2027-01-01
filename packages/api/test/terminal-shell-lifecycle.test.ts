import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  TERMINAL_CTL_CHANNEL_PREFIX,
  TERMINAL_CLOSE_CODES,
  TERMINAL_PROVIDER_DISABLED_MESSAGE,
  TERMINAL_OUT_CHANNEL_PREFIX,
  TERMINAL_EXIT_KEY_PREFIX,
  TERMINAL_WORKDIR_CHANNEL_PREFIX,
  TERMINAL_REPLY_CHANNEL_PREFIX,
  TERMINAL_REQUEST_CHANNEL,
  TERMINAL_SESSION_PREFIX,
  type TerminalOpenResult,
} from '@haive/shared';

/** Minimal ioredis fake. Only models the surface that runShellSession +
 *  resetStaleRefcounts touch. EventEmitter base lets us drive 'message'
 *  events from the test to simulate worker replies. */
class FakeRedis extends EventEmitter {
  private store = new Map<string, Map<string, string>>();
  kv = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }
  hincrbyCalls: Array<{ key: string; field: string; delta: number; result: number }> = [];
  hsetCalls: Array<{ key: string; field: string; value: string }> = [];
  hsetnxCalls: Array<{ key: string; field: string; value: string; result: number }> = [];
  hgetCalls: Array<{ key: string; field: string }> = [];
  publishCalls: Array<{ channel: string; data: string }> = [];
  subscribeCalls: string[] = [];
  unsubscribeCalls: string[] = [];
  quitCalled = false;
  connectCalled = false;
  /** Spawned via `duplicate()`. Tests use these to inject 'message' frames. */
  duplicates: FakeRedis[] = [];
  /** Synthetic mode toggle: when true, hincrby/hset reject with the
   *  ioredis "Connection is closed" error to emulate a quit() race. */
  closed = false;
  /** When true, subscribe() returns a Promise that never resolves until
   *  quit() rejects all pending ones with "Connection is closed". This
   *  reproduces the ioredis behaviour that crashed the API pre-fix:
   *  subscribe was pending, quit() killed the socket, the rejected
   *  subscribe became an unhandled rejection. */
  holdSubscribe = false;
  private pendingSubscribes: Array<{ reject: (err: Error) => void }> = [];

  duplicate(): this {
    const child = new FakeRedis() as this;
    this.duplicates.push(child);
    return child;
  }

  async connect(): Promise<void> {
    this.connectCalled = true;
  }

  async quit(): Promise<'OK'> {
    this.quitCalled = true;
    this.closed = true;
    for (const p of this.pendingSubscribes) {
      p.reject(new Error('Connection is closed.'));
    }
    this.pendingSubscribes = [];
    return 'OK';
  }

  async hincrby(key: string, field: string, delta: number): Promise<number> {
    if (this.closed) throw new Error('Connection is closed.');
    const h = this.store.get(key) ?? new Map<string, string>();
    const cur = Number.parseInt(h.get(field) ?? '0', 10);
    const next = cur + delta;
    h.set(field, String(next));
    this.store.set(key, h);
    this.hincrbyCalls.push({ key, field, delta, result: next });
    return next;
  }

  async hset(key: string, field: string, value: string): Promise<number> {
    if (this.closed) throw new Error('Connection is closed.');
    const h = this.store.get(key) ?? new Map<string, string>();
    const created = h.has(field) ? 0 : 1;
    h.set(field, value);
    this.store.set(key, h);
    this.hsetCalls.push({ key, field, value });
    return created;
  }

  async hsetnx(key: string, field: string, value: string): Promise<number> {
    if (this.closed) throw new Error('Connection is closed.');
    const h = this.store.get(key) ?? new Map<string, string>();
    if (h.has(field)) {
      this.hsetnxCalls.push({ key, field, value, result: 0 });
      return 0;
    }
    h.set(field, value);
    this.store.set(key, h);
    this.hsetnxCalls.push({ key, field, value, result: 1 });
    return 1;
  }

  async hget(key: string, field: string): Promise<string | null> {
    this.hgetCalls.push({ key, field });
    return this.store.get(key)?.get(field) ?? null;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const h = this.store.get(key);
    if (!h) return {};
    return Object.fromEntries(h);
  }

  async scan(
    cursor: string,
    _match: 'MATCH',
    pattern: string,
    _count: 'COUNT',
    _n: string,
  ): Promise<[string, string[]]> {
    if (cursor !== '0') return ['0', []];
    const prefix = pattern.replace(/\*$/, '');
    const matched = Array.from(this.store.keys()).filter((k) => k.startsWith(prefix));
    return ['0', matched];
  }

  async publish(channel: string, data: string): Promise<number> {
    this.publishCalls.push({ channel, data });
    return 0;
  }

  async subscribe(channel: string): Promise<number> {
    if (this.closed) throw new Error('Connection is closed.');
    this.subscribeCalls.push(channel);
    if (this.holdSubscribe) {
      return new Promise<number>((_resolve, reject) => {
        this.pendingSubscribes.push({ reject });
      });
    }
    return 1;
  }

  async unsubscribe(channel: string): Promise<number> {
    this.unsubscribeCalls.push(channel);
    return 1;
  }

  /** Test helper: deliver a JSON reply on the subscribed reply channel as
   *  if the worker had published it. */
  emitReply(
    replyChannel: string,
    payload: TerminalOpenResult | { ok: false; error: string },
  ): void {
    this.emit('message', replyChannel, JSON.stringify(payload));
  }

  /** Test helper: deliver raw PTY bytes on the out-channel. */
  emitOutput(outChannel: string, raw: string): void {
    this.emit('message', outChannel, raw);
  }

  storeFor(key: string): Map<string, string> | undefined {
    return this.store.get(key);
  }

  seed(key: string, fields: Record<string, string>): void {
    const h = new Map(Object.entries(fields));
    this.store.set(key, h);
  }
}

/** Minimal ws fake. ws.WebSocket.OPEN===1, CLOSED===3 — match those. */
class FakeWs extends EventEmitter {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FakeWs.OPEN;
  sent: string[] = [];
  pingCount = 0;
  closeArgs: [number | undefined, string | undefined] | undefined;

  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {
    this.pingCount += 1;
  }
  close(_code?: number, _reason?: string): void {
    if (this.readyState === FakeWs.CLOSED) return;
    this.closeArgs = [_code, _reason];
    this.readyState = FakeWs.CLOSED;
    // Real ws emits 'close' asynchronously via socket teardown — mirror
    // that with a queueMicrotask so the close handler doesn't run before
    // the line that called .close() returns.
    queueMicrotask(() => this.emit('close', 1000, ''));
  }
}

let publisherFake: FakeRedis;
let requestFake: FakeRedis;

vi.mock('../src/redis.js', () => ({
  getRedis: () => requestFake,
  getPatientRedis: () => publisherFake,
  initRedis: () => ({
    redis: publisherFake,
    bullRedis: publisherFake,
    patientRedis: publisherFake,
  }),
  getBullRedis: () => publisherFake,
  closeRedis: async () => undefined,
}));

const { runShellSession, runScopedShellSession, resetStaleRefcounts, OPEN_BUILD_TIMEOUT_MS } =
  await import('../src/routes/terminal-shell.js');

beforeEach(() => {
  publisherFake = new FakeRedis();
  requestFake = publisherFake;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('resetStaleRefcounts', () => {
  it('zeros refcount fields with non-zero values', async () => {
    publisherFake.seed(`${TERMINAL_SESSION_PREFIX}u1:t1:p1`, {
      refcount: '3',
      lastSeenAt: '1234',
      containerName: 'haive-shell-aaa',
    });
    publisherFake.seed(`${TERMINAL_SESSION_PREFIX}u2:t2:p2`, {
      refcount: '1',
      containerName: 'haive-shell-bbb',
    });

    await resetStaleRefcounts(publisherFake as unknown as Redis);

    expect(publisherFake.storeFor(`${TERMINAL_SESSION_PREFIX}u1:t1:p1`)?.get('refcount')).toBe('0');
    expect(publisherFake.storeFor(`${TERMINAL_SESSION_PREFIX}u2:t2:p2`)?.get('refcount')).toBe('0');
  });

  it('skips entries already at refcount 0', async () => {
    publisherFake.seed(`${TERMINAL_SESSION_PREFIX}u1:t1:p1`, {
      refcount: '0',
      containerName: 'haive-shell-zero',
    });

    await resetStaleRefcounts(publisherFake as unknown as Redis);

    expect(publisherFake.hsetCalls).toEqual([]);
  });

  it('handles an empty registry without error', async () => {
    await expect(resetStaleRefcounts(publisherFake as unknown as Redis)).resolves.toBeUndefined();
  });

  it('only touches keys under the terminal session prefix', async () => {
    publisherFake.seed(`${TERMINAL_SESSION_PREFIX}u1:t1:p1`, {
      refcount: '4',
      containerName: 'haive-shell-aaa',
    });
    publisherFake.seed('bull:queue:1', { refcount: '99' });

    await resetStaleRefcounts(publisherFake as unknown as Redis);

    expect(publisherFake.storeFor('bull:queue:1')?.get('refcount')).toBe('99');
    expect(publisherFake.storeFor(`${TERMINAL_SESSION_PREFIX}u1:t1:p1`)?.get('refcount')).toBe('0');
  });
});

describe('runShellSession refcount lifecycle', () => {
  function captureCorrelationId(): { correlationId: string; replyChannel: string } {
    const openPub = publisherFake.publishCalls.find((c) => c.channel === TERMINAL_REQUEST_CHANNEL);
    expect(openPub, 'expected an open request publish').toBeDefined();
    const parsed = JSON.parse(openPub!.data) as { correlationId: string };
    return {
      correlationId: parsed.correlationId,
      replyChannel: `${TERMINAL_REPLY_CHANNEL_PREFIX}${parsed.correlationId}`,
    };
  }

  function registryKey(userId: string, taskId: string, providerId: string): string {
    return `${TERMINAL_SESSION_PREFIX}${userId}:${taskId}:${providerId}`;
  }

  function refcountIncrements(): Array<{ delta: number; result: number }> {
    return publisherFake.hincrbyCalls
      .filter((c) => c.field === 'refcount')
      .map((c) => ({ delta: c.delta, result: c.result }));
  }

  /** Wait for the runShellSession async function to reach its first
   *  subscribe call (which means it has registered ws.on('close') and is
   *  in the openSession await). Polling the spawned subscriber's
   *  subscribeCalls is a deterministic signal — no fixed sleep. */
  async function waitForOpenInFlight(): Promise<FakeRedis> {
    for (let i = 0; i < 50; i += 1) {
      const sub = publisherFake.duplicates[0];
      if (sub && sub.subscribeCalls.length > 0) return sub;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error('openSession did not reach subscribe within 50 ticks');
  }

  /** Drain enough microtasks/macrotasks for the ws 'close' handler chain
   *  (cleanup → hincrby/hset → log) to fully settle. */
  async function drainCloseHandler(): Promise<void> {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  }

  it('publishes the open only on the client without offline replay', async () => {
    requestFake = new FakeRedis();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    expect(publisherFake.publishCalls).toEqual([]);
    expect(requestFake.publishCalls).toHaveLength(1);
    const [request] = requestFake.publishCalls;
    expect(request!.channel).toBe(TERMINAL_REQUEST_CHANNEL);
    const { correlationId } = JSON.parse(request!.data);
    sub.emitReply(`${TERMINAL_REPLY_CHANNEL_PREFIX}${correlationId}`, {
      ok: false,
      error: 'refused',
    });
    await done;
  });

  it('never publishes when the reply subscription resolves after the 15 s deadline', async () => {
    vi.useFakeTimers();
    const subscribed = Promise.withResolvers<number>();
    const sub = publisherFake.duplicate();
    vi.spyOn(publisherFake, 'duplicate').mockReturnValue(sub);
    vi.spyOn(sub, 'subscribe').mockReturnValue(subscribed.promise);
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(15_000);
    await done;
    subscribed.resolve(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.closeArgs).toEqual([1011, 'open_failed']);
    expect(publisherFake.publishCalls).toEqual([]);
  });

  const closes = () =>
    publisherFake.publishCalls
      .filter(({ channel }) => channel === TERMINAL_REQUEST_CHANNEL)
      .map(({ data }) => JSON.parse(data))
      .filter(({ op }) => op === 'close');

  it('happy path: refcount goes 0 -> 1 on connect, 1 -> 0 on close', async () => {
    const ws = new FakeWs();
    const userId = 'u1';
    const taskId = 't1';
    const providerId = 'p1';

    const sessionPromise = runShellSession(ws as never, userId, taskId, providerId);
    const sub = await waitForOpenInFlight();
    const { replyChannel } = captureCorrelationId();

    sub.emitReply(replyChannel, {
      ok: true,
      sessionId: 'sess-1',
      containerName: 'haive-shell-1',
      shell: 'bash',
    });

    // Let the post-openSession code (hincrby + subscribe + sendJson) finish.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const key = registryKey(userId, taskId, providerId);
    expect(publisherFake.storeFor(key)?.get('refcount')).toBe('1');

    // The "connected" frame should have been sent to the WS.
    expect(ws.sent.some((f) => JSON.parse(f).type === 'connected')).toBe(true);

    // sessionPromise resolves once setup is complete — the cleanup path
    // runs from ws.on('close') AFTER that. Drain ticks until the close
    // handler's hincrby -1 has settled.
    await sessionPromise;
    ws.close(1000, 'unmount');
    await drainCloseHandler();

    expect(closes()).toEqual([{ op: 'close', sessionId: 'sess-1' }]);
    expect(publisherFake.storeFor(key)?.get('refcount')).toBe('0');
    expect(refcountIncrements()).toEqual([
      { delta: 1, result: 1 },
      { delta: -1, result: 0 },
    ]);
  });

  it('StrictMode: ws.close during openSession produces no refcount mutation', async () => {
    const ws = new FakeWs();
    const userId = 'u1';
    const taskId = 't1';
    const providerId = 'p1';

    const sessionPromise = runShellSession(ws as never, userId, taskId, providerId);
    const sub = await waitForOpenInFlight();
    const { replyChannel } = captureCorrelationId();

    // Simulate React StrictMode: the first effect's cleanup fires close
    // while we're still waiting on the worker reply.
    ws.close(1000, 'strictmode-unmount');

    // Let the close microtask drain, then deliver the worker reply
    // (worker doesn't know the WS died — it replies as normal).
    await new Promise((r) => setImmediate(r));
    expect(sub.quitCalled).toBe(false);
    sub.emitReply(replyChannel, {
      ok: true,
      sessionId: 'sess-strict',
      containerName: 'haive-shell-strict',
      shell: 'bash',
    });

    await sessionPromise;

    expect(closes()).toEqual([{ op: 'close', sessionId: 'sess-strict' }]);
    expect(ws.sent).toEqual([]);
    // The bug we fixed: pre-fix this would show `[{ delta: 1, result: 1 }]`
    // — an orphan +1 with no matching -1. Post-fix: zero hincrby calls
    // because cleanupRan was true by the time the post-openSession code
    // ran.
    expect(refcountIncrements()).toEqual([]);
    expect(sub.quitCalled).toBe(true);
  });

  it('closes a reply Redis delivered while the timeout unsubscribe was still in flight', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = publisherFake.duplicates[0]!;
    const unsubscribe = Promise.withResolvers<number>();
    vi.spyOn(sub, 'unsubscribe').mockReturnValueOnce(unsubscribe.promise);
    const { replyChannel } = captureCorrelationId();
    await vi.advanceTimersByTimeAsync(15_000);
    sub.emitReply(replyChannel, {
      ok: true,
      sessionId: 'late',
      containerName: 'shell',
      shell: 'bash',
    });
    unsubscribe.resolve(1);
    await done;
    expect(closes()).toEqual([{ op: 'close', sessionId: 'late' }]);
    expect(refcountIncrements()).toEqual([]);
    expect(sub.listenerCount('message')).toBe(0);
  });

  it('releases the count only once if the socket closes during the attach timestamp write', async () => {
    const ws = new FakeWs();
    const key = registryKey('u1', 't1', 'p1');
    publisherFake.seed(key, { refcount: '1' });
    vi.spyOn(publisherFake, 'hset').mockImplementationOnce(async () => {
      ws.close();
      await drainCloseHandler();
      return 0;
    });
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    sub.emitReply(captureCorrelationId().replyChannel, {
      ok: true,
      sessionId: 'attaching',
      containerName: 'shell',
      shell: 'bash',
    });
    await done;
    expect(publisherFake.storeFor(key)?.get('refcount')).toBe('1');
  });

  it('closes the PTY once and balances a refcount still being acquired', async () => {
    const ws = new FakeWs();
    const gate = Promise.withResolvers<void>();
    const increment = publisherFake.hincrby.bind(publisherFake);
    vi.spyOn(publisherFake, 'hincrby').mockImplementationOnce(async (...args) => {
      const result = await increment(...args);
      ws.close();
      await gate.promise;
      return result;
    });
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    sub.emitReply(captureCorrelationId().replyChannel, {
      ok: true,
      sessionId: 'attaching',
      containerName: 'shell',
      shell: 'bash',
    });
    await drainCloseHandler();
    gate.resolve();
    await done;
    expect(closes()).toEqual([{ op: 'close', sessionId: 'attaching' }]);
    expect(refcountIncrements().map(({ delta }) => delta)).toEqual([1, -1]);
  });

  it('keeps a cold open through a 92 s build and accepts the final reply', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = publisherFake.duplicates[0]!;
    const { replyChannel } = captureCorrelationId();
    expect(JSON.parse(publisherFake.publishCalls[0]!.data)).toMatchObject({
      supportsBuildStatus: true,
    });
    for (let elapsed = 0; elapsed < 90_000; elapsed += 5_000) {
      sub.emit('message', replyChannel, JSON.stringify({ status: 'building' }));
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ws.sent.map((raw) => JSON.parse(raw))).toEqual([{ type: 'building' }]);
    expect(refcountIncrements()).toEqual([]);
    sub.emitReply(replyChannel, {
      ok: true,
      sessionId: 'cold',
      containerName: 'shell',
      shell: 'bash',
    });
    await done;
    expect(ws.sent.map((raw) => JSON.parse(raw).type)).toEqual(['building', 'connected']);
    ws.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pings during a build and stops immediately on disconnect while still awaiting the reply', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = publisherFake.duplicates[0]!;
    const { replyChannel } = captureCorrelationId();
    for (let i = 0; i < 3; i++) {
      sub.emit('message', replyChannel, JSON.stringify({ status: 'building' }));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(ws.pingCount).toBe(1);
    ws.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1); // Only the open deadline remains.
    sub.emitReply(replyChannel, { ok: false, error: 'build failed' });
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a silent worker one window after its last build notice', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(10_000);
    const sub = publisherFake.duplicates[0]!;
    const { replyChannel } = captureCorrelationId();
    const notice = JSON.stringify({ status: 'building' });
    sub.emit('message', replyChannel, notice);
    await vi.advanceTimersByTimeAsync(10_000);
    sub.emit('message', replyChannel, notice);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ws.readyState).toBe(FakeWs.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.closeArgs).toEqual([1011, 'open_failed']);
    await done;
    expect(sub.quitCalled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a 20-minute build allowance plus the open budget by default', () => {
    expect(OPEN_BUILD_TIMEOUT_MS).toBe(20 * 60_000 + 15_000);
  });

  it('bounds repeated build notices from the start of the open', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1', { buildTimeoutMs: 75_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    const sub = publisherFake.duplicates[0]!;
    const { replyChannel } = captureCorrelationId();
    const building = () =>
      sub.emit('message', replyChannel, JSON.stringify({ status: 'building' }));
    for (let elapsed = 0; elapsed < 60_000; elapsed += 10_000) {
      building();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    building();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ws.readyState).toBe(FakeWs.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(ws.closeArgs).toEqual([1011, 'open_failed']);
    expect(sub.quitCalled).toBe(true);
    expect(ws.sent.map((raw) => JSON.parse(raw).type)).toEqual(['building', 'error']);
  });

  it('keeps the normal timeout for an older worker or an unrelated build', async () => {
    vi.useFakeTimers();
    const ws = new FakeWs();
    const done = runShellSession(ws as never, 'u1', 't1', 'p1');
    await vi.advanceTimersByTimeAsync(14_999);
    publisherFake.duplicates[0]!.emit('message', 'other', JSON.stringify({ status: 'building' }));
    expect(ws.readyState).toBe(FakeWs.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(ws.closeArgs).toEqual([1011, 'open_failed']);
  });

  it('open failure (worker reports error) sends error frame and never touches refcount', async () => {
    const ws = new FakeWs();

    const sessionPromise = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    const { replyChannel } = captureCorrelationId();

    sub.emitReply(replyChannel, { ok: false, error: 'no provider auth' });

    await sessionPromise;

    expect(refcountIncrements()).toEqual([]);
    const errorFrame = ws.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'error');
    expect(errorFrame).toEqual({ type: 'error', message: 'no provider auth' });
    expect(sub.quitCalled).toBe(true);
  });

  it('closes an open the worker refused for a disabled provider with its close code', async () => {
    const ws = new FakeWs();
    const sessionPromise = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    const { replyChannel } = captureCorrelationId();

    sub.emitReply(replyChannel, {
      ok: false,
      error: TERMINAL_PROVIDER_DISABLED_MESSAGE,
      closeCode: TERMINAL_CLOSE_CODES.PROVIDER_DISABLED,
    });
    await sessionPromise;

    expect(ws.closeArgs).toEqual([
      TERMINAL_CLOSE_CODES.PROVIDER_DISABLED,
      TERMINAL_PROVIDER_DISABLED_MESSAGE,
    ]);
    expect(refcountIncrements()).toEqual([]);
  });

  it('closes any other failed open with 1011', async () => {
    const ws = new FakeWs();
    const sessionPromise = runShellSession(ws as never, 'u1', 't1', 'p1');
    const sub = await waitForOpenInFlight();
    const { replyChannel } = captureCorrelationId();
    sub.emitReply(replyChannel, { ok: false, error: 'no provider auth' });
    await sessionPromise;
    expect(ws.closeArgs).toEqual([1011, 'open_failed']);
  });

  it('subscriber.quit during pending openSession does NOT crash the process', async () => {
    // Regression test for the ioredis "Connection is closed." crash. Pre-fix:
    // openSession's `void subscriber.subscribe(...).then(...)` had no .catch,
    // so when cleanup() called subscriber.quit() during the open window the
    // pending subscribe rejected as an unhandled rejection and Node v24
    // exited the process. Post-fix: subscribe's catch + the subscriber's
    // on('error') listener swallow it.
    //
    // We rig the duplicated subscriber to hold the subscribe() promise so
    // that quit() actually has a pending operation to reject — without
    // that, the test passes trivially (subscribe resolved before quit hit).
    const originalDuplicate = publisherFake.duplicate.bind(publisherFake);
    publisherFake.duplicate = function (this: FakeRedis): FakeRedis {
      const child = originalDuplicate();
      child.holdSubscribe = true;
      return child;
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    try {
      const ws = new FakeWs();
      const sessionPromise = runShellSession(ws as never, 'u1', 't1', 'p1');
      const sub = await waitForOpenInFlight();

      // Close ws — this triggers cleanup() → subscriber.quit() while the
      // openSession subscribe is still pending. Pre-fix, the subscribe
      // rejection here became unhandledRejection and crashed Node.
      ws.close(1000, 'race');
      await drainCloseHandler();

      // sessionPromise resolves once openSession's catch fires (the
      // subscribe rejection drives openSession to reject, runShellSession
      // catches it as { ok: false }, and the post-openSession path bails).
      await sessionPromise;
      // One more tick so any straggler microtask rejection surfaces.
      await new Promise((r) => setImmediate(r));

      expect(unhandled).toEqual([]);
      expect(sub.quitCalled).toBe(true);
      expect(refcountIncrements()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('shell start directory and restart', () => {
  async function connect(
    scope: 'task' | 'repo',
    reply: Record<string, unknown> = {},
  ): Promise<FakeWs> {
    const ws = new FakeWs();
    const done = runScopedShellSession(ws as never, 'u1', scope, 't1', 'p1');
    let sub: FakeRedis | undefined;
    for (let i = 0; i < 50 && !(sub = publisherFake.duplicates[0])?.subscribeCalls.length; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    const open = publisherFake.publishCalls.find((c) => c.channel === TERMINAL_REQUEST_CHANNEL);
    const { correlationId } = JSON.parse(open!.data) as { correlationId: string };
    sub!.emitReply(`${TERMINAL_REPLY_CHANNEL_PREFIX}${correlationId}`, {
      ok: true,
      sessionId: 'sess-1',
      containerName: 'haive-shell-1',
      shell: 'bash',
      ...reply,
    });
    await done;
    return ws;
  }

  const ctlPublishes = () =>
    publisherFake.publishCalls.filter((c) => c.channel === `${TERMINAL_CTL_CHANNEL_PREFIX}sess-1`);

  it('passes the worker mismatch on in the connected frame', async () => {
    const mismatch = { sessionPath: '/old', expected: '/new' };
    const ws = await connect('task', { workdirMismatch: mismatch });
    const connected = ws.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'connected');
    expect(connected.workdirMismatch).toEqual(mismatch);
  });

  it('sends no mismatch when the worker reports none', async () => {
    const ws = await connect('task');
    const connected = ws.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'connected');
    expect(connected).not.toHaveProperty('workdirMismatch');
  });

  it('takes the resize a page sends the moment it reads the connected frame', async () => {
    const ws = new FakeWs();
    const send = ws.send.bind(ws);
    ws.send = (data: string) => {
      send(data);
      if ((JSON.parse(data) as { type: string }).type === 'connected') {
        ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 80, rows: 24 })));
      }
    };
    const done = runScopedShellSession(ws as never, 'u1', 'task', 't1', 'p1');
    let sub: FakeRedis | undefined;
    for (let i = 0; i < 50 && !(sub = publisherFake.duplicates[0])?.subscribeCalls.length; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    const open = publisherFake.publishCalls.find((c) => c.channel === TERMINAL_REQUEST_CHANNEL);
    const { correlationId } = JSON.parse(open!.data) as { correlationId: string };
    sub!.emitReply(`${TERMINAL_REPLY_CHANNEL_PREFIX}${correlationId}`, {
      ok: true,
      sessionId: 'sess-1',
      containerName: 'haive-shell-1',
      shell: 'bash',
    });
    await done;
    await new Promise((r) => setImmediate(r));
    expect(ctlPublishes().map((c) => JSON.parse(c.data))).toEqual([
      { type: 'resize', cols: 80, rows: 24 },
    ]);
  });

  it('forwards a restart to the worker with the requesting user', async () => {
    const ws = await connect('task');
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'restart_shell' })));
    await new Promise((r) => setImmediate(r));
    expect(ctlPublishes().map((c) => JSON.parse(c.data))).toEqual([
      { type: 'restart_shell', userId: 'u1' },
    ]);
  });

  it.each([
    [
      JSON.stringify({ type: 'exit', reason: 'repository_rebuilt' }),
      { type: 'exit', reason: 'repository_rebuilt' },
    ],
    [JSON.stringify({ type: 'exit', reason: 'restart' }), { type: 'exit', reason: 'restart' }],
    [JSON.stringify({ type: 'exit' }), { type: 'exit' }],
  ])('relays the end of the shell as %s', async (raw, frame) => {
    const ws = await connect('task');
    publisherFake.duplicates[0]!.emitOutput(`${TERMINAL_OUT_CHANNEL_PREFIX}sess-1`, raw);
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'exit')).toEqual(frame);
  });

  it.each(['task', 'repo'] as const)(
    'closes a live %s shell with the disabled-provider refusal',
    async (scope) => {
      const ws = await connect(scope);
      publisherFake.duplicates[0]!.emitOutput(
        `${TERMINAL_OUT_CHANNEL_PREFIX}sess-1`,
        JSON.stringify({ type: 'exit', reason: 'provider_disabled' }),
      );
      await new Promise((r) => setImmediate(r));
      expect(ws.closeArgs).toEqual([
        TERMINAL_CLOSE_CODES.PROVIDER_DISABLED,
        'The CLI provider is disabled. Enable it before opening a terminal.',
      ]);
      expect(
        publisherFake
          .storeFor(`${TERMINAL_SESSION_PREFIX}u1:${scope === 'repo' ? 'repo:' : ''}t1:p1`)
          ?.get('refcount'),
      ).toBe('0');
    },
  );

  it('retains the disabled-provider refusal when it arrives before subscription', async () => {
    publisherFake.kv.set(
      `${TERMINAL_EXIT_KEY_PREFIX}sess-1`,
      JSON.stringify({ type: 'exit', reason: 'provider_disabled' }),
    );
    const ws = await connect('task');
    expect(ws.closeArgs?.[0]).toBe(TERMINAL_CLOSE_CODES.PROVIDER_DISABLED);
  });

  it('relays the end of a shell that ended before the subscribe', async () => {
    publisherFake.kv.set(
      `${TERMINAL_EXIT_KEY_PREFIX}sess-1`,
      JSON.stringify({ type: 'exit', reason: 'restart' }),
    );
    const ws = await connect('task');
    expect(ws.sent.map((f) => JSON.parse(f)).filter((f) => f.type === 'exit')).toEqual([
      { type: 'exit', reason: 'restart' },
    ]);
    expect(ws.readyState).toBe(FakeWs.CLOSED);
  });

  it('relays the end of a shell that ended before the subscribe only once', async () => {
    publisherFake.kv.set(`${TERMINAL_EXIT_KEY_PREFIX}sess-1`, JSON.stringify({ type: 'exit' }));
    const ws = await connect('task');
    publisherFake.duplicates[0]!.emitOutput(
      `${TERMINAL_OUT_CHANNEL_PREFIX}sess-1`,
      JSON.stringify({ type: 'exit' }),
    );
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.map((f) => JSON.parse(f)).filter((f) => f.type === 'exit')).toEqual([
      { type: 'exit' },
    ]);
  });

  it('forwards a workdir probe and relays the answer as a workdir frame', async () => {
    const ws = await connect('task');
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'probe_workdir' })));
    await new Promise((r) => setImmediate(r));
    expect(ctlPublishes().map((c) => JSON.parse(c.data))).toEqual([{ type: 'probe_workdir' }]);

    const mismatch = { sessionPath: '/old', expected: '/new' };
    publisherFake.duplicates[0]!.emitOutput(
      `${TERMINAL_WORKDIR_CHANNEL_PREFIX}sess-1`,
      JSON.stringify({ workdirMismatch: mismatch }),
    );
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'workdir')).toEqual({
      type: 'workdir',
      workdirMismatch: mismatch,
    });
    expect(ws.sent.some((f) => JSON.parse(f).type === 'output')).toBe(false);
  });

  it('sends no workdir probe for a repo shell', async () => {
    const ws = await connect('repo');
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'probe_workdir' })));
    await new Promise((r) => setImmediate(r));
    expect(ctlPublishes()).toEqual([]);
  });

  it('refuses a restart on a repo shell', async () => {
    const ws = await connect('repo');
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'restart_shell' })));
    await new Promise((r) => setImmediate(r));
    expect(ctlPublishes()).toEqual([]);
    expect(ws.sent.some((f) => JSON.parse(f).type === 'error')).toBe(true);
  });
  it.each(['task', 'repo'] as const)(
    'retains a rebuild reason before %s socket subscription',
    async (scope) => {
      publisherFake.kv.set(
        `${TERMINAL_EXIT_KEY_PREFIX}sess-1`,
        JSON.stringify({ type: 'exit', reason: 'repository_rebuilt' }),
      );
      const ws = await connect(scope);
      expect(ws.closeArgs?.[0]).toBe(TERMINAL_CLOSE_CODES.REPOSITORY_REBUILT);
      expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual({
        type: 'exit',
        reason: 'repository_rebuilt',
      });
    },
  );
});
