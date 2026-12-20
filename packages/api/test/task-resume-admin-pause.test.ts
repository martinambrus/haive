import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  claimRelease: vi.fn(),
  budgetUsage: vi.fn(async () => ({
    totalTokens: 10,
    costUsd: '1',
    partial: false,
    inFlightCount: 0,
  })),
  actor: { id: '', role: 'user' as string },
  add: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('@haive/shared/stats-server', async (original) => ({
  ...(await original<object>()),
  loadTaskBudgetUsage: h.budgetUsage,
}));

vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  requestTaskClaimRelease: h.claimRelease,
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: h.add }) }));
vi.mock('../src/lib/sandbox-kill.js', () => ({
  killTaskSandboxes: async () => ({ killed: 0, killConfirmed: true }),
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', h.actor.id);
    c.set('userRole', h.actor.role);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { TASK_JOB_NAMES, configService, logger } from '@haive/shared';
import { maintenanceRoutes } from '../src/routes/maintenance.js';
import { planRoutes } from '../src/routes/plan.js';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const OWNER = { id: '00000000-0000-4000-8000-0000000000a2', role: 'user' };
const ADMIN = { id: '00000000-0000-4000-8000-0000000000a1', role: 'admin' };
const TASK = '00000000-0000-4000-8000-0000000000b1';
const DONE_ROW = '00000000-0000-4000-8000-0000000000c1';
const TARGET_ROW = '00000000-0000-4000-8000-0000000000c2';
const LATER_ROW = '00000000-0000-4000-8000-0000000000c3';

const app = new Hono<AppEnv>();
app.route('/tasks', taskRoutes);
app.route('/repositories', planRoutes);
app.route('/admin/maintenance', maintenanceRoutes);
app.onError(errorHandler);
vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');

const TICK_MS = 1000;
let clock = 0;

const setup = (over: Record<string, unknown> = {}, taskOwner = OWNER) => {
  const fake = createFakeDb({
    modules: schema.modules,
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskClaims: schema.taskClaims,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    auditEvents: schema.auditEvents,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskDagPlans: schema.taskDagPlans,
  });
  fake.insert(schema.repositories, {
    id: TASK,
    userId: taskOwner.id,
    name: 'repo',
    source: 'git_https',
    status: 'ready',
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: taskOwner.id,
    repositoryId: TASK,
    type: 'workflow',
    title: 'a task',
    status: 'running',
    ...over,
  });
  h.db = fake.db;
  return fake;
};

const post = (path: string, action: string) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  });
const as = async (actor: { id: string; role: string }, path: string, action: string) => {
  clock += TICK_MS;
  vi.setSystemTime(new Date(1_800_000_000_000 + clock));
  h.actor = actor;
  return post(path, action);
};
const adminPause = () => as(ADMIN, `/admin/maintenance/tasks/${TASK}/action`, 'pause');
const adminResume = () => as(ADMIN, `/admin/maintenance/tasks/${TASK}/action`, 'resume');
const pauseBy = (actor: { id: string; role: string }) =>
  as(actor, `/tasks/${TASK}/action`, 'pause');
const resumeBy = (actor: { id: string; role: string }) =>
  as(actor, `/tasks/${TASK}/action`, 'resume');
const retryBy = (actor: { id: string; role: string }) =>
  as(actor, `/tasks/${TASK}/action`, 'retry');

beforeEach(() => {
  clock = 0;
  h.add.mockClear();
  h.claimRelease.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('resume of a paused task', () => {
  it("R1 refuses the owner's resume of an administrator's pause with 409 and keeps the hold", async () => {
    const fake = setup();
    expect((await adminPause()).status).toBe(200);
    const stamp = fake.rows(schema.tasks)[0]?.pausedAt;
    expect(stamp).toBeInstanceOf(Date);

    const res = await resumeBy(OWNER);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Paused by an administrator',
      code: 'paused_by_admin',
    });
    expect(fake.rows(schema.tasks)[0]?.pausedAt).toEqual(stamp);
    expect(fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.resumed')).toEqual([]);
  });

  it("R2 lets an administrator who owns the task resume an administrator's pause", async () => {
    const fake = setup({}, ADMIN);
    expect((await adminPause()).status).toBe(200);

    const res = await resumeBy(ADMIN);

    expect(res.status).toBe(200);
    expect(fake.rows(schema.tasks)[0]?.pausedAt).toBeNull();
    expect(fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.resumed')).toHaveLength(
      1,
    );
  });

  it("R3 lets the owner resume the owner's own pause", async () => {
    const fake = setup();
    expect((await pauseBy(OWNER)).status).toBe(200);

    const res = await resumeBy(OWNER);

    expect(res.status).toBe(200);
    expect(fake.rows(schema.tasks)[0]?.pausedAt).toBeNull();
  });

  it('R4 reads the newest pause: admin pause, admin resume, owner pause, owner resume succeeds', async () => {
    const fake = setup();
    expect((await adminPause()).status).toBe(200);
    expect((await adminResume()).status).toBe(200);
    expect((await pauseBy(OWNER)).status).toBe(200);

    const res = await resumeBy(OWNER);

    expect(res.status).toBe(200);
    expect(fake.rows(schema.tasks)[0]?.pausedAt).toBeNull();
  });

  it("R5 refuses the owner's resume when an administrator pauses between the check and the update", async () => {
    const fake = setup();
    expect((await pauseBy(OWNER)).status).toBe(200);
    fake.hooks.beforeUpdate = async (table) => {
      if (table !== schema.tasks) return;
      fake.hooks.beforeUpdate = null;
      await (h.db as typeof fake.db)
        .update(schema.tasks)
        .set({ pausedAt: null })
        .where(eq(schema.tasks.id, TASK));
      await adminPause();
      h.actor = OWNER;
    };

    const res = await resumeBy(OWNER);
    const stamp = fake.rows(schema.tasks)[0]?.pausedAt;

    expect(res.status).toBe(409);
    expect(stamp).toBeInstanceOf(Date);
    expect(fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.resumed')).toEqual([]);
  });

  it('R8 still lets the owner cancel an administrator-paused task, and the pause goes with it', async () => {
    const fake = setup();
    expect((await adminPause()).status).toBe(200);

    const res = await as(OWNER, `/tasks/${TASK}/action`, 'cancel');

    expect(res.status).toBe(200);
    expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'cancelled', pausedAt: null });
  });
});

describe('resume records an administrator lifting an administrator pause', () => {
  const resumedEvents = (fake: ReturnType<typeof setup>) =>
    fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.resumed');
  const resumeAudits = (fake: ReturnType<typeof setup>) =>
    fake.rows(schema.auditEvents).filter((e) => e.action === 'task.admin_resume');

  it('R9 owner route: an administrator owner lifting an administrator pause writes the event and one audit row', async () => {
    const fake = setup({}, ADMIN);
    expect((await adminPause()).status).toBe(200);

    expect((await resumeBy(ADMIN)).status).toBe(200);

    expect(fake.rows(schema.tasks)[0]?.pausedAt).toBeNull();
    expect(resumedEvents(fake).map((e) => e.payload)).toEqual([{ by: ADMIN.id, byAdmin: true }]);
    expect(resumeAudits(fake)).toHaveLength(1);
    expect(resumeAudits(fake)[0]).toMatchObject({
      actorUserId: ADMIN.id,
      targetType: 'task',
      targetId: TASK,
      metadata: { ownerUserId: ADMIN.id },
    });
  });

  it('R10 owner route: an administrator owner lifting an owner-style hold writes the plain event and no audit row', async () => {
    const fake = setup({}, ADMIN);
    expect((await pauseBy(ADMIN)).status).toBe(200);

    expect((await resumeBy(ADMIN)).status).toBe(200);

    expect(resumedEvents(fake).map((e) => e.payload)).toEqual([{ by: ADMIN.id }]);
    expect(resumeAudits(fake)).toEqual([]);
  });

  it("R11 owner route: the owner lifting the owner's own hold writes no audit row", async () => {
    const fake = setup();
    expect((await pauseBy(OWNER)).status).toBe(200);

    expect((await resumeBy(OWNER)).status).toBe(200);

    expect(resumedEvents(fake).map((e) => e.payload)).toEqual([{ by: OWNER.id }]);
    expect(resumeAudits(fake)).toEqual([]);
  });

  it("R12 owner route: the owner refused on an administrator's pause writes no event and no audit row", async () => {
    const fake = setup();
    expect((await adminPause()).status).toBe(200);
    const stamp = fake.rows(schema.tasks)[0]?.pausedAt;

    expect((await resumeBy(OWNER)).status).toBe(409);

    expect(fake.rows(schema.tasks)[0]?.pausedAt).toEqual(stamp);
    expect(resumedEvents(fake)).toEqual([]);
    expect(resumeAudits(fake)).toEqual([]);
  });

  it('R13 owner route: a refused audit insert undoes the resume', async () => {
    const fake = setup({}, ADMIN);
    expect((await adminPause()).status).toBe(200);
    const stamp = fake.rows(schema.tasks)[0]?.pausedAt;
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents) throw new Error('audit insert refused');
    };

    expect((await resumeBy(ADMIN)).status).toBe(500);

    expect(fake.rows(schema.tasks)[0]?.pausedAt).toEqual(stamp);
    expect(resumedEvents(fake)).toEqual([]);
  });

  it('R14 admin route: the resume still writes the same event payload and one audit row', async () => {
    const fake = setup();
    expect((await adminPause()).status).toBe(200);

    expect((await adminResume()).status).toBe(200);

    expect(resumedEvents(fake).map((e) => e.payload)).toEqual([{ by: ADMIN.id, byAdmin: true }]);
    expect(resumeAudits(fake)).toHaveLength(1);
    expect(resumeAudits(fake)[0]).toMatchObject({
      actorUserId: ADMIN.id,
      targetType: 'task',
      targetId: TASK,
      metadata: { ownerUserId: OWNER.id },
    });
  });
});

type Holder = 'admin hold' | 'owner hold' | 'no hold';
const MATRIX: [string, typeof OWNER, Holder, boolean][] = [
  ['owner on an administrator hold', OWNER, 'admin hold', true],
  ['owner on an owner hold', OWNER, 'owner hold', false],
  ['owner on no hold', OWNER, 'no hold', false],
  ['administrator owner on an administrator hold', ADMIN, 'admin hold', false],
  ['administrator owner on an owner hold', ADMIN, 'owner hold', false],
];

const hold = async (kind: Holder, actor: typeof OWNER) => {
  if (kind === 'admin hold') await adminPause();
  if (kind === 'owner hold') await pauseBy(actor);
};

/** A task that failed on `step-b`, the second of three steps. */
const failedOnStep = (actor: typeof OWNER) => {
  const fake = setup(
    {
      status: 'failed',
      errorMessage: 'boom',
      orchestrationEpoch: 3,
      currentStepId: 'step-b',
      currentRound: 0,
      completedAt: new Date(0),
    },
    actor,
  );
  const row = (id: string, stepId: string, runSeq: number, values: Record<string, unknown>) =>
    fake.insert(schema.taskSteps, {
      id,
      taskId: TASK,
      stepId,
      stepIndex: runSeq,
      runSeq,
      round: 0,
      title: stepId,
      idleMs: 0,
      carriedWorkMs: 0,
      carriedIdleMs: 0,
      carriedUserActiveMs: 0,
      userActiveMs: 0,
      ...values,
    });
  row(DONE_ROW, 'step-a', 1, { status: 'done', output: { a: 1 } });
  row(TARGET_ROW, 'step-b', 2, { status: 'failed', errorMessage: 'kaboom' });
  row(LATER_ROW, 'step-c', 3, { status: 'pending' });
  return fake;
};

describe('Retry of a failed paused task', () => {
  describe.each(MATRIX)('START replay, %s', (_name, actor, kind, keeps) => {
    it(`${keeps ? 'keeps' : 'clears'} the hold, requeues and enqueues START`, async () => {
      const fake = setup({ status: 'failed', errorMessage: 'boom' }, actor);
      await hold(kind, actor);
      const stamp = fake.rows(schema.tasks)[0]?.pausedAt;
      expect(Boolean(stamp)).toBe(kind !== 'no hold');

      const res = await retryBy(actor);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'queued' });
      expect(fake.rows(schema.tasks)[0]?.status).toBe('queued');
      expect(fake.rows(schema.tasks)[0]?.pausedAt ?? null).toEqual(keeps ? stamp : null);
      expect(h.add.mock.calls.map(([name]) => name)).toEqual([TASK_JOB_NAMES.START]);
    });
  });

  describe.each(MATRIX)('step target, %s', (_name, actor, kind, keeps) => {
    it(`${keeps ? 'keeps' : 'clears'} the hold and still resets the step and advances`, async () => {
      const fake = failedOnStep(actor);
      await hold(kind, actor);
      const stamp = fake.rows(schema.tasks)[0]?.pausedAt;

      const res = await retryBy(actor);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'running' });
      expect(fake.rows(schema.tasks)[0]?.status).toBe('running');
      expect(fake.rows(schema.tasks)[0]?.pausedAt ?? null).toEqual(keeps ? stamp : null);
      expect(fake.rows(schema.taskSteps).find((r) => r.id === TARGET_ROW)).toMatchObject({
        status: 'pending',
        errorMessage: null,
      });
      expect(h.add.mock.calls.map(([name]) => name)).toEqual([TASK_JOB_NAMES.ADVANCE_STEP]);
    });
  });

  describe.each([
    ['START replay', () => setup({ status: 'failed', errorMessage: 'boom' })],
    ['step target', () => failedOnStep(OWNER)],
  ])('%s that an administrator pause overtakes', (_shape, make) => {
    it('leaves the pause placed after the Retry read the task', async () => {
      const fake = make();
      fake.hooks.beforeUpdate = async (table) => {
        if (table !== schema.tasks) return;
        fake.hooks.beforeUpdate = null;
        await adminPause();
      };

      const res = await retryBy(OWNER);

      expect(res.status).toBe(200);
      expect(fake.rows(schema.tasks)[0]?.pausedAt).toBeInstanceOf(Date);
    });

    it('leaves an administrator pause that took over and kept the owner stamp', async () => {
      const fake = make();
      await pauseBy(OWNER);
      const read = fake.rows(schema.tasks)[0]?.pausedAt;
      fake.hooks.beforeUpdate = async (table) => {
        if (table !== schema.tasks) return;
        fake.hooks.beforeUpdate = null;
        await (h.db as typeof fake.db).insert(schema.taskEvents).values({
          taskId: TASK,
          eventType: 'task.paused',
          payload: { by: ADMIN.id, byAdmin: true, reason: 'maintenance' },
          createdAt: new Date(Date.now() + 500),
        });
      };

      const res = await retryBy(OWNER);

      expect(res.status).toBe(200);
      expect(fake.rows(schema.tasks)[0]?.pausedAt).toEqual(read);
    });

    it('leaves the administrator pause that replaced the owner hold the Retry read', async () => {
      const fake = make();
      await pauseBy(OWNER);
      const read = fake.rows(schema.tasks)[0]?.pausedAt;
      // Retry has read the owner's hold, but must not hold the creation key yet:
      // the administrator's Resume takes that key too, so awaiting it from an
      // update hook inside Retry's locked transaction would wait on Retry itself.
      fake.hooks.beforeLock = async (key) => {
        if (key !== `onboarding-upgrade:${TASK}`) return;
        fake.hooks.beforeLock = null;
        expect((await adminResume()).status).toBe(200);
        expect((await adminPause()).status).toBe(200);
      };

      const res = await retryBy(OWNER);

      expect(res.status).toBe(200);
      const stamp = fake.rows(schema.tasks)[0]?.pausedAt;
      expect(stamp).toBeInstanceOf(Date);
      expect(stamp).not.toEqual(read);
    });
  });
});

describe.each([
  ['START replay', () => setup({ status: 'failed', errorMessage: 'boom' }, ADMIN)],
  ['step target', () => failedOnStep(ADMIN)],
])('Retry admin-pause audit: %s', (_shape, make) => {
  it('records an administrator resume and its strict row', async () => {
    const fake = make();
    await adminPause();
    expect((await retryBy(ADMIN)).status).toBe(200);
    expect(
      fake
        .rows(schema.taskEvents)
        .filter((e) => e.eventType === 'task.resumed')
        .map((e) => e.payload),
    ).toEqual([{ by: ADMIN.id, byAdmin: true }]);
    expect(
      fake.rows(schema.auditEvents).filter((e) => e.action === 'task.admin_resume'),
    ).toMatchObject([
      { actorUserId: ADMIN.id, targetId: TASK, metadata: { ownerUserId: ADMIN.id } },
    ]);
  });
  it('a refused row undoes Retry, keeps the hold and queues nothing', async () => {
    const fake = make();
    await adminPause();
    const before = fake.rows(schema.tasks)[0];
    const steps = fake.rows(schema.taskSteps);
    fake.hooks.beforeInsert = async (table) => {
      if (table === schema.auditEvents) throw new Error('audit refused');
    };
    expect((await retryBy(ADMIN)).status).toBe(500);
    expect(fake.rows(schema.tasks)[0]).toEqual(before);
    expect(fake.rows(schema.taskSteps)).toEqual(steps);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe.each(['cancel', 'abort', 'discard'] as const)('%s clearing a pause', (action) => {
  const act = () => {
    h.actor = OWNER;
    if (action === 'discard') {
      return app.request(`/repositories/${TASK}/plan/merge?taskId=${TASK}`, { method: 'DELETE' });
    }
    return post(
      action === 'abort' ? `/tasks/${TASK}/steps/test-step/action` : `/tasks/${TASK}/action`,
      action,
    );
  };
  const seed = () => {
    const fake = setup({ type: action === 'discard' ? 'plan_merge' : 'workflow' });
    fake.insert(schema.taskSteps, {
      id: TARGET_ROW,
      taskId: TASK,
      stepId: 'test-step',
      stepIndex: 0,
      round: 0,
      title: 'a step',
      status: 'failed',
    });
    return fake;
  };
  const audits = (fake: ReturnType<typeof setup>) =>
    fake.rows(schema.auditEvents).filter((e) => e.action === 'task.admin_resume');
  const events = (fake: ReturnType<typeof setup>) =>
    fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.resumed');
  const expectCancelled = (fake: ReturnType<typeof setup>) => {
    expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'cancelled', pausedAt: null });
    expect(h.add.mock.calls.some(([name]) => name === TASK_JOB_NAMES.CANCEL)).toBe(true);
  };

  it('records the administrator hold cleared by the owner, once', async () => {
    const fake = seed();
    expect((await adminPause()).status).toBe(200);

    expect((await act()).status).toBe(200);

    expectCancelled(fake);
    expect(audits(fake)).toHaveLength(1);
    expect(audits(fake)[0]).toMatchObject({
      actorUserId: OWNER.id,
      targetType: 'task',
      targetId: TASK,
      metadata: { ownerUserId: OWNER.id },
    });
    expect(events(fake).map((e) => e.payload)).toEqual([{ by: OWNER.id, byAdmin: true }]);
    expect((await act()).status).toBe(200);
    expect(audits(fake)).toHaveLength(1);
  });

  it.each(['owner hold', 'no hold'])('writes no resume audit for %s', async (kind) => {
    const fake = seed();
    if (kind === 'owner hold') expect((await pauseBy(OWNER)).status).toBe(200);

    expect((await act()).status).toBe(200);

    expectCancelled(fake);
    expect(audits(fake)).toEqual([]);
    expect(events(fake)).toEqual([]);
  });

  it('clears the pause in the cancel write, with no post-commit task write, and preserves the abort event', async () => {
    const fake = seed();
    expect((await adminPause()).status).toBe(200);
    let refused = false;
    fake.hooks.beforeUpdate = async (table) => {
      if (table !== schema.tasks || fake.rows(schema.tasks)[0]?.status !== 'cancelled') return;
      refused = true;
      throw Object.assign(new Error('database unavailable'), { code: '08006' });
    };
    const res = await act();
    expect(refused).toBe(false);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(
      action === 'discard' ? { cancelled: true } : { status: 'cancelled' },
    );
    expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'cancelled', pausedAt: null });
    expect(h.add.mock.calls.filter(([name]) => name === TASK_JOB_NAMES.CANCEL)).toHaveLength(1);
    if (action === 'abort') {
      expect(
        fake.rows(schema.taskEvents).filter((e) => e.eventType === 'step.abort'),
      ).toMatchObject([{ taskStepId: TARGET_ROW, payload: { stepId: 'test-step', note: null } }]);
    }
  });

  it('keeps the clear and queues cancellation when the audit transaction fails', async () => {
    const fake = seed();
    expect((await adminPause()).status).toBe(200);
    let attempted = false;
    fake.hooks.beforeInsert = async (table) => {
      if (table !== schema.auditEvents) return;
      attempted = true;
      expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'cancelled', pausedAt: null });
      throw new Error('audit insert refused');
    };
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      expect((await act()).status).toBe(200);
      expect(attempted).toBe(true);
      expectCancelled(fake);
      expect(audits(fake)).toEqual([]);
      expect(events(fake)).toEqual([]);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'cancel_pause_audit_failed', taskId: TASK }),
        expect.any(String),
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe('budget Resume', () => {
  it.each([{ budgetTokenLimit: 10 }, { budgetCostLimitUsd: '1' }])(
    'refuses equality with current figures (%j)',
    async (limits) => {
      const fake = setup({ budgetParkedAt: new Date(), ...limits });
      const result = await resumeBy(OWNER);
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({
        code: 'task_budget_exceeded',
        budget: { totalTokens: 10, costUsd: '1' },
      });
      expect(fake.rows(schema.tasks)[0]?.budgetParkedAt).toBeInstanceOf(Date);
    },
  );
  it('clears only the budget latch after a raise, preserving step and epoch', async () => {
    const fake = setup({
      budgetParkedAt: new Date(),
      budgetTokenLimit: 11,
      currentStepId: 's',
      orchestrationEpoch: 5,
    });
    expect((await resumeBy(OWNER)).status).toBe(200);
    expect(fake.rows(schema.tasks)[0]).toMatchObject({
      budgetParkedAt: null,
      currentStepId: 's',
      orchestrationEpoch: 5,
    });
    expect(
      fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.budget_resumed'),
    ).toHaveLength(1);
    expect(h.add).not.toHaveBeenCalled();
  });
  it('PATCH raises a limit while retaining the latch', async () => {
    const fake = setup({ budgetParkedAt: new Date(), budgetTokenLimit: 10 });
    h.actor = OWNER;
    const result = await app.request(`/tasks/${TASK}/budget`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tokenLimit: 11 }),
    });
    expect(result.status).toBe(200);
    expect(fake.rows(schema.tasks)[0]).toMatchObject({
      budgetTokenLimit: 11,
      budgetParkedAt: expect.any(Date),
    });
  });
  it('cannot clear an administrator pause by releasing a budget hold', async () => {
    const fake = setup({ budgetParkedAt: new Date(), budgetTokenLimit: 11 });
    expect((await adminPause()).status).toBe(200);
    expect((await resumeBy(OWNER)).status).toBe(409);
    expect(fake.rows(schema.tasks)[0]).toMatchObject({
      budgetParkedAt: expect.any(Date),
      pausedAt: expect.any(Date),
    });
  });
});

it.each(['completed', 'cancelled', 'failed'])(
  'budget Resume retains a %s task historical latch',
  async (status) => {
    const fake = setup({ status, budgetParkedAt: new Date(), budgetTokenLimit: 10 });
    expect((await resumeBy(OWNER)).status).toBe(200);
    expect(fake.rows(schema.tasks)[0]?.budgetParkedAt).toBeInstanceOf(Date);
    expect(
      fake.rows(schema.taskEvents).filter((e) => e.eventType === 'task.budget_resumed'),
    ).toHaveLength(0);
  },
);

describe.each(['completed', 'cancelled', 'failed'])('terminal %s budget Resume', (status) => {
  it.each(['unusable contract', 'merge busy'])(
    'skips budget admission with %s',
    async (obstacle) => {
      const fake = setup({
        status,
        budgetParkedAt: new Date(),
        budgetTokenLimit: 10,
        ...(obstacle === 'unusable contract' ? { executionContract: { version: 999 } } : {}),
      });
      const before = fake.rows(schema.tasks)[0];
      const usageCalls = h.budgetUsage.mock.calls.length;
      fake.hooks.beforeLock = async (key) => {
        if (obstacle === 'merge busy' && key === `onboarding-upgrade:${TASK}`)
          throw new Error('terminal Resume must not inspect root merge state');
      };
      const result = await resumeBy(OWNER);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ ok: true, pausedAt: null });
      expect(fake.rows(schema.tasks)[0]).toEqual(before);
      expect(h.budgetUsage.mock.calls).toHaveLength(usageCalls);
      expect(fake.rows(schema.taskEvents)).toEqual([]);
      expect(h.add).not.toHaveBeenCalled();
    },
  );
});

it('the cancel route requests claim release only after its cancel transaction returns', async () => {
  const fake = setup();
  const atCommit = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let committed = false;
  const transaction = fake.db.transaction.bind(fake.db);
  const spy = vi.spyOn(fake.db, 'transaction').mockImplementation(async (...args) => {
    const result = await transaction(...args);
    if (
      result &&
      typeof result === 'object' &&
      'cancelled' in result &&
      result.cancelled === true
    ) {
      atCommit.resolve();
      await finish.promise;
      committed = true;
    }
    return result;
  });
  const observations: unknown[] = [];
  h.claimRelease.mockImplementation((pool: () => unknown, taskId) => {
    observations.push({ pool: pool(), taskId, committed });
  });
  const pending = as(OWNER, `/tasks/${TASK}/action`, 'cancel');
  try {
    await atCommit.promise;
    expect(h.claimRelease).not.toHaveBeenCalled();
    finish.resolve();
    expect((await pending).status).toBe(200);
    expect(observations).toEqual([{ pool: fake.db, taskId: TASK, committed: true }]);
  } finally {
    finish.resolve();
    await pending;
    spy.mockRestore();
    h.claimRelease.mockReset();
  }
});
