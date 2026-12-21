import { describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CONFIG_KEYS, configService } from '@haive/shared';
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
});
