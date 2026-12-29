import { schema, type Database } from '@haive/database';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { expect, it } from 'vitest';
import { claimReplay, inspectReplay, recordReplayExit } from './_browser-base-claim.js';

// Compile the ownership checks and event queries without a PostgreSQL connection.
function replayPass() {
  const writes: unknown[][] = [];
  const reads: unknown[][] = [];
  const db = drizzle(
    async (sql, params) => {
      if (sql.startsWith('insert into "task_events"')) {
        writes.push(params);
        return { rows: [] };
      }
      if (!sql.includes('from "task_events"')) return { rows: [['owned']] };
      reads.push(params);
      if (params.includes('task.running')) return { rows: [['start']] };
      if (
        params.includes('browser.base_replay_finished') &&
        params.includes('start') &&
        params.includes('skipped') &&
        // A query scoped to one step row would miss a skip written by another.
        !params.includes('step') &&
        !params.includes('later') &&
        writes.length
      )
        return { rows: [['existing']] };
      return { rows: [] };
    },
    { schema },
  );
  const ctx = {
    taskId: 'task',
    taskStepId: 'step',
    userId: 'user',
    round: 1,
    rerunGeneration: 0,
    epoch: 2,
    db: Object.assign(db, {
      transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    }) as unknown as Database,
  };
  return { ctx, writes, reads };
}

it('writes an inconclusive Activity event without an attempt or a claim', async () => {
  const { ctx, writes } = replayPass();
  const result = { kind: 'inconclusive', reason: 'original failure not confirmed' } as const;
  await recordReplayExit(ctx, result);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('browser.base_replay_finished');
  expect(JSON.parse(String(writes[0]?.at(-1)))).toEqual({ startEventId: 'start', ...result });
});

it('deduplicates DDEV skips by START even across step rows', async () => {
  const { ctx, writes } = replayPass();
  const skip = { kind: 'skipped', reason: 'DDEV' } as const;
  expect(await recordReplayExit(ctx, skip)).toBe(true);
  expect(await recordReplayExit({ ...ctx, round: 2, taskStepId: 'later' }, skip)).toBe(false);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('browser.base_replay_finished');
  expect(JSON.parse(String(writes[0]?.at(-1)))).toEqual({ startEventId: 'start', ...skip });
});

it('inspects the latest START for a claim without writing one', async () => {
  const { ctx, reads, writes } = replayPass();
  expect(await inspectReplay(ctx, 0, 'evidence')).toBe('available');
  expect(reads).toEqual([
    expect.arrayContaining(['task', 'task.running']),
    expect.arrayContaining(['task', 'browser.base_replay_claimed', 'start']),
  ]);
  expect(writes).toEqual([]);
});

it('claims the reserved name only while the replay is still live', async () => {
  const { ctx, writes } = replayPass();
  const attempt = 'abcd1234';
  const stopped = { attempt, signal: AbortSignal.abort() };
  await expect(claimReplay(ctx, 0, 'evidence', stopped)).rejects.toBe(stopped.signal.reason);
  expect(writes).toEqual([]);
  const active = { attempt, signal: new AbortController().signal };
  expect(await claimReplay(ctx, 0, 'evidence', active)).toEqual({ attempt, startEventId: 'start' });
  expect(writes).toHaveLength(1);
  expect(JSON.parse(String(writes[0]?.at(-1)))).toMatchObject({ attempt, startEventId: 'start' });
});
