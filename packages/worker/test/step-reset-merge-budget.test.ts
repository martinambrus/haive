import { describe, expect, it, vi } from 'vitest';
import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema, type Database } from '@haive/database';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';

vi.mock('@haive/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/database')>()),
  resetDagCurrentLevelForRetry: vi.fn(async () => undefined),
}));

describe('resetStepAndDownstream on a step whose merge retries ran out', () => {
  it.each([false, true])(
    'resets merge retries while preserving effect receipts only for recovery (%s)',
    async (recovery) => {
      const target = {
        id: 'ts-1',
        stepId: '10-gate-3-commit',
        round: 0,
        rerunGeneration: 2,
        applyReceipt: { id: 'run', kind: 'image-build', input: 'input' },
        detectOutput: { dockerfile: 'FROM scratch' },
        formSchema: { title: 'Build image' },
        formValues: { imageTag: 'approved:latest', forceRebuild: true },
        status: 'failed',
        runSeq: 3,
        stepIndex: 3,
        carriedWorkMs: 0,
        carriedIdleMs: 0,
        carriedUserActiveMs: 0,
        startedAt: null,
        endedAt: null,
        idleMs: 0,
        userActiveMs: 0,
        waitingStartedAt: null,
      };
      const downstream = {
        ...target,
        id: 'ts-2',
        status: recovery ? 'failed' : 'pending',
        applyReceipt: null,
        mergeResolveState: { merged: true },
        stepId: '12-worktree-cleanup',
        runSeq: 4,
        stepIndex: 4,
      };
      const stepWrites: Record<string, unknown>[] = [];
      const events: any[] = [];
      const thenable = (value: unknown) => ({
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
          Promise.resolve(value).then(res, rej),
      });
      // Read as a bare `where` twice: the downstream rows, then the rows the reset holds.
      let reads = 0;
      const handle = {
        query: { taskDagPlans: { findFirst: async () => undefined } },
        select: () => ({
          from: () => ({
            where: () => ({
              then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
                Promise.resolve(reads++ === 0 ? [downstream] : [target, downstream]).then(res, rej),
              limit: async () => [target],
              // The id-ordered lock of the rows the reset writes.
              orderBy: () => ({ for: async () => [{ id: target.id }, { id: downstream.id }] }),
            }),
          }),
        }),
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => {
            if (table === schema.taskSteps && 'status' in values) stepWrites.push(values);
            return {
              where: () => ({ ...thenable(undefined), returning: async () => [{ epoch: 1 }] }),
            };
          },
        }),
        insert: () => ({
          values: (row: unknown) => ({
            onConflictDoNothing: async () => {
              events.push(row);
            },
          }),
        }),
        delete: () => ({ where: () => thenable(undefined) }),
      };
      const db = {
        ...handle,
        transaction: async (fn: (tx: unknown) => unknown) => fn(handle),
      } as unknown as Database;

      const reset = await resetStepAndDownstream(
        db,
        'task-1',
        target.stepId,
        0,
        undefined,
        recovery,
      );
      expect(reset).toMatchObject({ downstreamReset: 1 });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'change_size.delivery_invalidated',
        taskStepId: target.id,
        payload: { version: 2, generation: 2, round: 0, outcome: 'invalidated', accepted: false },
      });
      const patch = stepWrites[0]!;
      expect(patch.aiFixContext).toBe(recovery ? undefined : null);
      expect('applyReceipt' in patch).toBe(!recovery);
      expect('rerunGeneration' in patch).toBe(!recovery);
      expect(patch.detectOutput).toEqual(recovery ? target.detectOutput : null);
      expect(patch.formValues).toEqual(recovery ? target.formValues : null);

      const state = stepWrites[0]?.mergeResolveState;
      expect(is(state, SQL)).toBe(true);
      const { sql: text } = new PgDialect().sqlToQuery(state as SQL);
      expect(text).toContain(`jsonb_set(`);
      expect(text).toContain(`'{conflictRetries}', '0'::jsonb`);
      expect(text).toContain(`jsonb_typeof(`);
      expect(text).not.toContain('recheckFeature');
      const later = new PgDialect().sqlToQuery(stepWrites[1]!.mergeResolveState as SQL);
      expect(later.sql.includes('recheckFeature')).toBe(!recovery);
    },
  );
});
