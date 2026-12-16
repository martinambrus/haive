import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { CONTESTANT_BUNDLE_MAX_BYTES, selectContestantBundle } from '../src/contestant-bundle.js';
import { readPackDirectory } from '../src/pack-codec.js';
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

it('bounds both contestant bundles by an injectable limit', async () => {
  const packs = fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url));
  const pack = await readPackDirectory(packs, 'php-reference-v1');
  expect(CONTESTANT_BUNDLE_MAX_BYTES).toBe(512 * 1024);
  for (const unit of ['implement-a', 'peer-review-c']) {
    const { bytes } = selectContestantBundle(pack, unit);
    expect(() =>
      selectContestantBundle(pack, unit, { maxBundleBytes: bytes.length }),
    ).not.toThrow();
    expect(() =>
      selectContestantBundle(pack, unit, { maxBundleBytes: bytes.length - 1 }),
    ).toThrow();
  }
});
