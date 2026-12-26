import { expect, it } from 'vitest';
import { mergeBlockers, MERGE_BLOCKER_LIMIT } from '../src/repo/merge-blockers.js';

it('reports only paths in Git blocker lists and caps the combined count', () => {
  const stderr = [
    'warning: other output',
    '\tprivate text',
    'error: Your local changes to the following files would be overwritten by merge:',
    '\tfile with spaces',
    'Please commit your changes or stash them before you merge.',
    'error: The following untracked working tree files would be overwritten by merge:',
    '\tsrc/new',
    '\tsrc/extra',
    'Please move or remove them before you merge.',
    '\tmore private text',
  ].join('\n');
  expect(MERGE_BLOCKER_LIMIT).toBe(5);
  expect(mergeBlockers(stderr, 2)).toBe(
    'the checkout has uncommitted changes (file with spaces), an untracked file would be overwritten (src/new), and 1 more path',
  );
  expect(mergeBlockers('error: other failure\n\tprivate text')).toBeNull();
});
