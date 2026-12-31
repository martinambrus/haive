import { expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import * as step from '@haive/shared/step';
import { readFileSync } from 'node:fs';
import { loadDagOutcomeCounts } from './dag-outcomes.js';

const rows = JSON.parse(
  readFileSync(new URL('../../../shared/test/support/dag-issues.json', import.meta.url), 'utf8'),
) as {
  name: string;
  reason: step.DagIssueReason;
  issue: Omit<step.DagIssueState, 'mergedAt'> & { mergedAt: string | null };
}[];
const dagIssueCases = rows.map((row) => ({
  ...row,
  issue: {
    ...row.issue,
    mergedAt: row.issue.mergedAt === null ? null : new Date(row.issue.mergedAt),
  },
}));

function database(rows = dagIssueCases.map(({ issue }) => issue), hasPlan = true) {
  const where = vi.fn().mockResolvedValue(rows);
  const from = vi.fn().mockReturnValue({ where });
  return {
    query: {
      taskDagPlans: { findFirst: vi.fn().mockResolvedValue(hasPlan ? { id: 'plan' } : undefined) },
    },
    select: vi.fn().mockReturnValue({ from }),
  } as unknown as Database;
}

it('counts the control rows with the existing worker precedence', async () => {
  expect(await loadDagOutcomeCounts(database(), 'task')).toEqual({
    total: 32,
    split: 2,
    merged: 4,
    blocked: 1,
    noChange: 3,
    skipped: 1,
    refused: 1,
    dispatchRefused: 2,
    failed: 10,
    unconfirmed: 8,
  });
});

it('counts exactly one shared per-issue reason for every control row', async () => {
  const counts = await loadDagOutcomeCounts(database(), 'task');
  const classified = { ...counts };
  for (const reason of Object.keys(classified) as (keyof typeof classified)[])
    classified[reason] = 0;
  classified.total = dagIssueCases.length;
  for (const { issue } of dagIssueCases) classified[step.classifyDagIssue(issue)]++;
  expect(counts).toEqual(classified);
});

it('returns zero counts without a plan', async () => {
  const db = database([], false);
  expect(await loadDagOutcomeCounts(db, 'task')).toEqual({
    total: 0,
    split: 0,
    merged: 0,
    blocked: 0,
    noChange: 0,
    skipped: 0,
    refused: 0,
    dispatchRefused: 0,
    failed: 0,
    unconfirmed: 0,
  });
  expect(db.select).not.toHaveBeenCalled();
});
