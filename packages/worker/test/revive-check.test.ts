import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database, DbTx } from '@haive/database';
import { ConfigUnavailableError, configService, logger } from '@haive/shared';
import {
  admitReopen,
  holdsNewWork,
  readMaintenanceState,
  withClaimRevival,
} from '../src/queues/_revive-check.js';
import {
  assertClaimRevivalPrepared,
  ClaimRevivalRaced,
  withClaimRevival as withSharedClaimRevival,
} from '@haive/shared/task-claims';

const TASK = '00000000-0000-4000-8000-000000000001';

/** A transaction that records what a check sends it, in order, and refuses every write. */
function setup(taskStatus: string | null = 'failed') {
  const log: string[] = [];
  const refuse = (what: string) => () => {
    log.push(what);
    throw new Error(`a reopen check never sends ${what}`);
  };
  const tx = {
    execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
      if (!new PgDialect().sqlToQuery(query).sql.startsWith('SET LOCAL '))
        log.push('takes the fence');
    },
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            log.push('reads the task');
            return taskStatus ? [{ status: taskStatus }] : [];
          },
        }),
      }),
    }),
    update: refuse('an update'),
    insert: refuse('an insert'),
    delete: refuse('a delete'),
  };
  /** What the state read answers: a stored value, or an Error that fails the read. */
  const stored = (value: string | null | Error) =>
    vi.spyOn(configService, 'getFresh').mockImplementation(async () => {
      log.push('reads the state');
      if (value instanceof Error) throw value;
      return value;
    });
  return { tx: tx as unknown as DbTx, log, stored };
}

afterEach(() => vi.restoreAllMocks());

describe('admitReopen, the read under the fence', () => {
  it('takes the fence, reads the state under it, and reads nothing else while it is normal', async () => {
    const t = setup();
    t.stored('normal');

    await expect(admitReopen(t.tx, TASK)).resolves.toEqual({ held: false, state: 'normal' });

    expect(t.log).toEqual(['takes the fence', 'reads the state']);
  });

  it('admits when no state is stored, and reports no hold', async () => {
    const t = setup();
    t.stored(null);

    await expect(admitReopen(t.tx, TASK)).resolves.toEqual({ held: false, state: 'normal' });
  });

  it.each(['draining', 'maintenance'])(
    'refuses a failed task while the system is %s',
    async (state) => {
      const t = setup('failed');
      t.stored(state);

      await expect(admitReopen(t.tx, TASK)).rejects.toMatchObject({ name: 'NewWorkHeld', state });

      expect(t.log).toEqual(['takes the fence', 'reads the state', 'reads the task']);
    },
  );

  it.each(['draining', 'maintenance'])(
    'admits a task that is not failed while the system is %s, and reports the hold',
    async (state) => {
      const t = setup('running');
      t.stored(state);

      await expect(admitReopen(t.tx, TASK)).resolves.toEqual({ held: true, state });

      expect(t.log).toEqual(['takes the fence', 'reads the state', 'reads the task']);
    },
  );

  it('reports no hold for a task that is not failed while the system is normal', async () => {
    const t = setup('running');
    t.stored('normal');

    await expect(admitReopen(t.tx, TASK)).resolves.toEqual({ held: false, state: 'normal' });
  });

  it.each(['failed', 'running'])(
    'throws, with no task read and nothing written, when the state of a %s task cannot be read',
    async (status) => {
      const t = setup(status);
      const down = new Error('redis went away');
      t.stored(down);

      await expect(admitReopen(t.tx, TASK)).rejects.toMatchObject({
        name: 'MaintenanceStateUnreadable',
        cause: down,
      });

      expect(t.log).toEqual(['takes the fence', 'reads the state']);
    },
  );
});

describe('readMaintenanceState, the early checks outside the fence', () => {
  it('answers the stored state', async () => {
    setup().stored('draining');

    await expect(readMaintenanceState(TASK)).resolves.toBe('draining');
  });

  it('answers unreadable and warns when the state cannot be read', async () => {
    setup().stored(new Error('redis went away'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(readMaintenanceState(TASK)).resolves.toBe('unreadable');

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, err: expect.any(Error) }),
      expect.any(String),
    );
  });

  it('answers unreadable and warns when the config store is unavailable', async () => {
    setup().stored(new ConfigUnavailableError('get'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(readMaintenanceState(TASK)).resolves.toBe('unreadable');

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, err: expect.any(ConfigUnavailableError) }),
      'maintenance state unreadable; treated as held',
    );
  });
});

describe('holdsNewWork', () => {
  it.each([
    ['unreadable', true],
    ['draining', true],
    ['maintenance', true],
    ['normal', false],
  ] as const)('answers %s as %s', (state, held) => {
    expect(holdsNewWork(state)).toBe(held);
  });
});

describe('unreadable revival state', () => {
  it('holds every rejected read, including an unexpected store error', async () => {
    vi.spyOn(configService, 'getFresh').mockRejectedValue(new Error('unexpected store error'));
    expect(await readMaintenanceState(TASK)).toBe('unreadable');
  });
});

it('leaves a nested first claim revival race for its transaction owner to retry', async () => {
  const raced = new ClaimRevivalRaced(TASK);
  const work = vi.fn(async () => {
    throw raced;
  });
  const tx: Record<string, unknown> = {
    query: {
      tasks: {
        findFirst: vi.fn(async () => ({
          type: 'workflow',
          repositoryId: 'repo',
          status: 'running',
        })),
      },
      taskClaims: { findFirst: vi.fn(async () => undefined) },
    },
  };
  tx.transaction = vi.fn(async (inner: (tx: DbTx) => Promise<unknown>) =>
    inner(tx as unknown as DbTx),
  );
  const owner = vi.fn(async (inner: (tx: DbTx) => Promise<unknown>) =>
    inner(tx as unknown as DbTx),
  );
  // The worker wrapper nested in a shared owner must hand the first race back unmapped, or
  // the owner never runs its forced retry.
  await expect(
    withSharedClaimRevival({ transaction: owner } as unknown as Database, TASK, (inner) =>
      withClaimRevival(inner, TASK, work),
    ),
  ).rejects.toBe(raced);
  expect(owner).toHaveBeenCalledTimes(2);
  expect(work).toHaveBeenCalledTimes(2);
  expect(raced.retryExhausted).toBe(true);
});

it('maps an exhausted claim revival race to the retryable busy hold', async () => {
  const tx = {
    query: { tasks: { findFirst: vi.fn(async () => undefined) } },
  };
  const transaction = vi.fn(async (work: (tx: DbTx) => Promise<unknown>) =>
    work(tx as unknown as DbTx),
  );
  const raced = new ClaimRevivalRaced(TASK);
  const work = vi.fn(async () => {
    throw raced;
  });
  await expect(
    withClaimRevival({ transaction } as unknown as Database, TASK, work),
  ).rejects.toMatchObject({ name: 'RevivalBusy', cause: raced });
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(work).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  'maps a 55P03 around claim revival, including the forced retry (%s)',
  async (retry) => {
    const busy = Object.assign(new Error('lock wait'), { code: '55P03' });
    const tx = {
      query: {
        tasks: {
          findFirst: vi.fn(async () => {
            if (!retry) throw busy;
            return { type: 'workflow', repositoryId: 'repo', status: 'running' };
          }),
        },
        taskClaims: {
          findFirst: vi.fn(async () => {
            throw busy;
          }),
        },
      },
    };
    const transaction = vi.fn(async (work: (tx: DbTx) => Promise<unknown>) =>
      work(tx as unknown as DbTx),
    );
    const work = vi.fn(async () => assertClaimRevivalPrepared(TASK));
    await expect(
      withClaimRevival({ transaction } as unknown as Database, TASK, work),
    ).rejects.toMatchObject({ name: 'RevivalBusy', cause: busy });
    expect(transaction).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(work).toHaveBeenCalledTimes(retry ? 1 : 0);
  },
);
