import { describe, expect, it } from 'vitest';
import * as step from '../src/step/index.js';
import { readFileSync } from 'node:fs';

const rows = JSON.parse(
  readFileSync(new URL('./support/dag-issues.json', import.meta.url), 'utf8'),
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

describe('classifyDagIssue', () => {
  it.each(dagIssueCases)('$name', ({ issue, reason }) => {
    expect(step.classifyDagIssue(issue)).toBe(reason);
  });
});

it('exports the host marker values and refusal prefix', () => {
  expect(step.DAG_NO_CHANGE_MARKER).toBe('DAG_HOST_NO_CHANGE');
  expect(step.DAG_BLOCKED_BY_MARKER).toBe('DAG_HOST_BLOCKED_BY:');
  expect(step.DAG_FINAL_FAILURE_MARKER).toBe('DAG_HOST_FINAL_FAILURE');
  expect(step.PROVIDER_CONTENT_FILTER_HEADLINE).toBe(
    'Provider refused the prompt (content filter)',
  );
});

it.each(dagIssueCases)('structural predicates: $name', ({ issue, reason }) => {
  expect(step.issueDispatchRefused(issue)).toBe(reason === 'dispatchRefused');
  expect(step.issueBlocked(issue)).toBe(reason === 'blocked');
  expect(step.issueNoChange(issue)).toBe(reason === 'noChange');
  expect(step.issueFinalFailure(issue)).toBe(issue.concerns === 'DAG_HOST_FINAL_FAILURE');
});

it('requires exact final-failure provenance on an unmerged failed resolution', () => {
  const issue = dagIssueCases.find(({ name }) => name === 'final failure')!.issue;
  expect(step.issueFinalFailure({ ...issue, concerns: 'DAG_HOST_FINAL_FAILURE\ndetail' })).toBe(
    true,
  );
  expect(step.issueFinalFailure({ ...issue, concerns: 'DAG_HOST_FINAL_FAILURE forged' })).toBe(
    false,
  );
  expect(step.issueFinalFailure({ ...issue, resolution: null })).toBe(false);
  expect(step.issueFinalFailure({ ...issue, mergeStatus: 'clean' })).toBe(false);
  expect(step.issueFinalFailure({ ...issue, mergedAt: new Date(0) })).toBe(false);
});
