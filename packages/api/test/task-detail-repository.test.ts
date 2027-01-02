import * as fsSafe from '@haive/shared/fs-safe';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: async () => undefined }) }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));
vi.mock('@haive/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared')>();
  return {
    ...actual,
    configService: {
      ...actual.configService,
      get: async () => 'USD',
      getBoolean: async () => false,
    },
  };
});
vi.mock('@haive/shared/stats-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/stats-server')>()),
  resolveCostDisplay: async () => ({ currency: 'USD', rate: 1 }),
  loadTaskBudgetUsage: async () => ({
    totalTokens: 50,
    realCostUsd: '0.1',
    notionalCostUsd: '0.2',
    costUsd: '0.3',
    usageMissing: 1,
    unpriced: 2,
    outputUnknownCount: 0,
    unknownProviderCount: 0,
    inFlightCount: 1,
    partial: true,
  }),
}));
vi.mock('../src/routes/tasks/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/routes/tasks/_helpers.js')>()),
  findQueuedInvocationStepIds: async () => new Set<string>(),
  enrichStepsWithCliPreferences: async (_db: unknown, _f: unknown, _u: unknown, rows: unknown[]) =>
    rows,
  enrichStepsWithSkipFlag: async (_db: unknown, _f: unknown, _id: unknown, rows: unknown[]) => rows,
  enrichStepsWithCliStats: async (_db: unknown, _id: unknown, rows: unknown[]) => rows,
  enrichStepsWithActiveRole: async (_db: unknown, _f: unknown, _id: unknown, rows: unknown[]) =>
    rows,
  enrichStepsWithAgentCounts: async (_db: unknown, _id: unknown, rows: unknown[]) => rows,
  enrichStepsWithCliUsage: (_flags: unknown, rows: unknown[]) => rows,
  findActiveCliInvocation: async () => null,
  loadFinishedRunsRevision: async () => '',
  sumTaskProviderBreakdown: async () => [],
  buildUpcomingCliSteps: async () => [],
}));
vi.mock('../src/routes/tasks/_call-log.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/routes/tasks/_call-log.js')>()),
  loadLoggedCallCount: async () => ({ logged: 0, running: 0 }),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { STOPPED_RUNNER_RESTORE_MESSAGE } from '@haive/shared/database-restore';
import { createFakeDb, type FakeDbHandle } from '@haive/database/testing';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const TASK = '00000000-0000-4000-8000-000000000001';
const REPO = '00000000-0000-4000-8000-0000000000b1';

const app = new Hono<AppEnv>();
app.route('/', taskRoutes);
app.onError(errorHandler);

type Rows = Record<string, unknown>;
type Relation = { columns?: Rows };

/** The fake has no relations: the repository relation is resolved the way Drizzle would, columns included. */
function routeDb(db: FakeDbHandle) {
  const tasks = db.query.tasks!;
  const repositories = db.query.repositories!;
  const resolve = async (opts: Rows = {}) => {
    const { with: relations, ...rest } = opts;
    const row = (await tasks.findFirst(rest)) as Rows | undefined;
    const repository = (relations as { repository?: Relation } | undefined)?.repository;
    if (!row || !repository || !row.repositoryId) return row;
    return {
      ...row,
      repository:
        (await repositories.findFirst({
          where: eq(schema.repositories.id, row.repositoryId as string),
          columns: repository.columns,
        })) ?? null,
    };
  };
  return {
    ...db,
    query: {
      ...db.query,
      tasks: {
        findFirst: resolve,
        findMany: (opts: Rows = {}) => {
          const { with: _relations, ...rest } = opts;
          return tasks.findMany(rest);
        },
      },
    },
  };
}

function setup(repo: Rows) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskCheckRuns: schema.taskCheckRuns,
    taskEvents: schema.taskEvents,
    modules: schema.modules,
    stepCatalog: schema.stepCatalog,
    taskTypeDefinitions: schema.taskTypeDefinitions,
    repositories: schema.repositories,
    cliProviders: schema.cliProviders,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'Local',
    source: 'local_path',
    localPath: '/host/secret/project',
    ...repo,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'workflow',
    title: 'a task',
    status: 'running',
    currentRound: 0,
    orchestrationEpoch: 3,
  });
  h.db = routeDb(fake.db);
  return fake;
}

async function repositoryOf(): Promise<unknown> {
  const res = await app.request(`/${TASK}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { task: { repository: unknown } }).task.repository;
}

describe('GET /tasks/:id repository', () => {
  it('returns a read-only budget DTO with exact bands and coverage', async () => {
    const f = setup({ writable: true });
    await f.db
      .update(schema.tasks)
      .set({ budgetTokenLimit: 100, budgetCostLimitUsd: '0.3000' })
      .where(eq(schema.tasks.id, TASK));
    const res = await app.request(`/${TASK}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { budget: unknown };
    expect(body.budget).toEqual({
      tokenLimit: 100,
      costLimitUsd: '0.3000',
      totalTokens: 50,
      realCostUsd: '0.1',
      notionalCostUsd: '0.2',
      costUsd: '0.3',
      tokenBand: 50,
      costBand: 100,
      exceeded: true,
      partial: true,
      usageMissing: 1,
      unpriced: 2,
      outputUnknownCount: 0,
      unknownProviderCount: 0,
      inFlightCount: 1,
      parkedAt: null,
    });
    expect(f.rows(schema.tasks)[0]!.status).toBe('running');
  });
  it('returns suite measurements only for this owned task and test slots', async () => {
    const f = setup({ writable: true });
    for (const [slot, taskId] of [
      ['test', TASK],
      ['lint', TASK],
      ['test', REPO],
    ]) {
      f.insert(schema.taskCheckRuns, {
        taskId,
        stepId: '08-phase-5-verify',
        slot,
        attemptId: '0',
        outcome: 'passed',
        startedAt: new Date(0),
        endedAt: new Date(1000),
      });
    }
    const response = await app.request(`/${TASK}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { testChecks: unknown }).testChecks).toMatchObject({
      testSuiteMs: 1000,
      testSuiteRuns: 1,
    });
  });
  it('returns an empty summary when the check-run read fails', async () => {
    const f = setup({ writable: true });
    const db = routeDb(f.db);
    h.db = {
      ...db,
      select: (...args: Parameters<typeof db.select>) => {
        const query = db.select(...args);
        return {
          ...query,
          from: (table: unknown) => {
            if (table === schema.taskCheckRuns)
              return {
                where: async () => {
                  throw new Error('check history offline');
                },
              };
            return query.from(table as never);
          },
        };
      },
    };
    const response = await app.request(`/${TASK}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { task: { id: string }; testChecks: unknown };
    expect(body.task.id).toBe(TASK);
    expect(body.testChecks).toEqual({
      testSuiteMs: null,
      testSuiteRuns: 0,
      testCheckCounts: { passed: 0, failed: 0, not_run: 0, running: 0, interrupted: 0 },
      testPassShare: { ratio: null, n: 0, sufficient: false },
    });
  });
  it('A1 names a read-only local repository by the fields the attachments tab needs, and no more', async () => {
    setup({ writable: false });
    expect(await repositoryOf()).toEqual({
      id: REPO,
      name: 'Local',
      source: 'local_path',
      writable: false,
    });
  });

  it('A2 reports a writable local repository as writable', async () => {
    setup({ writable: true });
    expect(await repositoryOf()).toEqual({
      id: REPO,
      name: 'Local',
      source: 'local_path',
      writable: true,
    });
  });
});

it.each(['running', 'completed', 'cancelled', 'failed'])(
  'reports a budget latch only while live (%s)',
  async (status) => {
    const f = setup({ writable: true });
    const stamp = new Date('2026-12-16T08:00:00Z');
    await f.db
      .update(schema.tasks)
      .set({
        status: status as (typeof schema.tasks.$inferSelect)['status'],
        budgetParkedAt: stamp,
        currentStepId: '01-runtime',
      })
      .where(eq(schema.tasks.id, TASK));
    f.insert(schema.taskSteps, {
      taskId: TASK,
      stepId: '01-runtime',
      title: 'runtime',
      stepIndex: 1,
      status: 'pending',
      waitingStartedAt: stamp,
    });
    const result = await app.request(`/${TASK}`);
    expect(result.status).toBe(200);
    const body = (await result.json()) as {
      budget: { parkedAt: string | null };
      task: { slotWait: unknown };
    };
    expect(body.budget.parkedAt).toBe(status === 'running' ? stamp.toISOString() : null);
    expect(body.task.slotWait).toBeNull();
    expect(f.rows(schema.tasks)[0]?.budgetParkedAt).toEqual(stamp);
  },
);

it('GET /tasks/:id shows the refusal for the pending obligation until it settles', async () => {
  const fake = setup({});
  const detail = async () => {
    const response = await app.request(`/${TASK}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const attempt = '00000000-0000-4000-8000-000000000002';
  const receipt = (restored: boolean) =>
    fake.insert(schema.taskEvents, {
      id: restored ? '00000000-0000-4000-8000-000000000003' : attempt,
      taskId: TASK,
      eventType: 'ddev.database.restore',
      createdAt: new Date(restored ? 4 : 1),
      payload: { obligationId: 'original', snapshot: 'saved', restored },
    });
  receipt(false);
  for (const [obligationId, reason, time] of [
    ['original', 'runner_stopped', 2],
    ['other', 'busy', 3],
  ] as const) {
    fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'ddev.database.restore_resolution',
      createdAt: new Date(time),
      payload: { obligationId, reason, message: 'private runner output' },
    });
  }
  expect(await detail()).toMatchObject({
    pendingRestore: {
      eventId: attempt,
      obligationId: 'original',
      refusal: {
        reason: 'runner_stopped',
        message: STOPPED_RUNNER_RESTORE_MESSAGE,
      },
    },
  });
  receipt(true);
  expect(await detail()).toMatchObject({ pendingRestore: null });
});

it.each(['', '/steps'])(
  'keeps internal Git binding snapshots out of the task response at /:id%s',
  async (route) => {
    const f = setup({ writable: true });
    const name = 'x' + randomBytes(8).toString('hex');
    const originUrl = `https://${name}`;
    const savedRemoteUrl = `${originUrl}?${randomBytes(8).toString('hex')}@example.test/repo`;
    const originBinding = randomBytes(16).toString('hex');
    const savedRemoteBinding = randomBytes(16).toString('hex');
    f.patch(schema.tasks, TASK, { prRemoteUrl: originUrl });
    f.insert(schema.taskSteps, {
      id: REPO,
      taskId: TASK,
      stepId: '11a-gate-4-push',
      status: 'done',
      round: 0,
      detectOutput: {
        originUrl,
        savedRemoteUrl,
        originBinding,
        savedRemoteBinding,
        hasOrigin: true,
      },
    });
    const response = await app.request(`/${TASK}${route}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const value of [name, originBinding, savedRemoteBinding]) {
      expect.soft(text.includes(value)).toBe(false);
    }
    expect(Object.keys(JSON.parse(text).steps[0].detectOutput)).toEqual(['hasOrigin']);
  },
);

it('omits the PR binding from a successful rename', async () => {
  const f = setup({ writable: true });
  const prRemoteUrl = 'https://x' + randomBytes(8).toString('hex');
  f.patch(schema.tasks, TASK, { prRemoteUrl });
  const response = await app.request(`/${TASK}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Renamed' }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body.includes(prRemoteUrl)).toBe(false);
  expect(JSON.parse(body).task).not.toHaveProperty('prRemoteUrl');
  expect(JSON.parse(body).task.title).toBe('Renamed');
});

// T1101: absence is structural; unreadable paths preserve recovery choices.
it.each(['gone', 'present', 'unreadable'] as const)(
  'limits page recovery choices only for a proven %s workspace',
  async (state) => {
    const probe = vi.spyOn(fsSafe, 'lstatNoFollow').mockImplementation(async () => {
      if (state === 'unreadable') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return state === 'gone' ? null : ({ isDirectory: () => true } as never);
    });
    try {
      for (const rename of [false, true]) {
        const f = setup({ writable: true, localPath: '/repo' });
        f.patch(schema.tasks, TASK, {
          status: 'failed',
          currentStepId: '12-worktree-cleanup',
          worktreePath: '/repo/.haive/worktrees/task',
          worktreeBranch: 'task',
        });
        f.insert(schema.taskSteps, {
          id: REPO,
          taskId: TASK,
          stepId: '12-worktree-cleanup',
          round: 0,
          status: 'failed',
        });
        f.insert(schema.taskEvents, {
          taskId: TASK,
          eventType: 'ddev.database.restore',
          payload: { snapshot: rename ? `haive-pre-rename-${TASK}-backup` : 'saved' },
        });
        const res = await app.request(`/${TASK}`);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { pendingRestore: unknown }).pendingRestore).toMatchObject({
          canKeepLive: state !== 'gone' && !rename,
          canResolve: state !== 'gone' || rename,
          discardOnly: state === 'gone',
          workspaceGone: state === 'gone',
        });
      }
    } finally {
      probe.mockRestore();
    }
  },
);
