import { tryCliAuthLock } from '@haive/database';
import { cliAuthScope, advanceVolumeLoginGeneration } from '@haive/shared/cli-auth-state';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  allowAudit,
  audits,
  cleanActor,
  createDatabase,
  KEK,
  makeActor,
  refuseAudit,
  schema,
} from './security-audit-db.js';
const url = process.env.CLI_SECRETS_AUDIT_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/cli_secrets_audit_test'))
  throw new Error('Use a dedicated cli_secrets_audit_test database');
const h = vi.hoisted(() => ({
  db: undefined as any,
  actor: '',
  exchange: vi.fn(),
  poll: vi.fn(),
  add: vi.fn(),
  stash: '',
  auditInsert: vi.fn(),
  auditLog: vi.fn(),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/lib/audit.js', async (original) => {
  const real = await original<any>();
  return {
    ...real,
    insertAuditEvent: async (db: any, event: any, options?: { id?: string }) => {
      h.auditInsert(event);
      return real.insertAuditEvent(db, event, options);
    },
    logAuditEvent: (event: any) => {
      h.auditLog(event);
      real.logAuditEvent(event);
    },
  };
});
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: any, next: any) => {
    c.set('userId', h.actor);
    await next();
  },
}));
vi.mock('../src/queues.js', () => ({
  getUsagePollQueue: () => ({ add: h.poll }),
  getCliExecQueue: () => ({ add: h.add }),
}));
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ eval: async () => h.stash }) }));
vi.mock('@haive/shared/claude-oauth', async (original) => ({
  ...(await original<any>()),
  exchangeClaudeAuthCode: h.exchange,
}));
import { configService, envelopeEncrypt, secretsService } from '@haive/shared';
import { saveCliLoginSecret } from '../src/lib/cli-login-secret.js';
import { cliProviderRoutes } from '../src/routes/cli-providers.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

describe.skipIf(!url)('CLI secrets commit with their audit, on Postgres', () => {
  let db: ReturnType<typeof createDatabase>;
  let provider: string;
  const app = new Hono<AppEnv>().onError(errorHandler).route('/cli-providers', cliProviderRoutes);
  const send = (method: string, path: string, body?: unknown) =>
    app.request(`/cli-providers/${provider}/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const secrets = () =>
    db
      .select()
      .from(schema.cliProviderSecrets)
      .where(eq(schema.cliProviderSecrets.providerId, provider));
  beforeAll(() => {
    db = createDatabase(url!);
    h.db = db;
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    h.actor = (await makeActor(db)).id;
    h.auditInsert.mockClear();
    h.auditLog.mockClear();
    vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue(KEK);
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
    const [row] = await db
      .insert(schema.cliProviders)
      .values({ userId: h.actor, name: 'claude-code', label: 'test' })
      .returning();
    provider = row!.id;
    h.exchange.mockReset().mockResolvedValue({
      accessToken: 'synthetic-access',
      refreshToken: 'synthetic-refresh',
      scopes: ['user:profile'],
      expiresAt: Date.now() + 10000,
    });
    h.stash = JSON.stringify({ verifier: 'synthetic-verifier', state: 'state' });
    h.poll.mockReset().mockResolvedValue(undefined);
    h.add.mockReset().mockResolvedValue({});
  });
  afterEach(async () => {
    await allowAudit(db);
    await cleanActor(db, h.actor);
    vi.restoreAllMocks();
  });
  it.each([
    ['usage-auth', 'CLAUDE_USAGE_OAUTH'],
    ['secrets/CLAUDE_USAGE_OAUTH', 'CLAUDE_USAGE_OAUTH'],
    ['secrets/CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  ])(
    'auth delete %s refuses a held scope, then commits without advancing generation',
    async (path, name) => {
      const before = (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider),
      }))!;
      await db.insert(schema.cliProviderSecrets).values({
        providerId: provider,
        secretName: name,
        encryptedValue: 'before',
        encryptedDek: 'before',
      });
      const priorSecrets = await secrets();
      const release = await tryCliAuthLock(db, cliAuthScope(before));
      expect(release).not.toBeNull();
      try {
        const res = await send('DELETE', path);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          code: 'cli_auth_busy',
          error: expect.any(String),
        });
        expect(await secrets()).toEqual(priorSecrets);
        expect(await audits(db)).toHaveLength(0);
      } finally {
        await release?.();
      }
      await refuseAudit(db, h.actor);
      expect((await send('DELETE', path)).status).toBe(500);
      expect(await secrets()).toEqual(priorSecrets);
      await allowAudit(db);
      expect((await send('DELETE', path)).status).toBe(200);
      expect(await secrets()).toHaveLength(0);
      expect(await audits(db)).toHaveLength(1);
      expect(
        (await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider),
        }))!.authGeneration,
      ).toBe(before.authGeneration);
      const releaseAgain = await tryCliAuthLock(db, cliAuthScope(before));
      try {
        expect(releaseAgain).not.toBeNull();
      } finally {
        await releaseAgain?.();
      }
    },
  );

  it.each(['manual', 'environment', 'usage'] as const)(
    '%s credential writes fence and commit their generation atomically',
    async (source) => {
      const before = (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider),
      }))!;
      const write = () =>
        source === 'environment'
          ? app.request(`/cli-providers/${provider}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-new' } }),
            })
          : send(
              'POST',
              source === 'manual' ? 'secrets' : 'usage-auth/complete',
              source === 'manual'
                ? { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'synthetic-new' }
                : { code: 'code#state' },
            );
      const release = await tryCliAuthLock(db, cliAuthScope(before));
      expect(release).not.toBeNull();
      try {
        expect((await write()).status).toBe(409);
      } finally {
        await release?.();
      }
      expect(await secrets()).toHaveLength(0);
      await refuseAudit(db, h.actor);
      expect((await write()).status).toBe(500);
      expect(
        (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }))!
          .authGeneration,
      ).toBe(before.authGeneration);
      expect(await secrets()).toHaveLength(0);
      await allowAudit(db);
      expect([200, 201]).toContain((await write()).status);
      expect(
        (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }))!
          .authGeneration,
      ).not.toBe(before.authGeneration);
      expect(await secrets()).toHaveLength(1);
    },
  );
  for (const change of [{ isolateAuth: true }, { authMode: 'api_key' }] as const) {
    it.each(['old', 'new'] as const)(
      `scope change ${JSON.stringify(change)} refuses a held %s scope, then releases both on success`,
      async (held) => {
        const before = (await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider),
        }))!;
        const scopes = [cliAuthScope(before), cliAuthScope({ ...before, ...change })];
        const patch = () =>
          app.request(`/cli-providers/${provider}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(change),
          });
        const release = await tryCliAuthLock(db, scopes[held === 'old' ? 0 : 1]!);
        expect(release).not.toBeNull();
        try {
          const res = await patch();
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
          expect(
            await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }),
          ).toEqual(before);
          expect(await audits(db)).toHaveLength(0);
        } finally {
          await release?.();
        }
        expect((await patch()).status).toBe(200);
        expect(
          await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }),
        ).toMatchObject({ ...change, authGeneration: before.authGeneration });
        for (const scope of scopes) {
          const releaseAgain = await tryCliAuthLock(db, scope);
          try {
            expect(releaseAgain).not.toBeNull();
          } finally {
            await releaseAgain?.();
          }
        }
      },
    );
  }
  it('audit refusal is scoped to this test actor', async () => {
    await refuseAudit(db, h.actor);
    let id: string | undefined;
    try {
      const [row] = await db
        .insert(schema.auditEvents)
        .values({ actorUserId: randomUUID(), action: 'unrelated.audit', targetType: 'user' })
        .returning();
      id = row!.id;
      expect(id).toBeDefined();
    } finally {
      await allowAudit(db);
      if (id) await db.delete(schema.auditEvents).where(eq(schema.auditEvents.id, id));
    }
  });
  it('actor cleanup preserves unrelated audit rows', async () => {
    const [row] = await db
      .insert(schema.auditEvents)
      .values({ actorUserId: randomUUID(), action: 'unrelated.audit', targetType: 'user' })
      .returning();
    try {
      await cleanActor(db, h.actor);
      expect(
        await db.query.auditEvents.findFirst({ where: eq(schema.auditEvents.id, row!.id) }),
      ).toBeDefined();
    } finally {
      await db.delete(schema.auditEvents).where(eq(schema.auditEvents.id, row!.id));
    }
  });
  for (const refused of [false, true])
    it(`no-op usage disconnect ${refused ? 'with refusing audit' : 'without token'} returns disconnected without a deletion row`, async () => {
      if (refused) await refuseAudit(db, h.actor);
      const res = await send('DELETE', 'usage-auth');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ connected: false });
      expect(await audits(db)).toEqual([]);
      expect((await send('DELETE', 'usage-auth')).status).toBe(200);
      expect(await audits(db)).toEqual([]);
    });
  const cases = [
    ['set', 'POST', 'secrets', { secretName: 'API_KEY', value: 'synthetic-secret' }],
    ['usage connect', 'POST', 'usage-auth/complete', { code: 'code#state' }],
    ['delete', 'DELETE', 'secrets/API_KEY', undefined],
    ['usage disconnect', 'DELETE', 'usage-auth', undefined],
  ] as const;
  for (const [label, method, path, body] of cases) {
    for (const refuse of [false, true])
      it(`${label}: ${refuse ? 'audit refusal rolls back and fails' : 'success writes one safe audit'}`, async () => {
        if (label === 'delete' || label === 'usage disconnect')
          await db.insert(schema.cliProviderSecrets).values({
            providerId: provider,
            secretName: label === 'delete' ? 'API_KEY' : 'CLAUDE_USAGE_OAUTH',
            encryptedValue: 'before',
            encryptedDek: 'before',
          });
        const before = await secrets();
        if (refuse) await refuseAudit(db, h.actor);
        const res = await send(method, path, body);
        expect(res.status).toBe(refuse ? 500 : label === 'set' ? 201 : 200);
        if (refuse) expect(await secrets()).toEqual(before);
        const rows = await audits(db);
        expect(rows).toHaveLength(refuse ? 0 : 1);
        if (!refuse) {
          expect(rows[0]).toMatchObject({
            actorUserId: h.actor,
            targetId: provider,
            targetType: 'cli_provider',
            metadata: {
              secretName: label === 'set' || label === 'delete' ? 'API_KEY' : 'CLAUDE_USAGE_OAUTH',
            },
          });
          expect(h.auditLog.mock.calls[0]![0]).toBe(h.auditInsert.mock.calls[0]![0]);
          expect(JSON.stringify(rows)).not.toContain('synthetic-');
        }
        // The HTTP exchange finishes before the write transaction opens. Refusing
        // its audit still rolls back the credential and never schedules a poll.
        if (label === 'usage connect') {
          expect(h.exchange).toHaveBeenCalledOnce();
          if (refuse) expect(h.poll).not.toHaveBeenCalled();
        }
      });
  }
  it.each(['create', 'patch', 'clone'])(
    '%s bounds sorted secret names and retains the full count',
    async (operation) => {
      const names = Array.from({ length: 60 }, (_, i) => `SECRET_${String(i).padStart(2, '0')}`);
      const envVars = Object.fromEntries(
        [...names].reverse().map((name) => [name, 'synthetic-value']),
      );
      if (operation === 'clone') {
        await db.insert(schema.cliProviderSecrets).values(
          names.slice(0, 55).map((secretName) => ({
            providerId: provider,
            secretName,
            ...envelopeEncrypt(randomUUID(), KEK),
          })),
        );
        await db
          .update(schema.cliProviders)
          .set({ envVars })
          .where(eq(schema.cliProviders.id, provider));
      }
      const response = await app.request(
        operation === 'create'
          ? '/cli-providers'
          : `/cli-providers/${provider}${operation === 'clone' ? '/clone' : ''}`,
        {
          method: operation === 'patch' ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body:
            operation === 'clone'
              ? undefined
              : JSON.stringify(
                  operation === 'create'
                    ? { name: 'claude-code', label: 'many secrets', authMode: 'api_key', envVars }
                    : { envVars },
                ),
        },
      );
      expect(response.status).toBe(operation === 'patch' ? 200 : 201);
      const rows = await audits(db);
      expect(rows).toHaveLength(operation === 'create' ? 2 : 1);
      const secretRows = rows.filter((row) => row.action !== 'cli_provider.create');
      expect(secretRows).toHaveLength(1);
      expect(secretRows[0]!.metadata).toMatchObject({
        secretCount: 60,
        secretNames: names.slice(0, 50),
      });
      expect(h.auditLog.mock.calls[0]![0]).toBe(h.auditInsert.mock.calls[0]![0]);
      expect(JSON.stringify(rows)).not.toContain('synthetic');
    },
  );
  for (const refused of [false, true]) {
    for (const operation of ['create', 'patch', 'clone', 'provider-delete'] as const)
      it(`${operation}: ${refused ? 'audit refusal undoes secrets and provider change' : 'commits safe audit'}`, async () => {
        await db.insert(schema.cliProviderSecrets).values({
          providerId: provider,
          secretName: 'API_KEY',
          ...envelopeEncrypt(randomUUID(), KEK),
        });
        const before = await db.select().from(schema.cliProviders);
        const beforeSecrets = await secrets();
        if (refused) await refuseAudit(db, h.actor);
        const envVars = { ANTHROPIC_API_KEY: 'synthetic-secret' };
        const res = await app.request(
          operation === 'create'
            ? '/cli-providers'
            : `/cli-providers/${provider}${operation === 'clone' ? '/clone' : ''}`,
          {
            method:
              operation === 'patch' ? 'PATCH' : operation === 'provider-delete' ? 'DELETE' : 'POST',
            headers: { 'content-type': 'application/json' },
            body:
              operation === 'provider-delete' || operation === 'clone'
                ? undefined
                : JSON.stringify(
                    operation === 'create'
                      ? { name: 'claude-code', label: 'created', authMode: 'api_key', envVars }
                      : { envVars },
                  ),
          },
        );
        expect(res.status).toBe(
          refused ? 500 : operation === 'clone' || operation === 'create' ? 201 : 200,
        );
        const rows = await audits(db);
        expect(rows).toHaveLength(refused ? 0 : operation === 'create' ? 2 : 1);
        if (!refused) {
          expect(h.auditLog.mock.calls[0]![0]).toBe(h.auditInsert.mock.calls[0]![0]);
          if (operation !== 'provider-delete')
            expect(
              rows.find((row) => row.action !== 'cli_provider.create')!.metadata,
            ).toMatchObject({
              secretNames: [operation === 'clone' ? 'API_KEY' : 'ANTHROPIC_API_KEY'],
            });
          if (operation === 'create')
            expect(rows.find((row) => row.action === 'cli_provider.create')).toMatchObject({
              actorUserId: h.actor,
              targetType: 'cli_provider',
              metadata: { fields: ['authMode'] },
            });
        }
        if (refused) {
          expect(await db.select().from(schema.cliProviders)).toEqual(before);
          expect(await secrets()).toEqual(beforeSecrets);
        }
      });
    it(`captured login token: ${refused ? 'refusal keeps prior secret and legacy environment' : 'commits token, scrub and audit together'}`, async () => {
      await db
        .update(schema.cliProviders)
        .set({
          envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'legacy-token', KEEP: 'yes' },
          authStatus: 'auth_expired',
          authMessage: 'old failure',
        })
        .where(eq(schema.cliProviders.id, provider));
      const before = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider),
      });
      if (refused) await refuseAudit(db, h.actor);
      const save = saveCliLoginSecret(db, h.actor, provider, 'synthetic-token');
      if (refused) {
        await expect(save).rejects.toThrow();
        expect(await secrets()).toEqual([]);
        expect(
          await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }),
        ).toEqual(before);
      } else {
        await save;
        expect(await secrets()).toHaveLength(1);
        expect((await audits(db))[0]!.metadata).toMatchObject({
          secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
        });
        expect(
          (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }))!
            .envVars,
        ).toEqual({ KEEP: 'yes' });
        const refreshed = await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider),
        });
        expect(refreshed?.authGeneration).not.toBe(before?.authGeneration);
        expect(refreshed?.authStatus).toBe('ok');
        expect(refreshed?.authMessage).toBe('authenticated');
        expect(refreshed?.authLastCheckedAt).toBeInstanceOf(Date);
      }
      expect(await audits(db)).toHaveLength(refused ? 0 : 1);
    });
  }
  it('cancellation during promotion rolls back its audit and preserves the active credential and profile', async () => {
    await saveCliLoginSecret(db, h.actor, provider, 'previous-working-token');
    await db
      .update(schema.cliProviders)
      .set({ authStatus: 'auth_expired', authMessage: 'previous status' })
      .where(eq(schema.cliProviders.id, provider));
    const priorSecrets = await secrets();
    const priorProvider = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider),
    });
    const priorAudits = await audits(db);
    let cancelled = false;
    h.auditInsert.mockImplementationOnce(() => {
      cancelled = true;
    });
    await expect(
      saveCliLoginSecret(db, h.actor, provider, 'candidate-token', () => {
        if (cancelled) throw new Error('login cancelled');
      }),
    ).rejects.toThrow('login cancelled');
    expect(JSON.stringify(await secrets()) === JSON.stringify(priorSecrets)).toBe(true);
    expect(
      await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }),
    ).toEqual(priorProvider);
    expect(await audits(db)).toEqual(priorAudits);
  });

  it('a refused vendor exchange rolls back the audit and leaves no token', async () => {
    h.exchange.mockRejectedValue(new Error('vendor refused'));
    const res = await send('POST', 'usage-auth/complete', { code: 'code#state' });
    expect(res.status).toBe(400);
    expect(await secrets()).toEqual([]);
    expect(await audits(db)).toEqual([]);
    expect(h.poll).not.toHaveBeenCalled();
  });
  it('a captured login preserves concurrent environment edits', async () => {
    await db
      .update(schema.cliProviders)
      .set({ envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'legacy-token', KEEP: 'before' } })
      .where(eq(schema.cliProviders.id, provider));
    let read!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      read = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Pause at the audit insert, immediately after the legacy environment was read.
    const captureDb = new Proxy(db, {
      get(target, key) {
        if (key === '$client') return target.$client;
        if (key === 'transaction')
          return (fn: (tx: any) => Promise<unknown>) =>
            target.transaction((tx) =>
              fn(
                new Proxy(tx, {
                  get(t, prop) {
                    if (prop === 'insert')
                      return (table: any) => {
                        const builder = t.insert(table);
                        if (table === schema.auditEvents)
                          return {
                            values: async (values: any) => {
                              read();
                              await resume;
                              return builder.values(values);
                            },
                          };
                        return builder;
                      };
                    const value = Reflect.get(t, prop);
                    return typeof value === 'function' ? value.bind(t) : value;
                  },
                }),
              ),
            );
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const save = saveCliLoginSecret(captureDb, h.actor, provider, 'synthetic-token');
    await reached;
    const patch = Promise.resolve(
      app.request(`/cli-providers/${provider}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ envVars: { KEEP: 'next', ANTHROPIC_API_KEY: 'synthetic-key' } }),
      }),
    );
    let patchFinished = false;
    void patch.then(() => {
      patchFinished = true;
    });
    try {
      // With the lock, PATCH waits on the captured read. Without it, PATCH commits first.
      await expect
        .poll(
          async () => {
            if (patchFinished) return true;
            const waiting = await db.execute(sql`
          select 1 from pg_stat_activity a join pg_locks l on l.pid = a.pid
          where a.datname = current_database() and not l.granted
            and a.query like 'select%"cli_providers"%for%update'
        `);
            return waiting.length > 0;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    } finally {
      release();
    }
    await save;
    expect((await patch).status).toBe(200);
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }))!
        .envVars,
    ).toEqual({ KEEP: 'next' });
    expect(await secrets()).toHaveLength(2);
    expect(await audits(db)).toHaveLength(3);
  }, 30_000);
  it.each(['success', 'reject', 'missing-id'])(
    'sign-out %s sees its committed audit outside a transaction',
    async (outcome) => {
      let visible = 0;
      let openTransactions = -1;
      h.add.mockImplementation(async (_name, payload) => {
        expect(payload.authGeneration).toBe(
          (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider) }))!
            .authGeneration,
        );
        visible = (await audits(db)).length;
        const [row] = await db.execute(sql`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction'
      `);
        openTransactions = Number(row!.count);
        if (outcome === 'reject') throw new Error('queue refused');
        return outcome === 'missing-id' ? {} : { id: 'sign-out-job' };
      });
      const result = await send('POST', 'sign-out');
      expect(result.status).toBe(outcome === 'success' ? 202 : 500);
      expect(visible).toBe(1);
      expect(openTransactions).toBe(0);
      expect(await audits(db)).toHaveLength(outcome === 'success' ? 1 : 0);
      expect(h.auditLog).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
    },
  );

  it('a completed volume login advances shared siblings, leaving isolated and API-key generations alone', async () => {
    const before = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider),
    }))!;
    const siblings = await db
      .insert(schema.cliProviders)
      .values([
        { userId: h.actor, name: 'claude-code', label: 'shared sibling' },
        { userId: h.actor, name: 'claude-code', label: 'isolated sibling', isolateAuth: true },
        { userId: h.actor, name: 'claude-code', label: 'key sibling', authMode: 'api_key' },
      ])
      .returning();
    await db
      .update(schema.cliProviders)
      .set({ authSignOutScope: cliAuthScope(before) })
      .where(eq(schema.cliProviders.id, provider));
    await advanceVolumeLoginGeneration(db, before);
    const after = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider),
    }))!;
    expect(after.authGeneration).not.toBe(before.authGeneration);
    expect(after.authSignOutScope).toBeNull();
    for (const sibling of siblings) {
      const current = (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, sibling.id),
      }))!;
      expect(current.authGeneration).toBe(
        sibling.label === 'shared sibling' ? after.authGeneration : sibling.authGeneration,
      );
    }
  });

  it('a refused sign-out audit queues nothing on Postgres', async () => {
    await refuseAudit(db, h.actor);
    expect((await send('POST', 'sign-out')).status).toBe(500);
    expect(h.add).not.toHaveBeenCalled();
    expect(await audits(db)).toEqual([]);
    expect(h.auditLog).not.toHaveBeenCalled();
  });
});
