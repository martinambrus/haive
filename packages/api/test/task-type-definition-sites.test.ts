// The INSERT snapshot SQL is exercised with a real store in task-budget-db.test.ts.
vi.mock('../src/lib/task-budget.js', () => ({
  taskBudgetSnapshot: () => ({ budgetTokenLimit: null, budgetCostLimitUsd: null }),
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  definition: vi.fn(
    async (..._args: unknown[]) =>
      ({
        runListSnapshot: ['00-x', '01-y'],
        customSteps: { 'custom.t.s': { slug: 's', title: 'S' } },
        dataEdgePlan: { version: 3, fingerprint: 'locked-pin' },
      }) as unknown,
  ),
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/lib/task-type-definition.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/task-type-definition.js')>()),
  definitionForCreate: h.definition,
}));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: h.add }) }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { taskTypeDraftRoutes } from '../src/routes/task-type-drafts.js';
import { upgradeRoutes } from '../src/routes/upgrades.js';
import { spawnPlanTask } from '../src/lib/spawn-plan-task.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { HttpError } from '../src/context.js';
import { assertExecutionContractUsable } from '../src/lib/execution-contract-admission.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000c1';
const SNAPSHOT = ['00-x', '01-y'];
const PINNED = { 'custom.t.s': { slug: 's', title: 'S' } };

const app = new Hono<AppEnv>();
app.route('/tasks', taskRoutes);
app.route('/repositories', upgradeRoutes);
app.route('/admin/task-type-drafts', taskTypeDraftRoutes);
app.onError(errorHandler);
vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');

function world() {
  const fake = createFakeDb({
    tasks: schema.tasks,
    stepCatalog: schema.stepCatalog,
    taskEvents: schema.taskEvents,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    projectStateConflicts: schema.projectStateConflicts,
    taskDatabaseStates: schema.taskDatabaseStates,
    repositoryDatabaseStates: schema.repositoryDatabaseStates,
    databaseSnapshots: schema.databaseSnapshots,
  });
  fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
  fake.insert(schema.tasks, {
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding',
    title: 'onboarding',
    status: 'completed',
    completedAt: new Date(0),
  });
  const prior = fake.insert(schema.tasks, {
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    title: 'upgrade',
    status: 'completed',
    completedAt: new Date(1),
  });
  h.db = fake.db;
  const created = () =>
    fake.rows(schema.tasks).filter((r) => r.status !== 'completed' && r.repositoryId === REPO);
  return { fake, created, prior };
}

const post = (path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  h.add.mockReset();
  h.add.mockResolvedValue(undefined);
  h.definition.mockClear();
});

describe('POST /tasks pins the run list', () => {
  it.each(['workflow', 'onboarding', 'onboarding_upgrade'] as const)(
    'writes the helper snapshot into a %s row, looked up generically',
    async (type) => {
      const { created } = world();
      const res = await post('/tasks', {
        type,
        title: 't',
        description: 'do it',
        repositoryId: REPO,
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { task: unknown }).task).not.toHaveProperty('dataEdgePlan');
      expect(h.definition).toHaveBeenNthCalledWith(1, expect.anything(), type, {
        generic: true,
        locked: false,
      });
      expect(h.definition).toHaveBeenNthCalledWith(2, expect.anything(), type, {
        generic: true,
        locked: true,
      });
      expect(created()).toHaveLength(1);
      expect(created()[0]).toMatchObject({
        type,
        runListSnapshot: SNAPSHOT,
        customSteps: PINNED,
        dataEdgePlan: { version: 3, fingerprint: 'locked-pin' },
      });
    },
  );

  it('stores a null snapshot when the helper returns none', async () => {
    const { created } = world();
    h.definition.mockResolvedValueOnce({ runListSnapshot: null });
    h.definition.mockResolvedValueOnce({ runListSnapshot: null });
    expect(
      (await post('/tasks', { type: 'workflow', title: 't', description: 'd', repositoryId: REPO }))
        .status,
    ).toBe(201);
    expect(created()[0]).toMatchObject({ runListSnapshot: null });
  });

  it('refuses, creating nothing, when an edit changed the type between its two reads', async () => {
    const { created } = world();
    h.definition.mockResolvedValueOnce({ runListSnapshot: null, takesRootLock: false });
    h.definition.mockResolvedValueOnce({ runListSnapshot: null, takesRootLock: true });
    const res = await post('/tasks', {
      type: 'workflow',
      title: 't',
      description: 'd',
      repositoryId: REPO,
    });
    expect(res.status).toBe(409);
    expect(created()).toHaveLength(0);
  });

  it('creates nothing when the type is refused', async () => {
    const { created } = world();
    h.definition.mockRejectedValueOnce(new HttpError(403, 'Task type workflow is disabled'));
    const res = await post('/tasks', {
      type: 'workflow',
      title: 't',
      description: 'd',
      repositoryId: REPO,
    });
    expect(res.status).toBe(403);
    expect(created()).toHaveLength(0);
  });
});

describe('the rollback pins the run list', () => {
  it('propagates the execution fence before rollback writes or jobs', async () => {
    const { fake } = world();
    const before = structuredClone(fake.rows(schema.tasks));
    h.definition.mockImplementationOnce(async () =>
      assertExecutionContractUsable({
        version: 1,
        guardedSpans: [],
        fixTarget: { stepId: '07-phase-2-implement', capabilityVersion: 1 },
      }),
    );
    const res = await post(`/repositories/${REPO}/rollback-upgrade`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'invalid-execution-contract' });
    expect(fake.rows(schema.tasks)).toEqual(before);
    expect(fake.rows(schema.taskEvents)).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
  it('writes the helper snapshot into the rollback row, looked up non-generically', async () => {
    const { created } = world();
    const res = await post(`/repositories/${REPO}/rollback-upgrade`);
    expect(res.status).toBe(201);
    expect(h.definition).toHaveBeenCalledWith(expect.anything(), 'onboarding_upgrade', {
      generic: false,
      locked: true,
    });
    expect(created()[0]).toMatchObject({
      runListSnapshot: SNAPSHOT,
      customSteps: PINNED,
      dataEdgePlan: { version: 3, fingerprint: 'locked-pin' },
    });
  });
});

describe('spawnPlanTask pins the run list', () => {
  it.each(['plan_build', 'plan_chat', 'advisory', 'plan_sequence', 'plan_merge'] as const)(
    'propagates the %s execution fence without inserting, seeding or queuing',
    async (type) => {
      const fake = createFakeDb({ tasks: schema.tasks });
      const seed = vi.fn();
      h.definition.mockImplementationOnce(async () =>
        assertExecutionContractUsable({
          version: 1,
          guardedSpans: [],
          fixTarget: { stepId: '07-phase-2-implement', capabilityVersion: 1 },
        }),
      );
      await expect(
        fake.db.transaction((tx) =>
          spawnPlanTask({
            db: tx as never,
            userId: USER,
            repositoryId: REPO,
            type,
            title: 'x',
            metadata: {},
            cliProviderId: null,
            seed,
          }),
        ),
      ).rejects.toMatchObject({ status: 409, code: 'invalid-execution-contract' });
      expect(fake.rows(schema.tasks)).toEqual([]);
      expect(seed).not.toHaveBeenCalled();
      expect(h.add).not.toHaveBeenCalled();
    },
  );
  it.each(['plan_build', 'plan_chat', 'advisory', 'plan_sequence', 'plan_merge'] as const)(
    'writes the helper snapshot into a %s row',
    async (type) => {
      const fake = createFakeDb({ tasks: schema.tasks });
      await fake.db.transaction((tx) =>
        spawnPlanTask({
          db: tx as never,
          userId: USER,
          repositoryId: REPO,
          type,
          title: 'x',
          metadata: {},
          cliProviderId: null,
          enqueue: false,
        }),
      );
      expect(h.definition).toHaveBeenCalledWith(expect.anything(), type, {
        generic: false,
        locked: true,
      });
      expect(fake.rows(schema.tasks)[0]).toMatchObject({
        type,
        runListSnapshot: SNAPSHOT,
        customSteps: PINNED,
        dataEdgePlan: { version: 3, fingerprint: 'locked-pin' },
      });
    },
  );

  it('inserts nothing when the type is refused', async () => {
    const fake = createFakeDb({ tasks: schema.tasks });
    h.definition.mockRejectedValueOnce(new HttpError(403, 'Task type plan_chat is disabled'));
    await expect(
      fake.db.transaction((tx) =>
        spawnPlanTask({
          db: tx as never,
          userId: USER,
          repositoryId: REPO,
          type: 'plan_chat',
          title: 'x',
          metadata: {},
          cliProviderId: null,
          enqueue: false,
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(fake.rows(schema.tasks)).toHaveLength(0);
  });
});

describe('POST /admin/task-type-drafts pins the run list', () => {
  const draftWorld = () => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskEvents: schema.taskEvents,
      auditEvents: schema.auditEvents,
    });
    h.db = fake.db;
    return fake;
  };
  it('propagates the execution fence before conversation, audit or START writes', async () => {
    const fake = draftWorld();
    h.definition.mockImplementationOnce(async () =>
      assertExecutionContractUsable({
        version: 1,
        guardedSpans: [],
        fixTarget: { stepId: '07-phase-2-implement', capabilityVersion: 1 },
      }),
    );
    const res = await post('/admin/task-type-drafts', { message: 'draft' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'invalid-execution-contract' });
    expect(fake.rows(schema.tasks)).toEqual([]);
    expect(fake.rows(schema.taskEvents)).toEqual([]);
    expect(fake.rows(schema.auditEvents)).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('writes the helper snapshot into the row, looked up non-generically', async () => {
    const fake = draftWorld();
    const res = await post('/admin/task-type-drafts', { message: 'a TODO audit' });
    expect(res.status).toBe(201);
    expect(h.definition).toHaveBeenCalledWith(expect.anything(), 'type_draft', {
      generic: false,
      locked: true,
    });
    expect(fake.rows(schema.tasks)).toMatchObject([
      { type: 'type_draft', runListSnapshot: SNAPSHOT, customSteps: PINNED },
    ]);
  });

  it('creates nothing when the type is refused', async () => {
    const fake = draftWorld();
    h.definition.mockRejectedValueOnce(new HttpError(403, 'Task type type_draft is disabled'));
    const res = await post('/admin/task-type-drafts', { message: 'a TODO audit' });
    expect(res.status).toBe(403);
    expect(fake.rows(schema.tasks)).toHaveLength(0);
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
    expect(h.add).not.toHaveBeenCalled();
  });
});

it('PATCH /tasks/:id omits dataEdgePlan while retaining the stored immutable pin', async () => {
  const { fake, created } = world();
  const res = await post('/tasks', {
    type: 'workflow',
    title: 'before',
    description: 'do it',
    repositoryId: REPO,
  });
  expect(res.status).toBe(201);
  const task = created()[0]!;
  const updated = await app.request(`/tasks/${task.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'after' }),
  });
  expect(updated.status).toBe(200);
  const body = (await updated.json()) as { task: Record<string, unknown> };
  expect(body.task).toMatchObject({ id: task.id, title: 'after' });
  expect(body.task).not.toHaveProperty('dataEdgePlan');
  expect(fake.rows(schema.tasks).find((r) => r.id === task.id)!.dataEdgePlan).toEqual({
    version: 3,
    fingerprint: 'locked-pin',
  });
});
