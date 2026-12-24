import { describe, expect, it } from 'vitest';
import {
  PATHSPEC_CHUNK_BYTES,
  RESET_REMOVAL_LIMITS,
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

  it('caps the entry count, keeping the first paths in order', () => {
    const fresh = ['d', 'b', 'a', 'c'].map((path) => ({ path, oid: OID }));
    const merged = mergeResetRemovals(null, fresh, [], { entries: 2, pathBytes: 100 });
    expect(merged.entries.map((e) => e.path)).toEqual(['a', 'b']);
    expect(merged.omitted).toBe(2);
  });

  it('caps the path bytes, not the characters', () => {
    const fresh = ['aaaa', 'éé', 'zzzz'].map((path) => ({ path, oid: OID }));
    const merged = mergeResetRemovals(null, fresh, [], { entries: 100, pathBytes: 11 });
    // In order: aaaa (4 bytes), zzzz (4), éé (4). The third would reach 12.
    expect(merged.entries.map((e) => e.path)).toEqual(['aaaa', 'zzzz']);
    expect(merged.omitted).toBe(1);
  });

  it('has these production limits', () => {
    expect(RESET_REMOVAL_LIMITS).toEqual({ entries: 10_000, pathBytes: 524_288 });
    expect(PATHSPEC_CHUNK_BYTES).toBe(65_536);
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
