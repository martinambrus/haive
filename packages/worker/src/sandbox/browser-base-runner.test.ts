import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { installLabel, appRunnerName, logger } from '@haive/shared';
import { replayCreateArgs, replayName } from './app-runner.js';
import { errorSignature } from '../step-engine/steps/workflow/_browser-base-repro.js';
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
it('uses the default bridge without publishing ports or mounting task storage', () => {
  const name = replayName(taskId, attempt);
  expect(name).toBe('haive-replay-' + taskId.replaceAll('-', '') + '-' + attempt);
  vi.stubEnv('HAIVE_INSTALL_ID', 'i'.repeat(32));
  try {
    expect(replayName(taskId, attempt)).toBe(
      'i'.repeat(32) + '-replay-' + taskId.replaceAll('-', '') + '-' + attempt,
    );
  } finally {
    vi.unstubAllEnvs();
  }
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
    ]),
  );
  expect(args.join(' ')).not.toMatch(
    /haive\.(?:ddev|apprunner)|--network|--publish| -p |--mount| -v /,
  );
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
it.each(['closeDesktop', 'remove'] as const)(
  'reports only the failed replay teardown action and safe cause for %s',
  async (action) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const fail = async () => {
      throw Object.assign(new TypeError('private command'), { code: 17, stderr: 'private output' });
    };
    const remove = vi.fn(action === 'remove' ? fail : async () => {});
    await withBaseRunner(input, async () => true, {
      reserve: async () => ({ caps, weightMb: 2560, release: vi.fn() }),
      create: async () => id,
      start: async () => {},
      close: action === 'closeDesktop' ? fail : async () => {},
      remove,
    });
    expect(remove).toHaveBeenCalledExactlyOnceWith(id);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { id, action, cause: { name: 'TypeError', code: 17 } },
      action === 'remove'
        ? expect.stringContaining('sweep will retry removal')
        : expect.not.stringContaining('retry removal'),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  },
);
it('bounds teardown and still attempts removal after a stalled close', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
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
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { id, action: 'closeDesktop', cause: { name: 'Error', code: 'ETIMEDOUT' } },
      expect.not.stringContaining('retry removal'),
    );
    expect(release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('distinguishes a cancelled create timeout from a failed late removal', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const parent = new AbortController();
  const creating = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const work = withBaseRunner(
    { ...input, signal: parent.signal },
    async () => true,
    {
      reserve: async () => ({ caps, weightMb: 2560, release: vi.fn() }),
      create: () => {
        started.resolve();
        return creating.promise;
      },
      start: vi.fn(),
      close: vi.fn(),
      remove: vi.fn().mockRejectedValue(new Error('private command')),
    },
    5,
  );
  await started.promise;
  parent.abort();
  const cancelled = expect(work).rejects.toBe(parent.signal.reason);
  await vi.advanceTimersByTimeAsync(5);
  await cancelled;
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    {
      id: replayName(taskId, attempt),
      action: 'waitForCreate',
      cause: { name: 'Error', code: 'ETIMEDOUT' },
    },
    expect.not.stringContaining('retry removal'),
  );
  creating.resolve(id);
  await vi.advanceTimersByTimeAsync(0);
  expect(warn).toHaveBeenLastCalledWith(
    { id, action: 'remove', cause: { name: 'Error' } },
    expect.stringContaining('sweep will retry removal'),
  );
});

it('releases admission on Stop while the replay claim is waiting for its lock', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const parent = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const claim = Promise.withResolvers<undefined>();
  const release = vi.fn();
  const create = vi.fn(async () => id);
  const work = withBaseRunner(
    {
      ...input,
      signal: parent.signal,
      beforeCreate: () => {
        waiting.resolve();
        return claim.promise;
      },
    },
    async () => true,
    {
      reserve: async () => ({ caps, weightMb: 2560, release }),
      create,
      start: vi.fn(),
      close: vi.fn(),
      remove: vi.fn(),
    },
  );
  await waiting.promise;
  parent.abort();
  const cancelled = expect(work).rejects.toBe(parent.signal.reason);
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(release).toHaveBeenCalledOnce();
  claim.resolve(undefined);
  await cancelled;
  expect(create).not.toHaveBeenCalled();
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

it.each(['comparison', 'live', 'timeout', 'redirect', 'not modified', 'missing export'])(
  'runs the shipped probe in %s mode and only takes the human tab for live visits',
  async (mode) => {
    const comparison = mode === 'comparison';
    const missingExport = mode === 'missing export';
    const timesOut =
      mode === 'timeout' || mode === 'redirect' || mode === 'not modified' || missingExport;
    // A 304 answers the navigation itself; only redirect hops are skipped.
    const documentStatus = mode === 'redirect' ? 302 : mode === 'not modified' ? 304 : 200;
    const url = 'http://localhost:3000/install';
    const close = vi.fn(),
      recordHumanTab = vi.fn(),
      bringToFront = vi.fn(async () => {});
    const allow = vi.fn(async () => {}),
      deny = vi.fn(async () => {});
    const context = { id: 'isolated', close };
    const frame = {};
    class TimeoutError extends Error {}
    let response: ((reply: unknown) => void) | undefined;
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
    let bodyText = 'DatabaseException';
    const page = {
      bringToFront,
      mainFrame: () => frame,
      url: () => url,
      setJavaScriptEnabled: vi.fn(),
      setRequestInterception: vi.fn(),
      on: (event: string, handler: typeof intercept) => {
        if (event === 'request') intercept = handler;
        if (event === 'response') response = handler;
      },
      goto: async () => {
        if (timesOut) {
          response?.({ request: () => request, status: () => documentStatus });
          response?.({ request: () => ({ ...request, frame: () => ({}) }), status: () => 404 });
          response?.({
            request: () => ({ ...request, isNavigationRequest: () => false }),
            status: () => 502,
          });
          const error = new TimeoutError('Navigation timeout of 30000 ms exceeded');
          if (missingExport) error.name = 'TimeoutError';
          throw error;
        }
        intercept?.({ ...request, method: () => 'POST' });
        intercept?.(request);
        intercept?.({ ...request, url: () => 'https://external.invalid' });
        return { request: () => request, status: () => 503 };
      },
      title: async () => 'Error',
      evaluate: async () => bodyText,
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
    const run = async (root: string, limit = 8192) => {
      await runInNewContext(script, {
        URL,
        Buffer,
        process: {
          argv: ['node', 'probe', url, comparison ? '--compare' : '', root, String(limit)],
          exit: () => {
            throw new Error('probe failed');
          },
        },
        console: { log, error: vi.fn() },
        require: (name: string) =>
          name === 'puppeteer-core'
            ? { ...(missingExport ? {} : { TimeoutError }), connect: async () => browser }
            : { recordHumanTab },
      });
      return JSON.parse(log.mock.lastCall![0]);
    };
    if (timesOut) {
      expect(await run('/repos/task')).toMatchObject({
        navigation: 'timeout',
        httpStatus: mode === 'redirect' ? null : documentStatus,
        passed: false,
        directGet: false,
      });
      return;
    }
    expect(await run('/repos/task')).toMatchObject({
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
      const trace = async (root: string) => {
        bodyText =
          'Error: query failed\n' + (root + '/db.js:12 in ' + 'x'.repeat(580) + '\n').repeat(10);
        const report = await run(root);
        expect(report.bodyText).toBe(bodyText.replaceAll(root, '<root>'));
        expect(report.bodyText.length).toBeGreaterThan(4000);
        const signature = errorSignature(report, root);
        expect(signature).toBeTruthy();
        return { signature, bodyText: report.bodyText };
      };
      const task = await trace('/repos/user/repo/.haive/worktrees/' + taskId);
      const base = await trace('/tmp/haive-replay-abc-01234567');
      expect(task.signature).toBe(base.signature);
      expect(task.bodyText).toBe(base.bodyText);
      expect(task.bodyText).toContain('<root>/db.js:12');
      bodyText = 'DatabaseException: café';
      const bytes = Buffer.byteLength(bodyText);
      expect((await run('/task', bytes + 1)).bodyText).toBe(bodyText);
      expect((await run('/task', bytes)).bodyText).toBeUndefined();
    } else {
      bodyText = '/repos/task' + 'x'.repeat(4000);
      expect(await run('/repos/task', 10)).toMatchObject({
        bodyText: bodyText.slice(0, 4000),
        bodyTextLimit: 4000,
      });
    }
  },
);
