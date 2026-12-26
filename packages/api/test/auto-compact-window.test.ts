import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ db: undefined as unknown, add: vi.fn(async () => {}) }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
}));
vi.mock('../src/queues.js', () => ({
  getCliExecQueue: () => ({ add: h.add }),
  getUsagePollQueue: () => ({ add: h.add }),
}));
import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { cliProviderRoutes } from '../src/routes/cli-providers.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';
const USER = '00000000-0000-4000-8000-0000000000a1';
const ID = '00000000-0000-4000-8000-0000000000b1';
const app = new Hono<AppEnv>();
app.route('/', cliProviderRoutes);
app.onError(errorHandler);
const send = (method: string, path: string, body: unknown) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});
function setup(name = 'codex', autoCompactWindow: number | null = null) {
  const f = createFakeDb({
    cliProviders: schema.cliProviders,
    cliPackageVersions: schema.cliPackageVersions,
    cliProviderSecrets: schema.cliProviderSecrets,
    auditEvents: schema.auditEvents,
    usageWindowSnapshots: schema.usageWindowSnapshots,
  });
  f.insert(schema.cliProviders, {
    id: ID,
    userId: USER,
    name,
    label: 'CLI',
    rulesContent: '',
    cliVersion: '0.165.0',
    authMode: 'api_key',
    isolateAuth: true,
    ...(autoCompactWindow === null ? {} : { autoCompactWindow }),
  });
  h.db = f.db;
  return f;
}
describe('auto-compact provider writes', () => {
  it('creates, returns and clones the configured value', async () => {
    setup();
    const created = await send('POST', '/', {
      name: 'codex',
      label: 'Compact',
      authMode: 'api_key',
      cliVersion: '0.165.0',
      isolateAuth: true,
      autoCompactWindow: 800000,
    });
    expect(created.status).toBe(201);
    const { provider } = (await created.json()) as {
      provider: { id: string; autoCompactWindow: number | null };
    };
    expect(provider.autoCompactWindow).toBe(800000);
    const clone = await send('POST', `/${provider.id}/clone`, {});
    expect(clone.status).toBe(201);
    expect(
      ((await clone.json()) as { provider: { autoCompactWindow: number | null } }).provider
        .autoCompactWindow,
    ).toBe(800000);
    const list = await app.request('/');
    expect(
      (
        (await list.json()) as { providers: { id: string; autoCompactWindow: number | null }[] }
      ).providers.find((p: { id: string }) => p.id === provider.id)?.autoCompactWindow,
    ).toBe(800000);
  });
  it('updates, retains on unrelated patch, and clears', async () => {
    setup();
    for (const [body, value] of [
      [{ autoCompactWindow: 600000 }, 600000],
      [{ label: 'Other' }, 600000],
      [{ autoCompactWindow: null }, null],
    ] as const) {
      const res = await send('PATCH', `/${ID}`, body);
      expect(res.status).toBe(200);
      expect(
        ((await res.json()) as { provider: { autoCompactWindow: number | null } }).provider
          .autoCompactWindow,
      ).toBe(value);
    }
  });
  it('accepts Antigravity tokens and preserves the configured value through read and clone', async () => {
    setup();
    const res = await send('POST', '/', {
      name: 'antigravity',
      label: 'Antigravity',
      authMode: 'subscription',
      isolateAuth: true,
      autoCompactWindow: 700000,
    });
    expect(res.status).toBe(201);
    const { provider } = (await res.json()) as { provider: { id: string } };
    expect(provider).toMatchObject({ autoCompactWindow: 700000 });
    const path = '/' + provider.id;
    for (const response of [
      await send('PATCH', path, { autoCompactWindow: 2000000 }),
      await app.request(path),
      await send('POST', path + '/clone', {}),
    ]) {
      expect(await response.json()).toMatchObject({ provider: { autoCompactWindow: 2000000 } });
    }
  });
  it.each(['gemini', 'amp', 'grok'])(
    'refuses unsupported %s on create and update',
    async (name) => {
      setup(name);
      const res = await send('PATCH', `/${ID}`, { autoCompactWindow: 600000 });
      expect(res.status).toBe(400);
      const authMode = name === 'gemini' ? 'api_key' : 'subscription';
      const created = await send('POST', '/', {
        name,
        label: 'No lever',
        authMode,
        autoCompactWindow: 600000,
      });
      expect(created.status).toBe(400);
      const clear = await send('PATCH', `/${ID}`, { autoCompactWindow: null });
      expect(clear.status).toBe(200);
    },
  );
});

describe('auto-compact percentage provider writes', () => {
  it('creates, lists, returns, clones and audits a percentage', async () => {
    const fake = setup('grok');
    const res = await send('POST', '/', {
      name: 'grok',
      label: 'Percent',
      authMode: 'subscription',
      isolateAuth: true,
      autoCompactPercent: 80,
    });
    expect(res.status).toBe(201);
    const { provider } = (await res.json()) as {
      provider: { id: string; autoCompactPercent: number };
    };
    expect(provider.autoCompactPercent).toBe(80);
    for (const response of [
      await app.request(`/${provider.id}`),
      await send('POST', `/${provider.id}/clone`, {}),
    ]) {
      expect(((await response.json()) as { provider: object }).provider).toMatchObject({
        autoCompactPercent: 80,
      });
    }
    expect(((await (await app.request('/')).json()) as { providers: object[] }).providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: provider.id, autoCompactPercent: 80 }),
      ]),
    );
    expect(JSON.stringify(fake.rows(schema.auditEvents))).toContain('autoCompactPercent');
  });
  it('patches, retains, clears and audits a percentage', async () => {
    const fake = setup('grok');
    for (const [body, autoCompactPercent] of [
      [{ autoCompactPercent: 80 }, 80],
      [{ label: 'Other' }, 80],
      [{ autoCompactPercent: null }, null],
    ] as const) {
      const res = await send('PATCH', `/${ID}`, body);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { provider: object }).provider).toMatchObject({
        autoCompactPercent,
      });
    }
    expect(JSON.stringify(fake.rows(schema.auditEvents))).toContain('autoCompactPercent');
  });
  it.each(['claude-code', 'codex', 'gemini', 'amp', 'antigravity'])(
    'refuses percentage units on %s',
    async (name) => {
      setup(name);
      for (const res of [
        await send('PATCH', `/${ID}`, { autoCompactPercent: 80 }),
        await send('POST', '/', {
          name,
          label: 'Wrong unit',
          authMode: name === 'gemini' ? 'api_key' : 'subscription',
          autoCompactPercent: 80,
        }),
      ]) {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'auto_compact_unsupported' });
      }
      expect((await send('PATCH', `/${ID}`, { autoCompactPercent: null })).status).toBe(200);
    },
  );
  it('refuses both units on grok and validates percentage ranges', async () => {
    setup('grok');
    for (const body of [
      { autoCompactWindow: 600000, autoCompactPercent: 80 },
      { autoCompactPercent: 0 },
      { autoCompactPercent: 101 },
      { autoCompactPercent: 1.5 },
    ]) {
      expect((await send('PATCH', `/${ID}`, body)).status).toBe(400);
    }
  });
});
