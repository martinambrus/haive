import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { AppEnv } from '@haive/shared/module-host';
import manifest from '@haive/module-benchmarks/manifest';
import routes from '@haive/module-benchmarks/routes';
const h = vi.hoisted(() => ({
  role: 'admin',
  anonymous: false,
  inactive: false,
  opens: 0,
  closes: 0,
  reads: [] as unknown[],
  fail: false,
}));
vi.mock('../src/middleware/auth.js', async (original) => ({
  ...(await original<typeof import('../src/middleware/auth.js')>()),
  requireAuth: async (
    c: { set: (k: string, v: string) => void; json: (body: unknown, status: number) => unknown },
    next: () => Promise<void>,
  ) => {
    if (h.anonymous) return c.json({ error: 'Not authenticated' }, 401);
    c.set('userId', 'test-user');
    c.set('userRole', h.role);
    await next();
  },
}));
vi.mock('../src/modules/activation.js', () => ({ isModuleDeactivated: async () => h.inactive }));
vi.mock('@haive/shared/module-db', () => ({
  openModuleDatabase: async (_db: unknown, id: string, options: unknown) => {
    if (
      id !== 'benchmarks' ||
      (options as { createIfMissing?: boolean })?.createIfMissing !== false
    )
      throw new Error('GET must only open existing module databases');
    h.opens++;
    return {
      sql: {},
      close: async () => {
        h.closes++;
      },
    };
  },
}));
vi.mock('@haive/module-benchmarks/store', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/store')>()),
  BenchmarkStore: class {
    async listPacks(q: unknown) {
      h.reads.push(q);
      if (h.fail) throw new Error('query failed');
      return { items: [], nextCursor: null };
    }
    async listRuns(id: string, q: unknown) {
      h.reads.push([id, q]);
      return {
        items: [{ id, outcome: 'unknown', result: { usage: null, cost: null, servedModel: null } }],
        nextCursor: null,
      };
    }
    async getExperiment() {
      return null;
    }
    async getRun() {
      return null;
    }
    async listGrades() {
      return { items: [], nextCursor: null };
    }
  },
}));
const { mountModules } = await import('../src/modules/loader.js');
async function app() {
  const a = new Hono<AppEnv>();
  a.onError((e, c) => c.json({ error: e.message }, ('status' in e ? e.status : 500) as 400));
  await mountModules(a, [{ packageName: '@haive/module-benchmarks', manifest, routes }], {
    db: {} as Database,
  });
  return a;
}
describe('benchmark read routes through module loader', () => {
  beforeEach(() => {
    Object.assign(h, {
      role: 'admin',
      anonymous: false,
      inactive: false,
      opens: 0,
      closes: 0,
      reads: [],
      fail: false,
    });
  });
  it('requires authentication before module database access', async () => {
    h.anonymous = true;
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(401);
    expect(h.opens).toBe(0);
  });
  it('refuses non-admin access', async () => {
    h.role = 'user';
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(403);
    expect(h.opens).toBe(0);
  });
  it('refuses deactivated modules', async () => {
    h.inactive = true;
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(404);
    expect(h.opens).toBe(0);
  });
  it.each([
    'limit=0',
    'limit=101',
    'limit=1.5',
    'limit=-1',
    'cursor=not-a-cursor',
    'limit=2&limit=3',
    'path=/etc/passwd',
    'limit=',
  ])('refuses bounds/unknown/duplicate query %s before opening a pool', async (q) => {
    expect((await (await app()).request('/m/benchmarks/packs?' + q)).status).toBe(400);
    expect(h.opens).toBe(0);
  });
  it('validates UUID query identities', async () => {
    const a = await app();
    for (const path of ['runs', 'experiment', 'run', 'grades'])
      expect((await a.request('/m/benchmarks/' + path + '?id=../../x')).status).toBe(400);
    expect(h.opens).toBe(0);
  });
  it('opens and closes one module pool per read and carries null observations', async () => {
    const a = await app();
    const id = randomUUID();
    const res = await a.request(`/m/benchmarks/runs?experimentId=${id}&limit=2`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      items: [{ outcome: 'unknown', result: { usage: null, cost: null, servedModel: null } }],
      nextCursor: null,
    });
    expect(h.opens).toBe(1);
    expect(h.closes).toBe(1);
  });
  it('accepts a scoped cursor and rejects wrong-filter or malformed keys before opening', async () => {
    const a = await app();
    const id = randomUUID();
    const cursor = (scope: string, keys: string[]) =>
      Buffer.from(JSON.stringify({ v: 1, scope, keys })).toString('base64url');
    expect(
      (
        await a.request(
          `/m/benchmarks/runs?experimentId=${id}&cursor=${cursor('runs:' + id, ['0', 'slot-1'])}`,
        )
      ).status,
    ).toBe(200);
    expect(h.opens).toBe(1);
    for (const c of [
      cursor('runs:' + randomUUID(), [randomUUID()]),
      cursor('runs:' + id, ['not-a-uuid']),
      cursor('runs:' + id, []),
    ])
      expect((await a.request(`/m/benchmarks/runs?experimentId=${id}&cursor=${c}`)).status).toBe(
        400,
      );
    expect(h.opens).toBe(1);
  });
  it('closes on query failure', async () => {
    h.fail = true;
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(500);
    expect(h.closes).toBe(1);
  });
  it('returns 404 for absent identities and has no mutation routes or path parameters', async () => {
    const a = await app();
    for (const path of ['experiment', 'run'])
      expect((await a.request(`/m/benchmarks/${path}?id=${randomUUID()}`)).status).toBe(404);
    expect((await a.request('/m/benchmarks/run/arbitrary')).status).toBe(404);
    expect((await a.request('/m/benchmarks/packs', { method: 'POST' })).status).toBe(404);
  });
});
