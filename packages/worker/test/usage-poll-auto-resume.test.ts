import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import {
  CONFIG_KEYS,
  ConfigUnavailableError,
  TASK_JOB_NAMES,
  configService,
  logger,
} from '@haive/shared';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { RevivalBusy } from '../src/queues/_revive-check.js';
import * as stepReset from '../src/queues/_step-reset.js';
import { PROVIDER_FATAL_HEADLINES } from '../src/queues/cli-exec/failure-class.js';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';

const h = vi.hoisted(() => ({
  queued: [] as { name: string; data: unknown }[],
  failNextAdd: null as Error | null,
  refusals: 1,
  tries: 0,
}));

vi.mock('../src/queues/task-queue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/queues/task-queue.js')>()),
  getTaskQueue: () => ({
    add: async (name: string, data: unknown) => {
      h.tries++;
      if (h.failNextAdd) {
        const failure = h.failNextAdd;
        if (--h.refusals === 0) h.failNextAdd = null;
        throw failure;
      }
      h.queued.push({ name, data });
    },
  }),
}));

import { checkProviderRecovery, runUsagePollTick } from '../src/queues/usage-poll-queue.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const TASK = '00000000-0000-4000-8000-000000000001';
const REPO = '00000000-0000-4000-8000-0000000000e1';
const PROVIDER = '00000000-0000-4000-8000-0000000000b1';
const ROW = '00000000-0000-4000-8000-0000000000c1';
const NEXT_TASK = '00000000-0000-4000-8000-000000000002';
const NEXT_ROW = '00000000-0000-4000-8000-0000000000c2';

/** The cached read says `normal` throughout, so only the stored state, read past it, can hold. */
function config(mode: string, stored: string) {
  vi.spyOn(configService, 'get').mockImplementation(async (key) => {
    if (key === CONFIG_KEYS.ALLOWANCE_WATCH_MODE) return mode;
    return key === CONFIG_KEYS.MAINTENANCE_STATE ? 'normal' : null;
  });
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.MAINTENANCE_STATE ? stored : null,
  );
}

/** The stored state, read past the cache once per check: each value or Error answers one read, then normal. */
function storedStates(...values: (string | Error)[]) {
  const queue = [...values];
  vi.spyOn(configService, 'get').mockImplementation(async (key) => {
    if (key === CONFIG_KEYS.ALLOWANCE_WATCH_MODE) return 'auto';
    return key === CONFIG_KEYS.MAINTENANCE_STATE ? 'normal' : null;
  });
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) => {
    if (key !== CONFIG_KEYS.MAINTENANCE_STATE) return null;
    const next = queue.shift() ?? 'normal';
    if (next instanceof Error) throw next;
    return next;
  });
}

/** A task armed after a rate limit whose reset has passed; the poller's join read answers it. */
function setup() {
  const fake = createFakeDb({
    modules: schema.modules,
    tasks: schema.tasks,
    repositories: schema.repositories,
    taskSteps: schema.taskSteps,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskEvents: schema.taskEvents,
    usageWindowSnapshots: schema.usageWindowSnapshots,
  });
  const since = new Date('2026-10-15T08:00:00.000Z');
  fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    status: 'failed',
    currentStepId: 'fan-out',
    currentRound: 0,
    awaitingAllowanceProviderId: PROVIDER,
    awaitingProviderReason: 'rate_limit',
    awaitingProviderSince: since,
    allowanceResetAt: new Date(0),
    allowanceAutoResumeCount: 0,
  });
  fake.insert(schema.taskSteps, {
    id: ROW,
    taskId: TASK,
    stepId: 'fan-out',
    round: 0,
    status: 'failed',
  });
  const armed = {
    id: TASK,
    userId: USER,
    providerId: PROVIDER,
    reason: 'rate_limit',
    since,
    resetAt: new Date(0) as Date | null,
    currentStepId: 'fan-out',
    currentRound: 0,
    autoResumeCount: 0,
    providerName: 'claude-code',
    providerAuthMode: 'subscription',
  };
  const next: (typeof armed)[] = [];
  const db = {
    ...fake.db,
    select: (fields?: Record<string, unknown>) => ({
      from: (table: PgTable) =>
        table === schema.tasks
          ? { leftJoin: () => ({ where: async () => [armed, ...next] }) }
          : fake.db.select(fields).from(table),
    }),
  } as unknown as Database;
  const writes: string[] = [];
  const record = (table: PgTable) => {
    writes.push(getTableName(table));
  };
  fake.hooks.beforeInsert = record;
  fake.hooks.beforeUpdate = record;
  fake.hooks.beforeDelete = record;
  const task = (id = TASK) => fake.rows(schema.tasks).find((r) => r.id === id)!;
  return { fake, db, writes, task, armed, next };
}

beforeEach(() => {
  h.queued = [];
  h.failNextAdd = null;
  h.refusals = 1;
  h.tries = 0;
});

describe('auth-aware server-error recovery', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['auto', 'notify'])(
    'recovers unpolled API-key Claude through cool-off (%s)',
    async (mode) => {
      config(mode, 'normal');
      const t = setup();
      Object.assign(t.armed, {
        reason: 'server_error',
        providerAuthMode: 'api_key',
        since: new Date(Date.now() - 5 * 60_000),
      });
      await checkProviderRecovery(t.db);
      expect(t.task().status).toBe(mode === 'auto' ? 'running' : 'failed');
      expect(t.fake.rows(schema.taskEvents)).toHaveLength(1);
      expect(h.queued).toHaveLength(mode === 'auto' ? 1 : 0);
      if (mode === 'notify') expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
    },
  );

  it('still requires a post-failure snapshot for subscription Claude', async () => {
    config('auto', 'normal');
    const t = setup();
    Object.assign(t.armed, { reason: 'server_error', since: new Date(Date.now() - 5 * 60_000) });
    await checkProviderRecovery(t.db);
    expect(t.writes).toEqual([]);
    expect(h.queued).toEqual([]);
  });

  it('preserves a captured rate-limit reset even if auth has since changed', async () => {
    config('auto', 'normal');
    const t = setup();
    t.armed.providerAuthMode = 'api_key';
    await checkProviderRecovery(t.db);
    expect(t.task().status).toBe('running');
    expect(h.queued).toHaveLength(1);
  });
});

describe('the allowance auto-resume of a task whose provider is back', () => {
  it('keeps the committed reopen epoch when a Retry commits before enqueue', async () => {
    config('auto', 'normal');
    const t = setup();
    t.fake.patch(schema.tasks, TASK, { orchestrationEpoch: 7 });
    const transaction = t.fake.db.transaction.bind(t.fake.db);
    t.db.transaction = (async (fn: never) => {
      const result = await transaction(fn);
      t.fake.patch(schema.tasks, TASK, { orchestrationEpoch: 9 });
      return result;
    }) as typeof t.db.transaction;
    await checkProviderRecovery(t.db);
    expect(t.task().orchestrationEpoch).toBe(9);
    expect(h.queued).toMatchObject([{ data: { taskId: TASK, epoch: 8 } }]);
  });

  it('retries a refused auto-resume add after the re-open and queues exactly one advance', async () => {
    vi.useFakeTimers();
    config('auto', 'normal');
    const t = setup();
    t.fake.patch(schema.tasks, TASK, { orchestrationEpoch: 7 });
    h.failNextAdd = new Error('the queue refused the job');

    try {
      const resumed = checkProviderRecovery(t.db);
      await vi.advanceTimersByTimeAsync(1_000);
      await resumed;

      expect(h.tries).toBe(2);
      expect(h.queued).toEqual([
        {
          name: TASK_JOB_NAMES.ADVANCE_STEP,
          data: { taskId: TASK, userId: USER, stepId: 'fan-out', round: 0, epoch: 8 },
        },
      ]);
      expect(t.task()).toMatchObject({
        status: 'running',
        allowanceAutoResumeCount: 1,
        awaitingAllowanceProviderId: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes it and queues its step while the system is normal', async () => {
    config('auto', 'normal');
    const t = setup();

    await checkProviderRecovery(t.db);

    expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject([
      { name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: TASK, stepId: 'fan-out' } },
    ]);
  });

  it('stamps the advance with the epoch the task stands at, so one a Retry or a re-drive left behind is dropped as stale', async () => {
    config('auto', 'normal');
    const t = setup();
    t.fake.patch(schema.tasks, TASK, { orchestrationEpoch: 7 });

    await checkProviderRecovery(t.db);

    expect(t.task()).toMatchObject({ status: 'running', orchestrationEpoch: 8 });
    expect(h.queued).toMatchObject([
      {
        name: TASK_JOB_NAMES.ADVANCE_STEP,
        data: { taskId: TASK, userId: USER, stepId: 'fan-out', round: 0, epoch: 8 },
      },
    ]);
  });

  it('keeps the epoch of each task it resumes in one poll apart', async () => {
    config('auto', 'normal');
    const t = setup();
    t.fake.patch(schema.tasks, TASK, { orchestrationEpoch: 7 });
    t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK, orchestrationEpoch: 11 });
    t.fake.insert(schema.taskSteps, {
      id: NEXT_ROW,
      taskId: NEXT_TASK,
      stepId: 'fan-out',
      round: 0,
      status: 'failed',
    });
    t.next.push({ ...t.armed, id: NEXT_TASK });

    await checkProviderRecovery(t.db);

    expect(h.queued).toMatchObject([
      { data: { taskId: TASK, epoch: 8 } },
      { data: { taskId: NEXT_TASK, epoch: 12 } },
    ]);
  });

  describe.each(['draining', 'maintenance'])('while the system is %s', (state) => {
    it('changes nothing, queues nothing and spends no attempt', async () => {
      config('auto', state);
      const t = setup();

      await checkProviderRecovery(t.db);

      expect(t.writes).toEqual([]);
      expect(h.queued).toEqual([]);
      expect(t.task()).toMatchObject({
        status: 'failed',
        allowanceAutoResumeCount: 0,
        awaitingAllowanceProviderId: PROVIDER,
        allowanceReplenishedAt: null,
      });
    });

    it('resumes it on a later poll once the system is normal again', async () => {
      config('auto', state);
      const t = setup();
      await checkProviderRecovery(t.db);
      expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });

      config('auto', 'normal');
      await checkProviderRecovery(t.db);

      expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
      expect(h.queued).toHaveLength(1);
    });

    it('still tells the person in notify mode, which resumes nothing', async () => {
      config('notify', state);
      const t = setup();

      await checkProviderRecovery(t.db);

      expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });
      expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
      expect(t.fake.rows(schema.taskEvents)).toMatchObject([
        { eventType: 'task.allowance_replenished' },
      ]);
      expect(h.queued).toEqual([]);
    });
  });
});

describe.each(['draining', 'maintenance'])(
  'the allowance auto-resume when the system turns %s after the early check',
  (state) => {
    it('changes nothing, queues nothing and spends no attempt', async () => {
      storedStates('normal', state);
      const t = setup();

      await checkProviderRecovery(t.db);

      expect(t.writes).toEqual([]);
      expect(h.queued).toEqual([]);
      expect(t.task()).toMatchObject({
        status: 'failed',
        allowanceAutoResumeCount: 0,
        awaitingAllowanceProviderId: PROVIDER,
        allowanceReplenishedAt: null,
      });
      expect(t.fake.rows(schema.taskEvents)).toEqual([]);
    });

    it('resumes it on a later poll once the system is normal again', async () => {
      storedStates('normal', state, 'normal', 'normal');
      const t = setup();
      await checkProviderRecovery(t.db);
      expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });

      await checkProviderRecovery(t.db);

      expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
      expect(h.queued).toHaveLength(1);
    });
  },
);

// The arm of a failed step rests on this: a mode it could not read arms as if unset, and the poller,
// which reads the mode itself on every tick, is what keeps such a row from acting.
describe('the allowance auto-resume while the watch mode is off', () => {
  it('changes nothing, queues nothing and tells no one', async () => {
    config('off', 'normal');
    const t = setup();

    await checkProviderRecovery(t.db);

    expect(t.writes).toEqual([]);
    expect(h.queued).toEqual([]);
    expect(t.task()).toMatchObject({
      status: 'failed',
      allowanceAutoResumeCount: 0,
      awaitingAllowanceProviderId: PROVIDER,
      allowanceReplenishedAt: null,
    });
    expect(t.fake.rows(schema.taskEvents)).toEqual([]);
  });

  it('resolves it on a later poll once the mode is back on', async () => {
    config('off', 'normal');
    const t = setup();
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();

    config('notify', 'normal');
    await checkProviderRecovery(t.db);

    expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { eventType: 'task.allowance_replenished' },
    ]);
  });
});

describe('the allowance auto-resume while revival is busy', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns on contention, keeps the watch armed and resumes on the next poll', async () => {
    config('auto', 'normal');
    const t = setup();
    const busy = new RevivalBusy(new Error('lock held'));
    vi.spyOn(stepReset, 'autoResumeFailedStep').mockRejectedValueOnce(busy);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await checkProviderRecovery(t.db);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, providerId: PROVIDER, err: busy }),
      expect.any(String),
    );
    expect(error).not.toHaveBeenCalled();
    expect(t.task()).toMatchObject({
      status: 'failed',
      awaitingAllowanceProviderId: PROVIDER,
      allowanceAutoResumeCount: 0,
    });
    expect(h.queued).toEqual([]);
    await checkProviderRecovery(t.db);
    expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toHaveLength(1);
  });

  it('logs an unrelated failure at error level even when its words match a busy revival', async () => {
    config('auto', 'normal');
    const t = setup();
    const failure = new Error(new RevivalBusy(null).message);
    vi.spyOn(stepReset, 'autoResumeFailedStep').mockRejectedValueOnce(failure);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await checkProviderRecovery(t.db);
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, err: failure }),
      expect.any(String),
    );
  });
});

describe('the allowance auto-resume when the stored state cannot be read', () => {
  const down = new Error('redis went away');
  afterEach(() => vi.restoreAllMocks());

  it('holds the task it cannot read the state for, warns, and goes on to resume the next armed task', async () => {
    // The early read for TASK rejects (held); NEXT_TASK reads normal early and under the fence.
    storedStates(down, 'normal', 'normal');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const t = setup();
    t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK });
    t.fake.insert(schema.taskSteps, {
      id: NEXT_ROW,
      taskId: NEXT_TASK,
      stepId: 'fan-out',
      round: 0,
      status: 'failed',
    });
    t.next.push({ ...t.armed, id: NEXT_TASK });

    await checkProviderRecovery(t.db);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, err: expect.any(Error) }),
      expect.any(String),
    );
    expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });
    expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject([
      { name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: NEXT_TASK } },
    ]);
  });

  it('holds a recovered task and says the state is unreadable when the config store is unavailable', async () => {
    storedStates(new ConfigUnavailableError('getFresh'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const t = setup();

    await checkProviderRecovery(t.db);

    expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });
    expect(h.queued).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, providerId: PROVIDER, state: 'unreadable' }),
      'provider recovered; auto-resume held: the maintenance state cannot be read',
    );
    expect(info).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('auto-resume held while the system drains'),
    );
  });

  describe('under the fence', () => {
    it('leaves the task failed with its watch armed and goes on to resume the next armed task', async () => {
      storedStates('normal', down, 'normal', 'normal');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const t = setup();
      t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK });
      t.fake.insert(schema.taskSteps, {
        id: NEXT_ROW,
        taskId: NEXT_TASK,
        stepId: 'fan-out',
        round: 0,
        status: 'failed',
      });
      t.next.push({ ...t.armed, id: NEXT_TASK });

      await checkProviderRecovery(t.db);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: TASK,
          providerId: PROVIDER,
          err: expect.objectContaining({ name: 'MaintenanceStateUnreadable' }),
        }),
        expect.any(String),
      );
      expect(t.task()).toMatchObject({
        status: 'failed',
        allowanceAutoResumeCount: 0,
        awaitingAllowanceProviderId: PROVIDER,
        allowanceReplenishedAt: null,
      });
      expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
      expect(h.queued).toMatchObject([
        { name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: NEXT_TASK } },
      ]);
      expect(t.fake.rows(schema.taskEvents)).toMatchObject([
        { taskId: NEXT_TASK, eventType: 'task.auto_resumed' },
      ]);
    });

    it('resumes it on a later poll once the state can be read again', async () => {
      storedStates('normal', down, 'normal', 'normal');
      const t = setup();
      await checkProviderRecovery(t.db);
      expect(t.task()).toMatchObject({ status: 'failed', allowanceAutoResumeCount: 0 });

      await checkProviderRecovery(t.db);

      expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
      expect(h.queued).toHaveLength(1);
    });
  });
});

describe('the allowance auto-resume when the epoch of the re-opened task cannot be read', () => {
  afterEach(() => vi.restoreAllMocks());
  const unreadable = new Error('connection terminated unexpectedly');
  const epochOf = (job: { data: unknown } | undefined) =>
    (job?.data as { epoch?: number } | undefined)?.epoch;

  /** The poller's db, with the read of a task's row failing for the first `fails` reads. The re-open
   *  has committed by then, so a throw there would lose the advance the task is waiting for. */
  function epochUnreadable(t: ReturnType<typeof setup>, fails: number): Database {
    let left = fails;
    return {
      ...t.db,
      query: {
        ...t.db.query,
        tasks: {
          ...t.db.query.tasks,
          findFirst: async (opts: unknown) => {
            if (left-- > 0) throw unreadable;
            return (t.db.query.tasks.findFirst as (o: unknown) => Promise<unknown>)(opts);
          },
        },
      },
    } as unknown as Database;
  }

  it('uses the returned epoch even when a later read would fail', async () => {
    config('auto', 'normal');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = setup();

    await checkProviderRecovery(epochUnreadable(t, 1));

    expect(t.task(), 'the task was re-opened').toMatchObject({
      status: 'running',
      allowanceAutoResumeCount: 1,
    });
    expect(h.queued, 'and its advance was queued').toMatchObject([
      {
        name: TASK_JOB_NAMES.ADVANCE_STEP,
        data: { taskId: TASK, userId: USER, stepId: 'fan-out', round: 0 },
      },
    ]);
    expect(epochOf(h.queued[0]), 'the committed epoch is always carried').toBe(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error, 'the failed read is no failed recovery').not.toHaveBeenCalled();
  });

  it('stamps the next task it resumes with its own epoch', async () => {
    config('auto', 'normal');
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const t = setup();
    t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK, orchestrationEpoch: 11 });
    t.fake.insert(schema.taskSteps, {
      id: NEXT_ROW,
      taskId: NEXT_TASK,
      stepId: 'fan-out',
      round: 0,
      status: 'failed',
    });
    t.next.push({ ...t.armed, id: NEXT_TASK });

    await checkProviderRecovery(epochUnreadable(t, 1));

    expect(h.queued).toHaveLength(2);
    expect(h.queued[0]).toMatchObject({ data: { taskId: TASK } });
    expect(epochOf(h.queued[0])).toBe(1);
    expect(h.queued[1]).toMatchObject({ data: { taskId: NEXT_TASK, epoch: 12 } });
  });
});

describe('the allowance auto-resume when resuming one task throws', () => {
  afterEach(() => vi.restoreAllMocks());

  it('leaves the task failed with its watch armed and goes on to resume the next armed task', async () => {
    config('auto', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = setup();
    t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK });
    t.fake.insert(schema.taskSteps, {
      id: NEXT_ROW,
      taskId: NEXT_TASK,
      stepId: 'fan-out',
      round: 0,
      status: 'failed',
    });
    t.next.push({ ...t.armed, id: NEXT_TASK });
    const dropped = new Error('connection terminated unexpectedly');
    let broken = true;
    t.fake.hooks.beforeUpdate = (table) => {
      if (broken && table === schema.taskSteps) {
        broken = false;
        throw dropped;
      }
    };

    await checkProviderRecovery(t.db);

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, providerId: PROVIDER, err: dropped }),
      expect.any(String),
    );
    expect(t.task()).toMatchObject({
      status: 'failed',
      allowanceAutoResumeCount: 0,
      awaitingAllowanceProviderId: PROVIDER,
      allowanceReplenishedAt: null,
    });
    expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject([
      { name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: NEXT_TASK } },
    ]);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { taskId: NEXT_TASK, eventType: 'task.auto_resumed' },
    ]);
  });
});

describe('the provider recovery when one armed task fails on its own writes', () => {
  afterEach(() => vi.restoreAllMocks());
  const dropped = new Error('connection terminated unexpectedly');

  /** Two armed tasks. `first` changes the one handled first; the second is the one that must still be handled. */
  function twoTasks(first: Record<string, unknown> = {}) {
    const t = setup();
    t.fake.insert(schema.tasks, { ...t.task(), id: NEXT_TASK });
    t.fake.insert(schema.taskSteps, {
      id: NEXT_ROW,
      taskId: NEXT_TASK,
      stepId: 'fan-out',
      round: 0,
      status: 'failed',
    });
    t.next.push({ ...t.armed, id: NEXT_TASK });
    Object.assign(t.armed, first);
    return t;
  }
  /** Fails the first write to `table` and no other. */
  function breakOnce(
    t: ReturnType<typeof setup>,
    hook: 'beforeInsert' | 'beforeUpdate',
    table: PgTable,
  ) {
    let broken = true;
    t.fake.hooks[hook] = (written) => {
      if (broken && written === table) {
        broken = false;
        throw dropped;
      }
    };
  }
  const expectLogged = (error: unknown) => {
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, providerId: PROVIDER, err: dropped }),
      expect.any(String),
    );
  };
  const advanceOfNext = [{ name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: NEXT_TASK } }];

  it('goes on to the next armed task when the notify stamp of one cannot be written', async () => {
    config('notify', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = twoTasks();
    breakOnce(t, 'beforeUpdate', schema.tasks);

    await checkProviderRecovery(t.db);

    expectLogged(error);
    expect(t.task().allowanceReplenishedAt).toBeNull();
    expect(t.task(NEXT_TASK).allowanceReplenishedAt).toBeInstanceOf(Date);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { taskId: NEXT_TASK, eventType: 'task.allowance_replenished' },
    ]);
  });

  it('goes on to the next armed task when the notify event of one cannot be written', async () => {
    config('notify', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = twoTasks();
    breakOnce(t, 'beforeInsert', schema.taskEvents);

    await checkProviderRecovery(t.db);

    expectLogged(error);
    expect(t.task(NEXT_TASK).allowanceReplenishedAt).toBeInstanceOf(Date);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { taskId: NEXT_TASK, eventType: 'task.allowance_replenished' },
    ]);
  });

  it('goes on to the next armed task when the queue exhausts retries of the advance of a resumed one', async () => {
    config('auto', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = twoTasks();
    h.failNextAdd = dropped;
    h.refusals = 3;

    await checkProviderRecovery(t.db);

    expectLogged(error);
    expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject(advanceOfNext);
  });

  it('goes on to the next armed task when the watch of one that never cleared cannot be dropped', async () => {
    config('auto', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = twoTasks({ reason: 'server_error', since: null });
    breakOnce(t, 'beforeUpdate', schema.tasks);

    await checkProviderRecovery(t.db);

    expectLogged(error);
    expect(t.task()).toMatchObject({ awaitingAllowanceProviderId: PROVIDER });
    expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject(advanceOfNext);
  });

  it('goes on to the next armed task when the backfilled reset of one cannot be saved', async () => {
    config('auto', 'normal');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const t = twoTasks({ resetAt: null, since: new Date(Date.now() - 60_000) });
    t.fake.insert(schema.usageWindowSnapshots, {
      providerId: PROVIDER,
      userId: USER,
      providerName: 'claude-code',
      status: 'ok',
      fetchedAt: new Date(),
      fiveHourPct: 95,
      fiveHourResetAt: new Date(Date.now() + 3_600_000),
    });
    breakOnce(t, 'beforeUpdate', schema.tasks);

    await checkProviderRecovery(t.db);

    expectLogged(error);
    expect(t.task()).toMatchObject({ allowanceResetAt: expect.any(Date) });
    expect(t.task(NEXT_TASK)).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toMatchObject(advanceOfNext);
  });
});

describe('the usage ticks when the config store is unavailable', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A database and a fetch that fail the test on first touch. */
  function untouched() {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch touched'));
    const db = new Proxy(
      {},
      {
        get(_target, prop) {
          throw new Error(`db touched: ${String(prop)}`);
        },
      },
    ) as unknown as Database;
    return { db, fetchSpy };
  }

  it('skips checkProviderRecovery with a warning when its first read rejects', async () => {
    vi.spyOn(configService, 'get').mockRejectedValue(new ConfigUnavailableError('get'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { db, fetchSpy } = untouched();

    await expect(checkProviderRecovery(db)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ConfigUnavailableError) }),
      expect.any(String),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips runUsagePollTick with a warning when its first read rejects', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ConfigUnavailableError('get'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { db, fetchSpy } = untouched();

    await expect(runUsagePollTick(db)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ConfigUnavailableError) }),
      expect.any(String),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still rejects checkProviderRecovery on any other error', async () => {
    const boom = new Error('ConfigService not initialized');
    vi.spyOn(configService, 'get').mockRejectedValue(boom);
    await expect(checkProviderRecovery(untouched().db)).rejects.toBe(boom);
  });

  it('still rejects runUsagePollTick on any other error', async () => {
    const boom = new Error('ConfigService not initialized');
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(boom);
    await expect(runUsagePollTick(untouched().db)).rejects.toBe(boom);
  });
});

describe('T594 M1: a recovered allowance survives revival refusals', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['plan_sequence', 'plan_build'])(
    'keeps the watch armed through an open %s and resumes on the next pass after it ends',
    async (type) => {
      config('auto', 'normal');
      const t = setup();
      t.fake.patch(schema.tasks, TASK, { type: 'plan_sequence' });
      t.fake.insert(schema.tasks, {
        id: NEXT_TASK,
        userId: USER,
        repositoryId: REPO,
        type,
        status: 'running',
      });
      await checkProviderRecovery(t.db);
      await checkProviderRecovery(t.db);
      expect(t.task()).toMatchObject({
        status: 'failed',
        awaitingAllowanceProviderId: PROVIDER,
        awaitingProviderSince: t.armed.since,
        allowanceReplenishedAt: null,
        allowanceAutoResumeCount: 0,
      });
      expect(t.fake.rows(schema.taskSteps)[0]?.status).toBe('failed');
      expect(h.queued).toEqual([]);
      expect(t.fake.rows(schema.taskEvents)).toEqual([]);
      t.fake.patch(schema.tasks, NEXT_TASK, { status: 'completed' });
      await checkProviderRecovery(t.db);
      expect(t.task()).toMatchObject({
        status: 'running',
        allowanceAutoResumeCount: 1,
        awaitingAllowanceProviderId: null,
      });
      expect(h.queued).toMatchObject([
        { name: TASK_JOB_NAMES.ADVANCE_STEP, data: { taskId: TASK } },
      ]);
    },
  );
  it('keeps the watch armed through a root claim and resumes when it clears', async () => {
    config('auto', 'normal');
    const t = setup();
    t.fake.patch(schema.repositories, REPO, {
      rootClaimedAt: new Date(),
      rootClaimKind: 'rebuild',
    });
    await checkProviderRecovery(t.db);
    await checkProviderRecovery(t.db);
    expect(t.task()).toMatchObject({
      status: 'failed',
      awaitingAllowanceProviderId: PROVIDER,
      allowanceReplenishedAt: null,
      allowanceAutoResumeCount: 0,
    });
    expect(h.queued).toEqual([]);
    t.fake.patch(schema.repositories, REPO, { rootClaimedAt: null });
    await checkProviderRecovery(t.db);
    expect(t.task()).toMatchObject({ status: 'running', allowanceAutoResumeCount: 1 });
    expect(h.queued).toHaveLength(1);
  });
});

describe('allowance reset backfill from stored windows', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['error', 'needs_reconnect', 'ok'])('uses only ok snapshots (%s)', async (status) => {
    config('notify', 'normal');
    const t = setup();
    t.armed.resetAt = null;
    t.armed.since = new Date(Date.now() - 60_000);
    t.fake.patch(schema.tasks, TASK, { allowanceResetAt: null });
    t.fake.insert(schema.usageWindowSnapshots, {
      providerId: PROVIDER,
      userId: USER,
      providerName: 'claude-code',
      status,
      fetchedAt: new Date(),
      fiveHourPct: 100,
      fiveHourResetAt: new Date(t.armed.since.getTime() + 1),
    });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt != null).toBe(status === 'ok');
    if (status !== 'ok') {
      expect(t.task().allowanceResetAt).toBeNull();
      expect(t.fake.rows(schema.taskEvents)).toEqual([]);
    }
  });
});

it.each([10, 100])(
  'stale ok snapshots cannot backfill resets or recover via percentage (%s)',
  async (pct) => {
    config('notify', 'normal');
    const t = setup();
    t.armed.resetAt = null;
    t.armed.since = new Date(Date.now() - 60_000);
    t.fake.patch(schema.tasks, TASK, { allowanceResetAt: null });
    t.fake.insert(schema.usageWindowSnapshots, {
      providerId: PROVIDER,
      userId: USER,
      providerName: 'claude-code',
      status: 'ok',
      fetchedAt: new Date(Date.now() - 13 * 60_000 - 1),
      fiveHourPct: pct,
      fiveHourResetAt: new Date(0),
    });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
    expect(t.task().allowanceResetAt).toBeNull();
    expect(t.fake.rows(schema.taskEvents)).toEqual([]);
  },
);

describe('allowance recovery counts only evidence about the refused limit', () => {
  afterEach(() => vi.restoreAllMocks());

  const ago = (ms: number) => new Date(Date.now() - ms);

  function refused(refusal: string, since = ago(120_000)) {
    config('notify', 'normal');
    const t = setup();
    t.armed.since = since;
    t.armed.resetAt = null;
    t.fake.patch(schema.tasks, TASK, { awaitingProviderSince: since, allowanceResetAt: null });
    t.fake.insert(schema.cliInvocations, {
      taskId: TASK,
      taskStepId: ROW,
      cliProviderId: PROVIDER,
      errorMessage: `${PROVIDER_FATAL_HEADLINES.rate_limit}: (${refusal})`,
      endedAt: since,
      supersededAt: null,
    });
    const read = (windows: Record<string, unknown>, fetchedAt = new Date()) =>
      t.fake.insert(schema.usageWindowSnapshots, {
        providerId: PROVIDER,
        userId: USER,
        providerName: 'claude-code',
        status: 'ok',
        fetchedAt,
        ...windows,
      });
    const events = () => t.fake.rows(schema.taskEvents).map((e) => e.eventType);
    return { ...t, read, events };
  }

  it('C1 ignores a reading fetched before the refusal', async () => {
    const t = refused('LLM blocked by rate limit (seven_day, no reset time reported)', ago(60_000));
    t.read({ sevenDayPct: 40 }, ago(120_000));
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
  });

  it('C2 recovers on a newer reading that shows the refused limit', async () => {
    const t = refused('LLM blocked by rate limit (seven_day, no reset time reported)');
    t.read({ sevenDayPct: 5 });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { eventType: 'task.allowance_replenished', payload: { via: 'usage_dropped' } },
    ]);
  });

  it('C3 waits, and says so once, when the refusal names no limit', async () => {
    const t = refused("You've hit your limit");
    t.read({ sevenDayPct: 40 });
    await checkProviderRecovery(t.db);
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
    expect(t.events()).toEqual(['task.allowance_waiting']);
  });

  it('C4 ignores a reading without the refused window', async () => {
    const t = refused('LLM blocked by rate limit (five_hour, no reset time reported)');
    t.read({ sevenDayPct: 40 });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
  });

  it('C5 does not let another window reset stand in for the refused limit', async () => {
    const t = refused(
      'LLM blocked by rate limit (seven_day_opus, no reset time reported)',
      ago(3_600_000),
    );
    t.read({ fiveHourPct: 100, fiveHourResetAt: ago(60_000) });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
  });

  it('C7 judges the awaited provider refusal, not a later one of another provider', async () => {
    const since = ago(120_000);
    const t = refused('LLM blocked by rate limit (seven_day, no reset time reported)', since);
    t.fake.insert(schema.cliInvocations, {
      taskId: TASK,
      taskStepId: ROW,
      cliProviderId: '00000000-0000-4000-8000-0000000000b2',
      errorMessage: `${PROVIDER_FATAL_HEADLINES.rate_limit}: (You've hit your usage limit)`,
      endedAt: new Date(since.getTime() + 1_000),
      supersededAt: null,
    });
    t.read({ sevenDayPct: 5 });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
  });

  it('C8 takes no usage window reset for an overage refusal', async () => {
    const collector = createStreamJsonCollector();
    collector.onChunk(
      `${JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          overageStatus: 'rejected',
          overageDisabledReason: 'org_level_disabled',
          isUsingOverage: true,
        },
      })}\n`,
    );
    const t = refused(collector.getNoResultReason()!, ago(600_000));
    t.read({ fiveHourPct: 100, fiveHourResetAt: ago(60_000) });
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
  });

  it('C9 counts a reading taken after the refusal ended, though before the watch armed', async () => {
    const t = refused(
      'LLM blocked by rate limit (five_hour, no reset time reported)',
      ago(600_000),
    );
    t.armed.since = ago(60_000);
    t.read({ fiveHourPct: 5 }, ago(300_000));
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
  });

  it('C10 says once that it cannot judge when no reading ever follows the refusal', async () => {
    const t = refused(
      'LLM blocked by rate limit (five_hour, no reset time reported)',
      ago(1_200_000),
    );
    await checkProviderRecovery(t.db);
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeNull();
    expect(t.events()).toEqual(['task.allowance_waiting']);
  });

  it('C11 says nothing while the first reading after the refusal is still due', async () => {
    const t = refused('LLM blocked by rate limit (five_hour, no reset time reported)', ago(60_000));
    await checkProviderRecovery(t.db);
    expect(t.events()).toEqual([]);
  });

  it('C6 recovers once the reset the refusal stated has passed, with no reading', async () => {
    const t = refused(
      `LLM blocked by rate limit (five_hour, resets ${ago(60_000).toISOString()})`,
      ago(3_600_000),
    );
    await checkProviderRecovery(t.db);
    expect(t.task().allowanceReplenishedAt).toBeInstanceOf(Date);
    expect(t.fake.rows(schema.taskEvents)).toMatchObject([
      { eventType: 'task.allowance_replenished', payload: { via: 'reset' } },
    ]);
  });
});
