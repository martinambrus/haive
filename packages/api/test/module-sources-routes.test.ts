import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { configService, secretsService } from '@haive/shared';
import { Hono } from 'hono';
import { HttpError, type AppEnv } from '../src/context.js';
import { isForeignOrigin, trustedOrigins } from '../src/lib/request-origin.js';
import { moduleRoutes } from '../src/modules/loader.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  role: 'admin',
  auditFails: false,
  enqueue: vi.fn(),
}));
vi.mock('../src/queues.js', () => ({
  getModuleControlQueue: () => ({ add: h.enqueue }),
  getModuleSourceQueue: () => ({ add: h.enqueue }),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', async (original) => ({
  ...(await original<typeof import('../src/middleware/auth.js')>()),
  requireAuth: async (
    c: { set: (key: string, value: string) => void },
    next: () => Promise<void>,
  ) => {
    c.set('userId', '00000000-0000-4000-8000-000000000337');
    c.set('userRole', h.role);
    await next();
  },
}));
vi.mock('../src/lib/audit.js', async (original) => {
  const audit = await original<typeof import('../src/lib/audit.js')>();
  return {
    ...audit,
    insertAuditEvent: async (...args: Parameters<typeof audit.insertAuditEvent>) => {
      if (h.auditFails) throw new Error('audit refused');
      return audit.insertAuditEvent(...args);
    },
  };
});
const url = process.env.MODULE_SOURCES_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/module_sources_test'))
  throw new Error('Use a dedicated module_sources_test database');
const actor = '00000000-0000-4000-8000-000000000337';
const git = { kind: 'git', moduleId: 'alpha', url: 'https://example.com/alpha.git', ref: 'main' };
const registry = {
  kind: 'registry',
  moduleId: 'beta',
  packageName: '@haive-module/beta',
  version: '1.2.3',
};
const token = randomBytes(24).toString('hex');
const replacementToken = randomBytes(24).toString('hex');
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const app = new Hono<AppEnv>();
app.onError(errorHandler);
app.use('*', async (c, next) => {
  if (
    !SAFE_METHODS.has(c.req.method) &&
    isForeignOrigin(c.req.header('origin'), c.req.header('host'), trustedOrigins())
  )
    throw new HttpError(403, 'Refused a request from another page');
  await next();
});
app.route('/modules', moduleRoutes([]));
const send = (method: string, path = '', body?: unknown) =>
  app.request('/modules/sources' + path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
type Source = { id: string; moduleId: string; hasToken: boolean; resolvedSha: string | null };
const key = (id: string) => 'module_source:' + id + ':token';
async function add(body: unknown = { ...git, token }) {
  const res = await send('POST', '', body);
  expect(res.status).toBe(201);
  const source = (await res.json()) as Source;
  expect(JSON.stringify(source)).not.toContain(token);
  return source;
}
let db: Database;
let close: () => Promise<void>;
describe.skipIf(!url)('module install sources (real database)', () => {
  beforeAll(async () => {
    const connection = createDatabase(url!);
    db = connection;
    close = () => connection.$client.end({ timeout: 5 });
    h.db = db;
    vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(randomBytes(32).toString('hex'));
    await secretsService.initialize(db);
    await db
      .insert(schema.users)
      .values({
        id: actor,
        emailEncrypted: 'test',
        emailBlindIndex: actor,
        passwordHash: 'test',
        role: 'admin',
      })
      .onConflictDoNothing();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await close?.();
  });
  beforeEach(async () => {
    h.role = 'admin';
    h.auditFails = false;
    h.enqueue.mockReset().mockResolvedValue({ id: 'fetch' });
    vi.stubEnv('HAIVE_PUBLISHED_INSTALL', 'true');
    await db.execute(
      sql.raw(
        "DO $$ BEGIN IF to_regclass('module_sources') IS NOT NULL THEN DELETE FROM module_sources; END IF; END $$",
      ),
    );
    await db.execute(sql.raw("DELETE FROM system_secrets WHERE key LIKE 'module_source:%'"));
    await db.execute(sql.raw("DELETE FROM audit_events WHERE target_type = 'module_source'"));
    secretsService.clearCache();
  });
  it('queues a fetch with its audit, refuses concurrent edits and clears the SHA only on Refresh', async () => {
    const source = await add();
    await db
      .update(schema.moduleSources)
      .set({ resolvedSha: 'a'.repeat(40), resolvedRef: 'refs/heads/main' })
      .where(eq(schema.moduleSources.id, source.id));
    expect((await send('POST', '/' + source.id + '/fetch', {})).status).toBe(202);
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect((await send('POST', '/' + source.id + '/fetch', {})).status).toBe(409);
    expect((await send('PUT', '/' + source.id, { ...git, ref: 'other' })).status).toBe(409);
    expect((await send('DELETE', '/' + source.id)).status).toBe(409);
    expect(await db.select().from(schema.moduleSources)).toMatchObject([
      { fetchStatus: 'queued', resolvedSha: 'a'.repeat(40), resolvedRef: 'refs/heads/main' },
    ]);
    expect(
      await db.execute(sql.raw("SELECT id FROM audit_events WHERE action='module_source.fetch'")),
    ).toHaveLength(1);
    await db
      .update(schema.moduleSources)
      .set({ fetchStatus: 'pinned' })
      .where(eq(schema.moduleSources.id, source.id));
    expect((await send('POST', '/' + source.id + '/fetch', { refresh: true })).status).toBe(202);
    expect(await db.select().from(schema.moduleSources)).toMatchObject([
      { resolvedSha: null, resolvedRef: null },
    ]);
  });
  it('rolls enqueue-state back when its audit fails', async () => {
    const source = await add();
    h.auditFails = true;
    expect((await send('POST', '/' + source.id + '/fetch', {})).status).toBe(500);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(await db.select().from(schema.moduleSources)).toMatchObject([{ fetchStatus: null }]);
  });
  it('requires admin and a published install, and rejects foreign origins', async () => {
    const source = await add();
    h.role = 'user';
    expect((await send('POST', '/' + source.id + '/fetch', {})).status).toBe(403);
    h.role = 'admin';
    vi.stubEnv('HAIVE_PUBLISHED_INSTALL', '');
    expect((await send('POST', '/' + source.id + '/fetch', {})).status).toBe(409);
    vi.stubEnv('HAIVE_PUBLISHED_INSTALL', 'true');
    expect(
      (
        await app.request('/modules/sources/' + source.id + '/fetch', {
          method: 'POST',
          headers: { origin: 'https://foreign.example', 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(h.enqueue).not.toHaveBeenCalled();
  });
  it.each(['GET', 'POST', 'PUT', 'DELETE'])('refuses a normal user: %s', async (method) => {
    h.role = 'user';
    expect(
      (
        await send(
          method,
          method === 'PUT' || method === 'DELETE' ? '/00000000-0000-4000-8000-000000000001' : '',
          git,
        )
      ).status,
    ).toBe(403);
  });
  it('lists sources and capability without exposing tokens', async () => {
    const source = await add();
    const res = await send('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ writable: true, sources: [source] });
    expect(JSON.stringify(source)).not.toContain(token);
  });
  it('keeps requested ref and unused fetch fields, encrypting the token', async () => {
    const source = await add();
    expect(source).toMatchObject({
      hasToken: true,
      resolvedSha: null,
      ref: 'main',
      fetchStatus: null,
      fetchedAt: null,
      lastError: null,
    });
    const secret = await db.query.systemSecrets.findFirst({
      where: eq(schema.systemSecrets.key, key(source.id)),
    });
    expect(secret).toBeDefined();
    expect(secret!.encryptedValue).not.toContain(token);
    expect(await secretsService.get(key(source.id))).toBe(token);
  });
  it.each([undefined, ''])('keeps token on an edit with token %s', async (value) => {
    const source = await add();
    const res = await send('PUT', '/' + source.id, {
      ...git,
      ref: 'v2',
      ...(value === undefined ? {} : { token: value }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hasToken: true, ref: 'v2' });
    expect(await secretsService.getFresh(key(source.id))).toBe(token);
  });
  it('replaces and explicitly clears a token without returning it', async () => {
    const source = await add();
    const res = await send('PUT', '/' + source.id, { ...git, token: replacementToken });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(replacementToken);
    const cleared = await send('PUT', '/' + source.id, { ...git, clearToken: true });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ hasToken: false });
    expect(await secretsService.getFresh(key(source.id))).toBeNull();
  });
  describe('a URL edit that moves the source to another origin', () => {
    const elsewhere = [
      ['host', 'https://other.example.com/alpha.git'],
      ['port', 'https://example.com:8443/alpha.git'],
    ] as const;
    const pin = {
      resolvedSha: 'a'.repeat(40),
      resolvedRef: 'refs/heads/main',
      fetchStatus: 'pinned',
    };
    const audits = (id: string) =>
      db.select().from(schema.auditEvents).where(eq(schema.auditEvents.targetId, id));
    it.each(elsewhere)(
      'refuses a blank token field when the %s changes, and writes nothing',
      async (_what, url) => {
        const source = await add();
        await db
          .update(schema.moduleSources)
          .set(pin)
          .where(eq(schema.moduleSources.id, source.id));
        for (const edit of [{}, { token: '' }]) {
          const res = await send('PUT', '/' + source.id, { ...git, url, ...edit });
          expect(res.status).toBe(400);
          expect(await res.json()).toMatchObject({
            code: 'module_source_token_origin',
            error: expect.stringContaining('enter the token again or clear it'),
          });
        }
        expect(await db.select().from(schema.moduleSources)).toMatchObject([
          { url: git.url, hasToken: true, ...pin },
        ]);
        expect(await secretsService.getFresh(key(source.id))).toBe(token);
        expect(await audits(source.id)).toHaveLength(1);
      },
    );
    it.each(elsewhere)(
      'accepts a %s change with a new token or an explicit clear',
      async (_what, url) => {
        const replaced = await add();
        const changed = await send('PUT', '/' + replaced.id, {
          ...git,
          url,
          token: replacementToken,
        });
        expect(changed.status).toBe(200);
        expect(await changed.json()).toMatchObject({ url, hasToken: true });
        expect(await secretsService.getFresh(key(replaced.id))).toBe(replacementToken);
        const cleared = await add({ ...git, moduleId: 'beta', token });
        const res = await send('PUT', '/' + cleared.id, {
          ...git,
          moduleId: 'beta',
          url,
          clearToken: true,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ url, hasToken: false });
        expect(await secretsService.getFresh(key(cleared.id))).toBeNull();
      },
    );
    it('keeps the token for another path on the same origin, default port spelled out', async () => {
      const source = await add();
      const res = await send('PUT', '/' + source.id, {
        ...git,
        url: 'https://EXAMPLE.com:443/other/alpha.git',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ hasToken: true });
      expect(await secretsService.getFresh(key(source.id))).toBe(token);
    });
    it('moves a source that holds no token without asking for one', async () => {
      const source = await add(git);
      const res = await send('PUT', '/' + source.id, { ...git, url: elsewhere[0][1] });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: elsewhere[0][1], hasToken: false });
    });
    it('refuses keeping a stored registry row token for a git URL', async () => {
      const [row] = await db
        .insert(schema.moduleSources)
        .values({ ...registry, kind: 'registry', hasToken: true })
        .returning();
      await secretsService.set(key(row!.id), token, 'Module source access token');
      const edit = { ...git, moduleId: 'beta' };
      const res = await send('PUT', '/' + row!.id, edit);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'module_source_token_origin' });
      expect(await db.select().from(schema.moduleSources)).toMatchObject([{ kind: 'registry' }]);
      expect((await send('PUT', '/' + row!.id, { ...edit, clearToken: true })).status).toBe(200);
      expect(await secretsService.getFresh(key(row!.id))).toBeNull();
    });
  });
  it('refuses creating and updating registry sources with 400', async () => {
    const source = await add();
    expect((await send('POST', '', registry)).status).toBe(400);
    expect((await send('PUT', '/' + source.id, registry)).status).toBe(400);
    expect(await db.select().from(schema.moduleSources)).toMatchObject([{ kind: 'git' }]);
  });
  it('lists and deletes a stored registry source with its token and audit', async () => {
    const [source] = await db
      .insert(schema.moduleSources)
      .values({
        ...registry,
        kind: 'registry',
        hasToken: true,
        fetchStatus: 'queued',
      })
      .returning();
    await secretsService.set(key(source!.id), token, 'Module source access token');
    const res = await send('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sources: [{ ...registry, id: source!.id }] });
    const fetch = await send('POST', '/' + source!.id + '/fetch', {});
    expect(fetch.status).toBe(400);
    expect(await fetch.json()).toMatchObject({ code: 'module_source_kind_unsupported' });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect((await send('DELETE', '/' + source!.id)).status).toBe(200);
    expect(await db.select().from(schema.moduleSources)).toEqual([]);
    expect(await secretsService.getFresh(key(source!.id))).toBeNull();
    expect(
      await db.query.auditEvents.findFirst({
        where: eq(schema.auditEvents.targetId, source!.id),
      }),
    ).toMatchObject({
      action: 'module_source.delete',
      metadata: { moduleId: 'beta', kind: 'registry' },
    });
  });
  it.each([
    { ...git, moduleId: 'Bad' },
    { ...git, moduleId: 'alpha\n' },
    { ...git, moduleId: 'a'.repeat(24) },
    { ...git, url: 'http://example.com/a' },
    { ...git, url: `https://user:${encodeURIComponent(token)}@example.com/a` },
    { ...git, url: `https://example.com/a?token=${token}` },
    { ...git, url: 'https://example.com/a#ref' },
    { ...git, url: 'https://example.com/a?' },
    { ...git, url: 'https://example.com/a#' },
    { ...git, ref: '' },
    { ...git, version: '1.0.0' },
    { ...git, token, clearToken: true },
  ])('rejects invalid source %#', async (body) => {
    expect((await send('POST', '', body)).status).toBe(400);
  });
  describe('bare branch and tag refs', () => {
    it.each([
      '-x',
      '--upload-pack=touch /tmp/x',
      '-c core.sshCommand=x',
      '+x',
      '+refs/heads/*:refs/heads/*',
      ' main ',
      'a b',
      'a\tb',
      'a\u00a0b',
      'a..b',
      'a:b',
      'a\u0000b',
      'a\u001fb',
      'a\u007fb',
      'refs/heads/main',
      'refs/tags/v1',
      'a\\b',
      'a~b',
      'a^b',
      'a?b',
      'a*b',
      'a[b',
      'a@{b',
      'a/',
      '/a',
      'a//b',
      '.a',
      'a/.b',
      'a.',
      'a.lock',
      'a.lock/b',
      '@',
      'HEAD',
    ])('rejects ref %j on create and update', async (ref) => {
      const source = await add();
      expect((await send('POST', '', { ...git, moduleId: 'other', ref })).status).toBe(400);
      expect((await send('PUT', '/' + source.id, { ...git, ref })).status).toBe(400);
      expect(await (await send('GET')).json()).toMatchObject({ sources: [{ ref: 'main' }] });
    });
    it.each(['v1.2.3', 'feature/x'])('accepts ref %s on create and update', async (ref) => {
      const source = await add({ ...git, ref });
      expect(source).toMatchObject({ ref });
      const res = await send('PUT', '/' + source.id, { ...git, ref });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ref });
    });
  });
  describe('fetch pin invalidation', () => {
    const pin = {
      resolvedSha: 'a'.repeat(40),
      resolvedRef: 'refs/heads/main',
      fetchStatus: 'fetched',
      fetchedAt: new Date('2026-01-01T00:00:00Z'),
      lastError: 'old fetch diagnostic',
    };
    it.each([
      ['kind', registry, git],
      ['moduleId', git, { ...git, moduleId: 'gamma' }],
      ['url', git, { ...git, url: 'https://example.com/other.git' }],
      ['ref', git, { ...git, ref: 'feature/x' }],
    ])('clears fetch state when %s changes', async (_field, initial, changed) => {
      const source =
        initial.kind === 'registry'
          ? (
              await db
                .insert(schema.moduleSources)
                .values({ ...registry, kind: 'registry' })
                .returning()
            )[0]!
          : await add(initial);
      await db.update(schema.moduleSources).set(pin).where(eq(schema.moduleSources.id, source.id));
      const res = await send('PUT', '/' + source.id, changed);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ...changed,
        resolvedSha: null,
        resolvedRef: null,
        fetchStatus: null,
        fetchedAt: null,
        lastError: null,
      });
    });
    it.each([{}, { token: '' }, { token: replacementToken }, { clearToken: true }])(
      'preserves fetch state for an unchanged source with token edit %j',
      async (edit) => {
        const source = await add();
        await db
          .update(schema.moduleSources)
          .set(pin)
          .where(eq(schema.moduleSources.id, source.id));
        const res = await send('PUT', '/' + source.id, { ...git, ...edit });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ...pin, fetchedAt: pin.fetchedAt.toISOString() });
      },
    );
  });
  it('refuses duplicate ids on create and edit', async () => {
    await add();
    const second = await add({ ...git, moduleId: 'beta' });
    expect((await send('POST', '', git)).status).toBe(409);
    expect((await send('PUT', '/' + second.id, git)).status).toBe(409);
  });
  it('defaults to read-only on source checkouts and refuses all writes with a named reason', async () => {
    const source = await add();
    vi.stubEnv('HAIVE_PUBLISHED_INSTALL', '');
    expect(await (await send('GET')).json()).toMatchObject({ writable: false });
    for (const [method, path, body] of [
      ['POST', '', git],
      ['PUT', '/' + source.id, git],
      ['DELETE', '/' + source.id, undefined],
    ] as const) {
      const res = await send(method, path, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'source_checkout' });
    }
  });
  describe('audit metadata', () => {
    it.each([{}, { token: '' }, { clearToken: true }])(
      'records creation without a token using %j',
      async (edit) => {
        const source = await add({ ...git, ...edit });
        const audit = await db.query.auditEvents.findFirst({
          where: eq(schema.auditEvents.targetId, source.id),
        });
        expect(audit?.metadata).toEqual({
          moduleId: git.moduleId,
          kind: git.kind,
          tokenSet: false,
          tokenCleared: 'clearToken' in edit,
        });
      },
    );
    it('records token changes and deleted source identity without secret metadata', async () => {
      const source = await add();
      for (const edit of [{}, { token: '' }, { token: replacementToken }, { clearToken: true }]) {
        const res = await send('PUT', '/' + source.id, { ...git, moduleId: 'gamma', ...edit });
        expect(res.status).toBe(200);
      }
      const res = await send('DELETE', '/' + source.id);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(token);
      expect(await secretsService.getFresh(key(source.id))).toBeNull();
      const audits = await db
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.targetId, source.id))
        .orderBy(schema.auditEvents.createdAt);
      expect(audits.map((a) => ({ action: a.action, metadata: a.metadata }))).toEqual([
        {
          action: 'module_source.create',
          metadata: { moduleId: 'alpha', kind: 'git', tokenSet: true, tokenCleared: false },
        },
        ...[
          { tokenSet: false, tokenCleared: false },
          { tokenSet: false, tokenCleared: false },
          { tokenSet: true, tokenCleared: false },
          { tokenSet: false, tokenCleared: true },
        ].map((flags) => ({
          action: 'module_source.update',
          metadata: { moduleId: 'gamma', kind: 'git', ...flags },
        })),
        { action: 'module_source.delete', metadata: { moduleId: 'gamma', kind: 'git' } },
      ]);
      expect(JSON.stringify(audits)).not.toContain(token);
      expect(JSON.stringify(audits)).not.toContain(replacementToken);
      expect(await (await send('GET')).json()).toMatchObject({ sources: [] });
    });
  });
  it.each(['PUT', 'DELETE'])('answers malformed path IDs with 404 for %s', async (method) => {
    const res = await send(method, '/not-a-uuid', method === 'PUT' ? git : undefined);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found', code: null });
  });
  it.each(['PUT', 'DELETE'])(
    'maps row lock contention to module-busy for %s',
    async (method) => {
      const source = await add();
      const acquired = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const holder = db.transaction(async (tx) => {
        await tx
          .select()
          .from(schema.moduleSources)
          .where(eq(schema.moduleSources.id, source.id))
          .for('update');
        acquired.resolve();
        await released.promise;
      });
      try {
        await Promise.race([acquired.promise, holder]);
        const res = await send(
          method,
          '/' + source.id,
          method === 'PUT' ? { ...git, clearToken: true } : undefined,
        );
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: 'module-busy' });
      } finally {
        released.resolve();
        await holder;
      }
      expect(await (await send('GET')).json()).toMatchObject({ sources: [{ hasToken: true }] });
      expect(await secretsService.getFresh(key(source.id))).toBe(token);
      expect(
        await db
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.targetId, source.id)),
      ).toHaveLength(1);
    },
    15000,
  );
  describe('canonical source URLs', () => {
    it.each(['https:///host/a', 'https:////host/a', 'https://'])(
      'rejects empty authority %s on create and update',
      async (url) => {
        const source = await add();
        expect((await send('POST', '', { ...git, moduleId: 'other', url })).status).toBe(400);
        expect((await send('PUT', '/' + source.id, { ...git, url })).status).toBe(400);
      },
    );
    it('stores parsed canonical URLs on create and update', async () => {
      const source = await add({ ...git, url: 'https://EXAMPLE.com:443/a/../alpha.git' });
      expect(source).toMatchObject({ url: git.url });
      const res = await send('PUT', '/' + source.id, {
        ...git,
        url: 'https://EXAMPLE.com:443/b/../other.git',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: 'https://example.com/other.git' });
    });
    it.each(['https://localhost/a', 'https://127.0.0.1/a'])(
      'keeps private host policy for the fetch job: %s',
      async (url) => {
        expect(await add({ ...git, url })).toMatchObject({ url });
      },
    );
  });
  it('returns 404 for missing targets', async () => {
    for (const method of ['PUT', 'DELETE'])
      expect(
        (
          await send(
            method,
            '/00000000-0000-4000-8000-000000000001',
            method === 'PUT' ? git : undefined,
          )
        ).status,
      ).toBe(404);
  });
  it('rolls back source creation and its secret on audit failure', async () => {
    h.auditFails = true;
    const res = await send('POST', '', { ...git, token });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(token);
    expect(await (await send('GET')).json()).toMatchObject({ sources: [] });
    expect(
      await db.execute(sql.raw("SELECT key FROM system_secrets WHERE key LIKE 'module_source:%'")),
    ).toHaveLength(0);
  });
  it.each(['PUT', 'DELETE'])('rolls back %s and its secret on audit failure', async (method) => {
    const source = await add();
    h.auditFails = true;
    expect(
      (
        await send(
          method,
          '/' + source.id,
          method === 'PUT' ? { ...git, ref: 'changed', clearToken: true } : undefined,
        )
      ).status,
    ).toBe(500);
    expect(await (await send('GET')).json()).toMatchObject({
      sources: [{ ref: 'main', hasToken: true }],
    });
    expect(await secretsService.getFresh(key(source.id))).toBe(token);
    expect(
      await db.execute(sql.raw("SELECT id FROM audit_events WHERE target_type = 'module_source'")),
    ).toHaveLength(1);
  });
});
