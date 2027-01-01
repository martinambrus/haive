import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplyError } from 'ioredis';
import { DelayedError } from 'bullmq';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { schema } from '@haive/database';
import {
  CLI_EXEC_JOB_NAMES,
  CONFIG_KEYS,
  ConfigUnavailableError,
  configService,
} from '@haive/shared';

/** What the agent pool script answers: a free slot, or (`poolFull`) a pool with no room. */
let poolFull = false;
/** How many agents the task already runs, as the per-task cap counts them. */
let runningAgents = 0;
let budgetHeld = false;
let budgetUnreadable = false;
let budgetError: Error = new Error('usage unavailable');
let eventWriteFails = false;
let eventAckFails = false;
const budgetEvents = new Map<string, Record<string, unknown>>();
const insertEvent = vi.fn(async (value: Record<string, unknown>) => {
  if (eventWriteFails) throw new Error('event store unavailable');
  if (!budgetEvents.has(String(value.id))) budgetEvents.set(String(value.id), value);
  if (eventAckFails) throw new Error('event acknowledgement lost');
});
const fakeRedis = {
  hset: async () => 1,
  hdel: async () => 1,
  eval: async () => (poolFull ? [0, 99] : [1, 0]),
};

let processor!: (job: unknown, token?: string) => Promise<unknown>;
const findInvocation = vi.fn();

vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Worker: class {
    constructor(_queue: string, fn: typeof processor) {
      processor = fn;
    }
    on() {}
  },
}));
vi.mock('../../redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../redis.js')>()),
  getRedis: () => fakeRedis,
  getBullRedis: () => ({}),
}));
vi.mock('../../db.js', () => ({
  getDb: () => ({
    query: { cliInvocations: { findFirst: findInvocation } },
    insert: (table: unknown) => {
      expect(table).toBe(schema.taskEvents);
      return {
        values: (value: Record<string, unknown>) => ({
          onConflictDoNothing: () => insertEvent(value),
        }),
      };
    },
    select: () => ({
      from: (table: unknown) => {
        if (table === schema.cliInvocations && budgetUnreadable) throw budgetError;
        return {
          where: () =>
            Object.assign(Promise.resolve([{ n: runningAgents }]), {
              limit: async () => [
                {
                  pausedAt: null,
                  status: 'running',
                  budgetParkedAt: budgetHeld ? new Date() : null,
                  budgetTokenLimit: budgetUnreadable ? 10 : null,
                },
              ],
            }),
        };
      },
    }),
  }),
}));
vi.mock('../../sandbox/runtime-admission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sandbox/runtime-admission.js')>()),
  resolveAgentConcurrency: async () => 2,
}));

const { startCliExecWorker } = await import('./handlers.js');
const { DEFER_RETRY_WINDOW_MS } = await import('./defer-job.js');

const cue = (): ConfigUnavailableError => new ConfigUnavailableError('test');
const plain = (): Error => new Error('ConfigService not initialized');

const moveToDelayed = vi.fn(async () => undefined);
const job = () => ({
  name: CLI_EXEC_JOB_NAMES.INVOKE,
  id: '7',
  data: { taskId: 't', invocationId: 'inv-7' },
  moveToDelayed,
});

/** Every config read answers like an uninitialised store, except the one key under test. */
function readsFail(key: string, kind: 'getBoolean' | 'getNumber', err: Error): void {
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (k: string) => {
    if (kind === 'getBoolean' && k === key) throw err;
    if (k === CONFIG_KEYS.GLOBAL_PAUSE) return false;
    throw plain();
  });
  vi.spyOn(configService, 'getNumber').mockImplementation(async (k: string) => {
    if (kind === 'getNumber' && k === key) throw err;
    throw plain();
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  findInvocation.mockReset();
  moveToDelayed.mockReset();
  moveToDelayed.mockResolvedValue(undefined);
  poolFull = false;
  runningAgents = 0;
  budgetHeld = false;
  budgetUnreadable = false;
  budgetError = new Error('usage unavailable');
  eventWriteFails = false;
  eventAckFails = false;
  budgetEvents.clear();
  insertEvent.mockClear();
  readsFail('', 'getBoolean', plain());
  await startCliExecWorker();
});

describe('an unreadable config store holds a cli invocation instead of admitting it', () => {
  it('defers the job when the global pause switch cannot be read', async () => {
    readsFail(CONFIG_KEYS.GLOBAL_PAUSE, 'getBoolean', cue());
    await expect(processor(job(), 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it('defers the job when the per-task agent cap cannot be read', async () => {
    readsFail(CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 'getNumber', cue());
    await expect(processor(job(), 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it.each([
    [CONFIG_KEYS.GLOBAL_PAUSE, 'getBoolean'],
    [CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 'getNumber'],
  ] as const)('defers the job when Redis refuses the %s read', async (key, kind) => {
    readsFail(key, kind, new ReplyError('LOADING'));
    await expect(processor(job(), 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it('still runs the job when the pause switch read fails for any other reason', async () => {
    readsFail(CONFIG_KEYS.GLOBAL_PAUSE, 'getBoolean', plain());
    await processor(job(), 'tok');
    expect(findInvocation).toHaveBeenCalledTimes(1);
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('still runs the job when the cap read fails for any other reason', async () => {
    readsFail(CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 'getNumber', plain());
    await processor(job(), 'tok');
    expect(findInvocation).toHaveBeenCalledTimes(1);
    expect(moveToDelayed).not.toHaveBeenCalled();
  });
});

describe('a defer the store refuses is retried before the job is let through', () => {
  /** What Redis answers while it replays its dataset after a restart. */
  const loading = (): Error =>
    Object.assign(new Error('LOADING Redis is loading the dataset in memory'), {
      name: 'ReplyError',
    });

  const refuseDefers = (times: number): void => {
    for (let i = 0; i < times; i++) moveToDelayed.mockRejectedValueOnce(loading());
  };

  /** Starts the job under fake timers and settles it after `ms`, as the outcome rather than a throw. */
  async function runFor(ms: number): Promise<unknown> {
    const settled = processor(job(), 'tok').then(
      () => 'ran',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the job when the per-task cap cannot be read', async () => {
    readsFail(CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 'getNumber', cue());
    refuseDefers(2);

    expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it('holds the job when the pause switch cannot be read', async () => {
    readsFail(CONFIG_KEYS.GLOBAL_PAUSE, 'getBoolean', cue());
    refuseDefers(2);

    expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it('holds the job when its task is at the per-task cap', async () => {
    vi.spyOn(configService, 'getNumber').mockImplementation(async (k: string) => {
      if (k === CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK) return 1;
      throw plain();
    });
    runningAgents = 1;
    refuseDefers(2);

    expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it('holds the job when the agent pool is full', async () => {
    poolFull = true;
    refuseDefers(2);

    expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });

  it.each(['latched', 'unreadable'])(
    'fails retryably without entering the handler when a %s budget defer is refused for the whole window',
    async (state) => {
      budgetHeld = state === 'latched';
      budgetUnreadable = state === 'unreadable';
      moveToDelayed.mockRejectedValue(loading());
      expect(await runFor(DEFER_RETRY_WINDOW_MS + 5_000)).toMatchObject({
        name: 'TaskBudgetAdmissionError',
      });
      expect(findInvocation).not.toHaveBeenCalled();
    },
  );

  it('lets the job run once the store has refused the defer for the whole window', async () => {
    readsFail(CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 'getNumber', cue());
    moveToDelayed.mockRejectedValue(loading());

    expect(await runFor(DEFER_RETRY_WINDOW_MS + 5_000)).toBe('ran');
    expect(moveToDelayed).toHaveBeenCalledTimes(DEFER_RETRY_WINDOW_MS / 1_000 + 1);
    expect(findInvocation).toHaveBeenCalledTimes(1);
  });
});

describe('unreadable budget hold episodes', () => {
  function durableJob() {
    const queued = {
      ...job(),
      data: { taskId: 't', invocationId: 'inv-7' } as Record<string, unknown>,
      updateData: vi.fn(async (data: Record<string, unknown>) => {
        queued.data = data;
      }),
    };
    return queued;
  }
  async function held(queued: ReturnType<typeof durableJob>) {
    await expect(processor(queued, 'tok')).rejects.toBeInstanceOf(DelayedError);
  }
  it('records one event over persistent failing polls and durable redelivery', async () => {
    budgetUnreadable = true;
    const queued = durableJob();
    await held(queued);
    await held(queued);
    await held({ ...queued, data: JSON.parse(JSON.stringify(queued.data)) });
    expect(budgetEvents.size).toBe(1);
    expect([...budgetEvents.values()][0]).toMatchObject({
      taskId: 't',
      taskStepId: null,
      eventType: 'task.budget_unreadable',
      payload: { version: 1, invocationId: 'inv-7', error: 'usage unavailable' },
    });
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });
  it('starts a new episode only after successful admission', async () => {
    budgetUnreadable = true;
    const queued = durableJob();
    await held(queued);
    // Another reason to hold must not reset the budget episode.
    budgetHeld = true;
    budgetUnreadable = false;
    await held(queued);
    budgetHeld = false;
    await processor(queued, 'tok');
    expect(findInvocation).toHaveBeenCalledTimes(1);
    budgetUnreadable = true;
    await held(queued);
    await held(queued);
    expect(budgetEvents.size).toBe(2);
    expect(moveToDelayed).toHaveBeenCalledTimes(4);
  });
  it('records a second episode after a Codex login wait rewrites job data', async () => {
    const reserve = await import('./agent-reserve.js');
    vi.spyOn(reserve, 'markWaiting').mockResolvedValue(undefined);
    const credentials = await import('../../sandbox/codex-credentials.js');
    const runners = await import('../../sandbox/runner-activity.js');
    vi.spyOn(credentials, 'codexLoginWait').mockResolvedValue('checking');
    vi.spyOn(runners, 'whileTaskRunnersBusy').mockImplementation(async (_taskId, run) => run());
    const queued = durableJob();
    budgetUnreadable = true;
    await held(queued);
    const firstId = queued.data.budgetUnreadableEventId;
    expect(budgetEvents.size).toBe(1);

    budgetUnreadable = false;
    findInvocation.mockResolvedValue({
      id: 'inv-7',
      taskId: 't',
      task: { status: 'running' },
      cliProvider: { name: 'codex', id: 'provider', userId: 'owner' },
    });
    await held(queued);
    expect(queued.updateData).toHaveBeenCalledWith({ taskId: 't', invocationId: 'inv-7' });
    expect(queued.data.codexLoginDeferredAt).toEqual(expect.any(Number));
    expect(findInvocation).toHaveBeenCalledTimes(2);

    budgetUnreadable = true;
    await held(queued);
    await held(queued);
    expect(budgetEvents.size).toBe(2);
    expect(queued.data.budgetUnreadableEventId).not.toBe(firstId);
    expect(moveToDelayed).toHaveBeenCalledTimes(4);
    expect(findInvocation).toHaveBeenCalledTimes(2);
  });
  it('still defers and retries observation when the event store fails', async () => {
    budgetUnreadable = true;
    eventWriteFails = true;
    const queued = durableJob();
    await held(queued);
    expect(budgetEvents.size).toBe(0);
    eventWriteFails = false;
    await held(queued);
    await held(queued);
    expect(budgetEvents.size).toBe(1);
    expect(moveToDelayed).toHaveBeenCalledTimes(3);
    expect(findInvocation).not.toHaveBeenCalled();
  });
  it('does not duplicate an event whose commit acknowledgement was lost', async () => {
    budgetUnreadable = true;
    eventAckFails = true;
    const queued = durableJob();
    await held(queued);
    expect(budgetEvents.size).toBe(1);
    eventAckFails = false;
    await held(queued);
    expect(budgetEvents.size).toBe(1);
    expect(moveToDelayed).toHaveBeenCalledTimes(2);
    expect(findInvocation).not.toHaveBeenCalled();
  });
  it('still defers when job metadata cannot be persisted', async () => {
    budgetUnreadable = true;
    const queued = durableJob();
    queued.updateData.mockImplementation(async (data) => {
      queued.data = data;
      throw new Error('metadata unavailable');
    });
    await held(queued);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(findInvocation).not.toHaveBeenCalled();
    expect(queued.data.budgetUnreadableEventId).toBeUndefined();
    queued.updateData.mockImplementation(async (data) => {
      queued.data = data;
    });
    await held(queued);
    expect(budgetEvents.size).toBe(1);
  });
  it('stores safe error text rather than bound query values', async () => {
    budgetUnreadable = true;
    budgetError = new DrizzleQueryError('select $1', ['private-value'], new Error('private-value'));
    await held(durableJob());
    expect([...budgetEvents.values()][0]).toMatchObject({
      payload: { error: 'Database operation failed' },
    });
    expect(JSON.stringify([...budgetEvents.values()])).not.toContain('private-value');
  });
});
