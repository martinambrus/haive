import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  role: 'admin',
  stored: new Map<string, string>(),
  writes: [] as Array<[string, string]>,
}));

vi.mock('../src/db.js', () => ({
  getDb: () => ({
    transaction: async (run: (tx: unknown) => unknown) => {
      const tx = {
        execute: async () => [],
        insert: () => ({ values: async () => undefined }),
        transaction: (inner: (t: unknown) => unknown) => inner(tx),
      };
      return run(tx);
    },
  }),
}));
vi.mock('../src/middleware/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middleware/auth.js')>()),
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', '00000000-0000-4000-8000-0000000000a1');
    c.set('userRole', h.role);
    await next();
  },
}));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  configService: {
    get: async (key: string) => h.stored.get(key) ?? null,
    getFresh: async (key: string) => h.stored.get(key) ?? null,
    getBoolean: async (key: string, fallback = false) => {
      const value = h.stored.get(key);
      return value === undefined ? fallback : value === 'true' || value === '1';
    },
    set: async (key: string, value: string) => {
      h.writes.push([key, value]);
      h.stored.set(key, value);
    },
  },
}));
// The real reader goes through shared's own config module, which the mock above does not reach.
vi.mock('@haive/shared/task-claims', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/task-claims')>()),
  holderIdleThresholdMinutes: async () =>
    Number(h.stored.get('config:workflow:crossTaskHolderIdleMinutes') ?? 60),
}));

import { Hono } from 'hono';
import { CONFIG_KEYS } from '@haive/shared';
import { adminRoutes } from '../src/routes/admin.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const app = new Hono<AppEnv>();
app.route('/admin', adminRoutes);
app.onError(errorHandler);

const send = (method: string, path: string, body?: unknown) =>
  app.request('/admin/config/' + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
beforeEach(() => {
  h.role = 'admin';
  h.stored = new Map();
  h.writes = [];
});
describe('Muse Code admin release controls', () => {
  it('defaults off with an empty list, and persists the switch', async () => {
    expect(await (await send('GET', 'muse-code')).json()).toEqual({ enabled: false });
    expect(await (await send('GET', 'muse-code-acceptance-user-ids')).json()).toEqual({
      userIds: [],
    });
    expect((await send('PUT', 'muse-code', { enabled: true })).status).toBe(200);
    expect(h.writes).toContainEqual([CONFIG_KEYS.MUSE_CODE_ENABLED, 'true']);
  });
  it('validates, canonicalizes and deduplicates list edits', async () => {
    const id = '00000000-0000-4000-8000-0000000000a1';
    expect((await send('PUT', 'muse-code-acceptance-user-ids', { userIds: ['bad'] })).status).toBe(
      400,
    );
    expect(h.writes).toEqual([]);
    const res = await send('PUT', 'muse-code-acceptance-user-ids', {
      userIds: [id.toUpperCase(), id],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userIds: [id] });
    expect(h.writes).toEqual([[CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS, JSON.stringify([id])]]);
    expect(await (await send('GET', 'muse-code-acceptance-user-ids')).json()).toEqual({
      userIds: [id],
    });
  });
  it.each(['muse-code', 'muse-code-acceptance-user-ids'])(
    'requires admin for read and write %s',
    async (path) => {
      h.role = 'user';
      expect((await send('GET', path)).status).toBe(403);
      expect((await send('PUT', path, { enabled: true, userIds: [] })).status).toBe(403);
      expect(h.writes).toEqual([]);
    },
  );
});

it.each(['broken', '["bad"]', '{}'])(
  'returns a repairable empty list for malformed stored config %s',
  async (raw) => {
    h.stored.set(CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS, raw);
    const res = await send('GET', 'muse-code-acceptance-user-ids');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userIds: [] });
    expect((await send('PUT', 'muse-code-acceptance-user-ids', { userIds: [] })).status).toBe(200);
  },
);
