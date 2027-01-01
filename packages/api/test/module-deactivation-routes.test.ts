import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  anonymous: false,
  mustChangePassword: false,
  userId: '00000000-0000-4000-8000-0000000000a1',
  token: '',
  jwtSecret: crypto.randomUUID(),
  deactivated: new Set<string>(),
  reads: 0,
  intentRows: [] as unknown[],
  stored: new Map<string, string>(),
  toggle: { kind: 'missing' } as unknown,
  toggles: [] as unknown[],
  urgent: { kind: 'missing' } as unknown,
  urgents: [] as unknown[],
  audits: [] as unknown[],
  dependents: {
    tasks: [
      { id: 't1', title: 'Uses alpha', status: 'running', ownerId: 'u1', currentStepId: null },
    ],
    capped: false,
  },
  publishes: [] as unknown[][],
  publishImpl: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('../src/auth/cookies.js', () => ({
  getAccessCookie: () => (h.anonymous ? undefined : h.token),
}));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  secretsService: { getJwtSecret: async () => h.jwtSecret },
  configService: {
    getFresh: async (key: string) => h.stored.get(key) ?? null,
    set: async (key: string, value: string) => {
      h.stored.set(key, value);
    },
    setIfAbsent: async () => undefined,
  },
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({
    query: {
      users: {
        findFirst: async () => ({
          id: h.userId,
          role: h.role,
          status: 'active',
          tokenVersion: 0,
          mustChangePassword: h.mustChangePassword,
        }),
      },
    },
    select: () => ({ from: async () => h.intentRows }),
    transaction: async (run: (tx: unknown) => unknown) => {
      const tx = {
        execute: async () => [],
        transaction: (inner: (t: unknown) => unknown) => inner(tx),
      };
      return run(tx);
    },
  }),
}));
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({
    get: async () => null,
    publish: (...args: unknown[]) => {
      h.publishes.push(args);
      return h.publishImpl ? h.publishImpl(...args) : Promise.resolve(1);
    },
  }),
}));
vi.mock('../src/lib/audit.js', () => ({
  recordAuditEvent: async (_db: unknown, event: unknown) => void h.audits.push(event),
  insertAuditEvent: async (_db: unknown, event: unknown) => void h.audits.push(event),
  logAuditEvent: () => {},
}));
vi.mock('../src/modules/activation.js', () => ({
  deactivatedModuleIds: async () => {
    h.reads += 1;
    return h.deactivated;
  },
  isModuleDeactivated: async (_db: unknown, id: string) => {
    h.reads += 1;
    return h.deactivated.has(id);
  },
  liveDependents: async () => h.dependents,
  setModuleActive: async (_db: unknown, id: string, active: boolean) => {
    h.toggles.push([id, active]);
    return h.toggle;
  },
  deactivateUrgently: async (_db: unknown, id: string, actor: string) => {
    h.urgents.push([id, actor]);
    if ((h.urgent as { kind: string }).kind === 'ok')
      h.audits.push({
        actorUserId: actor,
        action: 'module.deactivate',
        targetType: 'module',
        targetId: null,
        metadata: { moduleId: id, mode: 'urgent' },
      });
    return h.urgent;
  },
}));

import { Hono } from 'hono';
import { signAccessToken } from '../src/auth/jwt.js';
import type { Database } from '@haive/database';
import { moduleManifestSchema } from '@haive/shared/modularity';
import { mountModules, moduleRoutes } from '../src/modules/loader.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const settings = {
  form: { title: 'Settings', fields: [{ id: 'limit', type: 'text', label: 'Limit' }] },
  defaults: { limit: '5' },
};

const manifestOf = (id: string, extra: Record<string, unknown> = {}) =>
  moduleManifestSchema.parse({
    id,
    name: id,
    version: '1.0.0',
    schemaVersion: 1,
    nav: [{ href: `/m/${id}`, label: id }],
    globalSettings: settings,
    ...extra,
  });

const routesOf = (id: string) => () =>
  new Hono<AppEnv>()
    .get('/x', (c) => c.json({ module: id }))
    .get('/custom', (c) => {
      c.header('Cache-Control', 'private, max-age=60');
      return c.json({ module: id });
    })
    .post('/x', (c) => c.json({ module: id }));

async function buildApp() {
  const app = new Hono<AppEnv>();
  const loaded = await mountModules(
    app,
    [
      {
        packageName: '@haive/module-alpha',
        manifest: manifestOf('alpha'),
        routes: routesOf('alpha'),
      },
      { packageName: '@haive/module-beta', manifest: manifestOf('beta'), routes: routesOf('beta') },
      {
        packageName: '@haive/module-gamma',
        manifest: manifestOf('gamma', { apiRequiresAdmin: true }),
        routes: routesOf('gamma'),
      },
    ],
    { db: {} as Database },
  );
  app.route('/modules', moduleRoutes(loaded));
  app.onError(errorHandler);
  return app;
}

const read = async (app: Hono<AppEnv>, path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
};

beforeEach(async () => {
  h.role = 'admin';
  h.anonymous = false;
  h.mustChangePassword = false;
  h.token = await signAccessToken({ sub: h.userId, role: 'admin', tv: 0 });
  h.deactivated = new Set();
  h.reads = 0;
  h.intentRows = [];
  h.stored = new Map();
  h.toggle = { kind: 'missing' };
  h.toggles = [];
  h.urgent = { kind: 'missing' };
  h.urgents = [];
  h.audits = [];
  h.publishes = [];
  h.publishImpl = null;
});

describe('/m/<id> Cache-Control', () => {
  it('covers an anonymous request', async () => {
    h.anonymous = true;
    const res = await read(await buildApp(), '/m/alpha/x');
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('covers a forced password change', async () => {
    h.mustChangePassword = true;
    const res = await read(await buildApp(), '/m/alpha/x');
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).code).toBe('must_change_password');
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('covers a non-admin refused by an admin-only module', async () => {
    h.role = 'user';
    const res = await read(await buildApp(), '/m/gamma/x');
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('covers a deactivated module', async () => {
    h.deactivated.add('alpha');
    const res = await read(await buildApp(), '/m/alpha/x');
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('covers an unknown module, matching a deactivated one', async () => {
    const app = await buildApp();
    const unknown = await read(app, '/m/ghost/x');
    expect(unknown.status).toBe(404);
    expect(unknown.headers['cache-control']).toBe('private, no-store');
    h.deactivated.add('alpha');
    expect(await read(app, '/m/alpha/x')).toEqual(unknown);
  });
  it('supplies a default on a successful response', async () => {
    const res = await read(await buildApp(), '/m/alpha/x');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('preserves the module’s own policy', async () => {
    const res = await read(await buildApp(), '/m/alpha/custom');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=60');
  });
});
describe('mountModules on an app that has served a request', () => {
  it('adds nothing for a call without route modules', async () => {
    const app = new Hono<AppEnv>().get('/ping', (c) => c.text('ok'));
    expect((await app.request('/ping')).status).toBe(200);
    await expect(mountModules(app, [], { db: {} as Database })).resolves.toEqual([]);
    expect((await app.request('/m/alpha/x')).headers.get('Cache-Control')).toBeNull();
  });
});

describe('/m/<id> for a deactivated module', () => {
  it.each(['admin', 'user'])(
    'role %s: checks admin authorization before hiding a deactivated module',
    async (role) => {
      const app = await buildApp();
      h.role = role;
      h.deactivated = new Set(['alpha', 'gamma']);
      for (const init of [undefined, { method: 'POST' }]) {
        const unknown = await read(app, '/m/ghost/x', init);
        expect(unknown.status).toBe(404);
        for (const path of ['/m/alpha', '/m/alpha/x', '/m/alpha/deep/er']) {
          expect(await read(app, path, init)).toEqual(unknown);
        }
        const adminModule = await read(app, '/m/gamma/x', init);
        if (role === 'admin') expect(adminModule).toEqual(unknown);
        else expect(adminModule.status).toBe(403);
      }
    },
  );

  it('leaves an active module as it was, the admin-only one included', async () => {
    const app = await buildApp();
    h.deactivated = new Set(['alpha']);
    expect(await read(app, '/m/beta/x')).toMatchObject({
      status: 200,
      body: JSON.stringify({ module: 'beta' }),
    });
    h.role = 'user';
    expect((await read(app, '/m/gamma/x')).status).toBe(403);
    h.deactivated = new Set(['alpha', 'gamma']);
    expect((await read(app, '/m/gamma/x')).status).toBe(403);
  });

  it('asks for a login first and reads nothing for a request with no session', async () => {
    const app = await buildApp();
    h.anonymous = true;
    const active = await read(app, '/m/alpha/x');
    expect(active.status).toBe(401);
    h.deactivated = new Set(['alpha']);
    expect(await read(app, '/m/alpha/x')).toEqual(active);
    expect(h.reads).toBe(0);
  });
});

describe('GET /modules', () => {
  const idsFor = async (role: string) => {
    h.role = role;
    const res = await (await buildApp()).request('/modules');
    return ((await res.json()) as { modules: { id: string }[] }).modules.map((m) => m.id);
  };

  it.each(['admin', 'user'])(
    'role %s: lists every module while none is deactivated',
    async (role) => {
      expect(await idsFor(role)).toEqual(['alpha', 'beta', 'gamma']);
    },
  );

  it.each(['admin', 'user'])('role %s: leaves a deactivated module out', async (role) => {
    h.deactivated = new Set(['alpha', 'gamma']);
    expect(await idsFor(role)).toEqual(['beta']);
  });
});

describe('/modules/:id/settings/:kind for a deactivated module', () => {
  const put = { method: 'PUT', body: JSON.stringify({ values: { limit: '9' } }) };

  it('answers GET and PUT as it answers a module that does not exist', async () => {
    const app = await buildApp();
    h.deactivated = new Set(['alpha']);
    for (const init of [undefined, put]) {
      const unknown = await read(app, '/modules/ghost/settings/global', init);
      expect(unknown.status).toBe(404);
      expect(await read(app, '/modules/alpha/settings/global', init)).toEqual(unknown);
    }
    expect(h.stored.size).toBe(0);
  });

  it('still serves an active module', async () => {
    const app = await buildApp();
    h.deactivated = new Set(['alpha']);
    expect((await read(app, '/modules/beta/settings/global')).status).toBe(200);
    expect((await read(app, '/modules/beta/settings/global', put)).status).toBe(200);
  });
});

describe('GET /modules/loaded', () => {
  it('lists a deactivated module with when it was deactivated', async () => {
    const off = new Date('2026-10-14T08:00:00.000Z');
    h.intentRows = [
      {
        moduleId: 'alpha',
        packageName: '@haive/module-alpha',
        name: 'alpha',
        source: 'local',
        installedVersion: '1.0.0',
        entitlementId: null,
        firstLoadedAt: off,
        lastLoadedAt: off,
        missingAt: null,
        deactivatedAt: off,
        tornDownAt: null,
        updatedAt: off,
      },
    ];
    h.deactivated = new Set(['alpha']);
    const res = await (await buildApp()).request('/modules/loaded');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      intent: { moduleId: string; deactivatedAt: string }[];
      modules: { rows: { id: string; deactivatedAt: string | null }[] };
    };
    expect(body.intent[0]).toMatchObject({ moduleId: 'alpha', deactivatedAt: off.toISOString() });
    expect(body.modules.rows.map((r) => [r.id, r.deactivatedAt])).toEqual([
      ['alpha', off.toISOString()],
      ['beta', null],
      ['gamma', null],
    ]);
  });
});

describe('PATCH /modules/:id', () => {
  const patch = async (id: string, body: unknown) =>
    (await buildApp()).request(`/modules/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('refuses a user before it reads or changes anything', async () => {
    h.role = 'user';
    const res = await patch('alpha', { active: false });
    expect(res.status).toBe(403);
    expect(h.toggles).toEqual([]);
    expect(h.audits).toEqual([]);
  });

  it.each([
    {},
    { active: 'no' },
    { active: null },
    { active: false, extra: 1 },
    { Active: false },
    { active: true, mode: 'urgent' },
    { active: true, mode: 'graceful' },
    { active: false, mode: 'urgent', extra: 1 },
  ])('refuses the body %j', async (body) => {
    const res = await patch('alpha', body);
    expect(res.status).toBe(400);
    expect(h.toggles).toEqual([]);
  });

  it('answers 404 for a module with no recorded row, and audits nothing', async () => {
    h.toggle = { kind: 'missing' };
    const res = await patch('ghost', { active: false });
    expect(res.status).toBe(404);
    expect(h.toggles).toEqual([['ghost', false]]);
    expect(h.audits).toEqual([]);
  });

  it('answers 409 with the live tasks that use the module, and audits nothing', async () => {
    const tasks = [
      { id: 't1', title: 'T', status: 'running', ownerId: 'u1', currentStepId: 'module.alpha.x' },
    ];
    h.toggle = { kind: 'open', tasks, capped: true };
    const res = await patch('alpha', { active: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: expect.any(String),
      code: 'module_tasks_open',
      tasks,
      capped: true,
    });
    expect(h.audits).toEqual([]);
  });

  it('answers 404 for an urgent request on a module with no recorded row, and audits nothing', async () => {
    const res = await patch('ghost', { active: false, mode: 'urgent' });
    expect(res.status).toBe(404);
    expect(h.urgents).toEqual([['ghost', '00000000-0000-4000-8000-0000000000a1']]);
    expect(h.toggles).toEqual([]);
    expect(h.audits).toEqual([]);
  });

  it('answers an urgent request with what it stopped and left, and audits its mode', async () => {
    const stopped = [
      { id: 't1', title: 'A', killed: 1, cancelled: 1, stopped: 1, eventError: 'event refused' },
    ];
    const left = [{ id: 't2', title: 'B', status: 'running', currentStepId: '07-x' }];
    const failed = [{ id: 't3', error: 'refused' }];
    h.urgent = {
      kind: 'ok',
      deactivatedAt: new Date('2026-10-14T08:00:00.000Z'),
      stopped,
      left,
      failed,
      capped: true,
    };
    const res = await patch('alpha', { active: false, mode: 'urgent' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      moduleId: 'alpha',
      active: false,
      deactivatedAt: '2026-10-14T08:00:00.000Z',
      stopped,
      left,
      failed,
      capped: true,
    });
    expect(h.toggles).toEqual([]);
    expect(h.audits).toEqual([
      {
        actorUserId: '00000000-0000-4000-8000-0000000000a1',
        action: 'module.deactivate',
        targetType: 'module',
        targetId: null,
        metadata: { moduleId: 'alpha', mode: 'urgent' },
      },
    ]);
  });

  it.each<[boolean, string, string | null]>([
    [false, 'module.deactivate', '2026-10-14T08:00:00.000Z'],
    [true, 'module.activate', null],
  ])('answers 200 and audits for active=%s', async (active, action, stamp) => {
    h.toggle = { kind: 'ok', deactivatedAt: stamp === null ? null : new Date(stamp) };
    const res = await patch('alpha', { active });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ moduleId: 'alpha', active, deactivatedAt: stamp });
    expect(h.toggles).toEqual([['alpha', active]]);
    expect(h.audits).toEqual([
      {
        actorUserId: '00000000-0000-4000-8000-0000000000a1',
        action,
        targetType: 'module',
        targetId: null,
        metadata: { moduleId: 'alpha' },
      },
    ]);
  });

  describe('the activation signal', () => {
    const activated = { kind: 'ok', deactivatedAt: null };
    const audited = [expect.objectContaining({ action: 'module.activate' })];

    it('publishes the module id once, before the response, when a module is activated', async () => {
      h.toggle = activated;
      const res = await patch('alpha', { active: true });
      expect(res.status).toBe(200);
      expect(h.publishes).toEqual([['haive:module-activated', 'alpha']]);
    });

    it('publishes nothing for a deactivation, an urgent deactivation, a missing module or the 409', async () => {
      h.toggle = { kind: 'ok', deactivatedAt: new Date('2026-10-14T08:00:00.000Z') };
      expect((await patch('alpha', { active: false })).status).toBe(200);
      h.urgent = {
        kind: 'ok',
        deactivatedAt: new Date('2026-10-14T08:00:00.000Z'),
        stopped: [],
        left: [],
        failed: [],
        capped: false,
      };
      await patch('alpha', { active: false, mode: 'urgent' });
      h.toggle = { kind: 'missing' };
      expect((await patch('ghost', { active: true })).status).toBe(404);
      h.toggle = { kind: 'open', tasks: [], capped: false };
      expect((await patch('alpha', { active: true })).status).toBe(409);
      expect(h.publishes).toEqual([]);
    });

    it.each<[string, () => unknown]>([
      [
        'throws synchronously',
        () => {
          throw new Error('redis is not initialised');
        },
      ],
      ['rejects', () => Promise.reject(new Error('connection closed'))],
      ['never settles', () => new Promise(() => {})],
    ])('answers 200 and audits when the publish %s', async (_label, impl) => {
      h.toggle = activated;
      h.publishImpl = impl;
      const timeout = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 1000),
      );
      const res = await Promise.race([patch('alpha', { active: true }), timeout]);
      expect(res).not.toBe('timeout');
      expect((res as Response).status).toBe(200);
      expect(h.publishes).toHaveLength(1);
      expect(h.audits).toEqual(audited);
    });
  });
});

describe('GET /modules/:id/dependents', () => {
  it('preflights without toggling, auditing or publishing', async () => {
    const res = await (await buildApp()).request('/modules/alpha/dependents');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(h.dependents);
    expect(h.toggles).toEqual([]);
    expect(h.urgents).toEqual([]);
    expect(h.audits).toEqual([]);
    expect(h.publishes).toEqual([]);
  });

  it('refuses nonadministrators', async () => {
    h.role = 'user';
    expect((await (await buildApp()).request('/modules/alpha/dependents')).status).toBe(403);
  });
});
