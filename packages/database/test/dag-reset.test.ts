import { describe, expect, it } from 'vitest';
import { createFakeDb } from '../src/testing/fake-db.js';
import { resetDagCurrentLevelForRetry } from '../src/dag-reset.js';
import * as schema from '../src/schema/index.js';

describe('partial DAG retry cursor', () => {
  it.each(['checkpointed', 'missing'])(
    'D4 falls back from a %s journalled level',
    async (state) => {
      const fake = createFakeDb({
        taskDagPlans: schema.taskDagPlans,
        taskDagLevels: schema.taskDagLevels,
        taskDagIssues: schema.taskDagIssues,
        dagAgentRuns: schema.dagAgentRuns,
      });
      const taskId = crypto.randomUUID();
      const staleId = crypto.randomUUID();
      const plan = fake.insert(schema.taskDagPlans, {
        taskId,
        executionBatch: {
          levelId: staleId,
          issueIds: [crypto.randomUUID()],
          settledIssueIds: [],
        },
      });
      fake.insert(schema.taskDagLevels, { dagPlanId: plan.id, level: 0 });
      if (state === 'checkpointed')
        fake.insert(schema.taskDagLevels, {
          id: staleId,
          dagPlanId: plan.id,
          level: 1,
          checkpointedAt: new Date(),
        });
      const failed = fake.insert(schema.taskDagIssues, {
        taskId,
        dagPlanId: plan.id,
        issueKey: 'A',
        title: 'A',
        level: 0,
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
      });
      await expect(
        fake.db.transaction((tx) => resetDagCurrentLevelForRetry(tx as never, taskId, true)),
      ).resolves.toBe(1);
      expect(fake.rows(schema.taskDagIssues).find((r) => r.id === failed.id)).toMatchObject({
        outcome: 'pending',
        resolution: null,
      });
    },
  );

  it.each([
    ['settled', true],
    ['settled', false],
    ['active', true],
  ] as const)(
    'reopens a failure of a %s batch with the worktree it still has (journal written: %s)',
    async (state, writeJournal) => {
      const fake = createFakeDb({
        taskDagPlans: schema.taskDagPlans,
        taskDagLevels: schema.taskDagLevels,
        taskDagIssues: schema.taskDagIssues,
        dagAgentRuns: schema.dagAgentRuns,
      });
      const taskId = crypto.randomUUID();
      const issueId = crypto.randomUUID();
      const levelId = crypto.randomUUID();
      const active = state === 'active';
      const plan = fake.insert(schema.taskDagPlans, {
        taskId,
        executionBatch: {
          levelId: active ? levelId : null,
          issueIds: active ? [issueId] : [],
          settledIssueIds: active ? [] : [issueId],
        },
      });
      fake.insert(schema.taskDagLevels, { id: levelId, dagPlanId: plan.id, level: 0 });
      fake.insert(schema.taskDagIssues, {
        id: issueId,
        taskId,
        dagPlanId: plan.id,
        issueKey: 'A',
        title: 'A',
        level: 0,
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
        worktreePath: '/repo/A',
        sandboxWorktreePath: '/workspace/A',
        branchName: 'task--A',
      });
      await expect(
        fake.db.transaction((tx) =>
          resetDagCurrentLevelForRetry(tx as never, taskId, true, writeJournal),
        ),
      ).resolves.toBe(1);
      // Settling removed the worktree; the executor recreates only a missing path.
      expect(fake.rows(schema.taskDagIssues)[0]).toMatchObject({
        outcome: 'pending',
        worktreePath: active ? '/repo/A' : null,
        sandboxWorktreePath: active ? '/workspace/A' : null,
        branchName: 'task--A',
      });
    },
  );
});
