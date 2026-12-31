import { expect, it } from 'vitest';
import { formatChangedLineRanges, MAX_RANGES_PER_FILE } from '../src/step/review-line-ranges.js';

it('discloses a range cap at a small injected bound while retaining the production default', () => {
  expect(MAX_RANGES_PER_FILE).toBe(20);
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1 +1 @@',
    '@@ -3 +3,2 @@',
    '@@ -7 +7 @@',
  ].join('\n');
  expect(formatChangedLineRanges(diff, 2)).toEqual({
    'a.ts': 'lines 1, 3-4 (+1 more ranges)',
  });
});

it('merges deletion and creation blocks for type changes for every caller', () => {
  const diff =
    'diff --git a/a b/a\n--- a/a\n+++ /dev/null\n@@ -1,500 +0,0 @@\ndiff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n';
  expect(formatChangedLineRanges(diff)).toEqual({ a: 'lines 0, 1' });
});
