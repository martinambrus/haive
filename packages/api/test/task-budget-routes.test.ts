import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: '00000000-0000-4000-8000-000000000001',
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', h.userId);
    await next();
  },
  requireAuthAllowingPasswordChange: async (_c: unknown, next: () => unknown) => next(),
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));
import { userSettingsRoutes } from '../src/routes/user-settings.js';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const OWNER = h.userId;
const OTHER = '00000000-0000-4000-8000-000000000002';
const TASK = '00000000-0000-4000-8000-000000000003';
const app = new Hono<AppEnv>();
app.route('/user-settings', userSettingsRoutes);
app.route('/tasks', taskRoutes);
app.onError(errorHandler);
const request = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// Settings table does not exist on main; the default and route-presence controls
// must still run there, before the schema is introduced.
function fixture() {
  const budgetTable = (schema as unknown as Record<string, typeof schema.tasks>)
    .userTaskBudgetSettings;
  const f = createFakeDb({
    tasks: schema.tasks,
    ...(budgetTable ? { userTaskBudgetSettings: budgetTable } : {}),
  });
  f.insert(schema.tasks, {
    id: TASK,
    userId: OWNER,
    title: 'owned',
    type: 'workflow',
    ...('budgetTokenLimit' in schema.tasks
      ? { budgetTokenLimit: 100, budgetCostLimitUsd: '1.0000' }
      : {}),
  });
  h.db = f.db;
  return f;
}
beforeEach(() => {
  h.userId = OWNER;
  fixture();
});

describe('task budget routes', () => {
  it('GET settings defaults off', async () => {
    const r = await request('/user-settings/task-budget', 'GET');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ tokenLimit: null, costLimitUsd: null });
  });
  it('PUT upserts only the authenticated user and clears limits', async () => {
    expect(
      (
        await request('/user-settings/task-budget', 'PUT', {
          tokenLimit: 80,
          costLimitUsd: '0.0123',
        })
      ).status,
    ).toBe(200);
    h.userId = OTHER;
    expect(await (await request('/user-settings/task-budget', 'GET')).json()).toEqual({
      tokenLimit: null,
      costLimitUsd: null,
    });
    h.userId = OWNER;
    expect(await (await request('/user-settings/task-budget', 'GET')).json()).toEqual({
      tokenLimit: 80,
      costLimitUsd: '0.0123',
    });
    expect(
      (await request('/user-settings/task-budget', 'PUT', { tokenLimit: null, costLimitUsd: null }))
        .status,
    ).toBe(200);
    expect(await (await request('/user-settings/task-budget', 'GET')).json()).toEqual({
      tokenLimit: null,
      costLimitUsd: null,
    });
  });
  it('refuses invalid settings', async () => {
    expect(
      (await request('/user-settings/task-budget', 'PUT', { tokenLimit: 0, costLimitUsd: null }))
        .status,
    ).toBe(400);
  });
  it('PATCH changes only a supplied dimension and clears it explicitly', async () => {
    const f = fixture();
    expect((await request(`/tasks/${TASK}/budget`, 'PATCH', { tokenLimit: 75 })).status).toBe(200);
    expect(f.rows(schema.tasks)[0]).toMatchObject({
      budgetTokenLimit: 75,
      budgetCostLimitUsd: '1.0000',
    });
    expect((await request(`/tasks/${TASK}/budget`, 'PATCH', { costLimitUsd: null })).status).toBe(
      200,
    );
    expect(f.rows(schema.tasks)[0]).toMatchObject({
      budgetTokenLimit: 75,
      budgetCostLimitUsd: null,
    });
  });
  it('PATCH refuses foreign tasks without changing their limits', async () => {
    const f = fixture();
    h.userId = OTHER;
    expect((await request(`/tasks/${TASK}/budget`, 'PATCH', { tokenLimit: null })).status).toBe(
      404,
    );
    expect(f.rows(schema.tasks)[0]!.budgetTokenLimit).toBe(100);
  });
  it('PATCH refuses an empty or invalid patch', async () => {
    expect((await request(`/tasks/${TASK}/budget`, 'PATCH', {})).status).toBe(400);
    expect(
      (await request(`/tasks/${TASK}/budget`, 'PATCH', { costLimitUsd: '0.00001' })).status,
    ).toBe(400);
  });
});
