import { describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CONFIG_KEYS, ConfigUnavailableError, configService } from '@haive/shared';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';

describe('claim reset configuration', () => {
  it('D3 reads the park switch once before opening the reset transaction', async () => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      cliInvocations: schema.cliInvocations,
      taskStepAgentMinings: schema.taskStepAgentMinings,
      taskDagPlans: schema.taskDagPlans,
    });
    const task = fake.insert(schema.tasks, { orchestrationEpoch: 0 });
    fake.insert(schema.taskSteps, {
      taskId: task.id,
      stepId: '06c-dag-execute',
      status: 'failed',
      round: 0,
    });
    let held = false;
    const reads: { key: string; held: boolean }[] = [];
    const read = vi.spyOn(configService, 'getBoolean').mockImplementation(async (key) => {
      reads.push({ key, held });
      return true;
    });
    const db = {
      ...fake.db,
      transaction: async (fn: (tx: unknown) => unknown) =>
        fake.db.transaction(async (tx) => {
          held = true;
          try {
            return await fn(tx);
          } finally {
            held = false;
          }
        }),
    };
    try {
      await expect(
        resetStepAndDownstream(
          db as never,
          task.id as string,
          '06c-dag-execute',
          0,
          0,
          false,
          [],
          null,
        ),
      ).resolves.toMatchObject({ newEpoch: 1 });
      expect(reads).toEqual([
        { key: CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, held: false },
        { key: CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, held: false },
      ]);
    } finally {
      read.mockRestore();
    }
  });

  // Level 1 waits on claims while the journalled batch runs level 2, whose issue failed.
  function partialPlanWithStuckBatch() {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      cliInvocations: schema.cliInvocations,
      taskStepAgentMinings: schema.taskStepAgentMinings,
      taskDagPlans: schema.taskDagPlans,
      taskDagLevels: schema.taskDagLevels,
      taskDagIssues: schema.taskDagIssues,
      dagAgentRuns: schema.dagAgentRuns,
    });
    const task = fake.insert(schema.tasks, { orchestrationEpoch: 0 });
    fake.insert(schema.taskSteps, {
      taskId: task.id,
      stepId: '06c-dag-execute',
      status: 'failed',
      round: 0,
    });
    const second = '00000000-0000-4000-8000-000000000002';
    const stuck = '00000000-0000-4000-8000-000000000003';
    const plan = fake.insert(schema.taskDagPlans, {
      taskId: task.id,
      executionBatch: { levelId: second, issueIds: [stuck], settledIssueIds: [] },
    });
    fake.insert(schema.taskDagLevels, { dagPlanId: plan.id, level: 1 });
    fake.insert(schema.taskDagLevels, { id: second, dagPlanId: plan.id, level: 2 });
    const issue = (issueKey: string, level: number, outcome: string, id?: string) =>
      fake.insert(schema.taskDagIssues, {
        ...(id ? { id } : {}),
        taskId: task.id,
        dagPlanId: plan.id,
        issueKey,
        title: issueKey,
        level,
        outcome,
      });
    issue('A', 1, 'pending');
    issue('B', 2, 'failed_unrecoverable', stuck);
    const outcomeOfB = () =>
      fake.rows(schema.taskDagIssues).find((row) => row.issueKey === 'B')!.outcome;
    const reset = () =>
      resetStepAndDownstream(
        fake.db as never,
        task.id as string,
        '06c-dag-execute',
        0,
        0,
        false,
        [],
        null,
      );
    return { reset, outcomeOfB };
  }

  it('retries the journalled batch level after parking is switched off', async () => {
    const { reset, outcomeOfB } = partialPlanWithStuckBatch();
    const read = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    try {
      await reset();
      expect(outcomeOfB()).toBe('pending');
    } finally {
      read.mockRestore();
    }
  });

  it('does not refuse a step reset while the config is unreadable', async () => {
    const { reset, outcomeOfB } = partialPlanWithStuckBatch();
    const read = vi
      .spyOn(configService, 'getBoolean')
      .mockRejectedValue(new ConfigUnavailableError('get'));
    try {
      await expect(reset()).resolves.toMatchObject({ newEpoch: 1 });
      expect(outcomeOfB()).toBe('pending');
    } finally {
      read.mockRestore();
    }
  });
});

it.each([
  ['01e-external-kb-sync', true],
  ['11-phase-8-learning', true],
  ['11-phase-8-learning', false],
] as const)(
  'keeps only the unresolved %s baseline across reset (recovery %s)',
  async (stepId, recovery) => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      cliInvocations: schema.cliInvocations,
      taskStepAgentMinings: schema.taskStepAgentMinings,
      taskDagPlans: schema.taskDagPlans,
    });
    const task = fake.insert(schema.tasks, { orchestrationEpoch: 0 });
    const kbBaseline = { head: 'a'.repeat(40), dirty: [] };
    const kbAfter = { ...kbBaseline, dirty: [{ path: 'proposal.md' }] };
    const target = fake.insert(schema.taskSteps, {
      taskId: task.id,
      stepId,
      runSeq: 1,
      status: recovery ? 'failed' : 'done',
      output: recovery ? null : { refineRequested: true },
      round: 0,
      detectOutput: { kbBaseline, kbAfter, worktreePath: '/tmp', old: true },
    });
    ['waiting_form', 'done', 'skipped', 'skipped'].forEach((status, i) =>
      fake.insert(schema.taskSteps, {
        taskId: task.id,
        stepId:
          i === 0
            ? stepId === '01e-external-kb-sync'
              ? '11-phase-8-learning'
              : '01e-external-kb-sync'
            : stepId,
        status,
        runSeq: i + 2,
        round: 0,
        detectOutput:
          i === 3
            ? { ...(target.detectOutput as object), kbSkipReverted: true }
            : target.detectOutput,
      }),
    );
    await resetStepAndDownstream(
      fake.db as never,
      target.taskId as string,
      stepId,
      0,
      0,
      recovery,
      [],
      null,
    );
    const saved = { kbRetry: true, worktreePath: '/tmp', kbBaseline, kbAfter };
    expect(fake.rows(schema.taskSteps).map((r) => r.detectOutput)).toEqual([
      saved,
      saved,
      null,
      stepId === '01e-external-kb-sync' ? saved : null,
      null,
    ]);
  },
);
