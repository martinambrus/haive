import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const stamp = vi.hoisted(() => `tree:${'ab'.repeat(20)}`);
vi.mock('../src/build-stamp.js', () => ({ currentBuildStamp: () => stamp }));

import {
  StepSupersededError,
  insertOwnedRun,
  lockOwnedStep,
  updateOwnedStep,
  openPendingStep,
} from '../src/step-engine/step-ownership.js';

/** Values a drizzle condition binds, in order. */
function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) conditionValues(item, acc);
    return acc;
  }
  const obj = node as Record<string, unknown>;
  if ('value' in obj && 'encoder' in obj) acc.push(obj.value);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionValues(c, acc);
  return acc;
}

function mockDb(returned: unknown[]) {
  const seen: { set?: Record<string, unknown>; where?: unknown } = {};
  const db = {
    update: () => ({
      set: (patch: Record<string, unknown>) => {
        seen.set = patch;
        return {
          where: (cond: unknown) => {
            seen.where = cond;
            return { returning: async () => returned };
          },
        };
      },
    }),
  } as unknown as Database;
  return { db, seen };
}

describe('updateOwnedStep', () => {
  it('writes the row only while it is not pending, skipped or failed', async () => {
    const { db, seen } = mockDb([{ id: 'step1', status: 'failed' }]);
    const row = await updateOwnedStep(db, 'step1', { status: 'failed' });
    expect(row).toEqual({ id: 'step1', status: 'failed' });
    // A Stop fails the row without moving the task's epoch, so a pass must not finish over it.
    expect(conditionValues(seen.where)).toEqual(
      expect.arrayContaining(['step1', 'pending', 'skipped', 'failed']),
    );
    expect(seen.set).toMatchObject({ status: 'failed' });
    expect(seen.set?.updatedAt).toBeInstanceOf(Date);
  });

  it('throws StepSupersededError when a Retry or a Skip took the row', async () => {
    const { db } = mockDb([]);
    await expect(updateOwnedStep(db, 'step1', { status: 'failed' })).rejects.toBeInstanceOf(
      StepSupersededError,
    );
  });
});

function lockDb(returned: unknown[]) {
  const seen: { where?: unknown; strength?: unknown } = {};
  const db = {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          seen.where = cond;
          return {
            for: async (strength: unknown) => {
              seen.strength = strength;
              return returned;
            },
          };
        },
      }),
    }),
  } as unknown as Database;
  return { db, seen };
}

describe('lockOwnedStep', () => {
  it('locks the row for update only while it is not pending, skipped or failed', async () => {
    const { db, seen } = lockDb([{ id: 'step1' }]);
    expect(await lockOwnedStep(db, 'step1')).toBe(true);
    expect(seen.strength).toBe('update');
    expect(conditionValues(seen.where)).toEqual(
      expect.arrayContaining(['step1', 'pending', 'skipped', 'failed']),
    );
  });

  it('answers false once a Retry or a Skip took the row', async () => {
    const { db } = lockDb([]);
    expect(await lockOwnedStep(db, 'step1')).toBe(false);
  });
});

function runDb() {
  const inserted: Record<string, unknown>[] = [];
  const lock = lockDb([{ id: 'step1' }]);
  const tx = {
    select: lock.db.select,
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        returning: async () => {
          inserted.push(row);
          return [{ id: 'run1', ...row }];
        },
      }),
    }),
  };
  const db = {
    transaction: async <T>(fn: (handle: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as Database;
  return { db, inserted, seen: lock.seen };
}

describe('insertOwnedRun', () => {
  const values = { taskId: 'task1', taskStepId: 'step1', mode: 'cli', prompt: 'p' } as const;

  it.each(['dag_parallel', 'agent_mining'] as const)(
    'fences %s without conflicting with sibling foreign keys',
    async (mode) => {
      const { db, seen } = runDb();
      await insertOwnedRun(db, 'step1', { ...values, mode });
      expect(seen.strength).toBe('no key update');
    },
  );

  it('stamps the build on the run it records', async () => {
    const { db, inserted } = runDb();
    const run = await insertOwnedRun(db, 'step1', values);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.haiveBuild).toBe(stamp);
    expect(run.haiveBuild).toBe(stamp);
  });

  it('keeps the stamp whatever the caller passes', async () => {
    const { db, inserted } = runDb();
    await insertOwnedRun(db, 'step1', { ...values, haiveBuild: null });
    expect(inserted[0]!.haiveBuild).toBe(stamp);
  });
});

const previousUsage = {
  contextLeftPercent: 40,
  contextTokens: 120000,
  contextWindowSize: 200000,
  usageFiveHourPct: 25,
  usageSevenDayPct: 50,
  usageDailyPct: 75,
};
const noUsage = Object.fromEntries(Object.keys(previousUsage).map((key) => [key, null]));

describe('step usage stamp across attempts', () => {
  it.each(['done', 'failed', 'skipped'] as const)(
    'discards the first stamp when a reopened step finishes %s without figures',
    async (status) => {
      const row = { id: 'step1', status: 'done', ...previousUsage };
      const db = {
        update: () => ({
          set: (patch: Record<string, unknown>) => ({
            where: () => ({
              returning: async () => {
                Object.assign(row, patch);
                return [{ ...row }];
              },
            }),
          }),
        }),
      } as unknown as Database;
      // Retry / Resume reuse the same row; a deterministic completion or failure has no
      // measurement writer to replace the first attempt's figures.
      await updateOwnedStep(db, row.id, { status: 'running', endedAt: null });
      await updateOwnedStep(db, row.id, { status, endedAt: new Date() });
      expect(row).toMatchObject(noUsage);
    },
  );

  it.each(['failed', 'skipped'] as const)(
    'discards the old stamp when a pending attempt finishes %s before it is claimed',
    async (status) => {
      const { db, seen } = mockDb([{ id: 'step1', status }]);
      await openPendingStep(db, 'task1', null, 'step1', { status, endedAt: new Date() });
      expect(seen.set).toMatchObject(noUsage);
    },
  );
});

describe('non-terminal step writes preserve the frozen usage columns', () => {
  it.each([{ status: 'running' } as const, { warningMessage: 'a warning' }])(
    'keeps all six columns for %j',
    async (patch) => {
      const { db, seen } = mockDb([{ id: 'step1', ...previousUsage }]);
      await updateOwnedStep(db, 'step1', patch);
      expect({ ...previousUsage, ...seen.set }).toMatchObject(previousUsage);
      for (const key of Object.keys(previousUsage)) expect(seen.set).not.toHaveProperty(key);
    },
  );
});

describe('delivery finalization uses the existing ownership transaction', () => {
  it('refuses a stale generation before inserting any delivery evidence', async () => {
    const { db: base, seen } = mockDb([]);
    const insert = vi.fn();
    const db = {
      ...base,
      insert,
      transaction: async (run: any) => run(base),
    } as unknown as Database;
    await expect(updateOwnedStep(db, 'step1', { status: 'done' }, 7)).rejects.toBeInstanceOf(
      StepSupersededError,
    );
    expect(conditionValues(seen.where)).toContain(7);
    expect(insert).not.toHaveBeenCalled();
  });
  it('does not commit the done transition when its delivery insert fails', async () => {
    let committed = false;
    const row = {
      id: 'step1',
      taskId: 'task1',
      stepId: '10-gate-3-commit',
      rerunGeneration: 7,
      round: 0,
      output: { committed: false },
      endedAt: new Date(),
    };
    const { db: base } = mockDb([row]);
    const tx = {
      ...base,
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => {
            throw new Error('transport failed');
          },
        }),
      }),
    };
    const db = {
      transaction: async (run: any) => {
        const result = await run(tx);
        committed = true;
        return result;
      },
    } as unknown as Database;
    const { unknownDelivery } = await import('@haive/shared/delivered-size');
    await expect(
      updateOwnedStep(
        db,
        row.id,
        { status: 'done' },
        7,
        unknownDelivery({ taskId: 'task1', taskStepId: 'step1', generation: 7, round: 0 }),
      ),
    ).rejects.toThrow('transport failed');
    expect(committed).toBe(false);
  });
});
