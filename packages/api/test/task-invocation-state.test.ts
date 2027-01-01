import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { AppEnv } from '../src/context.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { taskRoutes } from '../src/routes/tasks/index.js';

const OWNER = '00000000-0000-4000-8000-000000000001';
const TASK = '00000000-0000-4000-8000-000000000002';
const RUN = '00000000-0000-4000-8000-000000000003';
const h = vi.hoisted(() => ({ db: undefined as unknown, publish: vi.fn() }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ publish: h.publish }) }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', OWNER);
    await next();
  },
}));

const app = new Hono<AppEnv>().route('/', taskRoutes).onError(errorHandler);

function setup({ status, startedAt, endedAt, supersededAt }: (typeof cases)[number]) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    cliInvocations: schema.cliInvocations,
    taskEvents: schema.taskEvents,
  });
  fake.insert(schema.tasks, { id: TASK, userId: OWNER, status });
  fake.insert(schema.cliInvocations, {
    id: RUN,
    taskId: TASK,
    taskStepId: null,
    steerable: true,
    startedAt,
    endedAt,
    supersededAt,
  });
  h.db = fake.db;
  h.publish.mockClear();
  return fake;
}

const steer = () =>
  app.request(`/${TASK}/steer-active-cli`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ invocationId: RUN, text: 'Continue' }),
  });

const now = new Date();
const cases = [
  { status: 'completed', startedAt: null, endedAt: null, supersededAt: now, active: false },
  { status: 'running', startedAt: now, endedAt: now, supersededAt: null, active: false },
  { status: 'running', startedAt: now, endedAt: null, supersededAt: null, active: true },
];
describe.each(cases)('invocation by id on a $status task (active=$active)', (row) => {
  const { active } = row;
  it('reports the live state while keeping output accessible', async () => {
    setup(row);
    const response = await app.request(`/${TASK}/cli-invocations/${RUN}/output`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: RUN, isActive: active });
  });

  it('publishes and records a steer only for a live run', async () => {
    const fake = setup(row);
    expect.soft((await steer()).status).toBe(active ? 200 : 409);
    expect.soft(h.publish).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(fake.rows(schema.taskEvents)).toHaveLength(active ? 1 : 0);
  });
});
