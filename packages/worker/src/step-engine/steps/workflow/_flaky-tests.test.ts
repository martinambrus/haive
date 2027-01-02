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
  const names = await recentFlakyTests(ctx, 1);
  expect(names[0]).toHaveLength(80);
  expect(names[0]).toMatch(/^packages\/a+…a+ > handles a refund$/);
  expect(flakyTestsContext([id])).toContain(names[0]!);
});

it('drops an expired check with room for more names', async () => {
  expect(FLAKY_HISTORY_LIMITS.days).toBe(30);
  const { ctx, task, step } = history();
  const prior = task(33);
  step(prior, 'expired', 31);
  step(prior, 'recent', 29, 1);
  expect(await recentFlakyTests(ctx, 1)).toEqual(['recent']);
});

it('limits the earlier tasks before looking up checks', async () => {
  expect(FLAKY_HISTORY_LIMITS.tasks).toBe(25);
  const { ctx, task, step } = history();
  step(task(4), 'older task', 1);
  step(task(3), 'newer task', 2);
  expect(await recentFlakyTests(ctx, 1, { ...FLAKY_HISTORY_LIMITS, tasks: 1 })).toEqual([
    'newer task',
  ]);
});

it('limits the latest completed rows before collecting names', async () => {
  expect(FLAKY_HISTORY_LIMITS.steps).toBe(50);
  const { ctx, task, step } = history();
  const prior = task(3);
  step(prior, 'older check', 2);
  step(prior, 'newer check', 1, 1);
  expect(await recentFlakyTests(ctx, 1, { ...FLAKY_HISTORY_LIMITS, steps: 1 })).toEqual([
    'newer check',
  ]);
});
