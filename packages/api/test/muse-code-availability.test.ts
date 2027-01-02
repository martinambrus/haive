import { loadUsableProvider } from '../src/lib/step-cli-choice.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    c.set('userRole', 'admin');
    await next();
  },
}));
vi.mock('../src/queues.js', () => ({
  getCliExecQueue: () => ({ add: h.add }),
  getUsagePollQueue: () => ({ add: vi.fn() }),
}));

import { Hono } from 'hono';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  configService,
  CONFIG_KEYS,
  DEFAULT_AGENT_RULES,
  ConfigUnavailableError,
} from '@haive/shared';
import { cliProviderRoutes } from '../src/routes/cli-providers.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const PROVIDER = '00000000-0000-4000-8000-0000000000b1';

const app = new Hono<AppEnv>();
app.route('/', cliProviderRoutes);
app.onError(errorHandler);

function setup(row?: { name: string; model: string | null; cliArgs?: string[] }) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    auditEvents: schema.auditEvents,
    cliProviders: schema.cliProviders,
    cliPackageVersions: schema.cliPackageVersions,
    cliProviderSecrets: schema.cliProviderSecrets,
  });
  if (row) {
    fake.insert(schema.cliProviders, {
      id: PROVIDER,
      userId: USER,
      label: 'p',
      enabled: true,
      rulesContent: DEFAULT_AGENT_RULES,
      ...row,
    });
  }
  h.db = fake.db;
  return fake;
}

function post(body: Record<string, unknown>) {
  return app.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'p', authMode: 'api_key', ...body }),
  });
}

function patch(body: Record<string, unknown>) {
  return app.request(`/${PROVIDER}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.add.mockReset();
  h.add.mockResolvedValue(undefined);
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.MUSE_CODE_ENABLED
      ? 'false'
      : key === CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS
        ? '[]'
        : 'normal',
  );
});

afterEach(() => vi.restoreAllMocks());
const allow = () =>
  vi
    .mocked(configService.getFresh)
    .mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED
        ? 'false'
        : key === CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS
          ? JSON.stringify([USER])
          : 'normal',
    );
const clone = () => app.request(`/${PROVIDER}/clone`, { method: 'POST' });
describe('Muse Code API boundary', () => {
  it('keeps existing provider creation unchanged', async () => {
    setup();
    expect((await post({ name: 'muse' })).status).toBe(201);
  });
  it('keeps metadata available while refusing creation before inserts or queues', async () => {
    const fake = setup();
    const catalog = (await (await app.request('/catalog')).json()) as any;
    expect(catalog.providers.find((p: any) => p.name === 'muse-code')).toMatchObject({
      createAvailable: false,
      defaultCliArgs: ['--contributor-mode', 'off'],
    });
    expect(catalog.providers.find((p: any) => p.name === 'muse')).toMatchObject({
      createAvailable: true,
    });
    expect((await post({ name: 'muse-code', userId: USER })).status).toBe(403);
    expect(fake.rows(schema.cliProviders)).toHaveLength(0);
    expect(h.add).not.toHaveBeenCalled();
  });
  it('refuses clone with gate off before effects', async () => {
    const fake = setup({ name: 'muse-code', model: null });
    expect((await clone()).status).toBe(403);
    expect(fake.rows(schema.cliProviders)).toHaveLength(1);
    expect(h.add).not.toHaveBeenCalled();
  });
  it('allows detail and edit with gates off without reseeding emptied args', async () => {
    const fake = setup({ name: 'muse-code', model: null, cliArgs: [] });
    expect((await app.request(`/${PROVIDER}`)).status).toBe(200);
    expect((await patch({ label: 'edited' })).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.cliArgs).toEqual([]);
  });
  it.each([
    [undefined, ['--contributor-mode', 'off']],
    [[], []],
  ])('uses absent-only default: %j', async (args, expected) => {
    allow();
    const fake = setup();
    const res = await post({ name: 'muse-code', ...(args === undefined ? {} : { cliArgs: args }) });
    expect(res.status).toBe(201);
    expect(fake.rows(schema.cliProviders)[0]!.cliArgs).toEqual(expected);
  });
  it('preserves empty args on clone and edit', async () => {
    allow();
    const fake = setup({ name: 'muse-code', model: null, cliArgs: [] });
    expect((await clone()).status).toBe(201);
    expect(fake.rows(schema.cliProviders).map((p) => p.cliArgs)).toEqual([[], []]);
    expect((await patch({ cliArgs: ['--custom'] })).status).toBe(200);
    expect(fake.rows(schema.cliProviders)[0]!.cliArgs).toEqual(['--custom']);
  });
  it('does not trust an allowlisted client-supplied user id', async () => {
    vi.mocked(configService.getFresh).mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED
        ? 'false'
        : key === CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS
          ? '["00000000-0000-4000-8000-0000000000b1"]'
          : 'normal',
    );
    setup();
    expect(
      (await post({ name: 'muse-code', userId: '00000000-0000-4000-8000-0000000000b1' })).status,
    ).toBe(403);
  });
});

it('refuses selecting a stored native row while preserving legacy selection', async () => {
  const fake = setup({ name: 'muse-code', model: null });
  await expect(
    loadUsableProvider(fake.db as unknown as Database, USER, PROVIDER),
  ).rejects.toMatchObject({ status: 403 });
  allow();
  await expect(
    loadUsableProvider(fake.db as unknown as Database, USER, PROVIDER),
  ).resolves.toMatchObject({
    name: 'muse-code',
  });
});

it('does not preselect a gated default row while keeping it editable', async () => {
  setup({ name: 'muse-code', model: null });
  const res = await app.request('/');
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    defaultProviderId: null,
    providers: [{ id: PROVIDER }],
  });
  allow();
  expect(await (await app.request('/')).json()).toMatchObject({ defaultProviderId: PROVIDER });
});

it.each([CONFIG_KEYS.MUSE_CODE_ENABLED, CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS])(
  'reports a retryable outage for an unreadable Muse gate %s',
  async (failed) => {
    const fake = setup();
    vi.mocked(configService.getFresh).mockImplementation(async (key) => {
      if (key === failed) throw new ConfigUnavailableError('getFresh');
      return key === CONFIG_KEYS.MUSE_CODE_ENABLED
        ? 'false'
        : key === CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS
          ? '[]'
          : 'normal';
    });
    const response = await post({ name: 'muse-code' });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'config_unavailable' });
    expect(fake.rows(schema.cliProviders)).toHaveLength(0);
    expect(h.add).not.toHaveBeenCalled();
  },
);

it('lists the catalog with Muse Code unavailable when the gate cannot be read', async () => {
  setup();
  vi.mocked(configService.getFresh).mockImplementation(async (key) => {
    if (key === CONFIG_KEYS.MUSE_CODE_ENABLED) throw new ConfigUnavailableError('getFresh');
    return key === CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS ? '[]' : 'normal';
  });
  const response = await app.request('/catalog');
  expect(response.status).toBe(200);
  const catalog = (await response.json()) as any;
  expect(catalog.providers.find((p: any) => p.name === 'muse-code')).toMatchObject({
    createAvailable: false,
  });
});
