import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  transactionOpen: false,
  publish: vi.fn<(...args: string[]) => Promise<number>>(),
  warn: vi.fn(),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ publish: h.publish }) }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', '00000000-0000-4000-8000-0000000000a1');
    await next();
  },
}));
vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  const log = { warn: h.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log };
  return { ...shared, logger: log };
});

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { DEFAULT_AGENT_RULES, TERMINAL_REQUEST_CHANNEL } from '@haive/shared';
import {
  cliProviderRoutes,
  closeProviderShells,
  PROVIDER_CLOSE_RETRY_MS,
} from '../src/routes/cli-providers.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const PROVIDER = '00000000-0000-4000-8000-0000000000b1';
const app = new Hono<AppEnv>();
app.route('/', cliProviderRoutes);
app.onError(errorHandler);

function setup(userId = USER) {
  const fake = createFakeDb({
    auditEvents: schema.auditEvents,
    cliProviders: schema.cliProviders,
    cliProviderSecrets: schema.cliProviderSecrets,
  });
  fake.insert(schema.cliProviders, {
    id: PROVIDER,
    userId,
    name: 'claude-code',
    label: 'CLI',
    enabled: true,
    rulesContent: DEFAULT_AGENT_RULES,
    authMode: 'subscription',
    isolateAuth: false,
  });
  const transaction = fake.db.transaction.bind(fake.db);
  fake.db.transaction = async (fn) => {
    h.transactionOpen = true;
    try {
      return await transaction(fn);
    } finally {
      h.transactionOpen = false;
    }
  };
  h.db = fake.db;
  return fake;
}
function patch(body: Record<string, unknown>) {
  return app.request(`/${PROVIDER}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const closeRequest = { op: 'close-provider', userId: USER, cliProviderId: PROVIDER };
beforeEach(() => {
  h.publish.mockReset().mockResolvedValue(1);
  h.warn.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('provider shell revocation', () => {
  it.each(['PATCH', 'DELETE'])(
    'publishes an owner-scoped close after %s commits',
    async (method) => {
      const fake = setup();
      h.publish.mockImplementation(async () => {
        expect(h.transactionOpen).toBe(false);
        expect(fake.rows(schema.auditEvents)).toHaveLength(1);
        expect(fake.rows(schema.cliProviders)).toEqual(
          method === 'DELETE' ? [] : [expect.objectContaining({ enabled: false })],
        );
        return 1;
      });
      const response =
        method === 'PATCH'
          ? await patch({ enabled: false })
          : await app.request(`/${PROVIDER}`, { method });
      expect(response.status).toBe(200);
      expect(h.publish).toHaveBeenCalledExactlyOnceWith(
        TERMINAL_REQUEST_CHANNEL,
        JSON.stringify(closeRequest),
      );
    },
  );

  it.each(['PATCH', 'DELETE'])(
    'keeps the committed %s successful and retries a failed publication',
    async (method) => {
      vi.useFakeTimers();
      const fake = setup();
      const err = Object.assign(new Error('private Redis detail'), { code: 'ECONNRESET' });
      h.publish.mockRejectedValueOnce(err);
      const response =
        method === 'PATCH'
          ? await patch({ enabled: false })
          : await app.request(`/${PROVIDER}`, { method });
      expect(response.status).toBe(200);
      expect(fake.rows(schema.cliProviders)).toEqual(
        method === 'DELETE' ? [] : [expect.objectContaining({ enabled: false })],
      );
      expect(h.warn).toHaveBeenCalledWith(
        { name: 'Error', code: 'ECONNRESET', userId: USER, providerId: PROVIDER },
        expect.any(String),
      );
      await vi.runAllTimersAsync();
      expect(h.publish.mock.calls).toEqual(
        Array(2).fill([TERMINAL_REQUEST_CHANNEL, JSON.stringify(closeRequest)]),
      );
    },
  );

  it.each(['PATCH', 'DELETE'])(
    'returns %s before Redis answers and retries a missed close',
    async (method) => {
      vi.useFakeTimers();
      setup();
      const pending = Promise.withResolvers<number>();
      h.publish.mockReturnValueOnce(pending.promise);
      const request =
        method === 'PATCH' ? patch({ enabled: false }) : app.request(`/${PROVIDER}`, { method });
      const responded = vi.fn();
      void Promise.resolve(request).then(responded);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.publish).toHaveBeenCalledOnce();
      expect.soft(responded).toHaveBeenCalledOnce();
      pending.resolve(0);
      expect((await request).status).toBe(200);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.warn).toHaveBeenCalledWith(
        expect.objectContaining({ userId: USER, providerId: PROVIDER, receivers: 0 }),
        expect.any(String),
      );
      expect(h.publish).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      expect(h.publish.mock.calls).toEqual(
        Array(2).fill([TERMINAL_REQUEST_CHANNEL, JSON.stringify(closeRequest)]),
      );
    },
  );

  it('stops after the configured delays when the worker never subscribes', async () => {
    vi.useFakeTimers();
    setup();
    h.publish.mockResolvedValue(0);
    await app.request(`/${PROVIDER}`, { method: 'DELETE' });
    await vi.runAllTimersAsync();
    expect(h.publish).toHaveBeenCalledTimes(4);
    expect(PROVIDER_CLOSE_RETRY_MS).toEqual([250, 1000, 2000]);
    h.publish.mockClear();
    const done = closeProviderShells(USER, PROVIDER, [5]);
    await vi.advanceTimersByTimeAsync(4);
    expect(h.publish).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.publish).toHaveBeenCalledTimes(2);
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops and identifies a failed re-enable check separately from publication', async () => {
    vi.useFakeTimers();
    const fake = setup();
    const read = vi
      .spyOn(fake.db.query.cliProviders, 'findFirst')
      .mockRejectedValueOnce(Object.assign(new Error('private query detail'), { code: '08006' }));
    h.publish.mockResolvedValueOnce(0);
    const done = closeProviderShells(USER, PROVIDER, [5, 10]);
    await vi.runAllTimersAsync();
    await done;
    expect(read).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
    expect(h.warn).toHaveBeenLastCalledWith(
      { name: 'Error', code: '08006', userId: USER, providerId: PROVIDER },
      'could not check whether the provider was re-enabled, stopping shell closure retries',
    );
  });

  it('shares the retry budget between zero receivers and rejected publishes', async () => {
    vi.useFakeTimers();
    setup();
    h.publish.mockResolvedValueOnce(0).mockRejectedValue(new Error('offline'));
    await app.request(`/${PROVIDER}`, { method: 'DELETE' });
    await vi.runAllTimersAsync();
    expect(h.publish.mock.calls).toEqual(
      Array(4).fill([TERMINAL_REQUEST_CHANNEL, JSON.stringify(closeRequest)]),
    );
  });

  it('rechecks enablement before retrying a thrown publish', async () => {
    vi.useFakeTimers();
    const fake = setup();
    const read = vi.spyOn(fake.db.query.cliProviders, 'findFirst');
    h.publish.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    const done = closeProviderShells(USER, PROVIDER, [5]);
    await vi.advanceTimersByTimeAsync(4);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(read).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('does not send a delayed revocation after the provider is re-enabled', async () => {
    vi.useFakeTimers();
    setup();
    h.publish.mockResolvedValueOnce(0);
    await patch({ enabled: false });
    expect(h.warn).toHaveBeenCalledOnce();
    await patch({ enabled: true });
    await vi.runAllTimersAsync();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('does not reopen shells on enable or close them on an unrelated edit', async () => {
    setup();
    expect((await patch({ enabled: true })).status).toBe(200);
    expect((await patch({ label: 'Renamed' })).status).toBe(200);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it.each(['PATCH', 'DELETE'])(
    'publishes nothing when %s is refused for another owner',
    async (method) => {
      setup('00000000-0000-4000-8000-0000000000a2');
      const response =
        method === 'PATCH'
          ? await patch({ enabled: false })
          : await app.request(`/${PROVIDER}`, { method });
      expect(response.status).toBe(404);
      expect(h.publish).not.toHaveBeenCalled();
    },
  );

  it('publishes nothing when the transaction fails', async () => {
    const fake = setup();
    vi.spyOn(fake.db, 'transaction').mockRejectedValueOnce(new Error('transaction refused'));
    expect((await patch({ enabled: false })).status).toBe(500);
    expect(fake.rows(schema.cliProviders)[0]).toMatchObject({ enabled: true });
    expect(h.publish).not.toHaveBeenCalled();
  });
});
