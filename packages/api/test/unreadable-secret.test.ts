import { randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  config: new Map<string, string>(),
  role: 'admin',
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({
  getModuleSourceQueue: () => ({ add: vi.fn() }),
  getGlobalKbSyncQueue: vi.fn(),
  getTaskQueue: vi.fn(),
}));
vi.mock('../src/middleware/auth.js', async (original) => {
  const pass = async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', '00000000-0000-4000-8000-000000000589');
    c.set('userRole', h.role);
    await next();
  };
  return {
    ...(await original<typeof import('../src/middleware/auth.js')>()),
    requireAuth: pass,
    requireAdmin: pass,
  };
});

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { eq } from 'drizzle-orm';
import { createFakeDb } from '@haive/database/testing';
import {
  CONFIG_KEYS,
  SECRET_KEYS,
  SecretUnreadableError,
  configService,
  decrypt,
  encrypt,
  generateEncryptionKey,
  secretsService,
} from '@haive/shared';
import type { AppEnv } from '../src/context.js';
import { sendMail } from '../src/lib/mailer.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { moduleSourceRoutes } from '../src/modules/sources.js';
import { adminRoutes } from '../src/routes/admin.js';
import { globalKbRoutes } from '../src/routes/global-kb.js';

const keyA = generateEncryptionKey();
const keyB = generateEncryptionKey();
const fake = createFakeDb({
  moduleSources: schema.moduleSources,
  systemSecrets: schema.systemSecrets,
  auditEvents: schema.auditEvents,
});
const app = new Hono<AppEnv>();
app.onError(errorHandler);
app.route('/admin', adminRoutes);
app.route('/global-kb', globalKbRoutes);
app.route('/sources', moduleSourceRoutes());
app.get('/kek', () => {
  throw new SecretUnreadableError('unreadable', [SECRET_KEYS.MASTER_KEK]);
});

const send = async (method: string, url: string, body?: unknown) => {
  const res = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const stored = (key: string) =>
  fake.rows(schema.systemSecrets).find((row) => row.key === key)?.encryptedValue as
    string | undefined;

let plain: string;
/** A row the current key (keyB) cannot read. */
async function unreadable(key: string): Promise<string> {
  plain = randomBytes(16).toString('hex');
  const encryptedValue = encrypt(plain, keyA);
  await fake.db.insert(schema.systemSecrets).values({ key, encryptedValue });
  return encryptedValue;
}
const holdsNoSecret = (body: unknown, cipher: string) => {
  expect(JSON.stringify(body)).not.toContain(plain);
  expect(JSON.stringify(body)).not.toContain(cipher);
};

beforeAll(async () => {
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(keyB);
  await secretsService.initialize({ ...fake.db, execute: async () => [] } as never);
});

beforeEach(async () => {
  h.db = fake.db;
  h.config.clear();
  h.role = 'admin';
  secretsService.clearCache();
  for (const row of [...fake.rows(schema.systemSecrets)])
    await fake.db.delete(schema.systemSecrets).where(eq(schema.systemSecrets.key, String(row.key)));
  for (const row of [...fake.rows(schema.moduleSources)])
    await fake.db.delete(schema.moduleSources).where(eq(schema.moduleSources.id, String(row.id)));
  const read = async (key: string) => h.config.get(key) ?? null;
  vi.spyOn(configService, 'get').mockImplementation(read);
  vi.spyOn(configService, 'getFresh').mockImplementation(read);
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (_k, fallback) => fallback!);
  vi.spyOn(configService, 'getNumber').mockImplementation(async (_k, fallback) => fallback!);
  vi.spyOn(configService, 'set').mockImplementation(async (key, value) => {
    h.config.set(key, value);
  });
  vi.stubEnv('HAIVE_PUBLISHED_INSTALL', 'true');
});

const mail = {
  enabled: true,
  smtpHost: 'relay.internal',
  smtpPort: 587,
  secure: false,
  user: 'smtp-user',
  from: 'haive@example.test',
  fromName: 'Haive',
};
const MAIL_KEY = SECRET_KEYS.MAIL_SMTP_PASSWORD;

describe('mail settings with an unreadable password', () => {
  it('GET answers the state without the value', async () => {
    const cipher = await unreadable(MAIL_KEY);
    const res = await send('GET', '/admin/mail');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ passwordSet: false, passwordUnreadable: true });
    holdsNoSecret(res.body, cipher);
  });

  it('PUT with a password replaces the row', async () => {
    const cipher = await unreadable(MAIL_KEY);
    const password = randomBytes(16).toString('hex');
    const res = await send('PUT', '/admin/mail', { ...mail, password });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ passwordSet: true, passwordUnreadable: false });
    holdsNoSecret(res.body, cipher);
    expect(JSON.stringify(res.body)).not.toContain(password);
    expect(decrypt(stored(MAIL_KEY)!, keyB)).toBe(password);
    expect(() => decrypt(stored(MAIL_KEY)!, keyA)).toThrow();
  });

  const saved = (settings: typeof mail) => {
    for (const [name, value] of Object.entries(settings))
      h.config.set(`config:mail:${name}`, String(value));
  };

  it('PUT without a password keeps the row byte-identical', async () => {
    const cipher = await unreadable(MAIL_KEY);
    saved(mail);
    const res = await send('PUT', '/admin/mail', mail);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ passwordSet: false, passwordUnreadable: true });
    holdsNoSecret(res.body, cipher);
    expect(stored(MAIL_KEY)).toBe(cipher);
  });

  // It could be read again with the right key, so it must not follow the server either.
  it('PUT that moves the server without a password is refused and keeps the row', async () => {
    const cipher = await unreadable(MAIL_KEY);
    saved({ ...mail, smtpHost: 'before.internal' });
    const res = await send('PUT', '/admin/mail', mail);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'mail_password_origin' });
    holdsNoSecret(res.body, cipher);
    expect(stored(MAIL_KEY)).toBe(cipher);
    expect(h.config.get('config:mail:smtpHost')).toBe('before.internal');
  });

  it('send answers mail_not_configured and creates no transport', async () => {
    await unreadable(MAIL_KEY);
    saved(mail);
    const create = vi.spyOn(nodemailer, 'createTransport');
    expect(await sendMail({ to: 'a@example.test', subject: 's', text: 't' })).toEqual({
      ok: false,
      code: 'mail_not_configured',
      error: 'The stored SMTP password is unreadable, enter it again in Mail settings.',
    });
    expect(create).not.toHaveBeenCalled();
  });
});

const KB_KEY = SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING;

describe('global KB settings with an unreadable connection string', () => {
  beforeEach(() => {
    h.config.set(CONFIG_KEYS.GLOBAL_KB_MODE, 'external');
  });

  it('GET answers the state without the value', async () => {
    const cipher = await unreadable(KB_KEY);
    const res = await send('GET', '/global-kb/config');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      connectionStringSet: false,
      connectionStringUnreadable: true,
    });
    holdsNoSecret(res.body, cipher);
  });

  it('an unrelated save keeps the external store and the row', async () => {
    const cipher = await unreadable(KB_KEY);
    const res = await send('PUT', '/global-kb/config', {
      digestEnabled: false,
      connectionString: '',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionStringUnreadable: true });
    expect(stored(KB_KEY)).toBe(cipher);
  });

  it('a typed string replaces the row', async () => {
    const cipher = await unreadable(KB_KEY);
    const connectionString = `postgres://kb:${randomBytes(8).toString('hex')}@db.invalid/kb`;
    const res = await send('PUT', '/global-kb/config', { connectionString });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      connectionStringSet: true,
      connectionStringUnreadable: false,
    });
    holdsNoSecret(res.body, cipher);
    expect(decrypt(stored(KB_KEY)!, keyB)).toBe(connectionString);
  });

  it.each([
    ['switching to the external store', 'internal', { mode: 'external' }],
    ['changing the dimensions', 'external', { embedDimensions: 1024 }],
  ])('refuses %s', async (_what, mode, body) => {
    h.config.set(CONFIG_KEYS.GLOBAL_KB_MODE, mode);
    await unreadable(KB_KEY);
    const res = await send('PUT', '/global-kb/config', body);
    expect(res).toEqual({
      status: 400,
      body: {
        code: 'connection_string_unreadable',
        error: 'The stored connection string is unreadable, enter it again.',
      },
    });
  });

  it('removes an unreadable string beside the built-in store', async () => {
    h.config.set(CONFIG_KEYS.GLOBAL_KB_MODE, 'internal');
    await unreadable(KB_KEY);
    const res = await send('PUT', '/global-kb/config', { clearConnectionString: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionStringUnreadable: false });
    expect(stored(KB_KEY)).toBeUndefined();
  });

  it('lets a user who is not an admin save while the external string is unreadable', async () => {
    h.role = 'user';
    const cipher = await unreadable(KB_KEY);
    const res = await send('PUT', '/global-kb/config', { digestEnabled: false, mode: 'external' });
    expect(res.status).toBe(200);
    expect(stored(KB_KEY)).toBe(cipher);
  });

  it('keeps the required error when nothing is stored', async () => {
    const res = await send('PUT', '/global-kb/config', { digestEnabled: false });
    expect(res.body).toMatchObject({ code: 'connection_string_required' });
  });

  it('test-db says the stored string is unreadable', async () => {
    await unreadable(KB_KEY);
    const res = await send('POST', '/global-kb/test-db', { mode: 'external' });
    expect(res).toEqual({
      status: 200,
      body: { ok: false, message: 'The stored connection string is unreadable, enter it again.' },
    });
  });

  it('a store route answers 409 secret_unreadable', async () => {
    const cipher = await unreadable(KB_KEY);
    const res = await send('GET', '/global-kb/entries');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      code: 'secret_unreadable',
      error:
        'The stored global KB connection string is unreadable, enter it again in the Global KB settings.',
    });
    holdsNoSecret(res.body, cipher);
  });

  it('a required secret that is unreadable stays a 500', async () => {
    expect((await send('GET', '/kek')).status).toBe(500);
  });
});

describe('module sources with an unreadable token', () => {
  const add = async (moduleId: string, token?: string) => {
    const res = await send('POST', '/sources', {
      kind: 'git',
      moduleId,
      url: 'https://example.com/a.git',
      ref: 'main',
      ...(token ? { token } : {}),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const flags = async () => {
    const res = await send('GET', '/sources');
    expect(res.status).toBe(200);
    return (res.body.sources as { moduleId: string; tokenUnreadable: boolean }[]).map((s) => [
      s.moduleId,
      s.tokenUnreadable,
    ]);
  };

  it('clears a failed fetch once the token it failed on is replaced', async () => {
    const id = await add('d-failed', randomBytes(16).toString('hex'));
    const source = () => fake.rows(schema.moduleSources).find((row) => row.id === id)!;
    const save = (token?: string) =>
      send('PUT', '/sources/' + id, {
        kind: 'git',
        moduleId: 'd-failed',
        url: 'https://example.com/a.git',
        ref: 'main',
        ...(token ? { token } : {}),
      });
    await fake.db
      .update(schema.moduleSources)
      .set({ fetchStatus: 'failed', lastError: 'the old token', resolvedSha: 'a'.repeat(40) })
      .where(eq(schema.moduleSources.id, id));
    expect((await save()).status).toBe(200);
    expect(source()).toMatchObject({ fetchStatus: 'failed', lastError: 'the old token' });
    expect((await save(randomBytes(16).toString('hex'))).status).toBe(200);
    expect(source()).toMatchObject({
      fetchStatus: null,
      lastError: null,
      resolvedSha: 'a'.repeat(40),
    });
  });

  it('flags only the unreadable token, and a new token replaces it', async () => {
    const bad = await add('a-bad', randomBytes(16).toString('hex'));
    await add('b-good', randomBytes(16).toString('hex'));
    await add('c-none');
    const key = `module_source:${bad}:token`;
    await fake.db.delete(schema.systemSecrets).where(eq(schema.systemSecrets.key, key));
    await unreadable(key);
    secretsService.clearCache();
    expect(await flags()).toEqual([
      ['a-bad', true],
      ['b-good', false],
      ['c-none', false],
    ]);
    const token = randomBytes(16).toString('hex');
    const res = await send('PUT', '/sources/' + bad, {
      kind: 'git',
      moduleId: 'a-bad',
      url: 'https://example.com/a.git',
      ref: 'main',
      token,
    });
    expect(res.status).toBe(200);
    expect(decrypt(stored(key)!, keyB)).toBe(token);
    expect((await flags())[0]).toEqual(['a-bad', false]);
  });

  it('says a token the discard removed is missing until it is entered again or cleared', async () => {
    const gone = await add('e-gone', randomBytes(16).toString('hex'));
    const dropped = await add('f-dropped', randomBytes(16).toString('hex'));
    await add('g-kept', randomBytes(16).toString('hex'));
    await add('h-none');
    // What HAIVE_DISCARD_UNREADABLE_SECRETS does: the secrets row goes, has_token stays.
    for (const id of [gone, dropped])
      await fake.db
        .delete(schema.systemSecrets)
        .where(eq(schema.systemSecrets.key, `module_source:${id}:token`));
    secretsService.clearCache();
    const states = async () => {
      const res = await send('GET', '/sources');
      expect(res.status).toBe(200);
      return Object.fromEntries(
        (res.body.sources as Record<string, unknown>[]).map((s) => [
          s.moduleId,
          [s.hasToken, s.tokenMissing, s.tokenUnreadable],
        ]),
      );
    };
    expect(await states()).toEqual({
      'e-gone': [true, true, false],
      'f-dropped': [true, true, false],
      'g-kept': [true, false, false],
      'h-none': [false, false, false],
    });
    const save = async (id: string, moduleId: string, extra: Record<string, unknown>) => {
      const res = await send('PUT', '/sources/' + id, {
        kind: 'git',
        moduleId,
        url: 'https://example.com/a.git',
        ref: 'main',
        ...extra,
      });
      expect(res.status).toBe(200);
    };
    // A save that names no token keeps it missing.
    await save(gone, 'e-gone', {});
    expect((await states())['e-gone']).toEqual([true, true, false]);
    await save(gone, 'e-gone', { token: randomBytes(16).toString('hex') });
    await save(dropped, 'f-dropped', { clearToken: true });
    expect(await states()).toMatchObject({
      'e-gone': [true, false, false],
      'f-dropped': [false, false, false],
    });
  });
});
