import { beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown, role: 'user' }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: vi.fn() }));
vi.mock('../src/lib/plan-mirror.js', () => ({
  enqueuePlanMirrorRefresh: vi.fn(),
  pullPlanMirror: vi.fn(),
  savePlanMirror: vi.fn(),
}));
vi.mock('../src/lib/spawn-plan-task.js', () => ({ spawnPlanTask: vi.fn(async () => 'spawned') }));
vi.mock('../src/lib/task-start.js', () => ({ enqueueStart: vi.fn() }));
vi.mock('@haive/shared/plan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/plan')>()),
  applyPlanPatch: vi.fn(async () => ({ deleted: [NODE] })),
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    c.set('userRole', h.role);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { applyPlanPatch } from '@haive/shared/plan';
import { spawnPlanTask } from '../src/lib/spawn-plan-task.js';
import { enqueueStart } from '../src/lib/task-start.js';
import { enqueuePlanMirrorRefresh, savePlanMirror } from '../src/lib/plan-mirror.js';
import { planRoutes } from '../src/routes/plan.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000c1';
const OTHER_REPO = '00000000-0000-4000-8000-0000000000c2';
const FIXTURE = '00000000-0000-4000-8000-0000000000e1';
const USED = '00000000-0000-4000-8000-0000000000e2';
const OFF = '00000000-0000-4000-8000-0000000000e3';
const app = new Hono<AppEnv>();
app.route('/', planRoutes);
app.onError(errorHandler);

const DEFAULT_PROVIDERS = [
  [FIXTURE, true, new Date('2026-01-01T00:00:00Z')],
  [USED, true, new Date('2026-02-01T00:00:00Z')],
  [OFF, false, new Date('2026-03-01T00:00:00Z')],
] as const;

function setup(providers: readonly (readonly [string, boolean, Date])[] = DEFAULT_PROVIDERS) {
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    planNodes: schema.planNodes,
    cliProviders: schema.cliProviders,
    userStepCliRolePreferences: schema.userStepCliRolePreferences,
  });
  for (const id of [REPO, OTHER_REPO]) {
    fake.insert(schema.repositories, { id, userId: USER, name: id });
  }
  for (const [id, enabled, createdAt] of providers) {
    fake.insert(schema.cliProviders, {
      id,
      userId: USER,
      name: 'codex',
      label: id,
      enabled,
      createdAt,
    });
  }
  h.db = fake.db;
  return fake;
}

function addTask(
  fake: ReturnType<typeof setup>,
  repositoryId: string,
  cliProviderId: string,
  createdAt: string,
) {
  fake.insert(schema.tasks, {
    userId: USER,
    repositoryId,
    cliProviderId,
    type: 'plan_build',
    title: 't',
    status: 'completed',
    createdAt: new Date(createdAt),
  });
}

const planner = async () =>
  (
    (await (await app.request(`/${REPO}/plan/build/clis`)).json()) as {
      plannerCliProviderId: string | null;
    }
  ).plannerCliProviderId;

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'user';
  vi.spyOn(configService, 'get').mockResolvedValue('true');
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

describe('the plan CLI chosen when none is named', () => {
  it('falls back to the oldest enabled provider when the user has run nothing', async () => {
    setup();
    expect(await planner()).toBe(FIXTURE);
  });

  it('follows the provider of the latest task on another repository', async () => {
    const fake = setup();
    addTask(fake, OTHER_REPO, USED, '2026-04-01T00:00:00Z');
    expect(await planner()).toBe(USED);
  });

  it("skips this repository's latest task when its provider is disabled", async () => {
    const fake = setup();
    addTask(fake, REPO, USED, '2026-04-01T00:00:00Z');
    addTask(fake, REPO, OFF, '2026-05-01T00:00:00Z');
    expect(await planner()).toBe(USED);
  });

  it('prefers this repository over a newer task on another one', async () => {
    const fake = setup();
    addTask(fake, REPO, USED, '2026-04-01T00:00:00Z');
    addTask(fake, OTHER_REPO, FIXTURE, '2026-05-01T00:00:00Z');
    expect(await planner()).toBe(USED);
  });

  it('breaks a createdAt tie by the lowest id, whatever the insert order', async () => {
    const tied = new Date('2026-01-01T00:00:00Z');
    setup([
      [USED, true, tied],
      [FIXTURE, true, tied],
    ]);
    expect(await planner()).toBe(FIXTURE);
  });

  it('is null when the user has no enabled provider', async () => {
    const fake = setup();
    fake.patch(schema.cliProviders, FIXTURE, { enabled: false });
    fake.patch(schema.cliProviders, USED, { enabled: false });
    expect(await planner()).toBeNull();
  });
});

const NODE = '00000000-0000-4000-8000-0000000000f1';
const OPTIONAL_ACTIONS = [
  {
    path: 'snapshot/save',
    field: { push: 'yes' },
    valid: { push: true, commitMessage: 'Save selected plan' },
    status: 200,
  },
  { path: 'sequence', field: { cliProviderId: 3 }, valid: { cliProviderId: USED }, status: 201 },
  { path: 'merge', field: { cliProviderId: 3 }, valid: { cliProviderId: USED }, status: 201 },
  {
    path: `nodes/${NODE}/advisory`,
    field: { question: 3 },
    valid: { cliProviderId: USED, question: 'Which approach?' },
    status: 201,
  },
];

describe.each(OPTIONAL_ACTIONS)('optional plan body: $path', ({ path, field, valid, status }) => {
  function fixture() {
    const fake = setup();
    fake.insert(schema.planNodes, {
      id: NODE,
      repositoryId: REPO,
      parentId: null,
      path: `/${NODE}/`,
      title: 'Research',
      kind: 'research',
      status: 'todo',
      version: 1,
    });
    vi.mocked(savePlanMirror).mockResolvedValue({ saved: true } as never);
    return fake;
  }
  const send = (body: string) =>
    app.request(`/${REPO}/plan/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

  it.each(['', '{}'])('preserves defaults for %j', async (body) => {
    fixture();
    const res = await send(body);
    expect(await res.json()).toEqual(
      path === 'snapshot/save' ? { saved: true } : { taskId: 'spawned' },
    );
    expect(res.status).toBe(status);
  });

  it('preserves explicitly selected options', async () => {
    fixture();
    const res = await send(JSON.stringify(valid));
    expect(res.status).toBe(status);
    if (path === 'snapshot/save') {
      expect(savePlanMirror).toHaveBeenCalledWith(expect.objectContaining(valid));
    } else {
      expect(spawnPlanTask).toHaveBeenCalledWith(
        expect.objectContaining({
          cliProviderId: USED,
          ignoreSavedStepClis: true,
          ...(path.endsWith('/advisory') ? { description: 'Which approach?' } : {}),
        }),
      );
    }
  });

  it.each([
    ['truncated JSON', '{"cliProviderId":'],
    ['whitespace JSON', '  '],
    ['null root', 'null'],
    ['list root', '[]'],
    ['wrong option type', JSON.stringify(field)],
  ])('refuses %s before save, task creation or queue work', async (_name, body) => {
    const fake = fixture();
    const tables = [schema.repositories, schema.tasks, schema.planNodes];
    const before = tables.map((table) => fake.rows(table));
    const res = await send(body);
    expect(res.status).toBe(400);
    expect(savePlanMirror).not.toHaveBeenCalled();
    expect(spawnPlanTask).not.toHaveBeenCalled();
    expect(enqueueStart).not.toHaveBeenCalled();
    expect(tables.map((table) => fake.rows(table))).toEqual(before);
  });
});

describe('ordering a plan', () => {
  function fixture() {
    const fake = setup();
    fake.insert(schema.planNodes, {
      id: NODE,
      repositoryId: REPO,
      parentId: null,
      path: `/${NODE}/`,
      title: 'Root',
      kind: 'component',
      status: 'todo',
      version: 1,
    });
    return fake;
  }
  const send = (body: unknown) =>
    app.request(`/${REPO}/plan/sequence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  it('refuses Order if deletion committed while it waited for the task key', async () => {
    const fake = fixture();
    fake.hooks.beforeLock = async (key) => {
      if (key === `onboarding-upgrade:${REPO}`) {
        await fake.db.delete(schema.planNodes).where(eq(schema.planNodes.id, NODE));
      }
    };
    const res = await send({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'This repository has no plan to order yet' });
    expect(spawnPlanTask).not.toHaveBeenCalled();
    expect(enqueueStart).not.toHaveBeenCalled();
  });

  it('refuses deletion if Order committed after the initial task check', async () => {
    const fake = fixture();
    fake.patch(schema.repositories, REPO, { status: 'ready' });
    const task = {
      id: '00000000-0000-4000-8000-0000000000f2',
      type: 'plan_sequence',
      title: 'Order plan',
    };
    // Let Order commit just before the checkout claim becomes visible to START.
    fake.hooks.beforeUpdate = (table) => {
      if (table !== schema.repositories) return;
      fake.hooks.beforeUpdate = null;
      fake.insert(schema.tasks, { ...task, repositoryId: REPO, status: 'queued' });
    };
    const res = await app.request(`/${REPO}/plan`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: REPO }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'plan_tasks_open', tasks: [task] });
    expect(applyPlanPatch).not.toHaveBeenCalled();
    expect(enqueuePlanMirrorRefresh).not.toHaveBeenCalled();
  });

  it('returns the same task on a second ordering POST until the first finishes', async () => {
    const fake = fixture();
    const id = '00000000-0000-4000-8000-0000000000f2';
    vi.mocked(spawnPlanTask).mockImplementationOnce(async ({ repositoryId, type }) => {
      fake.insert(schema.tasks, { id, repositoryId, type, status: 'queued' });
      return id;
    });
    const first = await send({});
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ taskId: id });
    const second = await send({});
    expect(second.ok).toBe(true);
    expect(await second.json()).toEqual({ taskId: id });
    expect(spawnPlanTask).toHaveBeenCalledTimes(1);
    expect(enqueueStart).toHaveBeenCalledTimes(1);

    fake.patch(schema.tasks, id, { status: 'completed' });
    expect(await (await send({})).json()).toEqual({ taskId: 'spawned' });
    expect(spawnPlanTask).toHaveBeenCalledTimes(2);
  });

  it('ignores open runs for a different repository or task type', async () => {
    const fake = fixture();
    fake.insert(schema.tasks, {
      repositoryId: OTHER_REPO,
      type: 'plan_sequence',
      status: 'running',
    });
    fake.insert(schema.tasks, { repositoryId: REPO, type: 'plan_chat', status: 'running' });
    expect(await (await send({})).json()).toEqual({ taskId: 'spawned' });
    expect(spawnPlanTask).toHaveBeenCalledOnce();
  });

  it.each(['queued', 'running', 'paused', 'waiting_user', 'waiting_pr'])(
    'continues a %s plan build instead of starting another ordering pass',
    async (status) => {
      const fake = fixture();
      const id = '00000000-0000-4000-8000-0000000000f2';
      fake.insert(schema.tasks, {
        id,
        repositoryId: REPO,
        type: 'plan_build',
        status,
        currentStepId: '03-plan-sequence',
      });
      const response = await send({});
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ taskId: id });
      expect(spawnPlanTask).not.toHaveBeenCalled();
      expect(enqueueStart).not.toHaveBeenCalled();
    },
  );

  it('starts ordering beside an abandoned created plan build', async () => {
    const fake = fixture();
    fake.insert(schema.tasks, { repositoryId: REPO, type: 'plan_build', status: 'created' });
    const response = await send({});
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ taskId: 'spawned' });
    expect(spawnPlanTask).toHaveBeenCalledOnce();
  });

  it('reserves the eventual sequence while a plan build is still expanding', async () => {
    const fake = fixture();
    const id = '00000000-0000-4000-8000-0000000000f2';
    fake.insert(schema.tasks, {
      id,
      repositoryId: REPO,
      type: 'plan_build',
      status: 'running',
      currentStepId: '01-plan-build',
    });
    expect(await (await send({})).json()).toEqual({ taskId: id });
    expect(spawnPlanTask).not.toHaveBeenCalled();
  });

  it.each(['parity', 'role-sized'])(
    'refuses explicit %s from a non-admin before task creation',
    async (contextArm) => {
      fixture();
      expect((await send({ contextArm })).status).toBe(403);
      expect(spawnPlanTask).not.toHaveBeenCalled();
    },
  );
  it.each(['parity', 'role-sized'])(
    'persists admin selection %s only on the created task',
    async (contextArm) => {
      fixture();
      h.role = 'admin';
      expect((await send({ contextArm })).status).toBe(201);
      expect(spawnPlanTask).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { sequenceContextArm: contextArm } }),
      );
    },
  );
  it('keeps ordinary task metadata empty', async () => {
    fixture();
    expect((await send({})).status).toBe(201);
    expect(spawnPlanTask).toHaveBeenCalledWith(expect.objectContaining({ metadata: {} }));
  });
  it('rejects an unknown arm before task creation', async () => {
    fixture();
    h.role = 'admin';
    expect((await send({ contextArm: 'unknown' })).status).toBe(400);
    expect(spawnPlanTask).not.toHaveBeenCalled();
  });
  it('restricts the one-wave budget to admins and persists it only on this task', async () => {
    fixture();
    expect((await send({ singleWave: true })).status).toBe(403);
    expect(spawnPlanTask).not.toHaveBeenCalled();
    h.role = 'admin';
    expect((await send({ contextArm: 'parity', singleWave: true })).status).toBe(201);
    expect(spawnPlanTask).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { sequenceContextArm: 'parity', sequenceSingleWave: true },
      }),
    );
  });
});
