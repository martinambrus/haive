import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPackDirectory } from '../src/pack-codec.js';
import {
  gradeAnswerKey,
  gradeCandidate,
  readGradingKey,
  type GradingKey,
} from '../src/graders/index.js';
import { document } from './fixtures/reference-pack.js';
let key: GradingKey;
let ideals: Record<string, any>;
beforeAll(async () => {
  const pack = await readPackDirectory(
    fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
    'php-reference-v1',
  );
  key = readGradingKey(pack);
  ideals = document(pack, pack.manifest.key.ideals);
});
const boundary = 'The last-unit comparison < in src/Reservation/ReserveService.php';
const claimGrade = (text: string) =>
  gradeAnswerKey(key, 'triage-a', [{ text, stance: 'affirmed' }]);
describe('item 1 clause stance', () => {
  it.each(['Wrong: ', 'Incorrect: '])('rejects explicit correction prefixes %s', (prefix) => {
    expect(
      claimGrade(
        prefix +
          'the comparison rejects a durable read rather than caching in src/Reservation/ReserveService.php $sku',
      ).score,
    ).toBe(0);
  });
  it.each([
    'is NOT the cause',
    "isn't the cause",
    'is probably the cause',
    'may be the cause',
    'could be the cause',
    'seems to be the cause',
  ])('does not credit %s', (suffix) => {
    expect(claimGrade(`${boundary} ${suffix}`).score).toBe(0);
  });
  it.each(['There is no evidence of Z; ', 'Z might fail. '])(
    'preserves an affirmed clause beside %s',
    (prefix) => {
      expect(claimGrade(prefix + boundary + ' rejects equality.').coverage?.matched).toContain(
        'bug-repro',
      );
    },
  );
  it('credits only the correction after not X but Y', () => {
    const grade = claimGrade(
      `The cause is not ${boundary} but CacheStore reads and writes SQLite in src/Inventory/CacheStore.php`,
    );
    expect(grade.coverage?.matched).toEqual(['misleading-name']);
  });
});
