import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { FLAKY_HISTORY_LIMITS, flakyTestsContext, recentFlakyTests } from './_flaky-tests.js';

function history() {
  const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
  const now = Date.now();
  function task(age: number) {
    const id = 'aaaaaaaa-0000-4000-8000-' + String(age).padStart(12, '0');
    fake.insert(schema.tasks, {
      id,
      repositoryId: 'aaaaaaaa-0000-4000-8000-000000000100',
      createdAt: new Date(now - age * 86400000),
    });
    return id;
  }
  function step(taskId: string, name: string, age: number, round = 0) {
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '08b-test-management',
      status: 'done',
      round,
      endedAt: new Date(now - age * 86400000),
      output: { testReruns: [{ classification: 'flaky', ids: [name] }] },
    });
  }
  const ctx = { taskId: task(0), db: fake.db, logger: { warn: vi.fn() } } as never;
  return { ctx, task, step };
}

it('keeps the path and title within 80 characters on read and on replay', async () => {
  const { ctx, task, step } = history();
  const id = 'packages/' + 'a'.repeat(100) + ' > handles a refund';
  step(task(2), id, 1);
  expect(FLAKY_HISTORY_LIMITS.chars).toBe(80);
  const names = await recentFlakyTests(ctx);
  expect(names[0]).toHaveLength(80);
  expect(names[0]).toMatch(/^packages\/a+…a+ > handles a refund$/);
  expect(flakyTestsContext([id])).toContain(names[0]!);
});
