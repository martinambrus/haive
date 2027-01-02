import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import type { StepContext } from '../../step-definition.js';
import { resolvePriorOutcomes } from './_prior-outcomes.js';

it('rechecks the exact earlier event, switch and supersession, pairing only one same-task landing', async () => {
  const taskId = randomUUID(),
    userId = randomUUID(),
    earlier = randomUUID(),
    reverted = randomUUID(),
    closed = randomUUID(),
    merged = randomUUID();
  const sha = 'b'.repeat(40);
  const event = [reverted, earlier, 'outcome.reverted', { landedSha: sha }];
  const merge = [merged, earlier, 'outcome.merged', { prNumber: '12', landedSha: sha }];
  let rows = [
    event,
    [closed, randomUUID(), 'outcome.closed_unmerged', { prNumber: '15', landedSha: sha }],
  ];
  const merges = [
    merge,
    [randomUUID(), randomUUID(), 'outcome.merged', { prNumber: '33', landedSha: sha }],
    [randomUUID(), earlier, 'outcome.merged', { prNumber: '5', landedSha: 'a'.repeat(40) }],
  ];
  const query = vi.fn(async (_sql: string, params: unknown[]) => ({
    rows: params.includes('outcome.merged') ? merges : rows,
  }));
  const ctx = {
    taskId,
    userId,
    db: drizzle(query),
    logger: { warn: vi.fn() },
  } as unknown as StepContext;
  const flag = vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
  try {
    const read = () => resolvePriorOutcomes(ctx, [reverted, closed]);
    const both = await read();
    expect(both.get(reverted)).toEqual({
      revertEventId: reverted,
      landedSha: sha,
      prEventId: merged,
      prNumber: '12',
    });
    expect(both.get(closed)).toEqual({ prEventId: closed, prNumber: '15' });
    const [sql, params] = query.mock.calls[0]!;
    expect(sql).toContain("successor.payload->>'supersedes'");
    expect(sql).toContain('"tasks"."repository_id" = "current_task"."repository_id"');
    expect(sql).not.toContain('distinct on');
    expect(params).toEqual(expect.arrayContaining([taskId, userId, reverted, closed]));
    merges.push([randomUUID(), ...merge.slice(1)]);
    expect((await read()).get(reverted)).toEqual({ revertEventId: reverted, landedSha: sha });
    rows = [];
    expect((await read()).size).toBe(0);
    flag.mockResolvedValue('false');
    query.mockClear();
    expect((await read()).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  } finally {
    flag.mockRestore();
  }
});
