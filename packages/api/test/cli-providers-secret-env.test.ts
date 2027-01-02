const authLock = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: Object.assign(
    vi.fn(async () => {}),
    { assertHeld: vi.fn(async () => {}) },
  ),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: authLock.acquire,
}));
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  transactionOpen: false,
  auditLog: vi.fn(),
  add: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/lib/audit.js', async (original) => ({
  ...(await original<typeof import('../src/lib/audit.js')>()),
  logAuditEvent: h.auditLog,
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
}));
vi.mock('../src/queues.js', () => ({
  getCliExecQueue: () => ({ add: h.add }),
  getUsagePollQueue: () => ({ add: vi.fn() }),
}));

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  configService,
  DEFAULT_AGENT_RULES,
  envelopeDecrypt,
  envelopeEncrypt,
  logger,
  secretsService,
} from '@haive/shared';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { cliProviderRoutes } from '../src/routes/cli-providers.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const PROVIDER = '00000000-0000-4000-8000-0000000000b1';
const KEK = 'ab'.repeat(32);
const SECRET_VALUE = randomBytes(16).toString('hex');

const app = new Hono<AppEnv>();
app.route('/', cliProviderRoutes);
app.onError(errorHandler);

function setup(existing = false) {
  const fake = createFakeDb({
    auditEvents: schema.auditEvents,
    cliProviders: schema.cliProviders,
    cliPackageVersions: schema.cliPackageVersions,
    cliProviderSecrets: schema.cliProviderSecrets,
    usageWindowSnapshots: schema.usageWindowSnapshots,
  });
  if (existing) {
    fake.insert(schema.cliProviders, {
      id: PROVIDER,
      userId: USER,
      name: 'claude-code',
      label: 'p',
      authMode: 'subscription',
      isolateAuth: false,
      rulesContent: DEFAULT_AGENT_RULES,
      envVars: { ANTHROPIC_BASE_URL: 'https://old.example' },
    });
  }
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

function send(method: string, path: string, body: Record<string, unknown>) {
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const ENV = { ANTHROPIC_BASE_URL: 'https://api.example', ANTHROPIC_API_KEY: SECRET_VALUE };

beforeEach(() => {
  authLock.acquire.mockReset().mockResolvedValue(authLock.release);
  authLock.release.mockClear();
  authLock.release.assertHeld.mockReset().mockResolvedValue(undefined);
  h.transactionOpen = false;
  h.auditLog.mockReset();
  h.add.mockReset();
  h.add.mockResolvedValue(undefined);
  vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue(KEK);
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

afterEach(() => vi.restoreAllMocks());

function secretValues(fake: ReturnType<typeof setup>): Record<string, string> {
  return Object.fromEntries(
    fake
      .rows(schema.cliProviderSecrets)
      .map((r) => [
        r.secretName as string,
        envelopeDecrypt(
          { encryptedValue: r.encryptedValue as string, encryptedDek: r.encryptedDek as string },
          KEK,
        ),
      ]),
  );
}

describe('a provider saved through the API with a secret-looking env key', () => {
  it('create stores the key as a secret, not in envVars, and never echoes it', async () => {
    const fake = setup();
    const res = await send('POST', '/', {
      name: 'claude-code',
      label: 'p',
      authMode: 'api_key',
      envVars: ENV,
    });
    expect(res.status).toBe(201);
    expect(JSON.stringify(await res.json())).not.toContain(SECRET_VALUE);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.example',
    });
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
  });

  it('update stores the key as a secret, not in envVars, and never echoes it', async () => {
    const fake = setup(true);
    const res = await send('PATCH', `/${PROVIDER}`, { envVars: ENV });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toContain(SECRET_VALUE);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.example',
    });
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
  });

  it('update overwrites a secret of the same name', async () => {
    const fake = setup(true);
    await send('PATCH', `/${PROVIDER}`, { envVars: { ANTHROPIC_API_KEY: 'old-value' } });
    await send('PATCH', `/${PROVIDER}`, { envVars: ENV });
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(1);
  });

  it('update without envVars leaves envVars and secrets alone', async () => {
    const fake = setup(true);
    const res = await send('PATCH', `/${PROVIDER}`, { label: 'renamed' });
    expect(res.status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual({
      ANTHROPIC_BASE_URL: 'https://old.example',
    });
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  });
});

describe('an empty secret-named env value', () => {
  it('create refuses it and writes nothing', async () => {
    const fake = setup();
    const res = await send('POST', '/', {
      name: 'claude-code',
      label: 'p',
      authMode: 'api_key',
      envVars: { ANTHROPIC_API_KEY: '' },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('ANTHROPIC_API_KEY');
    expect(fake.rows(schema.cliProviders)).toHaveLength(0);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
    expect(fake.rows(schema.auditEvents)).toHaveLength(0);
    expect(h.add).not.toHaveBeenCalled();
    expect(h.auditLog).not.toHaveBeenCalled();
  });

  it('update refuses it, keeps the stored secret and applies nothing', async () => {
    const fake = setup(true);
    const real = randomBytes(16).toString('hex');
    expect(
      (await send('PATCH', `/${PROVIDER}`, { envVars: { ANTHROPIC_API_KEY: real } })).status,
    ).toBe(200);
    const before = fake.rows(schema.cliProviders)[0]!;
    const label = before.label;
    const envVars = before.envVars;
    const res = await send('PATCH', `/${PROVIDER}`, {
      label: 'renamed',
      envVars: { ANTHROPIC_BASE_URL: 'https://new.example', ANTHROPIC_API_KEY: '' },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('ANTHROPIC_API_KEY');
    expect(secretValues(fake).ANTHROPIC_API_KEY === real).toBe(true);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(1);
    const after = fake.rows(schema.cliProviders)[0]!;
    expect(after.label).toBe(label);
    expect(after.envVars).toEqual(envVars);
  });

  it('a non-secret empty value is still accepted and stored', async () => {
    const fake = setup();
    const created = await send('POST', '/', {
      name: 'claude-code',
      label: 'p',
      authMode: 'api_key',
      envVars: { FOO_FLAG: '' },
    });
    expect(created.status).toBe(201);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual({ FOO_FLAG: '' });
    const other = setup(true);
    const updated = await send('PATCH', `/${PROVIDER}`, { envVars: { FOO_FLAG: '' } });
    expect(updated.status).toBe(200);
    expect(other.rows(schema.cliProviders)[0]!.envVars).toEqual({ FOO_FLAG: '' });
  });
});

describe('cloning a provider saved before the split', () => {
  it('gives the clone the legacy key as a secret, never in envVars', async () => {
    const fake = setup();
    fake.insert(schema.cliProviders, {
      id: PROVIDER,
      userId: USER,
      name: 'claude-code',
      label: 'p',
      rulesContent: DEFAULT_AGENT_RULES,
      envVars: ENV,
    });
    const res = await send('POST', `/${PROVIDER}/clone`, {});
    expect(res.status).toBe(201);
    expect(JSON.stringify(await res.json())).not.toContain(SECRET_VALUE);
    const clone = fake.rows(schema.cliProviders).find((r) => r.id !== PROVIDER)!;
    expect(clone.envVars).toEqual({ ANTHROPIC_BASE_URL: 'https://api.example' });
    const cloneSecrets = fake
      .rows(schema.cliProviderSecrets)
      .filter((r) => r.providerId === clone.id)
      .map((r) => r.secretName);
    expect(cloneSecrets).toEqual(['ANTHROPIC_API_KEY']);
  });
});

describe('POST /:providerId/secrets', () => {
  it('answers 201 for a new secret and 200 when it overwrites one, never echoing the value', async () => {
    const fake = setup(true);
    const first = await send('POST', `/${PROVIDER}/secrets`, {
      secretName: 'API_KEY',
      value: 'old-value',
    });
    expect(first.status).toBe(201);
    const second = await send('POST', `/${PROVIDER}/secrets`, {
      secretName: 'API_KEY',
      value: SECRET_VALUE,
    });
    expect(second.status).toBe(200);
    const body = (await second.json()) as { secret: Record<string, unknown> };
    expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    expect(body.secret).toMatchObject({ secretName: 'API_KEY' });
    expect(secretValues(fake)).toEqual({ API_KEY: SECRET_VALUE });
  });
});

describe('strict provider security updates', () => {
  const changes = [
    { networkPolicy: { mode: 'none', domains: [], ips: [] } },
    { egressDomains: ['api.example'] },
    { wrapperContent: 'echo hidden-wrapper' },
    { wrapperPath: '/hidden/wrapper' },
    { executablePath: '/hidden/cli' },
    { cliArgs: ['hidden-argument'] },
    { sandboxDockerfileExtra: 'RUN echo hidden-dockerfile' },
    { rulesContent: 'hidden-rules' },
    { modelfile: 'FROM hidden-model' },
    { envVars: { ANTHROPIC_BASE_URL: 'https://hidden.example' } },
  ];
  it.each(changes)('audit refusal rolls back %j without enqueuing', async (change) => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders);
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents) throw new Error('audit refused');
    };
    expect((await send('PATCH', '/' + PROVIDER, change)).status).toBe(500);
    expect(fake.rows(schema.cliProviders)).toEqual(before);
    expect(h.add).not.toHaveBeenCalled();
  });
  it('records changed field and environment names, never their values', async () => {
    const fake = setup(true);
    expect(
      (
        await send('PATCH', '/' + PROVIDER, {
          wrapperContent: 'hidden-wrapper',
          cliArgs: ['hidden-argument'],
          envVars: { ANTHROPIC_BASE_URL: 'https://hidden.example' },
        })
      ).status,
    ).toBe(200);
    expect(fake.rows(schema.auditEvents)).toMatchObject([
      {
        action: 'cli_provider.update',
        actorUserId: USER,
        targetId: PROVIDER,
        metadata: {
          fields: ['wrapperContent', 'cliArgs', 'envVars'],
          envNames: ['ANTHROPIC_BASE_URL'],
        },
      },
    ]);
    expect(JSON.stringify(fake.rows(schema.auditEvents))).not.toContain('hidden');
  });
  it('lists a removed environment name too', async () => {
    const fake = setup(true);
    expect((await send('PATCH', '/' + PROVIDER, { envVars: {} })).status).toBe(200);
    expect(fake.rows(schema.auditEvents)).toMatchObject([
      { metadata: { fields: ['envVars'], envNames: ['ANTHROPIC_BASE_URL'] } },
    ]);
  });
  it('writes no update row for unchanged security fields', async () => {
    const fake = setup(true);
    expect(
      (
        await send('PATCH', '/' + PROVIDER, {
          envVars: { ANTHROPIC_BASE_URL: 'https://old.example' },
        })
      ).status,
    ).toBe(200);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
  });
});
describe('strict provider sign-out enqueue', () => {
  it('refuses enqueue when its audit insert fails', async () => {
    const fake = setup(true);
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents) throw new Error('audit refused');
    };
    h.add.mockResolvedValue({ id: 'job-1' } as never);
    expect((await send('POST', '/' + PROVIDER + '/sign-out', {})).status).toBe(500);
    expect(h.add).not.toHaveBeenCalled();
  });
  it.each(['reject', 'missing-id'])('rolls the row back on enqueue %s', async (failure) => {
    const fake = setup(true);
    if (failure === 'reject') h.add.mockRejectedValue(new Error('queue refused'));
    else h.add.mockResolvedValue({} as never);
    expect((await send('POST', '/' + PROVIDER + '/sign-out', {})).status).toBe(500);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
  });
  it('inserts the row before enqueue and retains it on success', async () => {
    const fake = setup(true);
    h.add.mockImplementation(async () => {
      expect(fake.rows(schema.auditEvents)).toMatchObject([
        { action: 'cli_provider.sign_out', actorUserId: USER, targetId: PROVIDER },
      ]);
      return { id: 'job-1' } as never;
    });
    expect((await send('POST', '/' + PROVIDER + '/sign-out', {})).status).toBe(202);
    expect(fake.rows(schema.auditEvents)).toHaveLength(1);
  });
});

it('does not audit a network policy whose object key order differs', async () => {
  const fake = setup(true);
  fake.patch(schema.cliProviders, PROVIDER, {
    networkPolicy: { ips: [], domains: [], mode: 'full' },
  });
  expect(
    (await send('PATCH', '/' + PROVIDER, { networkPolicy: { mode: 'full', domains: [], ips: [] } }))
      .status,
  ).toBe(200);
  expect(fake.rows(schema.auditEvents)).toEqual([]);
});

it('keeps a committed sign-out row after a bounded enqueue timeout without a transaction', async () => {
  const fake = setup(true);
  vi.useFakeTimers();
  let release!: (value: never) => void;
  let reached!: () => void;
  const adding = new Promise<void>((resolve) => {
    reached = resolve;
  });
  h.add.mockImplementation(() => {
    reached();
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const request = Promise.resolve(send('POST', '/' + PROVIDER + '/sign-out', {}));
  try {
    await adding;
    expect(h.transactionOpen).toBe(false);
    expect(fake.rows(schema.auditEvents)).toHaveLength(1);
    expect(h.auditLog).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.rows(schema.auditEvents)).toHaveLength(1);
    expect(h.transactionOpen).toBe(false);
    expect(h.auditLog).toHaveBeenCalledOnce();
  } finally {
    release({ id: 'late-job' } as never);
    await request;
    vi.useRealTimers();
  }
  expect((await request).status).toBe(503);
  expect(await (await request).json()).toEqual({
    code: 'queue_outcome_unknown',
    error: 'The action may still complete. It is safe to retry.',
  });
  expect(fake.rows(schema.auditEvents)).toHaveLength(1);
  expect(h.auditLog).toHaveBeenCalledOnce();
});

describe('empty provider security values are audit no-ops', () => {
  it.each([
    ['cliArgs', null, []],
    ['wrapperContent', '', ''],
    ['wrapperPath', '', ''],
    ['executablePath', '', ''],
    ['sandboxDockerfileExtra', '', ''],
    ['cliVersion', '', ''],
    ['envVars', null, {}],
  ])('does not audit an empty %s save', async (field, before, after) => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, { [field as string]: before });
    expect((await send('PATCH', '/' + PROVIDER, { [field as string]: after })).status).toBe(200);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
  });
});

describe('strict provider creation', () => {
  it('refuses creation without an audit and queues nothing', async () => {
    const fake = setup();
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents) throw new Error('audit refused');
    };
    expect(
      (await send('POST', '/', { name: 'claude-code', label: 'p', authMode: 'api_key' })).status,
    ).toBe(500);
    expect(fake.rows(schema.cliProviders)).toEqual([]);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('records only the configured security field and environment names', async () => {
    const fake = setup();
    expect(
      (
        await send('POST', '/', {
          name: 'claude-code',
          label: 'hidden-label',
          authMode: 'api_key',
          networkPolicy: { mode: 'none', domains: [], ips: [] },
          wrapperContent: 'hidden-wrapper',
          cliArgs: ['hidden-argument'],
          envVars: ENV,
          rulesContent: 'hidden-rules',
          modelfile: 'FROM hidden-model',
        })
      ).status,
    ).toBe(201);
    const rows = fake.rows(schema.auditEvents);
    const event = rows.find((row) => row.action === 'cli_provider.create');
    expect(event).toMatchObject({
      actorUserId: USER,
      targetType: 'cli_provider',
      targetId: fake.rows(schema.cliProviders)[0]!.id,
      metadata: {
        fields: [
          'networkPolicy',
          'wrapperContent',
          'cliArgs',
          'authMode',
          'rulesContent',
          'modelfile',
          'envVars',
        ],
        envNames: ['ANTHROPIC_BASE_URL'],
      },
    });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain('hidden');
    expect(JSON.stringify(rows)).not.toContain(SECRET_VALUE);
  });
});

it('records rules and Modelfile updates by name without their content', async () => {
  const fake = setup(true);
  expect(
    (
      await send('PATCH', '/' + PROVIDER, {
        rulesContent: 'hidden-rules',
        modelfile: 'FROM hidden-model',
      })
    ).status,
  ).toBe(200);
  expect(fake.rows(schema.auditEvents)).toMatchObject([
    { action: 'cli_provider.update', metadata: { fields: ['rulesContent', 'modelfile'] } },
  ]);
  expect(JSON.stringify(fake.rows(schema.auditEvents))).not.toContain('hidden');
});

it.each(['reject', 'missing-id'])(
  'compensates only this sign-out row on %s and does not log success',
  async (failure) => {
    const fake = setup(true);
    fake.insert(schema.auditEvents, {
      actorUserId: USER,
      action: 'cli_provider.sign_out',
      targetType: 'cli_provider',
      targetId: PROVIDER,
    });
    const before = fake.rows(schema.auditEvents);
    let transactionAtAdd: boolean | undefined;
    let rowsAtAdd = 0;
    let loggedAtAdd = false;
    h.add.mockImplementation(async () => {
      transactionAtAdd = h.transactionOpen;
      rowsAtAdd = fake.rows(schema.auditEvents).length;
      loggedAtAdd = h.auditLog.mock.calls.length > 0;
      if (failure === 'reject') throw new Error('queue refused');
      return {} as never;
    });
    const result = await send('POST', '/' + PROVIDER + '/sign-out', {});
    expect(result.status).toBe(500);
    expect(transactionAtAdd).toBe(false);
    expect(rowsAtAdd).toBe(2);
    expect(loggedAtAdd).toBe(false);
    expect(fake.rows(schema.auditEvents)).toEqual(before);
    expect(h.auditLog).not.toHaveBeenCalled();
  },
);

it('preserves and logs a failed sign-out compensation without replacing the enqueue error', async () => {
  const fake = setup(true);
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
  fake.hooks.beforeDelete = async () => {
    throw new Error('delete refused');
  };
  h.add.mockResolvedValue({} as never);
  const result = await send('POST', '/' + PROVIDER + '/sign-out', {});
  expect(result.status).toBe(500);
  expect(await result.json()).toMatchObject({ code: 'sign_out_enqueue_failed' });
  expect(fake.rows(schema.auditEvents)).toHaveLength(1);
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ err: expect.any(Error), auditId: expect.any(String) }),
    expect.stringContaining('audit'),
  );
  expect(h.auditLog).not.toHaveBeenCalled();
});

it('a sign-out audit commit failure queues nothing', async () => {
  const fake = setup(true);
  h.add.mockResolvedValue({ id: 'job-1' } as never);
  fake.hooks.beforeCommit = async () => {
    throw new Error('commit refused');
  };
  expect((await send('POST', '/' + PROVIDER + '/sign-out', {})).status).toBe(500);
  expect(h.add).not.toHaveBeenCalled();
  expect(fake.rows(schema.auditEvents)).toEqual([]);
  expect(h.auditLog).not.toHaveBeenCalled();
});

describe('sign-out secret writers advance the generation under the auth lock', () => {
  it.each(
    ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_USAGE_OAUTH'].flatMap((secretName) =>
      [false, true].map((isolateAuth) => ({ secretName, isolateAuth })),
    ),
  )(
    'fences manual and environment writes of $secretName with isolateAuth=$isolateAuth',
    async ({ secretName, isolateAuth }) => {
      const fake = setup(true);
      fake.patch(schema.cliProviders, PROVIDER, { isolateAuth });
      for (const method of secretName === 'CLAUDE_CODE_OAUTH_TOKEN'
        ? ['POST', 'PATCH']
        : ['POST']) {
        const before = fake.rows(schema.cliProviders)[0]!.authGeneration;
        const res = await send(
          method,
          `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
          method === 'POST'
            ? {
                secretName,
                value:
                  secretName === 'CLAUDE_USAGE_OAUTH'
                    ? JSON.stringify({
                        accessToken: randomBytes(8).toString('hex'),
                        refreshToken: randomBytes(8).toString('hex'),
                        expiresAt: 1,
                        scopes: ['user:profile'],
                      })
                    : 'new-token',
              }
            : { envVars: { [secretName]: 'new-token' } },
        );
        expect([200, 201]).toContain(res.status);
        expect(fake.rows(schema.cliProviders)[0]!.authGeneration).not.toBe(before);
      }
      const writes = secretName === 'CLAUDE_CODE_OAUTH_TOKEN' ? 2 : 1;
      expect(authLock.acquire).toHaveBeenCalledTimes(writes);
      expect(authLock.acquire.mock.calls.map((call) => call[1])).toEqual(
        Array(writes).fill(cliAuthScope(fake.rows(schema.cliProviders)[0] as never)),
      );
      expect(authLock.release).toHaveBeenCalledTimes(writes);
    },
  );
  it('refuses a login-secret write whose auth scope changed while the lock was taken', async () => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders)[0]!;
    authLock.acquire.mockImplementationOnce(async () => {
      fake.patch(schema.cliProviders, PROVIDER, { isolateAuth: true });
      return authLock.release;
    });
    const res = await send('POST', `/${PROVIDER}/secrets`, {
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      value: 'new-token',
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
    expect(fake.rows(schema.cliProviders)[0]!.authGeneration).toBe(before.authGeneration);
    expect(authLock.release).toHaveBeenCalledOnce();
  });
  it.each(['POST', 'PATCH'])(
    'refuses a busy %s write with 409 and keeps the credential',
    async (method) => {
      const fake = setup(true);
      authLock.acquire.mockResolvedValue(null);
      const res = await send(
        method,
        `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
        method === 'POST'
          ? { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'new-token' }
          : { envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' } },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'cli_auth_busy',
        error:
          'CLI authentication is busy. Finish the current sign-in or credential update and try again.',
      });
      expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
      expect(fake.rows(schema.auditEvents)).toHaveLength(0);
    },
  );
});

describe('provider auth scope changes', () => {
  const changes = [{ isolateAuth: true }, { authMode: 'api_key' }] as const;
  for (const change of changes) {
    it.each(['old', 'new'] as const)(
      `refuses ${JSON.stringify(change)} while the %s scope is held`,
      async (held) => {
        const fake = setup(true);
        const before = fake.rows(schema.cliProviders)[0]!;
        const oldScope = cliAuthScope(before as any);
        const newScope = cliAuthScope({ ...before, ...change } as any);
        authLock.acquire.mockImplementation(async (_db, scope) => {
          expect(h.transactionOpen).toBe(false);
          return scope === (held === 'old' ? oldScope : newScope) ? null : authLock.release;
        });
        const res = await send('PATCH', `/${PROVIDER}`, change);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
        expect(fake.rows(schema.cliProviders)[0]).toEqual(before);
        expect(fake.rows(schema.auditEvents)).toHaveLength(0);
        expect(authLock.release).toHaveBeenCalledTimes(authLock.acquire.mock.calls.length - 1);
      },
    );
    it(`changes ${JSON.stringify(change)} without advancing the generation and releases both scopes`, async () => {
      const fake = setup(true);
      const before = fake.rows(schema.cliProviders)[0]!;
      const scopes = [
        cliAuthScope(before as any),
        cliAuthScope({ ...before, ...change } as any),
      ].sort();
      const res = await send('PATCH', `/${PROVIDER}`, change);
      expect(res.status).toBe(200);
      expect(fake.rows(schema.cliProviders)[0]).toMatchObject({
        ...change,
        authGeneration: before.authGeneration,
      });
      expect(authLock.acquire.mock.calls.map((call) => call[1])).toEqual(scopes);
      expect(authLock.release).toHaveBeenCalledTimes(2);
    });
  }
  it.each([false, true])(
    'reuses held scopes when a secret moves with isolateAuth=%s',
    async (isolated) => {
      const fake = setup(true);
      fake.patch(schema.cliProviders, PROVIDER, { isolateAuth: isolated });
      const before = fake.rows(schema.cliProviders)[0]!;
      const res = await send('PATCH', `/${PROVIDER}`, {
        isolateAuth: !isolated,
        envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' },
      });
      expect(res.status).toBe(200);
      expect(authLock.acquire.mock.calls.map((call) => call[1])).toEqual(
        [
          cliAuthScope(before as any),
          cliAuthScope({ ...before, isolateAuth: !isolated } as any),
        ].sort(),
      );
      expect(authLock.release).toHaveBeenCalledTimes(2);
      expect(fake.rows(schema.cliProviders)[0]!.authGeneration).not.toBe(before.authGeneration);
      expect(secretValues(fake)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'new-token' });
    },
  );
  it('acquires a scope once when isolated authMode changes also move a secret', async () => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, { isolateAuth: true });
    expect(
      (
        await send('PATCH', `/${PROVIDER}`, {
          authMode: 'api_key',
          envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' },
        })
      ).status,
    ).toBe(200);
    expect(authLock.acquire).toHaveBeenCalledOnce();
    expect(authLock.release).toHaveBeenCalledOnce();
  });
  it('releases both scopes after an audit refusal', async () => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders)[0]!;
    fake.hooks.beforeInsert = async () => {
      throw new Error('audit refused');
    };
    expect((await send('PATCH', `/${PROVIDER}`, { isolateAuth: true })).status).toBe(500);
    expect(fake.rows(schema.cliProviders)[0]).toEqual(before);
    expect(authLock.acquire).toHaveBeenCalledTimes(2);
    expect(authLock.release).toHaveBeenCalledTimes(2);
  });
  it('takes no lock for unchanged auth settings and saves while the scope is held', async () => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders)[0]!;
    authLock.acquire.mockResolvedValue(null);
    const res = await send('PATCH', `/${PROVIDER}`, {
      authMode: before.authMode,
      isolateAuth: before.isolateAuth,
      label: 'Renamed while signing in',
    });
    expect(res.status).toBe(200);
    expect(authLock.acquire).not.toHaveBeenCalled();
    expect(fake.rows(schema.cliProviders)[0]!.label).toBe('Renamed while signing in');
    expect(fake.rows(schema.cliProviders)[0]!.authGeneration).toBe(before.authGeneration);
  });
  it.each([
    { isolateAuth: true, envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' } },
    { authMode: 'api_key' },
  ])('refuses a stale scope read before writing %j', async (change) => {
    const fake = setup(true);
    authLock.acquire.mockImplementation(async () => {
      fake.patch(schema.cliProviders, PROVIDER, { authMode: 'api_key' });
      return authLock.release;
    });
    const res = await send('PATCH', `/${PROVIDER}`, change);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(fake.rows(schema.cliProviders)[0]!.isolateAuth).toBe(false);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
    expect(fake.rows(schema.auditEvents)).toHaveLength(0);
    expect(authLock.release).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ['usage-auth', 'CLAUDE_USAGE_OAUTH'],
  ['secrets/CLAUDE_USAGE_OAUTH', 'CLAUDE_USAGE_OAUTH'],
  ['secrets/CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
])('busy auth delete %s returns a stable 409 without opening a transaction', async (path, name) => {
  const fake = setup(true);
  fake.insert(schema.cliProviderSecrets, {
    providerId: PROVIDER,
    secretName: name,
    encryptedValue: 'before',
    encryptedDek: 'before',
  });
  const before = fake.rows(schema.cliProviderSecrets);
  authLock.acquire.mockImplementation(async () => {
    expect(h.transactionOpen).toBe(false);
    return null;
  });
  const res = await app.request('/' + PROVIDER + '/' + path, { method: 'DELETE' });
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    code: 'cli_auth_busy',
    error:
      'CLI authentication is busy. Finish the current sign-in or credential update and try again.',
  });
  expect(fake.rows(schema.cliProviderSecrets)).toEqual(before);
  expect(fake.rows(schema.auditEvents)).toHaveLength(0);
});

it('a non-auth secret delete stays unlocked even when authentication is busy', async () => {
  const fake = setup(true);
  fake.insert(schema.cliProviderSecrets, {
    providerId: PROVIDER,
    secretName: 'API_KEY',
    encryptedValue: 'before',
    encryptedDek: 'before',
  });
  authLock.acquire.mockResolvedValue(null);
  const res = await app.request('/' + PROVIDER + '/secrets/API_KEY', { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect(authLock.acquire).not.toHaveBeenCalled();
  expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
});

it.each(['POST', 'PATCH', 'DELETE', 'disconnect'])(
  'rolls back %s auth writes when the lock is lost before commit',
  async (method) => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders);
    const lose = () => {
      authLock.release.assertHeld.mockRejectedValue(new Error('lock lost'));
    };
    fake.hooks.beforeInsert = async () => lose();
    fake.hooks.beforeDelete = async () => lose();
    const path =
      method === 'disconnect'
        ? '/usage-auth'
        : method === 'DELETE'
          ? '/secrets/CLAUDE_CODE_OAUTH_TOKEN'
          : method === 'POST'
            ? '/secrets'
            : '';
    if (method === 'DELETE') {
      fake.insert(schema.cliProviderSecrets, {
        providerId: PROVIDER,
        secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      });
    }
    const secretsBefore = fake.rows(schema.cliProviderSecrets);
    const res = await send(
      method === 'disconnect' ? 'DELETE' : method,
      '/' + PROVIDER + path,
      method === 'POST'
        ? { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'new-token' }
        : { envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' } },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(fake.rows(schema.cliProviders)).toEqual(before);
    expect(fake.rows(schema.cliProviderSecrets)).toEqual(secretsBefore);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
    expect(authLock.release).toHaveBeenCalledOnce();
  },
);

it.each(['POST', 'PATCH'])(
  'refuses %s credentials after losing the lock before the write',
  async (method) => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders);
    authLock.release.assertHeld.mockRejectedValue(new Error('lock lost'));
    const res = await send(
      method,
      '/' + PROVIDER + (method === 'POST' ? '/secrets' : ''),
      method === 'POST'
        ? { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'new-token' }
        : { envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' } },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(fake.rows(schema.cliProviderSecrets)).toEqual([]);
    expect(fake.rows(schema.cliProviders)).toEqual(before);
  },
);

it.each(['/', `/${PROVIDER}`])(
  'does not expose the internal auth generation in GET %s',
  async (path) => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, {
      authGeneration: '00000000-0000-4000-8000-0000000000c1',
    });
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      providers: Record<string, unknown>[];
      provider: Record<string, unknown>;
    };
    const providers = path === '/' ? body.providers : [body.provider];
    expect(providers).toHaveLength(1);
    expect(providers[0]).not.toHaveProperty('authGeneration');
    expect(secretsService.getMasterKek).not.toHaveBeenCalled();
  },
);

it.each(['authMode', 'isolateAuth'] as const)(
  'refuses an unchanged present %s after a stale read without taking an auth lock',
  async (field) => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders)[0]!;
    const transaction = fake.db.transaction.bind(fake.db);
    vi.spyOn(fake.db, 'transaction').mockImplementationOnce(async (fn) => {
      fake.patch(schema.cliProviders, PROVIDER, {
        [field]: field === 'authMode' ? 'api_key' : true,
      });
      return transaction(fn);
    });
    const res = await send('PATCH', `/${PROVIDER}`, {
      [field]: before[field],
      label: 'must not persist',
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(authLock.acquire).not.toHaveBeenCalled();
    expect(fake.rows(schema.cliProviders)[0]!.label).toBe(before.label);
    expect(fake.rows(schema.cliProviders)[0]![field]).toBe(field === 'authMode' ? 'api_key' : true);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
  },
);

it.each(['POST', 'PATCH'])(
  'refuses %s when only the final pre-commit lock assertion is lost',
  async (method) => {
    const fake = setup(true);
    const before = fake.rows(schema.cliProviders);
    const commit = vi.fn();
    fake.hooks.beforeCommit = commit;
    let lostAtFinalWrite = false;
    let audits = 0;
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents && ++audits === 2 && method === 'PATCH')
        lostAtFinalWrite = true;
    };
    fake.hooks.beforeUpdate = async (table) => {
      if (table === schema.cliProviders && method === 'POST') lostAtFinalWrite = true;
    };
    authLock.release.assertHeld.mockImplementation(async () => {
      if (lostAtFinalWrite) throw new Error('lock lost at pre-commit assertion');
    });
    const res = await send(
      method,
      `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
      method === 'POST'
        ? { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'new-token' }
        : { envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'new-token' } },
    );
    expect(lostAtFinalWrite).toBe(true);
    expect(authLock.release.assertHeld).toHaveBeenCalledTimes(method === 'POST' ? 2 : 3);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cli_auth_busy' });
    expect(commit).not.toHaveBeenCalled();
    expect(fake.rows(schema.cliProviders)).toEqual(before);
    expect(fake.rows(schema.cliProviderSecrets)).toEqual([]);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
    expect(h.auditLog).not.toHaveBeenCalled();
    expect(authLock.release).toHaveBeenCalledOnce();
  },
);

describe('T748.1 clone ignores unconfigured secrets', () => {
  it.each(['', ' \t\n\u00a0'])(
    'skips blank legacy values and exactly-empty stored values (%j)',
    async (blank) => {
      const fake = setup(true);
      const real = ` ${randomBytes(16).toString('hex')}\n`;
      fake.patch(schema.cliProviders, PROVIDER, {
        authMode: 'api_key',
        envVars: { LEGACY_API_KEY: blank, FALLBACK_TOKEN: real, PLAIN: '' },
      });
      for (const [name, value] of Object.entries({
        EMPTY_SECRET: blank,
        REAL_TOKEN: real,
        FALLBACK_TOKEN: blank,
      })) {
        fake.insert(schema.cliProviderSecrets, {
          providerId: PROVIDER,
          secretName: name,
          ...envelopeEncrypt(value, KEK),
        });
      }
      const before = fake.rows(schema.cliProviderSecrets);
      const response = await send('POST', `/${PROVIDER}/clone`, {});
      expect(response.status).toBe(201);
      const clone = fake.rows(schema.cliProviders).find((row) => row.id !== PROVIDER)!;
      expect(clone.envVars).toEqual({ PLAIN: '' });
      const copied = fake
        .rows(schema.cliProviderSecrets)
        .filter((row) => row.providerId === clone.id);
      const names =
        blank === ''
          ? ['FALLBACK_TOKEN', 'REAL_TOKEN']
          : ['EMPTY_SECRET', 'FALLBACK_TOKEN', 'REAL_TOKEN'];
      expect(copied.map((row) => row.secretName).sort()).toEqual(names);
      expect(
        copied.every(
          (row) =>
            envelopeDecrypt(row as never, KEK) ===
            (blank === '' || row.secretName === 'REAL_TOKEN' ? real : blank),
        ),
      ).toBe(true);
      expect(
        fake.rows(schema.cliProviderSecrets).filter((row) => row.providerId === PROVIDER),
      ).toEqual(before);
      const event = fake
        .rows(schema.auditEvents)
        .find((row) => row.action === 'cli_provider.clone')!;
      expect(event.metadata).toMatchObject({
        secretCount: names.length,
        secretNames: names,
      });
      expect((await response.text()).includes(real)).toBe(false);
    },
  );
});

describe('shared login token exclusion on the secrets read', () => {
  it('omits the login note on an API-key row even when a sibling keeps a token', async () => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, { authMode: 'api_key' });
    const id = randomUUID();
    fake.insert(schema.cliProviders, {
      id,
      userId: USER,
      name: 'claude-code',
      authMode: 'api_key',
      isolateAuth: false,
      envVars: {},
    });
    fake.insert(schema.cliProviderSecrets, {
      providerId: id,
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      ...envelopeEncrypt(SECRET_VALUE, KEK),
    });
    expect(await (await app.request(`/${PROVIDER}/secrets`)).json()).toEqual({ secrets: [] });
  });

  it('counts a legacy login in the set and ignores an isolated recipient', async () => {
    const fake = setup(true);
    fake.insert(schema.cliProviders, {
      userId: USER,
      name: 'claude-code',
      authMode: 'subscription',
      isolateAuth: false,
      envVars: { CLAUDE_CODE_OAUTH_TOKEN: SECRET_VALUE },
    });
    const read = async () => (await app.request(`/${PROVIDER}/secrets`)).json();
    expect(await read()).toEqual({ secrets: [], loginTokenExcluded: true });
    fake.patch(schema.cliProviders, PROVIDER, { isolateAuth: true });
    expect(await read()).toEqual({ secrets: [] });
  });

  it.each([
    ['vendor token', {}, true],
    ['other gateway', { envVars: { ANTHROPIC_BASE_URL: 'https://other.example' } }, true],
    ['same origin', { envVars: { ANTHROPIC_BASE_URL: 'https://old.example/v2' } }, false],
    ['isolated', { isolateAuth: true }, false],
    ['another user', { userId: randomUUID() }, false],
    ['another mode', { authMode: 'api_key' }, false],
  ] as const)('%s', async (_label, overrides, excluded) => {
    const fake = setup(true);
    const id = randomUUID();
    fake.insert(schema.cliProviders, {
      id,
      userId: USER,
      name: 'claude-code',
      authMode: 'subscription',
      isolateAuth: false,
      envVars: {},
      ...overrides,
    });
    const read = async () => (await app.request(`/${PROVIDER}/secrets`)).json();
    const empty = randomUUID();
    fake.insert(schema.cliProviderSecrets, {
      id: empty,
      providerId: id,
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      ...envelopeEncrypt('', KEK),
    });
    expect(await read()).toEqual({ secrets: [] });
    fake.patch(schema.cliProviderSecrets, empty, { ...envelopeEncrypt(SECRET_VALUE, KEK) });
    expect(await read()).toEqual({
      secrets: [],
      ...(excluded ? { loginTokenExcluded: true } : {}),
    });
    fake.insert(schema.cliProviderSecrets, {
      providerId: PROVIDER,
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      ...envelopeEncrypt(SECRET_VALUE, KEK),
    });
    expect(await read()).not.toHaveProperty('loginTokenExcluded');
    expect(secretsService.getMasterKek).not.toHaveBeenCalled();
  });
});

describe('T748.4 configured secrets list', () => {
  it('omits exactly-empty rows and keeps legacy whitespace rows with metadata only', async () => {
    const fake = setup(true);
    const short = randomBytes(2).toString('hex');
    const padded = ` ${randomBytes(16).toString('hex')}\n`;
    for (const [name, value] of Object.entries({
      EMPTY: '',
      BLANK: ' \t\n\u00a0',
      LONG_BLANK: ' '.repeat(20),
      SHORT: short,
      PADDED: padded,
    })) {
      fake.insert(schema.cliProviderSecrets, {
        providerId: PROVIDER,
        secretName: name,
        ...envelopeEncrypt(value, KEK),
        fingerprint: '****',
      });
    }
    const before = fake.rows(schema.cliProviderSecrets);
    const response = await app.request(`/${PROVIDER}/secrets`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { secrets: Record<string, unknown>[] };
    expect(body.secrets.map((row) => row.secretName).sort()).toEqual([
      'BLANK',
      'LONG_BLANK',
      'PADDED',
      'SHORT',
    ]);
    expect(secretsService.getMasterKek).not.toHaveBeenCalled();
    expect(
      body.secrets.every(
        (row) => !('encryptedValue' in row) && !('encryptedDek' in row) && !('value' in row),
      ),
    ).toBe(true);
    expect(JSON.stringify(body).includes(padded)).toBe(false);
    expect(fake.rows(schema.cliProviderSecrets)).toEqual(before);
  });
  it('does not load the KEK for an empty list', async () => {
    setup(true);
    expect((await app.request(`/${PROVIDER}/secrets`)).status).toBe(200);
    expect(secretsService.getMasterKek).not.toHaveBeenCalled();
  });
  it('lists undecryptable rows and clones ordinary secrets without a KEK or usage grant', async () => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, { authMode: 'api_key' });
    for (const secretName of ['REAL_TOKEN', 'CLAUDE_USAGE_OAUTH']) {
      fake.insert(schema.cliProviderSecrets, {
        providerId: PROVIDER,
        secretName,
        ...envelopeEncrypt(randomBytes(1).toString('hex'), KEK),
        encryptedDek: randomUUID(),
      });
    }
    vi.mocked(secretsService.getMasterKek).mockRejectedValue(new Error('KEK must not be loaded'));
    const response = await app.request(`/${PROVIDER}/secrets`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { secrets: Record<string, unknown>[] };
    expect(body.secrets.map((row) => row.secretName).sort()).toEqual([
      'CLAUDE_USAGE_OAUTH',
      'REAL_TOKEN',
    ]);
    expect(
      body.secrets.every((row) => !('encryptedValue' in row) && !('encryptedDek' in row)),
    ).toBe(true);
    const before = fake.rows(schema.cliProviderSecrets);
    expect((await send('POST', `/${PROVIDER}/clone`, {})).status).toBe(201);
    const clone = fake.rows(schema.cliProviders).find((row) => row.id !== PROVIDER)!;
    const copies = fake
      .rows(schema.cliProviderSecrets)
      .filter((row) => row.providerId === clone.id);
    expect(copies.map((row) => row.secretName)).toEqual(['REAL_TOKEN']);
    expect(
      fake.rows(schema.cliProviderSecrets).filter((row) => row.providerId === PROVIDER),
    ).toEqual(before);
    expect(
      copies.every((row) =>
        before.some(
          (source) =>
            source.secretName === row.secretName &&
            source.encryptedValue === row.encryptedValue &&
            source.encryptedDek === row.encryptedDek,
        ),
      ),
    ).toBe(true);
    expect(secretsService.getMasterKek).not.toHaveBeenCalled();
  });
});

describe('T748.5 blank API secrets', () => {
  it.each(['POST', 'PATCH'])(
    '%s rejects whitespace env secrets before any write',
    async (method) => {
      const fake = setup(method === 'PATCH');
      const before = fake.rows(schema.cliProviders);
      const response = await send(method, method === 'POST' ? '/' : `/${PROVIDER}`, {
        ...(method === 'POST'
          ? { name: 'claude-code', label: 'blank', authMode: 'subscription' }
          : {}),
        envVars: { CLAUDE_CODE_OAUTH_TOKEN: ' \t\n\u00a0' },
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('CLAUDE_CODE_OAUTH_TOKEN');
      expect(fake.rows(schema.cliProviders)).toEqual(before);
      expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
      expect(fake.rows(schema.auditEvents)).toHaveLength(0);
      expect(h.add).not.toHaveBeenCalled();
    },
  );
  it('rejects a blank manual token without replacing an existing value', async () => {
    const fake = setup(true);
    const value = randomBytes(16).toString('hex');
    expect(
      (await send('POST', `/${PROVIDER}/secrets`, { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value }))
        .status,
    ).toBe(201);
    const before = fake.rows(schema.cliProviderSecrets);
    const response = await send('POST', `/${PROVIDER}/secrets`, {
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      value: ' \t\n',
    });
    expect(response.status).toBe(400);
    expect(fake.rows(schema.cliProviderSecrets)).toEqual(before);
  });
});

describe('moving where a provider sends its stored key', () => {
  // The seeded row sends to https://old.example.
  const moved = { ANTHROPIC_BASE_URL: 'https://new.example' };

  async function withStoredKey() {
    const fake = setup(true);
    const res = await send('POST', `/${PROVIDER}/secrets`, {
      secretName: 'ANTHROPIC_API_KEY',
      value: SECRET_VALUE,
    });
    expect(res.status).toBe(201);
    return fake;
  }

  it('refuses it while the key is not entered again, and writes nothing', async () => {
    const fake = await withStoredKey();
    const before = fake.rows(schema.cliProviders);
    const audits = fake.rows(schema.auditEvents).length;
    const res = await send('PATCH', `/${PROVIDER}`, { label: 'renamed', envVars: moved });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('cli_provider_secret_origin');
    expect(body.error).toContain('ANTHROPIC_API_KEY');
    expect(fake.rows(schema.cliProviders)).toEqual(before);
    expect(fake.rows(schema.auditEvents)).toHaveLength(audits);
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
    expect(h.add).not.toHaveBeenCalled();
  });

  it('keeps the key across an edit on the same origin', async () => {
    const fake = await withStoredKey();
    const envVars = { ANTHROPIC_BASE_URL: 'https://old.example/v2', FOO_FLAG: '1' };
    expect((await send('PATCH', `/${PROVIDER}`, { envVars })).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual(envVars);
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
  });

  it.each(['secrets', 'envVars'])('saves it with the key entered again in %s', async (field) => {
    const fake = await withStoredKey();
    const fresh = randomBytes(16).toString('hex');
    const body =
      field === 'secrets'
        ? { envVars: moved, secrets: { ANTHROPIC_API_KEY: fresh } }
        : { envVars: { ...moved, ANTHROPIC_API_KEY: fresh } };
    expect((await send('PATCH', `/${PROVIDER}`, body)).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual(moved);
    expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: fresh });
  });

  it('saves it once the key is cleared', async () => {
    const fake = await withStoredKey();
    expect(
      (await app.request(`/${PROVIDER}/secrets/ANTHROPIC_API_KEY`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect((await send('PATCH', `/${PROVIDER}`, { envVars: moved })).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual(moved);
  });

  it('saves it with the key cleared in the same save', async () => {
    const fake = await withStoredKey();
    const body = { envVars: moved, clearSecrets: ['ANTHROPIC_API_KEY'] };
    expect((await send('PATCH', `/${PROVIDER}`, body)).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual(moved);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
    expect(fake.rows(schema.auditEvents).map((event) => event.action)).toContain(
      'cli_provider.secret.delete',
    );
  });

  it('clears no key when the save is refused', async () => {
    const fake = await withStoredKey();
    const other = { secretName: 'OTHER_TOKEN', value: randomBytes(16).toString('hex') };
    expect((await send('POST', `/${PROVIDER}/secrets`, other)).status).toBe(201);
    const body = { envVars: moved, clearSecrets: ['ANTHROPIC_API_KEY'] };
    expect((await send('PATCH', `/${PROVIDER}`, body)).status).toBe(400);
    expect(Object.keys(secretValues(fake)).sort()).toEqual(['ANTHROPIC_API_KEY', 'OTHER_TOKEN']);
  });

  it('does not count an endpoint stored as a secret before these were refused', async () => {
    const fake = await withStoredKey();
    fake.insert(schema.cliProviderSecrets, {
      providerId: PROVIDER,
      secretName: 'ANTHROPIC_BASE_URL',
      ...envelopeEncrypt('https://old.example', KEK),
      fingerprint: '****',
    });
    const fresh = randomBytes(16).toString('hex');
    const body = { envVars: moved, secrets: { ANTHROPIC_API_KEY: fresh } };
    expect((await send('PATCH', `/${PROVIDER}`, body)).status).toBe(200);
  });

  describe('deleting an endpoint an older version stored as a secret', () => {
    const remove = (name: string) =>
      app.request(`/${PROVIDER}/secrets/${name}`, { method: 'DELETE' });

    function storeEndpoint(fake: ReturnType<typeof setup>, address: string) {
      fake.insert(schema.cliProviderSecrets, {
        providerId: PROVIDER,
        secretName: 'ANTHROPIC_BASE_URL',
        ...envelopeEncrypt(address, KEK),
        fingerprint: '****',
      });
    }

    it('is refused while a stored key would follow it to a new address', async () => {
      const fake = await withStoredKey();
      storeEndpoint(fake, 'https://gateway.example');
      const before = fake.rows(schema.cliProviderSecrets);
      const res = await remove('ANTHROPIC_BASE_URL');
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; error: string };
      expect(body.code).toBe('cli_provider_secret_origin');
      expect(body.error).toContain('ANTHROPIC_API_KEY');
      expect(body.error).not.toContain('gateway');
      expect(fake.rows(schema.cliProviderSecrets)).toEqual(before);
    });

    it('is refused when what it holds cannot be read', async () => {
      const fake = await withStoredKey();
      storeEndpoint(fake, 'https://old.example');
      vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue('cd'.repeat(32));
      expect((await remove('ANTHROPIC_BASE_URL')).status).toBe(400);
      expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(2);
    });

    it('is done while it names the address the settings already have', async () => {
      const fake = await withStoredKey();
      storeEndpoint(fake, 'https://old.example/v2');
      expect((await remove('ANTHROPIC_BASE_URL')).status).toBe(200);
      expect(secretValues(fake)).toEqual({ ANTHROPIC_API_KEY: SECRET_VALUE });
    });

    it('is done once no stored key would follow it', async () => {
      const fake = await withStoredKey();
      storeEndpoint(fake, 'https://gateway.example');
      expect((await remove('ANTHROPIC_API_KEY')).status).toBe(200);
      expect((await remove('ANTHROPIC_BASE_URL')).status).toBe(200);
      expect(fake.rows(schema.cliProviderSecrets)).toEqual([]);
    });

    it('is refused when deleting it hands the key back to the vendor', async () => {
      const fake = await withStoredKey();
      fake.patch(schema.cliProviders, PROVIDER, { envVars: null });
      storeEndpoint(fake, 'https://gateway.example');
      expect((await remove('ANTHROPIC_BASE_URL')).status).toBe(400);
    });
  });

  it('records a token typed beside the settings as typed on every row of its set', async () => {
    const fake = setup(true);
    fake.insert(schema.cliProviders, {
      id: '00000000-0000-4000-8000-0000000000b2',
      userId: USER,
      name: 'claude-code',
      label: 'sibling',
      authMode: 'subscription',
      isolateAuth: false,
      envVars: moved,
    });
    const secrets = { CLAUDE_CODE_OAUTH_TOKEN: randomBytes(16).toString('hex') };
    expect((await send('PATCH', `/${PROVIDER}`, { envVars: moved, secrets })).status).toBe(200);
    expect(
      fake
        .rows(schema.auditEvents)
        .filter((event) => event.action === 'cli_provider.secret.set')
        .map((event) => (event.metadata as { source: string }).source),
    ).toEqual(['manual', 'manual']);
  });

  it('refuses to clear the usage grant with the settings', async () => {
    const fake = setup(true);
    fake.insert(schema.cliProviderSecrets, {
      providerId: PROVIDER,
      secretName: 'CLAUDE_USAGE_OAUTH',
      ...envelopeEncrypt(randomBytes(16).toString('hex'), KEK),
      fingerprint: '****',
    });
    const body = { clearSecrets: ['CLAUDE_USAGE_OAUTH'] };
    expect((await send('PATCH', `/${PROVIDER}`, body)).status).toBe(400);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(1);
  });

  it('does not count the usage grant, which no run receives', async () => {
    const fake = setup(true);
    fake.insert(schema.cliProviderSecrets, {
      providerId: PROVIDER,
      secretName: 'CLAUDE_USAGE_OAUTH',
      ...envelopeEncrypt(randomBytes(16).toString('hex'), KEK),
      fingerprint: '****',
    });
    expect((await send('PATCH', `/${PROVIDER}`, { envVars: moved })).status).toBe(200);
  });
});

describe('an endpoint variable is never stored as a secret', () => {
  it.each([
    ['POST', `/${PROVIDER}/secrets`, { secretName: 'ANTHROPIC_BASE_URL', value: 'https://x.test' }],
    ['PATCH', `/${PROVIDER}`, { secrets: { Z_AI_API_URL: 'https://x.test' } }],
    ['PATCH', `/${PROVIDER}`, { clearSecrets: ['ANTHROPIC_BASE_URL'] }],
  ])('%s %s refuses it', async (method, path, body) => {
    const fake = setup(true);
    const res = await send(method, path, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('cli_provider_endpoint_secret');
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  });

  it('keeps one that looks like a secret in the environment', async () => {
    const fake = setup(true);
    const envVars = {
      ANTHROPIC_BASE_URL: 'https://old.example',
      CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'https://auth.example',
    };
    expect((await send('PATCH', `/${PROVIDER}`, { envVars })).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.envVars).toEqual(envVars);
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  });
});

describe('docker client names cannot be stored as provider secrets', () => {
  it.each([
    'HTTPS_PROXY',
    'https_proxy',
    'DOCKER_HOST',
    'GODEBUG',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ])('refuses %s on both manual secret writers', async (secretName) => {
    for (const method of ['POST', 'PATCH']) {
      const fake = setup(true);
      const response = await send(
        method,
        `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
        method === 'POST'
          ? { secretName, value: SECRET_VALUE }
          : { secrets: { [secretName]: SECRET_VALUE } },
      );
      expect(response.status).toBe(400);
      const body = await response.text();
      expect(body).toContain(secretName);
      expect(body).toContain('docker client reads');
      expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
    }
  });
  it.each(['POST', 'PATCH'])('refuses secret-like docker env names on %s', async (method) => {
    const fake = setup(method === 'PATCH');
    const response = await send(method, method === 'POST' ? '/' : `/${PROVIDER}`, {
      ...(method === 'POST' ? { name: 'claude-code', label: 'p', authMode: 'api_key' } : {}),
      envVars: { DOCKER_AUTH_TOKEN: SECRET_VALUE },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('DOCKER_AUTH_TOKEN');
    expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  });
  it.each(['POST', 'PATCH'])('stores an ordinary name through %s', async (method) => {
    const fake = setup(true);
    const response = await send(
      method,
      `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
      method === 'POST'
        ? { secretName: 'FOO', value: SECRET_VALUE }
        : { secrets: { FOO: SECRET_VALUE } },
    );
    expect(response.status).toBe(method === 'POST' ? 201 : 200);
    expect(secretValues(fake)).toEqual({ FOO: SECRET_VALUE });
  });
});

describe('native Muse destination controls', () => {
  it.each([
    { networkPolicy: { mode: 'full', domains: [], ips: [] } },
    { egressDomains: ['*.meta.ai'] },
    { cliArgs: ['--base-url', 'https://other.invalid'] },
    { cliArgs: ['--base-url=https://other.invalid', '--base-url=https://again.invalid'] },
    { cliArgs: ['-c', 'base_url="https://other.invalid"'] },
    { envVars: { META_BASE_URL: 'https://other.invalid' } },
  ])('refuses destination-changing edits under the row lock: %j', async (body) => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, {
      name: 'muse-code',
      authMode: 'api_key',
      envVars: null,
    });
    fake.insert(schema.cliProviderSecrets, {
      id: randomUUID(),
      providerId: PROVIDER,
      secretName: 'META_API_KEY',
      ...envelopeEncrypt(SECRET_VALUE, KEK),
    });
    const before = fake.rows(schema.cliProviders).map((r) => ({ ...r }));
    const response = await send('PATCH', `/${PROVIDER}`, body);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe(
      'muse_code_destination_override',
    );
    expect(fake.rows(schema.cliProviders)).toEqual(before);
  });
});

it('refuses a new key on a stored native endpoint override without writing or auditing it', async () => {
  const fake = setup(true);
  fake.patch(schema.cliProviders, PROVIDER, {
    name: 'muse-code',
    authMode: 'api_key',
    envVars: null,
    cliArgs: ['--base-url', 'https://other.invalid'],
  });
  const response = await send('POST', `/${PROVIDER}/secrets`, {
    secretName: 'META_API_KEY',
    value: SECRET_VALUE,
  });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { code: string }).code).toBe('muse_code_destination_override');
  expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  expect(fake.rows(schema.auditEvents)).toHaveLength(0);
});

it('stores a native key encrypted and advances auth generation under the existing auth lock', async () => {
  const fake = setup(true);
  const generation = randomUUID();
  fake.patch(schema.cliProviders, PROVIDER, {
    name: 'muse-code',
    authMode: 'api_key',
    envVars: null,
    cliArgs: [],
    authGeneration: generation,
  });
  const response = await send('POST', `/${PROVIDER}/secrets`, {
    secretName: 'META_API_KEY',
    value: SECRET_VALUE,
  });
  expect(response.status).toBe(201);
  const saved = fake.rows(schema.cliProviderSecrets)[0]!;
  expect(
    envelopeDecrypt(
      { encryptedValue: String(saved.encryptedValue), encryptedDek: String(saved.encryptedDek) },
      KEK,
    ),
  ).toBe(SECRET_VALUE);
  expect(JSON.stringify(saved)).not.toContain(SECRET_VALUE);
  expect(fake.rows(schema.cliProviders)[0]!.authGeneration).not.toBe(generation);
  expect(authLock.acquire).toHaveBeenCalled();
});

it('creates a restricted native default, saves its key, disables and renames it', async () => {
  const fake = setup();
  vi.mocked(configService.getFresh).mockImplementation(async (key) =>
    key === 'config:muse-code:enabled'
      ? 'true'
      : key === 'config:muse-code:acceptance-user-ids'
        ? '[]'
        : 'normal',
  );
  const created = await send('POST', '/', {
    name: 'muse-code',
    label: 'native',
    authMode: 'api_key',
  });
  expect(created.status).toBe(201);
  const saved = fake.rows(schema.cliProviders)[0]!;
  expect(saved.networkPolicy).toEqual({ mode: 'none', domains: [], ips: [] });
  expect(
    (
      await send('POST', `/${saved.id}/secrets`, {
        secretName: 'META_API_KEY',
        value: SECRET_VALUE,
      })
    ).status,
  ).toBe(201);
  fake.patch(schema.cliProviders, String(saved.id), {
    networkPolicy: { mode: 'full', domains: [], ips: [] },
  });
  expect((await send('PATCH', `/${saved.id}`, { enabled: false })).status).toBe(200);
  expect(
    (
      await send('PATCH', `/${saved.id}`, {
        label: 'renamed',
        networkPolicy: { mode: 'full', domains: [], ips: [] },
      })
    ).status,
  ).toBe(200);
  const refused = await send('POST', `/${saved.id}/secrets`, {
    secretName: 'META_API_KEY',
    value: SECRET_VALUE,
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: expect.stringContaining('network policy') });
  const secretsBefore = structuredClone(fake.rows(schema.cliProviderSecrets));
  const generationBefore = fake.rows(schema.cliProviders)[0]!.authGeneration;
  const keyOnly = await send('PATCH', `/${saved.id}`, {
    secrets: { META_API_KEY: randomBytes(16).toString('hex') },
  });
  expect(keyOnly.status).toBe(400);
  expect(await keyOnly.json()).toMatchObject({ error: expect.stringContaining('network policy') });
  expect(fake.rows(schema.cliProviderSecrets)).toEqual(secretsBefore);
  expect(fake.rows(schema.cliProviders)[0]!.authGeneration).toBe(generationBefore);
  const cloned = await send('POST', `/${saved.id}/clone`, {});
  expect(cloned.status).toBe(400);
  expect(await cloned.json()).toMatchObject({ error: expect.stringContaining('network policy') });
  expect(fake.rows(schema.cliProviders)).toHaveLength(1);
});

it.each(['PATCH', 'POST'])(
  'refuses %s after removal of the endpoint a native key was entered for',
  async (method) => {
    const fake = setup(true);
    fake.patch(schema.cliProviders, PROVIDER, {
      name: 'muse-code',
      authMode: 'api_key',
      envVars: { META_BASE_URL: 'https://other.invalid' },
      networkPolicy: { mode: 'none', domains: [], ips: [] },
    });
    fake.insert(schema.cliProviderSecrets, {
      id: randomUUID(),
      providerId: PROVIDER,
      secretName: 'META_API_KEY',
      ...envelopeEncrypt(SECRET_VALUE, KEK),
    });
    if (method === 'POST') {
      const transaction = fake.db.transaction.bind(fake.db);
      vi.spyOn(fake.db, 'transaction').mockImplementationOnce(async (fn) => {
        fake.patch(schema.cliProviders, PROVIDER, { envVars: {} });
        return transaction(fn);
      });
    }
    const response = await send(
      method,
      `/${PROVIDER}${method === 'POST' ? '/secrets' : ''}`,
      method === 'POST' ? { secretName: 'META_API_KEY', value: SECRET_VALUE } : { envVars: {} },
    );
    expect(response.status).toBe(method === 'POST' ? 409 : 400);
    expect(fake.rows(schema.auditEvents)).toHaveLength(0);
  },
);

it.each([
  { cliArgs: ['--base-url', 'https://other.invalid'] },
  { envVars: { META_BASE_URL: 'https://other.invalid', META_API_KEY: SECRET_VALUE } },
  { egressDomains: ['other.invalid'] },
  { networkPolicy: { mode: 'full', domains: [], ips: [] } },
])('refuses creation with native destination overrides: %j', async (overrides) => {
  const fake = setup();
  vi.mocked(configService.getFresh).mockImplementation(async (key) =>
    key === 'config:muse-code:enabled'
      ? 'true'
      : key === 'config:muse-code:acceptance-user-ids'
        ? '[]'
        : 'normal',
  );
  const response = await send('POST', '/', {
    name: 'muse-code',
    label: 'native',
    authMode: 'api_key',
    ...overrides,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'muse_code_destination_override' });
  expect(fake.rows(schema.cliProviders)).toHaveLength(0);
  expect(fake.rows(schema.cliProviderSecrets)).toHaveLength(0);
  expect(fake.rows(schema.auditEvents)).toHaveLength(0);
});

it('saves META_API_KEY on Codex without taking its authentication lock or rotating it', async () => {
  const fake = setup(true);
  const authGeneration = randomUUID();
  fake.patch(schema.cliProviders, PROVIDER, {
    name: 'codex',
    authMode: 'api_key',
    envVars: {},
    authGeneration,
  });
  authLock.acquire.mockResolvedValue(null);
  const response = await send('POST', `/${PROVIDER}/secrets`, {
    secretName: 'META_API_KEY',
    value: SECRET_VALUE,
  });
  expect(response.status).toBe(201);
  expect(authLock.acquire).not.toHaveBeenCalled();
  expect(fake.rows(schema.cliProviders)[0]!.authGeneration).toBe(authGeneration);
});
