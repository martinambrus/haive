import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { loadTaskBaseBranch } from '../src/repo/task-worktree.js';

const row = (
  round: number,
  status: string,
  baseBranch: unknown,
  taskId = '11111111-1111-4111-8111-111111111111',
  stepId = '01-worktree-setup',
) => ({
  id: randomUUID(),
  taskId,
  stepId,
  round,
  status,
  output: { baseBranch },
});
const db = (rows: Record<string, unknown>[]) => {
  const fake = createFakeDb({ taskSteps: schema.taskSteps });
  for (const row of rows) fake.insert(schema.taskSteps, row);
  return fake.db as unknown as Database;
};

describe('loadTaskBaseBranch', () => {
  it('uses the latest setup round for this task, never another task or step', async () => {
    const rows = [
      row(0, 'done', 'old'),
      row(2, 'done', 'latest'),
      row(1, 'done', 'middle'),
      row(99, 'done', 'foreign', '22222222-2222-4222-8222-222222222222'),
      row(100, 'done', 'wrong-step', '11111111-1111-4111-8111-111111111111', 'other-step'),
    ];
    expect(await loadTaskBaseBranch(db(rows), '11111111-1111-4111-8111-111111111111')).toBe(
      'latest',
    );
  });
  it('does not fall back to an older round when the latest setup was skipped, even with a baseBranch', async () => {
    expect(
      await loadTaskBaseBranch(
        db([row(0, 'done', 'old'), row(1, 'skipped', 'stale')]),
        '11111111-1111-4111-8111-111111111111',
      ),
    ).toBeNull();
  });
  it.each([undefined, null, '', '--bad', 42])(
    'refuses missing or invalid recorded branches: %s',
    async (base) => {
      expect(
        await loadTaskBaseBranch(
          db([row(0, 'done', base)]),
          '11111111-1111-4111-8111-111111111111',
        ),
      ).toBeNull();
    },
  );
  it('returns null without a setup row', async () => {
    expect(await loadTaskBaseBranch(db([]), '11111111-1111-4111-8111-111111111111')).toBeNull();
  });
});
