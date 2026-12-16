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
  activationChecks: 0,
  opens: 0,
  closes: 0,
  reads: [] as unknown[],
  fail: false,
  details: false,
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
vi.mock('../src/modules/activation.js', () => ({
  isModuleDeactivated: async () => {
    h.activationChecks++;
    return h.inactive;
  },
}));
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
        items: [{ id, outcome: 'unknown' }],
        nextCursor: null,
      };
    }
    async getExperiment() {
      return null;
    }
    async getRun() {
      return h.details
        ? { outcome: 'unknown', result: { usage: null, cost: null, servedModel: null } }
        : null;
    }
    async getPack() {
      return h.details ? { manifest: { schemaVersion: 1 } } : null;
    }
    async getGrade() {
      return h.details ? { breakdown: { status: 'unavailable', score: null } } : null;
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
      activationChecks: 0,
      opens: 0,
      closes: 0,
      reads: [],
      fail: false,
      details: false,
    });
  });
  it('requires authentication before module database access', async () => {
    h.anonymous = true;
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(401);
    expect(h.opens).toBe(0);
    expect(h.activationChecks).toBe(0);
  });
  it.each([false, true])(
    'refuses non-admin access before activation reads (inactive=%s)',
    async (inactive) => {
      h.role = 'user';
      h.inactive = inactive;
      expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(403);
      expect(h.opens).toBe(0);
      expect(h.activationChecks).toBe(0);
    },
  );
  it('refuses deactivated modules', async () => {
    h.inactive = true;
    expect((await (await app()).request('/m/benchmarks/packs')).status).toBe(404);
    expect(h.opens).toBe(0);
    expect(h.activationChecks).toBe(1);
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
  it('opens and closes one module pool per read and carries summary outcomes', async () => {
    const a = await app();
    const id = randomUUID();
    const res = await a.request(`/m/benchmarks/runs?experimentId=${id}&limit=2`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      items: [{ outcome: 'unknown' }],
      nextCursor: null,
    });
    expect(h.opens).toBe(1);
    expect(h.closes).toBe(1);
  });
  it('returns bodies only from detail endpoints, with strict identities and 404 for absent rows', async () => {
    const a = await app();
    const paths = [
      '/m/benchmarks/pack?packId=synthetic-v1&inputHash=' +
        'a'.repeat(64) +
        '&keyHash=' +
        'b'.repeat(64),
      `/m/benchmarks/grade?runId=${randomUUID()}&graderVersion=test@1&keyHash=${'a'.repeat(64)}&replayIdentity=${'b'.repeat(64)}`,
    ];
    for (const path of paths) expect((await a.request(path)).status).toBe(404);
    h.details = true;
    expect(await (await a.request(paths[0]!)).json()).toHaveProperty('manifest');
    expect(await (await a.request(paths[1]!)).json()).toHaveProperty('breakdown');
    expect(await (await a.request(`/m/benchmarks/run?id=${randomUUID()}`)).json()).toMatchObject({
      result: { usage: null, cost: null, servedModel: null },
    });
    for (const path of paths) {
      expect((await a.request(path + '&path=../escape')).status).toBe(400);
      expect((await a.request(path + '&keyHash=' + 'c'.repeat(64))).status).toBe(400);
      h.anonymous = true;
      expect((await a.request(path)).status).toBe(401);
      h.anonymous = false;
      h.role = 'user';
      expect((await a.request(path)).status).toBe(403);
      h.role = 'admin';
      h.inactive = true;
      expect((await a.request(path)).status).toBe(404);
      h.inactive = false;
    }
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
  it.each([
    { keys: ['2147483648', 'slot-1'] },
    { keys: ['99999999999', 'slot-1'] },
    { keys: ['9007199254740991', 'slot-1'] },
    { keys: ['-1', 'slot-1'] },
    { keys: ['0.5', 'slot-1'] },
    { keys: ['1e2', 'slot-1'] },
    { keys: ['01', 'slot-1'] },
    { keys: [0, 'slot-1'] },
    { keys: ['0', ''] },
    { keys: ['0', '../slot'] },
    { keys: ['0', 's'.repeat(129)] },
    { keys: ['0', null] },
    { keys: ['0', 'slot-1', 'extra'] },
    { v: 2 },
    { scope: 'packs' },
    { extra: 'unexpected' },
  ])('refuses forged runs cursor fields before opening SQL: %j', async (patch) => {
    const id = randomUUID();
    const cursor = Buffer.from(
      JSON.stringify({
        v: 1,
        scope: 'runs:' + id,
        keys: ['0', 'slot-1'],
        ...patch,
      }),
    ).toString('base64url');
    const res = await (
      await app()
    ).request(`/m/benchmarks/runs?experimentId=${id}&cursor=${cursor}`);
    expect(res.status).toBe(400);
    expect(h.opens).toBe(0);
    expect(h.reads).toEqual([]);
  });
  it.each(['0', '2147483647'])('accepts a runs cursor at integer bound %s', async (index) => {
    const id = randomUUID();
    const cursor = Buffer.from(
      JSON.stringify({
        v: 1,
        scope: 'runs:' + id,
        keys: [index, 'slot-1'],
      }),
    ).toString('base64url');
    expect(
      (await (await app()).request(`/m/benchmarks/runs?experimentId=${id}&cursor=${cursor}`))
        .status,
    ).toBe(200);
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
