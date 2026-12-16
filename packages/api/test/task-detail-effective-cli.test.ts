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
    totalTokens: 0,
    realCostUsd: '0',
    notionalCostUsd: '0',
    costUsd: '0',
    usageMissing: 0,
    unpriced: 0,
    inFlightCount: 0,
    outputUnknownCount: 0,
    unknownProviderCount: 0,
    partial: false,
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
import { schema } from '@haive/database';
import { createFakeDb, type FakeDbHandle } from '@haive/database/testing';
import { rolePin, REVIEW, PRODUCER } from './step-role-fixtures.js';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const TASK = '00000000-0000-4000-8000-000000000001';
const OWN = '00000000-0000-4000-8000-0000000000c2';
const OLDEST = '00000000-0000-4000-8000-0000000000c1';

const app = new Hono<AppEnv>();
app.route('/', taskRoutes);
app.onError(errorHandler);

type Rows = Record<string, unknown>;

function routeDb(db: FakeDbHandle) {
  const plain = (opts: Rows = {}) => {
    const { with: _relations, ...rest } = opts;
    return rest;
  };
  const tasks = db.query.tasks!;
  return {
    ...db,
    query: {
      ...db.query,
      tasks: {
        findFirst: (opts?: Rows) => tasks.findFirst(plain(opts)),
        findMany: (opts?: Rows) => tasks.findMany(plain(opts)),
      },
    },
  };
}

function setup(cliProviderId: string | null, providers: Rows[] | null, task: Rows = {}) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    envTemplates: schema.envTemplates,
    taskSteps: schema.taskSteps,
    taskCheckRuns: schema.taskCheckRuns,
    taskEvents: schema.taskEvents,
    modules: schema.modules,
    stepCatalog: schema.stepCatalog,
    taskTypeDefinitions: schema.taskTypeDefinitions,
    ...(providers ? { cliProviders: schema.cliProviders } : {}),
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    type: 'workflow',
    title: 'a task',
    status: 'running',
    currentRound: 0,
    orchestrationEpoch: 3,
    cliProviderId,
    ...task,
  });
  for (const p of providers ?? []) fake.insert(schema.cliProviders, { name: 'codex', ...p });
  h.db = routeDb(fake.db);
  return fake;
}

async function effective(): Promise<string | null | undefined> {
  const res = await app.request(`/${TASK}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { task: { effectiveCliProviderId?: string | null } }).task
    .effectiveCliProviderId;
}

const provider = (id: string, day: number, enabled = true): Rows => ({
  id,
  userId: USER,
  enabled,
  createdAt: new Date(Date.UTC(2026, 0, day)),
});

describe('GET /tasks/:id effectiveCliProviderId', () => {
  it('is the default provider for a task with no CLI of its own', async () => {
    setup(null, [provider(OWN, 2), provider(OLDEST, 1)]);
    expect(await effective()).toBe(OLDEST);
  });

  it("is the task's own CLI, with no provider read needed", async () => {
    setup(OWN, null);
    expect(await effective()).toBe(OWN);
  });

  it('is null when a task with no CLI has no enabled provider to default to', async () => {
    setup(null, [provider(OLDEST, 1, false)]);
    expect(await effective()).toBeNull();
  });
});

describe('both owner-scoped role DTO surfaces', () => {
  it.each(['', '/steps'])(
    'projects the frozen producer on %s without leaking the plan',
    async (suffix) => {
      const fake = setup(OWN, null, rolePin());
      for (const stepId of [PRODUCER, REVIEW])
        fake.insert(schema.taskSteps, { taskId: TASK, stepId });
      const response = await app.request(`/${TASK}${suffix}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        steps: { stepId: string; outputRoles?: string[] }[];
        task?: Record<string, unknown>;
      };
      expect(body.steps.find((s) => s.stepId === PRODUCER)?.outputRoles).toEqual([REVIEW]);
      expect(body.steps.find((s) => s.stepId === REVIEW)).not.toHaveProperty('outputRoles');
      if (body.task) expect(body.task).not.toHaveProperty('derivedRunPlan');
    },
  );
  it.each(['', '/steps'])(
    'checks ownership before decoding a malformed plan on %s',
    async (suffix) => {
      setup(OWN, null, {
        userId: '00000000-0000-4000-8000-0000000000ff',
        derivedRunPlan: { version: 2 },
      });
      expect((await app.request(`/${TASK}${suffix}`)).status).toBe(404);
    },
  );
  it.each(['', '/steps'])(
    'looks up a derived definition and refuses its missing plan on %s',
    async (suffix) => {
      const fake = setup(OWN, null, { type: 'custom-derived', derivedRunPlan: null });
      fake.insert(schema.taskTypeDefinitions, {
        slug: 'custom-derived',
        displayName: 'Derived',
        source: 'admin',
        runListStrategy: 'derived',
        baseSlug: 'workflow',
        changes: [],
      });
      const response = await app.request(`/${TASK}${suffix}`);
      expect(response.status).toBe(409);
      expect(JSON.stringify(await response.json())).toContain('invalid-derived-run-plan');
    },
  );
  it.each(['', '/steps'])('refuses an owned malformed pin on %s by name', async (suffix) => {
    setup(OWN, null, { derivedRunPlan: { version: 2 } });
    const res = await app.request(`/${TASK}${suffix}`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain('invalid-derived-run-plan');
  });
});

const TEMPLATE = '00000000-0000-4000-8000-0000000000e1';
function composed(cli: string | null, rows: Rows[], refs?: string[]) {
  const fake = setup(cli, rows, { envTemplateId: TEMPLATE });
  fake.insert(schema.envTemplates, {
    id: TEMPLATE,
    declaredDeps: { lspInstallContractVersion: 2 },
  });
  if (refs)
    fake.patch(schema.tasks, TASK, {
      metadata: {
        composedLspImageRefs: {
          schemaVersion: 1,
          entries: refs.map((providerId) => ({
            providerId,
            effective: {
              tag: 'img:1',
              imageId: 'sha256:1',
              identityHash: 'h',
              inputs: { rtkVersion: '1', baseImageId: null, rtkPin: null, requestedHash: 'r' },
            },
          })),
        },
      },
    });
  return fake;
}

it('confines a composed task default to verified providers before the first image', async () => {
  composed(null, [provider(OLDEST, 1), { ...provider(OWN, 2), name: 'claude-code' }]);
  expect(await effective()).toBe(OWN);
});

it('confines a composed task default to retained effective references', async () => {
  composed(
    null,
    [
      { ...provider(OLDEST, 1), name: 'claude-code' },
      { ...provider(OWN, 2), name: 'claude-code' },
    ],
    [OWN],
  );
  expect(await effective()).toBe(OWN);
});

it('reports no composed default when every allowed provider is disabled', async () => {
  composed(null, [provider(OLDEST, 1), { ...provider(OWN, 2, false), name: 'claude-code' }], [OWN]);
  expect(await effective()).toBeNull();
});

it('reports no provider for a composed task whose own CLI is refused by the lock', async () => {
  composed(OLDEST, [provider(OLDEST, 1), { ...provider(OWN, 2), name: 'claude-code' }], [OWN]);
  expect(await effective()).toBeNull();
});

it('keeps the disabled own CLI visible when dispatch would hold it', async () => {
  composed(OWN, [{ ...provider(OWN, 2, false), name: 'claude-code' }], [OWN]);
  expect(await effective()).toBe(OWN);
});

it('keeps the raw CLI view and coded picker restrictions for a malformed composed pin', async () => {
  const fake = composed(null, [provider(OLDEST, 1), { ...provider(OWN, 2), name: 'claude-code' }]);
  fake.patch(schema.tasks, TASK, { metadata: { composedLspImageRefs: { schemaVersion: 999 } } });
  expect(await effective()).toBe(OLDEST);
  const res = await app.request(`/${TASK}`);
  const { task } = (await res.json()) as {
    task: { cliProviderRestrictions: Record<string, { code: string; message: string }> };
  };
  expect(task.cliProviderRestrictions[OLDEST]).toMatchObject({ code: 'unverified_provider' });
});

it('returns the explicit-choice lock verdicts for the task pickers', async () => {
  composed(OWN, [
    { ...provider(OWN, 1), name: 'claude-code' },
    { ...provider(OLDEST, 2), name: 'claude-code' },
  ]);
  const res = await app.request(`/${TASK}`);
  expect(res.status).toBe(200);
  const { task } = (await res.json()) as {
    task: { cliProviderRestrictions: Record<string, { code: string; message: string }> };
  };
  expect(task.cliProviderRestrictions[OWN]).toBeUndefined();
  expect(task.cliProviderRestrictions[OLDEST]).toMatchObject({ code: 'multiple_providers' });
});

it('picker restrictions follow the effective-image set even when the task default differs', async () => {
  composed(
    OLDEST,
    [
      { ...provider(OWN, 1), name: 'claude-code' },
      { ...provider(OLDEST, 2), name: 'claude-code' },
    ],
    [OWN],
  );
  const res = await app.request(`/${TASK}`);
  expect(res.status).toBe(200);
  const { task } = (await res.json()) as {
    task: { cliProviderRestrictions: Record<string, { code: string; message: string }> };
  };
  expect(task.cliProviderRestrictions[OWN]).toBeUndefined();
  expect(task.cliProviderRestrictions[OLDEST]).toMatchObject({ code: 'multiple_providers' });
});
