import { describe, expect, it } from 'vitest';
import { keepEqual, keepUnchangedRows } from './keep-unchanged.js';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  output: { list: [1, { a: null }] },
  ...over,
});
const parsed = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe('keepUnchangedRows', () => {
  const prev = [row('a'), row('b')];

  it('returns the previous array for equal data', () => {
    expect(keepUnchangedRows(prev, parsed(prev))).toBe(prev);
  });

  it.each([
    ['a nested value', { output: { list: [1, { a: 0 }] } }],
    ['a longer list', { output: { list: [1, { a: null }, 2] } }],
    ['an array turned object', { output: { list: { 0: 1, 1: { a: null } } } }],
    ['an added key', { note: null }],
    ['a removed key', { output: undefined }],
    ['a value turned null', { output: null }],
  ])('takes the new row for %s and keeps the other', (_name, over) => {
    const next = [parsed(row('a')), parsed(row('b', over))];
    const out = keepUnchangedRows<{ id: string }>(prev, next);
    expect(out).not.toBe(prev);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(next[1]);
  });

  it('lets an added, removed or reordered row through, keeping the others', () => {
    const added = keepUnchangedRows(prev, parsed([...prev, row('c')]));
    expect(added.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(added[0]).toBe(prev[0]);
    const removed = keepUnchangedRows(prev, parsed([row('b')]));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toBe(prev[1]);
    const reordered = keepUnchangedRows(prev, parsed([row('b'), row('a')]));
    expect(reordered).not.toBe(prev);
    expect(reordered[0]).toBe(prev[1]);
    expect(reordered[1]).toBe(prev[0]);
  });
});

describe('keepEqual', () => {
  it('keeps the previous value only while the data is the same', () => {
    const prev = { p: { code: 'x' } };
    expect(keepEqual(prev, parsed(prev))).toBe(prev);
    const next = { p: { code: 'y' } };
    expect(keepEqual(prev, next)).toBe(next);
    expect(keepEqual<typeof prev | undefined>(prev, undefined)).toBeUndefined();
    expect(keepEqual(undefined, next)).toBe(next);
  });
});
