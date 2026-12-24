import { describe, expect, it } from 'vitest';
import {
  literalPathspecChunks,
  mergeResetRemovals,
  parseHeadBlobs,
  readResetRemovals,
  resetRemovalPath,
} from '../src/onboarding-reset-removals.js';

const OID = 'a'.repeat(40);
const NEWER = 'b'.repeat(64);

describe('reading the stored record', () => {
  it('normalizes paths', () => {
    expect(readResetRemovals([{ path: './a//b.md', oid: OID }])).toEqual([
      { path: 'a/b.md', oid: OID },
    ]);
  });

  it('reads anything malformed as empty', () => {
    for (const stored of [
      null,
      undefined,
      'x',
      {},
      [{ path: 'a.md' }],
      [{ path: '../a.md', oid: OID }],
      [{ path: '/a.md', oid: OID }],
      [{ path: '.git/config', oid: OID }],
      [{ path: '', oid: OID }],
      [{ path: 'a.md', oid: 'A'.repeat(40) }],
      [{ path: 'a.md', oid: 'a'.repeat(41) }],
    ]) {
      expect(readResetRemovals(stored), JSON.stringify(stored)).toEqual([]);
    }
    expect(resetRemovalPath(7)).toBeNull();
  });
});

describe('merging a reset into the record', () => {
  it('unions by path, the fresh id winning, in path order', () => {
    const merged = mergeResetRemovals(
      [
        { path: 'b', oid: OID },
        { path: 'c', oid: OID },
      ],
      [
        { path: 'b', oid: NEWER },
        { path: 'a', oid: OID },
      ],
      [],
    );
    expect(merged).toEqual({
      entries: [
        { path: 'a', oid: OID },
        { path: 'b', oid: NEWER },
        { path: 'c', oid: OID },
      ],
      omitted: 0,
    });
  });

  it('drops a moved path and everything under it, not a sibling sharing its prefix', () => {
    const entry = (path: string) => ({ path, oid: OID });
    const merged = mergeResetRemovals(
      [entry('dir/x'), entry('dirt')],
      [entry('dir'), entry('f.md')],
      ['dir', 'f.md'],
    );
    expect(merged.entries).toEqual([entry('dirt')]);
  });

  it('caps the entry count', () => {
    const fresh = Array.from({ length: 10_002 }, (_, i) => ({
      path: `f${String(i).padStart(5, '0')}`,
      oid: OID,
    }));
    const merged = mergeResetRemovals(null, [...fresh].reverse(), []);
    expect(merged.omitted).toBe(2);
    expect(merged.entries).toEqual(fresh.slice(0, 10_000));
  });

  it('caps the path bytes', () => {
    const fresh = Array.from({ length: 600 }, (_, i) => ({
      path: `${String(i).padStart(4, '0')}${'x'.repeat(1020)}`,
      oid: OID,
    }));
    const merged = mergeResetRemovals(null, fresh, []);
    expect(merged.entries).toHaveLength(512);
    expect(merged.omitted).toBe(88);
  });
});

describe('pathspec chunks', () => {
  it('splits on bytes, keeps order, and gives an oversized path its own chunk', () => {
    const long = 'y'.repeat(100);
    expect(literalPathspecChunks(['a', 'b', long, 'c'], 24)).toEqual([
      [':(literal)a', ':(literal)b'],
      [`:(literal)${long}`],
      [':(literal)c'],
    ]);
    expect(literalPathspecChunks([])).toEqual([]);
  });
});

describe('HEAD blobs', () => {
  it('keeps files and links, not directories or submodules', () => {
    const out = [
      `100644 blob ${OID}\tplain file.md`,
      `100755 blob ${OID}\trun.sh`,
      `120000 blob ${OID}\tlink`,
      `040000 tree ${OID}\tdir`,
      `160000 commit ${OID}\tmodule`,
      '',
    ].join('\0');
    expect([...parseHeadBlobs(out).keys()]).toEqual(['plain file.md', 'run.sh', 'link']);
  });
});
