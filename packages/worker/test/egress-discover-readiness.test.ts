import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = { code?: number; stdout?: string };
const h = vi.hoisted(() => ({
  calls: [] as string[][],
  route: (_args: string[]): Reply | undefined => undefined,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: (_cmd: string, args: string[]) => {
      const stdout = new Emitter();
      const stderr = new Emitter();
      const child = Object.assign(new Emitter(), { stdout, stderr, kill: vi.fn() });
      h.calls.push(args);
      const reply = h.route(args) ?? (args[0] === 'inspect' ? { stdout: 'true' } : {});
      Promise.resolve().then(() => {
        if (reply.stdout) stdout.emit('data', Buffer.from(reply.stdout));
        child.emit('close', reply.code ?? 0);
      });
      return child;
    },
  };
});

const gw = await import('../src/sandbox/egress-gateway.js');
const BANNER = 'Accepting HTTP Socket connections at conn1';
const isProbe = (a: string[]) => a[0] === 'exec' && a.join(' ').includes('/dev/tcp/');

beforeEach(() => {
  h.calls = [];
  h.route = () => undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => vi.useRealTimers());

async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const out = p.then(
    (v) => {
      done = true;
      return v;
    },
    (err: unknown) => {
      done = true;
      throw err;
    },
  );
  out.catch(() => undefined);
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  return out;
}

describe('the discover tool waits for squid by the gateway port probe', () => {
  it('is not ready while the probe is refused, even when the log carries the banner', async () => {
    h.route = (a) => (a[0] === 'logs' ? { stdout: BANNER } : isProbe(a) ? { code: 1 } : undefined);
    await expect(settle(gw.waitForSquidReady('discover', 40, 2))).rejects.toThrow(
      /squid not ready/,
    );
  });

  it('is ready when the probe exits 0 and never reads the logs', async () => {
    await settle(gw.waitForSquidReady('discover', 40, 2));
    expect(h.calls.some((a) => a[0] === 'logs')).toBe(false);
  });

  it('discover tool waits through that helper and holds no log-banner match', () => {
    const src = readFileSync(new URL('./egress-discover.ts', import.meta.url), 'utf8');
    expect(src).toContain('waitForSquidReady(');
    expect(src).not.toMatch(/Accepting/i);
  });
});
