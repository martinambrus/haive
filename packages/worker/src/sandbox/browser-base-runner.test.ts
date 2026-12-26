import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { installLabel, appRunnerName } from '@haive/shared';
import { replayCreateArgs, replayName } from './app-runner.js';
import { withBaseRunner } from './browser-base-runner.js';

const taskId = randomUUID(),
  attempt = '89abcdef',
  id = 'a'.repeat(64);
const input = {
  taskId,
  attempt,
  image: 'sha256:' + '1'.repeat(64),
  signal: new AbortController().signal,
  expires: 1234,
};
const caps = { memoryMb: 3000, cpus: 1, pidsLimit: 200 };
it('isolates the full task identity, storage, network and desktop', () => {
  const name = replayName(taskId, attempt);
  expect(name).toBe('haive-replay-' + taskId.replaceAll('-', '') + '-' + attempt);
  expect(name.length).toBeLessThanOrEqual(63);
  expect(name).not.toBe(appRunnerName(taskId));
  expect(() => replayName(taskId.slice(0, 8), attempt)).toThrow();
  expect(() => replayName(taskId, 'not-hex')).toThrow();
  const args = replayCreateArgs({ ...input, caps, weightMb: 2560 });
  expect(args).toEqual(
    expect.arrayContaining([
      name,
      installLabel(),
      'haive.task.id=' + taskId,
      'haive.replay.attempt=' + attempt,
      'haive.runtime.weight.mb=2560',
      input.image,
      '--network',
      'none',
    ]),
  );
  expect(args.join(' ')).not.toMatch(/haive\.(?:ddev|apprunner)|--publish| -p |--mount| -v /);
});
it.each(['reserve', 'create', 'start', 'use', 'close', 'remove', 'success'])(
  'cleans up by immutable id on %s',
  async (phase) => {
    const events: string[] = [];
    function mark(name: string) {
      events.push(name);
      if (phase === name) throw new Error(name);
    }
    const deps = {
      reserve: async () => {
        mark('reserve');
        return { caps, weightMb: 2560, release: () => mark('release') };
      },
      create: async () => {
        mark('create');
        return id;
      },
      start: async () => mark('start'),
      close: async (pinned: string) => {
        expect(pinned).toBe(id);
        mark('close');
      },
      remove: async (pinned: string) => {
        expect(pinned).toBe(id);
        mark('remove');
      },
    };
    const work = withBaseRunner(
      input,
      async (h) => {
        expect(h.pinnedId).toBe(id);
        mark('use');
        return 'done';
      },
      deps,
    );
    if (['success', 'close', 'remove'].includes(phase)) expect(await work).toBe('done');
    else await expect(work).rejects.toThrow(phase);
    expect(events).toEqual(
      phase === 'reserve'
        ? ['reserve']
        : phase === 'create'
          ? ['reserve', 'create', 'release']
          : [
              'reserve',
              'create',
              'start',
              ...(phase === 'start' ? [] : ['use']),
              'close',
              'remove',
              'release',
            ],
    );
  },
);
it('bounds teardown and still attempts removal after a stalled close', async () => {
  vi.useFakeTimers();
  try {
    const release = vi.fn(),
      remove = vi.fn(async () => {});
    const work = withBaseRunner(
      input,
      async () => true,
      {
        reserve: async () => ({ caps, weightMb: 2560, release }),
        create: async () => id,
        start: async () => {},
        close: () => new Promise(() => {}),
        remove,
      },
      5,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await work).toBe(true);
    expect(remove).toHaveBeenCalledWith(id);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('aborts a blocked boot and releases the reservation after teardown', async () => {
  const c = new AbortController();
  const started = Promise.withResolvers<void>();
  const remove = vi.fn(async () => {}),
    release = vi.fn();
  const work = withBaseRunner({ ...input, signal: c.signal }, async () => true, {
    reserve: async () => ({ caps, weightMb: 2560, release }),
    create: async () => id,
    start: async () => {
      started.resolve();
      return new Promise(() => {});
    },
    close: async () => {},
    remove,
  });
  await started.promise;
  c.abort();
  await expect(work).rejects.toThrow();
  expect(remove).toHaveBeenCalledWith(id);
  expect(release).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'runs the shipped probe without taking the human tab in comparison mode (%s)',
  async (comparison) => {
    const url = 'http://localhost:3000/install';
    const close = vi.fn(),
      recordHumanTab = vi.fn(),
      bringToFront = vi.fn(async () => {});
    const allow = vi.fn(async () => {}),
      deny = vi.fn(async () => {});
    const context = { id: 'isolated', close };
    const frame = {};
    let intercept: ((request: unknown) => void) | undefined;
    const request = {
      url: () => url,
      method: () => 'GET',
      redirectChain: () => [],
      frame: () => frame,
      isNavigationRequest: () => true,
      continue: allow,
      abort: deny,
    };
    const page = {
      bringToFront,
      mainFrame: () => frame,
      url: () => url,
      setJavaScriptEnabled: vi.fn(),
      setRequestInterception: vi.fn(),
      on: (event: string, handler: typeof intercept) => {
        if (event === 'request') intercept = handler;
      },
      goto: async () => {
        intercept?.({ ...request, method: () => 'POST' });
        intercept?.(request);
        intercept?.({ ...request, url: () => 'https://external.invalid' });
        return { request: () => request, status: () => 503 };
      },
      title: async () => 'Error',
      evaluate: async () => 'DatabaseException',
    };
    const send = vi.fn(),
      pages = vi.fn(async () => [page]);
    const browser = {
      pages,
      createBrowserContext: async () => context,
      target: () => ({ createCDPSession: async () => ({ send }) }),
      waitForTarget: async () => ({ page: async () => page }),
      disconnect: vi.fn(),
    };
    const log = vi.fn();
    const script = readFileSync(
      new URL('../../docker/ddev-runner/browser-probe-connect.js', import.meta.url),
      'utf8',
    );
    await runInNewContext(script, {
      URL,
      process: {
        argv: ['node', 'probe', url, comparison ? '--compare' : ''],
        exit: () => {
          throw new Error('probe failed');
        },
      },
      console: { log, error: vi.fn() },
      require: (name: string) =>
        name === 'puppeteer-core' ? { connect: async () => browser } : { recordHumanTab },
    });
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
      directGet: true,
      httpStatus: 503,
      ...(comparison ? { comparison: 1, finalUrl: url } : {}),
    });
    expect(pages).toHaveBeenCalledTimes(comparison ? 0 : 1);
    expect(recordHumanTab).toHaveBeenCalledTimes(comparison ? 0 : 1);
    expect(bringToFront).toHaveBeenCalledTimes(comparison ? 0 : 1);
    expect(close).toHaveBeenCalledTimes(comparison ? 1 : 0);
    if (comparison) {
      expect(send).toHaveBeenCalledWith(
        'Target.createTarget',
        expect.objectContaining({ background: true, browserContextId: context.id }),
      );
      expect(allow).toHaveBeenCalledOnce();
      expect(deny).toHaveBeenCalledTimes(2);
      expect(page.setJavaScriptEnabled).toHaveBeenCalledWith(false);
    }
  },
);
