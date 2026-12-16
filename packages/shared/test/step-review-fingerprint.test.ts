import { describe, expect, it } from 'vitest';
import { findingFingerprint } from '../src/step/review.js';

describe('review fingerprint content kinds', () => {
  it('separates snippet and issue keys even for equal normalized text', () => {
    const text = 'generated query evidence';
    expect(findingFingerprint('', 'src/query.ts', text, 'snippet')).not.toBe(
      findingFingerprint('', 'src/query.ts', text, 'issue'),
    );
  });

  // Golden outputs generated with origin/main's issue algorithm. Durable fingerprints,
  // 08d fp: keys and recurrence consumers must retain these exact bytes.
  it.each([
    [
      '',
      'src/query.ts',
      'unchecked query',
      '72dc78186a29c0b3ffad73e96003da6bd7158b42f9d446ec8c61780725a88bac',
    ],
    [
      'peer-reviewer',
      ' SRC/A.TS ',
      'Null   Deref at line 42',
      '001599ce9a555034424b6e55a476ba8bd8763f92072315d124478a326a7ecae2',
    ],
    [
      'security-code-reviewer',
      'src/a.ts',
      'Task 00000000-0000-4000-8000-000000000001 failed at 99',
      '81753a6f3cb50854114ba17f9256ddaa444bd67e38f96282f3d6ee96c62d57cd',
    ],
  ])('keeps origin/main issue fingerprints for %s / %s', (reviewer, path, issue, expected) => {
    expect(findingFingerprint(reviewer, path, issue)).toBe(expected);
    expect(findingFingerprint(reviewer, path, issue, 'issue')).toBe(expected);
  });

  it('normalizes snippet whitespace and path without folding code case or digits', () => {
    const key = findingFingerprint('', 'src/query.ts', 'return query(value1);', 'snippet');
    expect(findingFingerprint('', ' SRC/QUERY.TS ', ' return\nquery(value1); ', 'snippet')).toBe(
      key,
    );
    expect(findingFingerprint('', 'src/query.ts', 'return Query(value1);', 'snippet')).not.toBe(
      key,
    );
    expect(findingFingerprint('', 'src/query.ts', 'return query(value2);', 'snippet')).not.toBe(
      key,
    );
  });
});
