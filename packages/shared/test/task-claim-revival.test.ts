import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database, DbTx } from '@haive/database';
import {
  withTaskClaimRevival,
  withClaimRevival,
  assertClaimRevivalPrepared,
  ClaimRevivalRaced,
} from '../src/task-claim-revival.js';
import { configService } from '../src/config/config.service.js';

beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());
it.each(['running', 'waiting_form', 'waiting_cli', 'waiting_pr', 'queued'])(
  'a live %s answer takes no admission, creation, claims or repository locks',
  async (status) => {
    const execute = vi.fn(() => {
      throw new Error('unexpected lock');
    });
    const claimRead = vi.fn(async () => ({ repositoryId: 'repo', claimedAt: '2026-01-01' }));
    const gate = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    const tx = {
      query: {
        tasks: {
          findFirst: vi.fn(async () => ({ type: 'workflow', repositoryId: 'repo', status })),
        },
        taskClaims: { findFirst: claimRead },
        taskClaimReleases: { findFirst: vi.fn(async () => undefined) },
      },
      execute,
    };
    const work = vi.fn(async () => 'answered');
    expect(await withTaskClaimRevival(tx as unknown as DbTx, 'task', work)).toBe('answered');
    expect(work).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(claimRead).not.toHaveBeenCalled();
    // No release for the live tenure, so the ordinary answer never reads the switch.
    expect(gate).not.toHaveBeenCalled();
  },
);

function liveTx(released = false) {
  return {
    query: {
      tasks: {
        findFirst: vi.fn(async () => ({
          type: 'workflow',
          repositoryId: 'repo',
          status: 'running',
        })),
      },
      taskClaims: { findFirst: vi.fn(async () => undefined) },
      taskClaimReleases: {
        findFirst: vi.fn(async () => (released ? { holderTaskId: 'task' } : undefined)),
      },
    },
  };
}

it('marks a live fast path unprepared and the guard throws the dedicated race error', async () => {
  const tx = liveTx();
  await expect(
    withTaskClaimRevival(tx as unknown as DbTx, 'task', async () => {
      assertClaimRevivalPrepared('task');
    }),
  ).rejects.toMatchObject({ name: 'ClaimRevivalRaced', taskId: 'task' });
});

it('forced mode permits no-claim work, including nested helpers', async () => {
  const tx = liveTx();
  const work = vi.fn(async () =>
    withTaskClaimRevival(tx as unknown as DbTx, 'task', async () => {
      assertClaimRevivalPrepared('task');
      return 'revived';
    }),
  );
  await expect(withTaskClaimRevival(tx as unknown as DbTx, 'task', work, true)).resolves.toBe(
    'revived',
  );
  expect(tx.query.taskClaims.findFirst).toHaveBeenCalledOnce();
  expect(work).toHaveBeenCalledOnce();
});

it('the safety net throws for a live task with a released current tenure', async () => {
  const tx = liveTx(true);
  await expect(
    withTaskClaimRevival(tx as unknown as DbTx, 'task', async () => 'missed guard'),
  ).rejects.toMatchObject({ name: 'ClaimRevivalRaced', taskId: 'task' });
});

it('ordinary callback errors do not retry the transaction', async () => {
  const tx = liveTx();
  const db = {
    transaction: vi.fn(async (work: (tx: DbTx) => Promise<unknown>) => work(tx as unknown as DbTx)),
  };
  const error = new Error('refused');
  const work = vi.fn(async () => {
    throw error;
  });
  await expect(withClaimRevival(db as unknown as Database, 'task', work)).rejects.toBe(error);
  expect(db.transaction).toHaveBeenCalledOnce();
});

it('a second preparation race escapes after the single forced retry', async () => {
  const tx = liveTx();
  const db = {
    transaction: vi.fn(async (work: (tx: DbTx) => Promise<unknown>) => work(tx as unknown as DbTx)),
  };
  const raced = new ClaimRevivalRaced('task');
  const work = vi.fn(async () => {
    throw raced;
  });
  await expect(withClaimRevival(db as unknown as Database, 'task', work)).rejects.toBe(raced);
  expect(raced.retryExhausted).toBe(true);
  expect(db.transaction).toHaveBeenCalledTimes(2);
  expect(work).toHaveBeenCalledTimes(2);
});

it('nested transactions unwind to the owner before the single forced retry', async () => {
  const tx = liveTx();
  const sequence: string[] = [];
  let depth = 0;
  const transaction = vi.fn(async (work: (tx: DbTx) => Promise<unknown>) => {
    depth++;
    sequence.push(`begin ${depth}`);
    try {
      const result = await work(handle as unknown as DbTx);
      sequence.push(`commit ${depth}`);
      return result;
    } catch (error) {
      sequence.push(`rollback ${depth}`);
      throw error;
    } finally {
      depth--;
    }
  });
  const handle = { ...tx, transaction };
  const work = vi.fn(async (outer: DbTx) =>
    withClaimRevival(outer, 'task', async () => {
      assertClaimRevivalPrepared('task');
      return 'revived';
    }),
  );
  await expect(withClaimRevival(handle as unknown as Database, 'task', work)).resolves.toBe(
    'revived',
  );
  expect(work).toHaveBeenCalledTimes(2);
  expect(tx.query.taskClaims.findFirst).toHaveBeenCalledOnce();
  expect(sequence).toEqual([
    'begin 1',
    'begin 2',
    'rollback 2',
    'rollback 1',
    'begin 1',
    'begin 2',
    'commit 2',
    'commit 1',
  ]);
});

it('claims off skips the safety net for a released live tenure and runs the callback once', async () => {
  const gate = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  const tx = liveTx(true);
  const db = {
    transaction: vi.fn(async (work: (tx: DbTx) => Promise<unknown>) => work(tx as unknown as DbTx)),
  };
  const work = vi.fn(async () => 'answered');
  await expect(withClaimRevival(db as unknown as Database, 'task', work)).resolves.toBe('answered');
  expect(work).toHaveBeenCalledOnce();
  expect(db.transaction).toHaveBeenCalledOnce();
  expect(gate).toHaveBeenCalledOnce();
  expect(tx.query.taskClaimReleases.findFirst).toHaveBeenCalledOnce();
  expect(tx.query.taskClaims.findFirst).not.toHaveBeenCalled();
});
