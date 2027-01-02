import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { AppEnv } from '../src/context.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { findActiveCliInvocation } from '../src/routes/tasks/_helpers.js';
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
  h.publish.mockReset().mockResolvedValue(1);
  return fake;
}

const steer = (explicit = true) =>
  app.request(`/${TASK}/steer-active-cli`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...(explicit ? { invocationId: RUN } : {}), text: 'Continue' }),
  });

const now = new Date();
const cases = [
  { status: 'completed', startedAt: null, endedAt: null, supersededAt: now, active: false },
  { status: 'running', startedAt: now, endedAt: now, supersededAt: null, active: false },
  { status: 'running', startedAt: now, endedAt: null, supersededAt: null, active: true },
  { status: 'running', startedAt: null, endedAt: null, supersededAt: null, active: true },
];
describe.each(cases)('invocation by id on a $status task (active=$active)', (row) => {
  const { active } = row;
  it('reports the live state while keeping output accessible', async () => {
    setup(row);
    const response = await app.request(`/${TASK}/cli-invocations/${RUN}/output`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: RUN, isActive: active });
  });

  it.each([true, false])('steers only a started run (explicit=%s)', async (explicit) => {
    const fake = setup(row);
    const target = active && row.startedAt !== null;
    const response = await steer(explicit);
    expect.soft(response.status).toBe(target ? 200 : 409);
    if (active && !target)
      expect
        .soft(await response.json())
        .toMatchObject({ error: expect.stringMatching(/started|running/i) });
    expect.soft(h.publish).toHaveBeenCalledTimes(target ? 1 : 0);
    expect(fake.rows(schema.taskEvents)).toHaveLength(target ? 1 : 0);
  });
});

it('keeps queued runs live for task detail but selects the latest started steer target', async () => {
  const fake = setup(cases[3]!);
  fake.insert(schema.cliInvocations, {
    id: '00000000-0000-4000-8000-000000000004',
    taskId: TASK,
    taskStepId: null,
    steerable: true,
    startedAt: now,
    endedAt: null,
    supersededAt: null,
    createdAt: new Date(0),
  });
  // The newer queued invocation stays the task detail's active invocation.
  fake.rows(schema.cliInvocations)[0]!.createdAt = now;
  expect(await findActiveCliInvocation(fake.db as never, TASK)).toMatchObject({ id: RUN });
  const response = await steer(false);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    invocationId: '00000000-0000-4000-8000-000000000004',
  });
});

it.each([true, false])('rejects a steer with no subscriber (explicit=%s)', async (explicit) => {
  const fake = setup(cases[2]!);
  h.publish.mockResolvedValue(0);
  expect.soft((await steer(explicit)).status).toBe(409);
  expect(h.publish).toHaveBeenCalledTimes(1);
  expect(fake.rows(schema.taskEvents)).toHaveLength(0);
});
