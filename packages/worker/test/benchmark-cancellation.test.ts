import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import * as waits from '../src/benchmark/bounded-wait.js';

describe('benchmark cancellation identity', () => {
  it('T871-review-3 accepts only this aborted signal reason or a Node wrapper with that cause', () => {
    const controller = new AbortController();
    const reason = new Error('synthetic reason');
    const wrapped = Object.assign(new Error('synthetic wrapper', { cause: reason }), {
      name: 'AbortError',
    });
    expect(waits.isCancellation(reason, controller.signal)).toBe(false);
    expect(waits.isCancellation(wrapped, controller.signal)).toBe(false);
    controller.abort(reason);
    expect(waits.isCancellation(reason, controller.signal)).toBe(true);
    expect(waits.isCancellation(wrapped, controller.signal)).toBe(true);
    for (const error of [
      new DOMException('unrelated', 'AbortError'),
      Object.assign(new Error('unrelated', { cause: new Error() }), { name: 'AbortError' }),
      new Error('unrelated', { cause: reason }),
      { name: 'AbortError', cause: reason },
      undefined,
    ])
      expect(waits.isCancellation(error, controller.signal)).toBe(false);
  });

  it.each(['timer', 'events', 'spawn'] as const)(
    'T871-review-3 accepts the actual Node %s abort rejection',
    async (site) => {
      const controller = new AbortController();
      let closing: Promise<unknown> | undefined;
      let pending: Promise<unknown>;
      if (site === 'timer') pending = delay(60_000, undefined, { signal: controller.signal });
      else if (site === 'events')
        pending = once(new EventEmitter(), 'ready', { signal: controller.signal });
      else {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
          signal: controller.signal,
        });
        closing = new Promise((resolve) => child.once('close', resolve));
        pending = new Promise((_, reject) => child.once('error', reject));
      }
      const outcome = pending.catch((error: unknown) => error);
      controller.abort(new Error('synthetic reason'));
      const error = await outcome;
      await closing;
      expect(error).toMatchObject({ name: 'AbortError', cause: controller.signal.reason });
      expect(waits.isCancellation(error, controller.signal)).toBe(true);
    },
  );

  it('T871-review-3 within consumes abort and throwIfAborted preserves the exact reason', async () => {
    const controller = new AbortController();
    const pending = waits.within(() => new Promise<never>(() => {}), 60_000, controller.signal);
    controller.abort(new Error('synthetic reason'));
    expect(await pending).toEqual({ ok: false });
    let error: unknown;
    try {
      controller.signal.throwIfAborted();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBe(controller.signal.reason);
    expect(waits.isCancellation(error, controller.signal)).toBe(true);
  });
});
