import * as fsSafe from '@haive/shared/fs-safe';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { schema } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import type { AppEnv } from '../src/context.js';
const h = vi.hoisted(() => ({
  task: vi.fn(),
  repo: vi.fn(),
  event: vi.fn(),
  step: vi.fn(),
  cli: vi.fn(),
  add: vi.fn(),
  getRanges: vi.fn(),
  wait: vi.fn(),
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: h.task },
      repositories: { findFirst: h.repo },
      taskEvents: { findFirst: h.event },
      taskSteps: { findFirst: h.step },
      cliInvocations: { findFirst: h.cli },
    },
  }),
}));
vi.mock('../src/queues.js', () => ({
  getRuntimeEnsureQueue: () => ({ add: h.add, getRanges: h.getRanges }),
  getRuntimeEnsureQueueEvents: vi.fn(),
}));
import { browserAccessRoutes } from '../src/routes/tasks/browser-access.js';
import { errorHandler } from '../src/middleware/error-handler.js';
const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('userId', 'owner');
  await next();
});
app.onError(errorHandler);
app.route('/tasks', browserAccessRoutes);
const request = () => app.request('/tasks/task/ddev/rebuild', { method: 'POST' });
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.clearAllMocks();
  h.task.mockResolvedValue({ id: 'task' });
  h.step.mockResolvedValue(undefined);
  h.cli.mockResolvedValue(undefined);
  h.getRanges.mockResolvedValue([]);
  h.add.mockResolvedValue({ waitUntilFinished: h.wait });
  h.wait.mockResolvedValue({ ok: true, mode: 'ddev', url: null, removed: true });
});
it('hides another user’s task and enqueues nothing', async () => {
  h.task.mockResolvedValue(undefined);
  expect((await request()).status).toBe(404);
  expect(h.task).toHaveBeenCalledWith({
    where: and(eq(schema.tasks.id, 'task'), eq(schema.tasks.userId, 'owner')),
    columns: { id: true, directAccess: true },
  });
  expect(h.add).not.toHaveBeenCalled();
});
it.each(['step', 'cli'] as const)('refuses a live %s using structural columns', async (kind) => {
  h[kind].mockResolvedValue({ id: 'busy' });
  const response = await request();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, reason: 'busy', retryable: true });
  expect(h.add).not.toHaveBeenCalled();
});
it('accepts an idle task and coalesces repeated requests', async () => {
  expect((await request()).status).toBe(202);
  expect(h.add).toHaveBeenCalledWith(
    'rebuild-ddev',
    { taskId: 'task', userId: 'owner' },
    { jobId: 'ddev-rebuild-task', removeOnComplete: true, removeOnFail: true },
  );
  expect(h.step).toHaveBeenCalledWith({
    where: and(
      eq(schema.taskSteps.taskId, 'task'),
      inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
    ),
    columns: { id: true },
  });
  expect(h.cli).toHaveBeenCalledWith({
    where: and(
      eq(schema.cliInvocations.taskId, 'task'),
      isNotNull(schema.cliInvocations.startedAt),
      isNull(schema.cliInvocations.endedAt),
      isNull(schema.cliInvocations.supersededAt),
    ),
    columns: { id: true },
  });
});

it.each([
  ['busy', 'The task runner is busy.', true],
  ['probe-unknown', 'Docker could not be probed. Retry when available.', true],
  ['foreign-runner', 'Runner ownership is unproven.', false],
  ['workspace-mismatch', 'Runner workspace does not match.', false],
  ['no-ddev', 'This task has no DDEV runtime.', false],
  ['checkout-unavailable', new CheckoutUnavailableError().message, true],
])('returns a worker %s refusal to the user', async (reason, message, retryable) => {
  h.wait.mockResolvedValue({
    ok: false,
    mode: 'ddev',
    url: null,
    rebuildRefusal: { reason, message, retryable },
  });
  const response = await request();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: message, reason, retryable });
});
it('does not answer success until removal and enqueue finish', async () => {
  let finish!: (value: unknown) => void;
  h.wait.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let answered = false;
  const response = Promise.resolve(request()).then((value) => {
    answered = true;
    return value;
  });
  for (let i = 0; i < 30 && h.wait.mock.calls.length === 0; i++) await Promise.resolve();
  expect(h.wait).toHaveBeenCalledOnce();
  expect(answered).toBe(false);
  expect(h.wait.mock.calls[0]?.[1]).toBe(30_000);
  finish({ ok: true, mode: 'ddev', url: null, removed: true });
  expect(await (await response).json()).toEqual({ ok: true, removed: true });
});
it.each([true, false])('carries removed=%s to the user', async (removed) => {
  h.wait.mockResolvedValueOnce({ ok: true, mode: 'ddev', url: null, removed });
  const response = await request();
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ ok: true, removed });
});
it('returns pending when the bounded removal wait expires', async () => {
  vi.useFakeTimers();
  h.wait.mockImplementation(
    (_events, ttl) =>
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('arbitrary BullMQ timeout copy')), ttl);
      }),
  );
  const pending = request();
  await vi.advanceTimersByTimeAsync(30_000);
  const response = await pending;
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ ok: false, pending: true });
});
it.each(['rm', 'audit-insert', 'enqueue'])(
  'returns a finished %s failure as an error, never pending',
  async () => {
    const message = 'DDEV rebuild failed. Try again; recovery may still be needed.';
    h.wait.mockResolvedValueOnce({
      ok: false,
      url: null,
      mode: 'ddev',
      rebuildFailure: { message },
    });
    const response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: message });
  },
);
it('treats a job already gone before its outcome was read as unknown, not failed', async () => {
  h.wait.mockRejectedValueOnce(new Error('arbitrary missing-job copy'));
  const response = await request();
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ ok: false, pending: true });
});
it('never keys on a rejected wait’s message text', async () => {
  h.wait.mockRejectedValueOnce(new Error(new CheckoutUnavailableError().message));
  const response = await request();
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ ok: false, pending: true });
});
it('refuses when the rebuild could not be queued', async () => {
  h.add.mockRejectedValueOnce(new Error('queue unavailable'));
  const response = await request();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'queue_unavailable' });
  expect(h.wait).not.toHaveBeenCalled();
});

const eventId = 'c4b397bc-1fa2-4607-99c8-62a395d5522d';
const resolve = (body: Record<string, unknown>) =>
  app.request('/tasks/task/ddev/resolve-restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const decision = { eventId, action: 'discard_rename', confirm: true };
function recovery() {
  h.task.mockResolvedValue({
    id: 'task',
    userId: 'owner',
    currentStepId: '07c-ddev-reconcile',
    currentRound: 2,
    status: 'failed',
    orchestrationEpoch: 4,
    deadAt: null,
    completedAt: null,
  });
  h.step.mockResolvedValue({
    id: 'step',
    stepId: '07c-ddev-reconcile',
    round: 2,
    rerunGeneration: 1,
    status: 'failed',
    waitingStartedAt: null,
  });
  h.event.mockResolvedValue({
    id: eventId,
    payload: { snapshot: 'haive-pre-rename-task-backup', restored: false },
  });
}
it.each([
  {},
  { confirm: false },
  { confirm: 1 },
  { confirm: 'true' },
  { confirm: true, action: 'keep' },
  { confirm: true, snapshot: 'other' },
])('requires explicit confirmation and a strict decision %j', async (patch) => {
  recovery();
  expect((await resolve({ eventId, action: 'discard_rename', ...patch })).status).toBe(400);
  expect(h.add).not.toHaveBeenCalled();
});
it('refuses another owner, stale event and non-rename discard', async () => {
  h.task.mockResolvedValue(undefined);
  expect((await resolve(decision)).status).toBe(404);
  expect(h.task).toHaveBeenCalledWith(
    expect.objectContaining({
      where: and(eq(schema.tasks.id, 'task'), eq(schema.tasks.userId, 'owner')),
    }),
  );
  recovery();
  expect(
    (await resolve({ ...decision, eventId: 'f4b397bc-1fa2-4607-99c8-62a395d5522d' })).status,
  ).toBe(409);
  h.event.mockResolvedValue({ id: eventId, payload: { snapshot: 'plain', restored: false } });
  expect((await resolve(decision)).status).toBe(409);
  expect(h.add).not.toHaveBeenCalled();
});
it.each([
  'ensure-task',
  'ensure-access-task',
  'ensure-rebuild-task-uuid',
  'ddev-rebuild-task',
  'mailpit-task-123',
])('refuses Restore before queueing while %s is in flight', async (id) => {
  recovery();
  h.getRanges.mockResolvedValue([id]);
  const response = await resolve({ ...decision, action: 'restore' });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    ok: false,
    reason: 'busy',
    retryable: true,
    error: 'The task’s runtime is starting. Wait for startup to finish, then retry Restore.',
  });
  expect(h.getRanges).toHaveBeenCalledWith(expect.arrayContaining(['active', 'waiting']), 0, -1);
  expect(h.add).not.toHaveBeenCalled();
});

it('allows Restore during another task’s ensure and ignores other recovery choices', async () => {
  recovery();
  h.getRanges.mockResolvedValue([
    'ensure-other',
    'ensure-access-other',
    'ddev-rebuild-other',
    'mailpit-other-123',
    'resolve-task-event-restore',
  ]);
  h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'restored' });
  expect((await resolve({ ...decision, action: 'restore' })).status).toBe(200);
  expect(h.add).toHaveBeenCalledOnce();
});

it('refuses Restore and logs only safe details if the ensure lookup fails', async ({
  onTestFinished,
}) => {
  recovery();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  h.getRanges.mockRejectedValueOnce(
    Object.assign(new Error('private text'), { code: 'ECONNRESET' }),
  );
  const response = await resolve({ ...decision, action: 'restore' });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'queue_unavailable' });
  expect(h.add).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual([
    [
      { taskId: 'task', error: { name: 'Error', code: 'ECONNRESET' } },
      'DDEV runtime lookup failed',
    ],
  ]);
});

it.each(['restore', 'discard_rename'])(
  'queues an owner decision bound to the task, event and action %s',
  async (action) => {
    recovery();
    h.event.mockResolvedValueOnce({
      id: eventId,
      payload: { snapshot: 'haive-pre-rename-task-backup', obligationId: 'original' },
    });
    if (action === 'discard_rename') h.getRanges.mockResolvedValue(['ensure-task']);
    h.wait.mockRejectedValueOnce(new Error('timeout'));
    const res = await resolve({ ...decision, action });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ pending: true });
    expect(h.add).toHaveBeenCalledWith(
      'resolve-restore',
      expect.objectContaining({
        taskId: 'task',
        userId: 'owner',
        restore: expect.objectContaining({
          eventId,
          obligationId: 'original',
          action,
          epoch: 4,
          round: 2,
          generation: 1,
        }),
      }),
      expect.objectContaining({ jobId: `resolve-task-${eventId}-${action}` }),
    );
    expect(h.wait.mock.calls[0]?.[1]).toBe(30000);
  },
);

it('carries a typed worker refusal back to the owner', async () => {
  recovery();
  h.wait.mockResolvedValueOnce({
    ok: false,
    restoreRefusal: {
      reason: 'rebuild_required',
      message: 'Confirm Rebuild DDEV',
      retryable: true,
    },
  });
  const res = await resolve({ ...decision, action: 'restore' });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ reason: 'rebuild_required', retryable: true });
});
it('admits a parked save but refuses a submitted form awaiting pickup', async () => {
  recovery();
  h.task.mockResolvedValue({
    id: 'task',
    userId: 'owner',
    status: 'waiting_user',
    currentStepId: '11g-save-database',
    currentRound: 2,
    orchestrationEpoch: 4,
  });
  const save = {
    id: 'step',
    stepId: '11g-save-database',
    round: 2,
    rerunGeneration: 1,
    status: 'waiting_form',
  };
  h.step
    .mockResolvedValueOnce({ ...save, waitingStartedAt: null })
    .mockResolvedValueOnce({ ...save, waitingStartedAt: new Date() });
  expect((await resolve(decision)).status).toBe(409);
  h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'discard_rename' });
  const res = await resolve(decision);
  expect(await res.json()).toEqual({ ok: true, outcome: 'discard_rename' });
  expect(h.add).toHaveBeenCalledOnce();
});

it.each(['cancelled', 'completed'])(
  'allows only rename discard on an ended %s task without a current step',
  async (status) => {
    recovery();
    h.task.mockResolvedValue({
      id: 'task',
      userId: 'owner',
      currentStepId: null,
      currentRound: 2,
      status,
      orchestrationEpoch: 4,
      deadAt: null,
      completedAt: new Date(),
    });
    expect((await resolve({ ...decision, action: 'restore' })).status).toBe(409);
    expect(h.add).not.toHaveBeenCalled();
    h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'discard_rename' });
    expect((await resolve(decision)).status).toBe(200);
    expect(h.add).toHaveBeenCalledWith(
      'resolve-restore',
      expect.objectContaining({
        restore: expect.objectContaining({ taskStatus: status, stepRowId: null }),
      }),
      expect.anything(),
    );
  },
);

it.each(['plain', 'haive-pre-rename-task-backup'])(
  'offers Restore on a failed task for %s',
  async (snapshot) => {
    recovery();
    h.event.mockResolvedValue({ id: eventId, payload: { snapshot, restored: false } });
    h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'restored' });
    expect((await resolve({ ...decision, action: 'restore' })).status).toBe(200);
    expect(h.add).toHaveBeenCalledWith(
      'resolve-restore',
      expect.objectContaining({
        restore: expect.objectContaining({
          taskStatus: 'failed',
          stepStatus: 'failed',
          action: 'restore',
        }),
      }),
      expect.anything(),
    );
  },
);

const keep = { ...decision, action: 'keep_live' };
it('accepts confirmed Keep for a started ordinary restore', async () => {
  h.getRanges.mockResolvedValue(['ensure-task']);
  recovery();
  h.event.mockResolvedValue({ id: eventId, payload: { snapshot: 'saved', started: true } });
  expect((await resolve({ ...keep, confirm: false })).status).toBe(400);
  expect(h.add).not.toHaveBeenCalled();
  h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'keep_live' });
  expect(await (await resolve(keep)).json()).toEqual({ ok: true, outcome: 'keep_live' });
  expect(h.add).toHaveBeenCalledOnce();
});

it.each(['saved', null])('requires explicit owner confirmation for Keep (%s)', async (snapshot) => {
  recovery();
  h.event.mockResolvedValue({ id: eventId, payload: { snapshot, restored: false } });
  for (const confirm of [undefined, false, 1, 'true'])
    expect((await resolve({ ...keep, confirm })).status).toBe(400);
  expect((await resolve({ ...keep, eventId: 'f4b397bc-1fa2-4607-99c8-62a395d5522d' })).status).toBe(
    409,
  );
  expect(h.add).not.toHaveBeenCalled();
  h.wait.mockResolvedValueOnce({ ok: true, restoreOutcome: 'keep_live' });
  expect(await (await resolve(keep)).json()).toEqual({ ok: true, outcome: 'keep_live' });
  expect(h.add).toHaveBeenCalledWith(
    'resolve-restore',
    expect.objectContaining({
      userId: 'owner',
      restore: expect.objectContaining({ action: 'keep_live', eventId, generation: 1 }),
    }),
    expect.objectContaining({ jobId: `resolve-task-${eventId}-keep_live` }),
  );
  expect(h.task).toHaveBeenCalledWith(
    expect.objectContaining({
      where: and(eq(schema.tasks.id, 'task'), eq(schema.tasks.userId, 'owner')),
    }),
  );
  h.task.mockResolvedValue(undefined);
  expect((await resolve(keep)).status).toBe(404);
  expect(h.add).toHaveBeenCalledOnce();
});

it.each([{ snapshot: 'haive-pre-rename-task-backup' }, { snapshot: 'guess', probe: 'started' }])(
  'refuses Keep for %j',
  async (payload) => {
    recovery();
    h.event.mockResolvedValue({ id: eventId, payload });
    expect((await resolve(keep)).status).toBe(409);
    expect(h.add).not.toHaveBeenCalled();
  },
);
it.each(['completed', 'cancelled', 'running'])('refuses Keep for %s tasks', async (status) => {
  recovery();
  h.task.mockResolvedValue({ id: 'task', userId: 'owner', status, currentStepId: null });
  h.event.mockResolvedValue({ id: eventId, payload: { snapshot: 'saved' } });
  expect((await resolve(keep)).status).toBe(409);
  expect(h.add).not.toHaveBeenCalled();
});

it.each(['restore', 'keep_live', 'discard_rename'])(
  'checks a missing workspace before queueing %s',
  async (action) => {
    recovery();
    h.task.mockResolvedValue({
      ...(await h.task()),
      repositoryId: 'repo',
      worktreePath: '/repo/.haive/worktrees/task',
      worktreeBranch: 'task',
    });
    h.repo.mockResolvedValue({ localPath: '/repo' });
    h.event.mockResolvedValue({
      id: eventId,
      payload: { snapshot: action === 'discard_rename' ? 'haive-pre-rename-task-backup' : 'saved' },
    });
    const probe = vi.spyOn(fsSafe, 'lstatNoFollow').mockResolvedValue(null);
    try {
      const res = await resolve({ ...decision, action });
      if (action === 'discard_rename') {
        expect(res.status).toBe(202);
        expect(h.add).toHaveBeenCalledOnce();
      } else {
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ reason: 'workspace_gone', retryable: false });
        expect(h.add).not.toHaveBeenCalled();
      }
    } finally {
      probe.mockRestore();
    }
  },
);

it.each(['present', 'unreadable'] as const)(
  'preserves recovery for a %s workspace',
  async (state) => {
    recovery();
    h.task.mockResolvedValue({
      ...(await h.task()),
      repositoryId: 'repo',
      worktreePath: '/repo/.haive/worktrees/task',
      worktreeBranch: 'task',
    });
    h.repo.mockResolvedValue({ localPath: '/repo' });
    h.event.mockResolvedValue({ id: eventId, payload: { snapshot: 'saved' } });
    const probe = vi.spyOn(fsSafe, 'lstatNoFollow').mockImplementation(async () => {
      if (state === 'unreadable') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return { isDirectory: () => true } as never;
    });
    try {
      for (const action of ['restore', 'keep_live'])
        expect((await resolve({ ...decision, action })).status).toBe(202);
      expect(h.add).toHaveBeenCalledTimes(2);
    } finally {
      probe.mockRestore();
    }
  },
);
