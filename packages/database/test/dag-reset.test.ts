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
        mergeCommit: crypto.randomUUID().replaceAll('-', '').padEnd(40, '0'),
      });
      await expect(
        fake.db.transaction((tx) => resetDagCurrentLevelForRetry(tx as never, taskId, true)),
      ).resolves.toBe(1);
      expect(fake.rows(schema.taskDagIssues).find((r) => r.id === failed.id)).toMatchObject({
        outcome: 'pending',
        resolution: null,
        mergeCommit: null,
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

it.each([false, true])(
  'R6 Retry reopens only dispatch-refused levels after their atomic checkpoint (partial: %s)',
  async (partial) => {
    const fake = createFakeDb({
      taskDagPlans: schema.taskDagPlans,
      taskDagLevels: schema.taskDagLevels,
      taskDagIssues: schema.taskDagIssues,
      dagAgentRuns: schema.dagAgentRuns,
    });
    const taskId = crypto.randomUUID();
    const plan = fake.insert(schema.taskDagPlans, { taskId });
    const executorId = crypto.randomUUID();
    for (const level of [0, 1, 2])
      fake.insert(schema.taskDagLevels, {
        dagPlanId: plan.id,
        level,
        checkpointedAt: new Date(),
        phase: 'checkpointed',
        mergeState: level > 0 ? { dispatchRefusedByStepId: executorId } : null,
      });
    fake.insert(schema.taskDagIssues, {
      taskId,
      dagPlanId: plan.id,
      issueKey: 'merged',
      title: 'merged',
      level: 0,
      outcome: 'completed',
      resolution: 'approved',
      mergeStatus: 'clean',
      mergedAt: new Date(),
    });
    for (const level of [1, 2])
      fake.insert(schema.taskDagIssues, {
        taskId,
        dagPlanId: plan.id,
        issueKey: `R${level}`,
        title: 'refused',
        level,
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
        concerns: 'DAG_HOST_DISPATCH_REFUSED: moved',
        worktreePath: '/repo/old',
        sandboxWorktreePath: '/workspace/old',
        branchName: 'old',
      });
    await expect(
      fake.db.transaction((tx) =>
        resetDagCurrentLevelForRetry(tx as never, taskId, partial, true, [executorId]),
      ),
    ).resolves.toBe(2);
    expect(
      fake
        .rows(schema.taskDagIssues)
        .slice(1)
        .every(
          (i) =>
            i.outcome === 'pending' &&
            i.concerns === null &&
            i.advisorInvocations === 0 &&
            i.worktreePath === null,
        ),
    ).toBe(true);
    expect(fake.rows(schema.taskDagLevels).map((l) => l.checkpointedAt === null)).toEqual([
      false,
      true,
      true,
    ]);
    expect(fake.rows(schema.taskDagIssues)[0]?.mergeStatus).toBe('clean');
  },
);

it.each(['downstream Retry', 'worker reset', 'boot recovery', 'executor Retry', 'mixed Retry'])(
  'R6 refusal reopening is scoped to the executor: %s',
  async (kind) => {
    const fake = createFakeDb({
      taskDagPlans: schema.taskDagPlans,
      taskDagLevels: schema.taskDagLevels,
      taskDagIssues: schema.taskDagIssues,
      dagAgentRuns: schema.dagAgentRuns,
    });
    const taskId = crypto.randomUUID();
    const executorId = crypto.randomUUID();
    const plan = fake.insert(schema.taskDagPlans, { taskId });
    const mixed = kind === 'mixed Retry';
    const level = fake.insert(schema.taskDagLevels, {
      dagPlanId: plan.id,
      level: 1,
      checkpointedAt: new Date(),
      mergeState: { dispatchRefusedByStepId: executorId },
    });
    const refused = fake.insert(schema.taskDagIssues, {
      taskId,
      dagPlanId: plan.id,
      issueKey: 'R',
      title: 'R',
      level: 1,
      outcome: 'failed_unrecoverable',
      resolution: 'failed_unrecoverable',
      concerns: 'DAG_HOST_DISPATCH_REFUSED: moved',
    });
    if (mixed) {
      fake.insert(schema.taskDagLevels, {
        dagPlanId: plan.id,
        level: 0,
        mergeState: { coderDispatched: true, activeConflict: 'F' },
      });
      fake.insert(schema.taskDagIssues, {
        taskId,
        dagPlanId: plan.id,
        issueKey: 'F',
        title: 'F',
        level: 0,
        outcome: 'failed_unrecoverable',
        worktreePath: '/repo/keep',
      });
    }
    const allowed = kind === 'executor Retry' || mixed;
    const resetIds = allowed
      ? [executorId]
      : kind === 'downstream Retry'
        ? [crypto.randomUUID()]
        : undefined;
    expect(
      await fake.db.transaction((tx) =>
        resetDagCurrentLevelForRetry(tx as never, taskId, mixed, true, resetIds),
      ),
    ).toBe(mixed ? 2 : allowed ? 1 : 0);
    expect(fake.rows(schema.taskDagIssues).find((i) => i.id === refused.id)?.outcome).toBe(
      allowed ? 'pending' : 'failed_unrecoverable',
    );
    expect(
      fake.rows(schema.taskDagLevels).find((l) => l.id === level.id)?.checkpointedAt === null,
    ).toBe(allowed);
    if (mixed) {
      expect(fake.rows(schema.taskDagLevels).find((l) => l.level === 0)?.mergeState).toEqual({
        coderDispatched: true,
      });
      expect(fake.rows(schema.taskDagIssues)[1]).toMatchObject({
        outcome: 'pending',
        worktreePath: '/repo/keep',
      });
    }
  },
);
