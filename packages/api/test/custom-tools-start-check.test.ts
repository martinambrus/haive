import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CUSTOM_TOOLS_NO_SIGNING_KEY_REASON } from '@haive/shared/modularity-server';
import { MERGE_CLARIFICATION_ANSWERED_EVENT, TASK_JOB_NAMES } from '@haive/shared';
import type { AppEnv } from '../src/context.js';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { maintenanceRoutes } from '../src/routes/maintenance.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(async () => undefined),
  kill: vi.fn(async () => ({ killed: 0, killConfirmed: true })),
  enabled: vi.fn(async () => true),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: h.add }) }));
vi.mock('../src/lib/sandbox-kill.js', () => ({ killTaskSandboxes: h.kill }));
vi.mock('../src/lib/task-budget.js', () => ({
  taskBudgetSnapshot: () => ({ budgetTokenLimit: null, budgetCostLimitUsd: null }),
}));
vi.mock('../src/lib/task-type-definition.js', async (original) => ({
  ...(await original<typeof import('../src/lib/task-type-definition.js')>()),
  definitionForCreate: async () => pin,
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set(k: string, v: string): void }, next: () => Promise<void>) => {
    c.set('userId', userId);
    c.set('userRole', 'admin');
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: { getBoolean: h.enabled, getFresh: async () => 'normal' },
}));

const userId = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
const stepId = 'custom.mine.review';
const review = {
  slug: 'review',
  title: 'Review',
  template: 'Review {{task.title}}',
  timeoutMs: 300_000,
  tools: [{ name: 'lookup', action: 'rag-query', scope: 'global', description: 'Search' }],
};
const pin = { runListSnapshot: ['lead', stepId], customSteps: { [stepId]: review } };
const write = vi.fn();
const app = new Hono<AppEnv>();
app.route('/tasks', taskRoutes);
app.route('/admin/maintenance', maintenanceRoutes);
app.onError(errorHandler);
const request = (path: string, body: unknown, method = 'POST') =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function setup(task?: Record<string, unknown>, step?: Record<string, unknown>) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    repositories: schema.repositories,
    taskTypeDefinitions: schema.taskTypeDefinitions,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    auditEvents: schema.auditEvents,
    stepCatalog: schema.stepCatalog,
    modules: schema.modules,
    taskDatabaseStates: schema.taskDatabaseStates,
    taskStepCliChoices: schema.taskStepCliChoices,
    taskAttachments: schema.taskAttachments,
    mergeDirClaims: schema.mergeDirClaims,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskDagPlans: schema.taskDagPlans,
  });
  h.db = fake.db;
  fake.insert(schema.repositories, {
    id: userId,
    userId,
    status: 'ready',
    name: 'repo',
    storagePath: '/unused/custom-tools',
  });
  if (task) {
    fake.insert(schema.tasks, {
      id,
      userId,
      repositoryId: userId,
      type: 'mine',
      status: 'failed',
      currentRound: 0,
      orchestrationEpoch: 1,
      ...pin,
      ...task,
    });
    if (task.currentStepId)
      fake.insert(schema.taskSteps, {
        taskId: id,
        stepId: task.currentStepId,
        round: 0,
        iterationCount: 1,
        stepIndex: 0,
        status: 'failed',
        ...step,
      });
  }
  fake.hooks.beforeInsert = write;
  fake.hooks.beforeUpdate = write;
  fake.hooks.beforeDelete = write;
  const state = () =>
    structuredClone([
      fake.rows(schema.tasks),
      fake.rows(schema.taskSteps),
      fake.rows(schema.taskEvents),
      fake.rows(schema.auditEvents),
      fake.rows(schema.taskStepCliChoices),
    ]);
  return { fake, state };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', undefined);
});
afterEach(() => vi.unstubAllEnvs());

const action = `/tasks/${id}/action`;
const stepAction = `/tasks/${id}/steps/lead/action`;
const paused = { status: 'running', pausedAt: new Date(1) };
const stopped = { currentStepId: 'lead' };
const prompt = { currentStepId: stepId };
const changeCli = `/tasks/${id}/steps/${stepId}/cli-provider`;
const clarify = `/tasks/${id}/steps/lead/clarify`;
const answer = { answer: 'keep both changes' };
const parked = { status: 'waiting_form', waitingStartedAt: new Date(1) };

it.each([
  ['create and start', '/tasks', { type: 'mine', title: 'Review', description: 'test' }, undefined],
  ['Start', action, { action: 'start' }, { status: 'created' }],
  ['full Retry', action, { action: 'retry' }, {}],
  ['Retry at an existing step', action, { action: 'retry' }, stopped],
  ['Resume', action, { action: 'resume' }, paused],
  ['admin Resume', '/admin/maintenance' + action, { action: 'resume' }, paused],
  ['step Retry', stepAction, { action: 'retry' }, stopped],
  ['step Resume', stepAction, { action: 'resume' }, stopped],
  ['Retry with AI', `/tasks/${id}/steps/${stepId}/action`, { action: 'retry_ai' }, prompt],
  ['a clarification reopening a failed task', clarify, answer, stopped, parked],
  [
    'CLI change on a failed step',
    changeCli,
    { cliProviderId: null },
    prompt,
    { iterationCount: 0 },
  ],
  [
    'CLI change on a parked step',
    changeCli,
    { cliProviderId: null },
    { ...prompt, status: 'waiting_user' },
    { status: 'waiting_form', iterationCount: 0, waitingStartedAt: new Date(1) },
  ],
] as const)(
  'missing custom tool signing key refuses %s before any effect',
  async (_, path, body, task, step?: Record<string, unknown>) => {
    const { state } = setup(task, step);
    const before = state();
    const response = await request(path, body, path === changeCli ? 'PATCH' : 'POST');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'custom-tools-no-signing-key',
      error: expect.stringMatching(/Review.*CONFIG_ENCRYPTION_KEY.*api.*worker/i),
    });
    expect(state()).toEqual(before);
    // Create-and-start checks the pin inside the insert transaction and rolls it back.
    if (task) expect(write).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
    expect(h.kill).not.toHaveBeenCalled();
  },
);

it('refuses a clarification without a key when the task fails after the initial read', async () => {
  const { fake } = setup({ ...stopped, status: 'waiting_user' }, parked);
  fake.hooks.beforeRead = (table) => {
    if (table === schema.taskSteps) fake.patch(schema.tasks, id, { status: 'failed' });
  };
  const response = await request(clarify, answer);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'custom-tools-no-signing-key' });
  expect(write).not.toHaveBeenCalled();
  expect(h.add).not.toHaveBeenCalled();
});

it('continues a live merge without a custom tool signing key', async () => {
  const { fake } = setup({ ...stopped, status: 'waiting_user' }, parked);
  const response = await request(clarify, answer);
  expect(response.status).toBe(200);
  expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'waiting_user' });
  expect(fake.rows(schema.taskEvents)).toContainEqual(
    expect.objectContaining({ eventType: MERGE_CLARIFICATION_ANSWERED_EVENT, payload: answer }),
  );
  expect(h.add).toHaveBeenCalledWith(
    TASK_JOB_NAMES.ADVANCE_STEP,
    expect.objectContaining({ taskId: id, stepId: 'lead' }),
    expect.anything(),
  );
});

it.each([
  ['mid-loop', { iterationCount: 1 }],
  ['pending', { status: 'pending', iterationCount: 0 }],
] as const)('allows a %s CLI change without a key when it queues no work', async (_, step) => {
  setup(prompt, step);
  const response = await request(changeCli, { cliProviderId: null }, 'PATCH');
  expect(response.status).toBe(200);
  expect(h.add).not.toHaveBeenCalled();
});

it('treats an empty key as missing and allows Start after configuration', async () => {
  setup({ status: 'created' });
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', '');
  expect((await request(action, { action: 'start' })).status).toBe(409);
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', 'configured-for-test');
  expect(await (await request(action, { action: 'start' })).json()).toMatchObject({
    started: true,
  });
  expect(h.add).toHaveBeenCalledTimes(1);
});

it('does not require a key or read the tool switch for a prompt without tools', async () => {
  setup({ status: 'created', customSteps: { [stepId]: { ...review, tools: [] } } });
  expect(await (await request(action, { action: 'start' })).json()).toMatchObject({
    started: true,
  });
  expect(h.enabled).not.toHaveBeenCalled();
});

it('keeps the switch refusal ahead of the signing key check', async () => {
  setup({ status: 'created' });
  h.enabled.mockResolvedValueOnce(false);
  expect(await (await request(action, { action: 'start' })).json()).toMatchObject({
    code: 'custom-tools-switched-off',
  });
});

const revivalStep = '11c-rag-reindex';
const revivalCall = (kind: 'submit' | 'skip') =>
  request(
    `/tasks/${id}/steps/${revivalStep}/${kind === 'submit' ? 'submit' : 'action'}`,
    kind === 'submit' ? { values: { decision: 'continue' } } : { action: 'skip' },
  );

it.each(['submit', 'skip'] as const)(
  'refuses a failed task %s without a signing key before any write',
  async (kind) => {
    const { state } = setup({ currentStepId: revivalStep }, parked);
    const before = state();
    const response = await revivalCall(kind);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: CUSTOM_TOOLS_NO_SIGNING_KEY_REASON });
    expect(state()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
    expect(h.kill).not.toHaveBeenCalled();
  },
);

it.each(['submit', 'skip'] as const)(
  'checks %s revival if the task fails after the initial read',
  async (kind) => {
    const { fake } = setup({ currentStepId: revivalStep, status: 'waiting_user' }, parked);
    fake.hooks.beforeRead = (table) => {
      if (table === schema.taskSteps) fake.patch(schema.tasks, id, { status: 'failed' });
    };
    const response = await revivalCall(kind);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: CUSTOM_TOOLS_NO_SIGNING_KEY_REASON });
    expect(write).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
    expect(h.kill).not.toHaveBeenCalled();
  },
);

it.each(['submit', 'skip'] as const)(
  'allows a live task %s without a signing key',
  async (kind) => {
    setup({ currentStepId: revivalStep, status: 'waiting_user' }, parked);
    expect((await revivalCall(kind)).status).toBe(200);
    expect(h.add).toHaveBeenCalledTimes(1);
  },
);

it.each(['submit', 'skip'] as const)('allows a failed task %s with a signing key', async (kind) => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  const { fake } = setup({ currentStepId: revivalStep }, parked);
  expect((await revivalCall(kind)).status).toBe(200);
  expect(fake.rows(schema.tasks)[0]).toMatchObject({ status: 'running' });
  expect(h.add).toHaveBeenCalledTimes(1);
});
