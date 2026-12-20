import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';

const url = process.env.GATE_RETRY_REASK_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/gate_retry_reask_test'))
  throw new Error('Use a dedicated gate_retry_reask_test database for the gate re-ask tests');

const USER = '00000000-0000-4000-8000-0000000000a1';
const BLIND_INDEX = 'gate-retry-reask-test-user';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  queued: [] as { name: string; payload: unknown }[],
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => {
  const queue = () => ({
    add: async (name: string, payload: unknown) => {
      h.queued.push({ name, payload });
    },
  });
  return {
    getTaskQueue: queue,
    getRepoQueue: queue,
    getBundleQueue: queue,
    getCliExecQueue: queue,
    getUsagePollQueue: queue,
  };
});
vi.mock('../src/lib/sandbox-kill.js', () => ({
  killTaskSandboxes: async () => ({ killed: 0, killConfirmed: true }),
}));
vi.mock('../src/middleware/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middleware/auth.js')>()),
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));
vi.mock('@haive/shared', async (importOriginal) => {
  const shared = await importOriginal<typeof import('@haive/shared')>();
  vi.spyOn(shared.configService, 'getBoolean').mockResolvedValue(false);
  return {
    ...shared,
    configService: {
      get: async () => null,
      getBoolean: async () => false,
      getFresh: async (key: string) =>
        key === shared.CONFIG_KEYS.MAINTENANCE_STATE ? 'normal' : null,
      set: async () => undefined,
    },
  };
});

import { Hono } from 'hono';
import { TASK_JOB_NAMES } from '@haive/shared';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { settleActiveSteps } from '../src/lib/task-control.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const app = new Hono<AppEnv>();
app.route('/tasks', taskRoutes);
app.onError(errorHandler);

const GATE_SCHEMA = {
  title: 'Fix loop needs a decision',
  description: 'The checks still fail.',
  infoSections: [{ title: 'Latest diagnosis', body: 'tests failed', defaultOpen: true }],
  fields: [
    {
      type: 'radio',
      id: 'fixLoopAction',
      label: 'How would you like to proceed?',
      options: [
        { value: 'continue', label: 'Continue' },
        { value: 'accept', label: 'Accept' },
        { value: 'abort', label: 'Abort' },
      ],
      default: 'continue',
    },
    {
      type: 'textarea',
      id: 'fixLoopInstruction',
      label: 'Instructions',
      rows: 4,
      visibleWhen: { field: 'fixLoopAction', equals: 'continue' },
    },
  ],
  submitLabel: 'Apply decision',
};
const NON_GATE_SCHEMA = { title: 't', fields: [{ type: 'text', id: 'note', label: 'Note' }] };
const ANSWER = { fixLoopAction: 'continue', fixLoopInstruction: 'try the other branch' };
const STEP = '08b-test-management';

describe.skipIf(!url)('Retry over a fix-loop gate row on Postgres', () => {
  let db: Database;
  let repositoryId: string;

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const patch = (path: string, body: unknown) =>
    app.request(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const seedTask = async (status: 'failed' | 'running') => {
    const [row] = await db
      .insert(schema.tasks)
      .values({
        userId: USER,
        repositoryId,
        type: 'workflow',
        title: 'gate-reask',
        status,
        errorMessage: status === 'failed' ? 'boom' : null,
        completedAt: status === 'failed' ? new Date() : null,
        currentStepId: STEP,
        currentRound: 1,
        orchestrationEpoch: 3,
      })
      .returning();
    return row!;
  };
  const seedRow = async (
    taskId: string,
    over: Partial<typeof schema.taskSteps.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(schema.taskSteps)
      .values({
        taskId,
        stepId: STEP,
        stepIndex: 8.5,
        runSeq: 5,
        round: 1,
        title: 'Test management',
        status: 'waiting_form',
        formSchema: GATE_SCHEMA,
        formValues: ANSWER,
        waitingStartedAt: null,
        endedAt: null,
        detectOutput: {},
        output: { verdict: 'ISSUES_FOUND' },
        ...over,
      })
      .returning();
    return row!;
  };
  const rowOf = async (id: string) =>
    (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, id) }))!;
  const taskOf = async (id: string) =>
    (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) }))!;

  beforeAll(async () => {
    db = createDatabase(url as string);
    h.db = db;
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
    await db.insert(schema.users).values({
      id: USER,
      emailEncrypted: 'gate-retry-reask-test@test.local',
      emailBlindIndex: BLIND_INDEX,
      passwordHash: 'not-real',
      role: 'user',
    });
    const [repository] = await db
      .insert(schema.repositories)
      .values({ userId: USER, name: 'gate-retry-reask', source: 'local_path', status: 'ready' })
      .returning({ id: schema.repositories.id });
    repositoryId = repository!.id;
  });

  beforeEach(async () => {
    h.queued = [];
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, USER));
  });

  afterAll(async () => {
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
    await db.$client.end({ timeout: 5 });
  });

  it.each([
    ['09-gate-2-verify-approval', 'decision', 'approve'],
    ['10-gate-3-commit', 'commit', 'yes'],
  ])(
    'P1: an old frozen %s schema still renders and submits beside observation evidence',
    async (stepId, field, value) => {
      const task = await seedTask('running');
      await db
        .update(schema.tasks)
        .set({ currentStepId: stepId })
        .where(eq(schema.tasks.id, task.id));
      const oldSchema = {
        title: 'Gate parked before P1',
        fields: [
          {
            type: 'radio',
            id: field,
            label: 'Decision',
            options: [{ value, label: 'Approve' }],
            required: true,
          },
        ],
      };
      const row = await seedRow(task.id, {
        stepId,
        formSchema: oldSchema,
        formValues: null,
        waitingStartedAt: new Date(),
      });
      await db.insert(schema.taskEvents).values({
        taskId: task.id,
        eventType: 'verification.check_tamper',
        payload: {
          version: 1,
          omittedPasses: 0,
          omittedFlags: 0,
          records: [
            {
              invocationId: 'run',
              stepId: 'writer',
              pass: 0,
              round: 1,
              state: 'scanned',
              flags: [{ file: 'tests/a.ts', line: 1, class: 'skip-focus', api: 'test.skip' }],
              omitted: 0,
              wouldRequireAcceptance: true,
            },
          ],
        },
      });
      const get = await app.request(`/tasks/${task.id}/steps`);
      expect(get.status).toBe(200);
      expect(JSON.stringify(await get.json())).toContain('Gate parked before P1');
      const res = await post(`/tasks/${task.id}/steps/${stepId}/submit`, {
        values: { [field]: value },
      });
      expect(res.status).toBe(200);
      const after = await rowOf(row.id);
      expect(after.formSchema).toEqual(oldSchema);
      expect(after.formValues).toEqual({ [field]: value });
      expect(after.waitingStartedAt).toBeNull();
      expect(h.queued).toHaveLength(1);
    },
  );

  it.each([
    { fixLoopAction: 'continue', fixLoopInstruction: 'x' },
    { fixLoopAction: 'accept' },
    { fixLoopAction: 'abort' },
  ])('drops the saved answer %j so the gate asks again', async (answer) => {
    const task = await seedTask('failed');
    const row = await seedRow(task.id, { formValues: answer });

    const res = await post(`/tasks/${task.id}/action`, { action: 'retry' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: 'running' });
    const after = await rowOf(row.id);
    expect(after.status).toBe('pending');
    expect(after.formValues).toBeNull();
    expect(after.formSchema).toEqual(GATE_SCHEMA);
    expect(after.waitingStartedAt).toBeNull();
    const t = await taskOf(task.id);
    expect(t).toMatchObject({ status: 'running', orchestrationEpoch: 4, currentStepId: STEP });
    expect(h.queued).toHaveLength(1);
    expect(h.queued[0]!.name).toBe(TASK_JOB_NAMES.ADVANCE_STEP);
    expect(h.queued[0]!.payload).toEqual({
      taskId: task.id,
      userId: USER,
      stepId: STEP,
      round: 1,
      epoch: 4,
    });
  });

  it.each([
    { fixLoopAction: 'continue', fixLoopInstruction: 'x' },
    { fixLoopAction: 'accept' },
    { fixLoopAction: 'abort' },
  ])('marks the re-offered gate row %j to pause for a fresh answer', async (answer) => {
    const task = await seedTask('failed');
    const row = await seedRow(task.id, { formValues: answer });

    const res = await post(`/tasks/${task.id}/action`, { action: 'retry' });

    expect(res.status).toBe(200);
    expect((await rowOf(row.id)).pauseFormOnRetry).toBe(true);
  });

  it.each([{ note: 'keep me' }, { fixLoopAction: 3 }])(
    'keeps %j on a row that holds no gate answer',
    async (values) => {
      const task = await seedTask('failed');
      const row = await seedRow(task.id, {
        formSchema: NON_GATE_SCHEMA,
        formValues: values,
      });

      const res = await post(`/tasks/${task.id}/action`, { action: 'retry' });

      expect(res.status).toBe(200);
      const after = await rowOf(row.id);
      // Closed wait + saved non-gate values is an accepted submit awaiting worker pickup.
      expect(after.status).toBe('waiting_form');
      expect(after.rerunGeneration).toBe(row.rerunGeneration);
      expect(after.formValues).toEqual(values);
      expect(after.pauseFormOnRetry).toBe(false);
    },
  );

  it('keeps a never-answered gate as it was', async () => {
    const task = await seedTask('failed');
    const row = await seedRow(task.id, {
      formValues: null,
      waitingStartedAt: new Date(Date.now() - 60_000),
    });

    const res = await post(`/tasks/${task.id}/action`, { action: 'retry' });

    expect(res.status).toBe(200);
    const after = await rowOf(row.id);
    expect(after.status).toBe('pending');
    expect(after.formValues).toBeNull();
    expect(after.formSchema).toEqual(GATE_SCHEMA);
    expect(after.waitingStartedAt).toBeNull();
    expect(after.pauseFormOnRetry).toBe(false);
  });

  it('settleActiveSteps drops a gate answer and keeps another form answer', async () => {
    const task = await seedTask('failed');
    const gate = await seedRow(task.id);
    const form = await seedRow(task.id, {
      stepId: '07-other',
      stepIndex: 7,
      runSeq: 4,
      formSchema: NON_GATE_SCHEMA,
      formValues: { note: 'keep me' },
    });

    await settleActiveSteps(db as never, task.id);

    const g = await rowOf(gate.id);
    const f = await rowOf(form.id);
    expect(g.status).toBe('pending');
    expect(g.formValues).toBeNull();
    expect(f.status).toBe('pending');
    expect(f.formValues).toEqual({ note: 'keep me' });
  });

  it('settleActiveSteps marks the gate row to pause and leaves another form alone', async () => {
    const task = await seedTask('failed');
    const gate = await seedRow(task.id);
    const form = await seedRow(task.id, {
      stepId: '07-other',
      stepIndex: 7,
      runSeq: 4,
      formSchema: NON_GATE_SCHEMA,
      formValues: { note: 'keep me' },
    });

    await settleActiveSteps(db as never, task.id);

    expect((await rowOf(gate.id)).pauseFormOnRetry).toBe(true);
    expect((await rowOf(form.id)).pauseFormOnRetry).toBe(false);
  });

  describe('PATCH /tasks/:id/steps/:stepId/cli-provider', () => {
    it('drops a gate answer when the provider change re-runs the step', async () => {
      const task = await seedTask('failed');
      const row = await seedRow(task.id, { iterationCount: 0 });

      const res = await patch(`/tasks/${task.id}/steps/${STEP}/cli-provider`, {
        cliProviderId: null,
      });

      expect(res.status).toBe(200);
      const after = await rowOf(row.id);
      expect(after.status).toBe('pending');
      expect(after.formSchema).toBeNull();
      expect(after.formValues).toBeNull();
    });

    it('keeps another form answer when the provider change re-runs the step', async () => {
      const task = await seedTask('failed');
      const row = await seedRow(task.id, {
        iterationCount: 0,
        formSchema: NON_GATE_SCHEMA,
        formValues: { note: 'keep me' },
      });

      const res = await patch(`/tasks/${task.id}/steps/${STEP}/cli-provider`, {
        cliProviderId: null,
      });

      expect(res.status).toBe(200);
      const after = await rowOf(row.id);
      expect(after.formValues).toEqual({ note: 'keep me' });
    });
  });
});
