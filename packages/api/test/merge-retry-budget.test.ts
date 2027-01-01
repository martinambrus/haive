import { describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: h.add }) }));
vi.mock('../src/lib/sandbox-kill.js', () => ({
  killTaskSandboxes: async () => ({ killed: 0, killConfirmed: true }),
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { Hono } from 'hono';
import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const TASK = '00000000-0000-4000-8000-000000000001';
const STEP = '12-worktree-cleanup';

const app = new Hono<AppEnv>();
app.route('/', taskRoutes);
app.onError(errorHandler);
vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');

const json = (path: string, method: string, body: unknown) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const actions: [string, () => Response | Promise<Response>][] = [
  ['a step Retry', () => json(`/${TASK}/steps/${STEP}/action`, 'POST', { action: 'retry' })],
  ['a task Retry', () => json(`/${TASK}/action`, 'POST', { action: 'retry' })],
  [
    'a CLI switch on the step',
    () => json(`/${TASK}/steps/${STEP}/cli-provider`, 'PATCH', { cliProviderId: null }),
  ],
];

function setup() {
  const fake = createFakeDb({
    modules: schema.modules,
    stepCatalog: schema.stepCatalog,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskStepCliChoices: schema.taskStepCliChoices,
    taskDagPlans: schema.taskDagPlans,
    taskDagLevels: schema.taskDagLevels,
    taskDagIssues: schema.taskDagIssues,
    dagAgentRuns: schema.dagAgentRuns,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
  });
  fake.insert(schema.repositories, {
    id: USER,
    userId: USER,
    name: 'repo',
    source: 'git_https',
    status: 'ready',
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: USER,
    type: 'onboarding',
    title: 't',
    status: 'failed',
    orchestrationEpoch: 3,
    currentStepId: STEP,
    currentRound: 0,
    completedAt: fake.now(),
  });
  fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: STEP,
    stepIndex: 1,
    runSeq: 1,
    round: 0,
    idleMs: 0,
    iterationCount: 0,
    status: 'failed',
    mergeResolveState: { conflictRetries: 4, merged: true },
  });
  fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '10-gate-3-commit',
    rerunGeneration: 0,
    stepIndex: 0,
    runSeq: 0,
    round: 0,
    status: 'done',
  });
  h.db = fake.db;
  return fake;
}

it.each(['failed', 'pending'])(
  'marks %s cleanup for a feature check on Retry of an earlier step',
  async (status) => {
    const fake = setup();
    fake.patch(schema.taskSteps, fake.rows(schema.taskSteps)[0]!.id as string, { status });
    const response = await json(`/${TASK}/steps/10-gate-3-commit/action`, 'POST', {
      action: 'retry',
    });
    expect(response.status).toBe(200);
    const gate = fake.rows(schema.taskSteps).find((row) => row.stepId === '10-gate-3-commit')!;
    const events = fake
      .rows(schema.taskEvents)
      .filter((row) => row.eventType === 'change_size.delivery_invalidated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      taskId: TASK,
      taskStepId: gate.id,
      payload: {
        version: 2,
        taskStepId: gate.id,
        generation: 0,
        round: 0,
        outcome: 'invalidated',
        terminal: true,
        accepted: false,
        invalidatedAt: expect.any(String),
      },
    });
    expect(gate.rerunGeneration).toBe(1);
    const state = fake.rows(schema.taskSteps)[0]!.mergeResolveState;
    expect(is(state, SQL)).toBe(true);
    expect(new PgDialect().sqlToQuery(state as unknown as SQL).sql).toContain('recheckFeature');
  },
);

it('leaves exhausted cleanup retries alone when the catalog has not synced', async () => {
  const fake = setup();
  const response = await json(`/${TASK}/steps/${STEP}/action`, 'POST', { action: 'retry_ai' });
  expect(response.status).toBe(409);
  expect(fake.rows(schema.taskSteps)[0]!.mergeResolveState).toEqual({
    conflictRetries: 4,
    merged: true,
  });
});

describe.each(actions)('%s on a step whose merge retries ran out', (_name, request) => {
  it('hands only the retry counter back', async () => {
    const fake = setup();

    expect((await request()).status).toBe(200);

    const state = fake.rows(schema.taskSteps)[0]!.mergeResolveState;
    expect(is(state, SQL)).toBe(true);
    const { sql: text } = new PgDialect().sqlToQuery(state as unknown as SQL);
    expect(text).toContain(`jsonb_set(`);
    expect(text).toContain(`'{conflictRetries}', '0'::jsonb`);
    expect(text).toContain(`jsonb_typeof(`);
    expect(text).not.toContain('recheckFeature');
  });
});

it.each([STEP, '06c-dag-execute'])(
  'R6 Retry of %s only reopens a refusal when it resets its executor',
  async (clicked) => {
    const fake = setup();
    const executor = fake.insert(schema.taskSteps, {
      taskId: TASK,
      stepId: '06c-dag-execute',
      stepIndex: -1,
      runSeq: -1,
      round: 0,
      status: 'done',
    });
    const plan = fake.insert(schema.taskDagPlans, { taskId: TASK });
    fake.insert(schema.taskDagLevels, {
      dagPlanId: plan.id,
      level: 0,
      checkpointedAt: new Date(),
      mergeState: { dispatchRefusedByStepId: executor.id },
    });
    fake.insert(schema.taskDagIssues, {
      taskId: TASK,
      dagPlanId: plan.id,
      issueKey: 'R',
      title: 'R',
      level: 0,
      outcome: 'failed_unrecoverable',
      resolution: 'failed_unrecoverable',
      concerns: 'DAG_HOST_DISPATCH_REFUSED: moved',
    });
    expect(
      (await json(`/${TASK}/steps/${clicked}/action`, 'POST', { action: 'retry' })).status,
    ).toBe(200);
    expect(fake.rows(schema.taskDagIssues)[0]!.outcome).toBe(
      clicked === STEP ? 'failed_unrecoverable' : 'pending',
    );
    expect(fake.rows(schema.taskDagLevels)[0]!.checkpointedAt === null).toBe(clicked !== STEP);
  },
);
