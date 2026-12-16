import { expect, it } from 'vitest';
import { assertContestantEntry } from './fixtures/reference-pack.js';

it('checks mode and key text equally in initial and review entries', () => {
  for (const tree of ['initial', 'review']) {
    const entry = { tree, mode: '100644', expectedMode: '100644', source: '<?php return [];' };
    expect(() => assertContestantEntry(entry)).not.toThrow();
    expect(() => assertContestantEntry({ ...entry, mode: '100755' })).toThrow();
    for (const source of [
      'expectedCovered',
      'idealExplanation',
      'hidden/BoundaryTest.php',
      'hidden/DocumentationTest.php',
    ])
      expect(() => assertContestantEntry({ ...entry, source })).toThrow();
  }
});
