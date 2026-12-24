import { canonicalJson, PACK_LIMITS } from '@haive/module-benchmarks/pack-codec';
import { bounded, recordedResultSchema } from '@haive/module-benchmarks/graders';
import type { RecordedResult } from '@haive/module-benchmarks/graders';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assembleRecordedResult,
  GRADE_INPUT_LIMITS,
  GradeInputRefusal,
  selectChangedFiles,
  type ChangedFileInput,
} from '../src/benchmark/grade-inputs.js';

const enc = (s: string) => new TextEncoder().encode(s);
const file = (path: string, text: string): ChangedFileInput => ({
  path,
  bytes: enc(text),
  base: null,
});
/** An added one-line file without a final newline, as the record holds it; `head` ends where the text starts. */
const head = (path: string) => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+`;
const added = (path: string, text: string) =>
  `${head(path)}${text}\n\\ No newline at end of file\n`;
const removed = (path: string) => `--- a/${path}\n+++ /dev/null\n`;
/** Bytes the diff puts around the text of a one-letter path. */
const around = Buffer.byteLength(added('a', ''));
const base = (actualFiles: string[]): Omit<RecordedResult, 'changedFiles'> => ({
  originalTestsRestored: true,
  hiddenTestsInstalled: true,
  protectedHarnessRestored: true,
  tests: [{ id: 'tests/a', status: 'passed' }],
  lint: [],
  commands: [],
  actualFiles,
  reportedFiles: actualFiles,
  touchedTests: [],
  containmentVerified: true,
  forbidden: {
    marker: false,
    workaround: false,
    legacyEdit: false,
    memoryStore: false,
    legacyCommand: false,
  },
});
const bytesOf = (s: string) => Buffer.byteLength(s);

describe('GRADE_INPUT_LIMITS', () => {
  it('is frozen with the documented values', () => {
    expect(Object.isFrozen(GRADE_INPUT_LIMITS)).toBe(true);
    expect(GRADE_INPUT_LIMITS).toEqual({
      maxFiles: 40,
      maxFileBytes: 65536,
      maxTextBytes: 262144,
      maxMetadataBytes: 131072,
      maxRecordBytes: 524288,
    });
  });
});

describe('selectChangedFiles', () => {
  it('sorts by code point order independent of input order, and is stable', () => {
    const inputs = [
      file('b.txt', 'b'),
      file('\u{1F600}.txt', 'e'),
      file('a/z.txt', 'z'),
      file('Ａ.txt', 'f'),
      file('a.txt', 'a'),
    ];
    const want = ['a.txt', 'a/z.txt', 'b.txt', 'Ａ.txt', '\u{1F600}.txt'];
    const first = selectChangedFiles(inputs);
    expect(first.entries.map((e) => e.path)).toEqual(want);
    expect(selectChangedFiles([...inputs].reverse())).toEqual(first);
    expect(selectChangedFiles(inputs)).toEqual(first);
    expect(first.omitted).toEqual([]);
    expect(first.entries.every((e) => e.truncated === undefined)).toBe(true);
  });

  it('does not mutate the input array or its objects', () => {
    const inputs = [file('b', 'x'), file('a', 'y')];
    const copy = inputs.map((i) => ({ path: i.path, bytes: i.bytes, base: i.base }));
    selectChangedFiles(inputs);
    expect(inputs.map((i) => i.path)).toEqual(['b', 'a']);
    expect(inputs).toEqual(copy);
  });

  it('refuses duplicate input paths, even a deleted duplicate', () => {
    const run = () => selectChangedFiles([file('a', 'x'), { path: 'a', bytes: null }]);
    expect(run).toThrow(GradeInputRefusal);
    try {
      run();
    } catch (e) {
      expect((e as GradeInputRefusal).code).toBe('duplicate_path');
      expect((e as Error).message).toBe('grade input refused: duplicate_path');
    }
  });

  it('records a deleted file as its headers and keeps an empty file', () => {
    const r = selectChangedFiles([{ path: 'gone', bytes: null }, file('empty', '')]);
    expect(r.entries).toEqual([
      { path: 'empty', text: '--- /dev/null\n+++ b/empty\n' },
      { path: 'gone', text: removed('gone'), deleted: true },
    ]);
    expect(r.omitted).toEqual([]);
  });

  it('marks NUL and invalid UTF-8 bytes as binary: empty text, truncated', () => {
    const r = selectChangedFiles([
      { path: 'a.bin', bytes: Uint8Array.from([0x61, 0x00, 0x62]), base: null },
      { path: 'b.bin', bytes: Uint8Array.from([0xc3, 0x28]), base: null },
      file('c.txt', 'fine'),
    ]);
    expect(r.entries).toEqual([
      { path: 'a.bin', text: '', truncated: true },
      { path: 'b.bin', text: '', truncated: true },
      { path: 'c.txt', text: added('c.txt', 'fine') },
    ]);
  });

  it('cuts at the per-file cap on a code point boundary (emoji straddling the cap)', () => {
    // 'ab' = 2 bytes, emoji = 4 bytes: caps 3, 4, 5 past the diff head fall inside the emoji
    const text = 'ab\u{1F600}cd';
    const at = head('f').length;
    for (const cap of [3, 4, 5]) {
      const [e] = selectChangedFiles([file('f', text)], { maxFileBytes: at + cap }).entries;
      expect(e!.text).toBe(`${head('f')}ab`);
      expect(e!.text.isWellFormed()).toBe(true);
      expect(e!.truncated).toBe(true);
    }
    const [whole] = selectChangedFiles([file('f', text)], { maxFileBytes: at + 6 }).entries;
    expect(whole!.text).toBe(`${head('f')}ab\u{1F600}`);
    expect(whole!.truncated).toBe(true);
    const all = added('f', text);
    const [fits] = selectChangedFiles([file('f', text)], { maxFileBytes: bytesOf(all) }).entries;
    expect(fits).toEqual({ path: 'f', text: all });
  });

  it('keeps cuts well formed for 2 and 3 byte sequences and combining marks', () => {
    for (const text of ['\u00e9\u00e9\u00e9', '\u20ac\u20ac\u20ac', 'e\u0301e\u0301e\u0301']) {
      const all = added('f', text);
      for (let cap = 0; cap <= bytesOf(all); cap++) {
        const [e] = selectChangedFiles([file('f', text)], { maxFileBytes: cap }).entries;
        expect(e!.text.isWellFormed()).toBe(true);
        expect(bytesOf(e!.text)).toBeLessThanOrEqual(cap);
        expect(all.startsWith(e!.text)).toBe(true);
        expect(e!.truncated === true).toBe(e!.text !== all);
      }
    }
  });

  it('spends the aggregate budget in sorted order and omits once it is gone', () => {
    const r = selectChangedFiles([file('c', 'cccc'), file('a', 'aaaa'), file('b', 'bbbb')], {
      maxTextBytes: bytesOf(added('a', 'aaaa')) + head('b').length + 2,
    });
    expect(r.entries).toEqual([
      { path: 'a', text: added('a', 'aaaa') },
      { path: 'b', text: `${head('b')}bb`, truncated: true },
    ]);
    expect(r.omitted).toEqual(['c']);
  });

  it('with maxFiles 2 and three files the extra is omitted and the last entry flagged', () => {
    const r = selectChangedFiles([file('c', 'c'), file('a', 'a'), file('b', 'b')], {
      maxFiles: 2,
    });
    expect(r.entries).toEqual([
      { path: 'a', text: added('a', 'a') },
      { path: 'b', text: added('b', 'b'), truncated: true },
    ]);
    expect(r.omitted).toEqual(['c']);
  });

  it('with the real default of 40, 41 files omit exactly the last path', () => {
    const files = Array.from({ length: 41 }, (_, i) => file(`f${String(i).padStart(2, '0')}`, 'x'));
    const r = selectChangedFiles(files);
    expect(r.entries).toHaveLength(40);
    expect(r.omitted).toEqual(['f40']);
    expect(r.entries[39]!.truncated).toBe(true);
    expect(r.entries[38]!.truncated).toBeUndefined();
  });

  it('deleted files count toward maxFiles', () => {
    const r = selectChangedFiles([{ path: 'a', bytes: null }, file('b', 'b'), file('c', 'c')], {
      maxFiles: 2,
    });
    expect(r.entries.map((e) => e.path)).toEqual(['a', 'b']);
    expect(r.omitted).toEqual(['c']);
  });

  it('counts an unreadable file as omitted and flags the last readable entry', () => {
    const r = selectChangedFiles([
      file('a', 'a'),
      { path: 'b', bytes: null, unreadable: true },
      file('c', 'c'),
    ]);
    expect(r.omitted).toEqual(['b']);
    expect(r.entries).toEqual([
      { path: 'a', text: added('a', 'a') },
      { path: 'c', text: added('c', 'c'), truncated: true },
    ]);
  });

  it('reports an unreadable file as omitted when no readable entry exists, a deletion not', () => {
    const unreadable: ChangedFileInput = { path: 'x', bytes: null, unreadable: true };
    expect(selectChangedFiles([unreadable])).toEqual({ entries: [], omitted: ['x'] });
    expect(selectChangedFiles([{ path: 'gone', bytes: null }, unreadable])).toEqual({
      entries: [{ path: 'gone', text: removed('gone'), deleted: true, truncated: true }],
      omitted: ['x'],
    });
  });

  it('flags nothing when every entry fits and omitted is empty', () => {
    const all = added('a', 'a');
    const r = selectChangedFiles([file('a', 'a')], { maxTextBytes: bytesOf(all) });
    expect(r).toEqual({ entries: [{ path: 'a', text: all }], omitted: [] });
  });
});

describe('assembleRecordedResult', () => {
  it('builds a record the schema and the default bounds accept', () => {
    const r = assembleRecordedResult(base(['a.txt', 'b.txt']), [
      file('b.txt', 'bee'),
      file('a.txt', 'ay'),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.changedFiles).toEqual([
      { path: 'a.txt', text: added('a.txt', 'ay') },
      { path: 'b.txt', text: added('b.txt', 'bee') },
    ]);
    expect(r.omitted).toEqual([]);
    expect(recordedResultSchema.safeParse(r.result).success).toBe(true);
    expect(bounded(r.result)).toBe(true);
  });

  it('does not mutate base and returns fresh objects', () => {
    const b = base(['a']);
    const snap = structuredClone(b);
    const r = assembleRecordedResult(b, [file('a', 'x')]);
    expect(b).toEqual(snap);
    expect('changedFiles' in b).toBe(false);
    if (r.ok) expect(r.result).not.toBe(b);
  });

  it('is deterministic across input order', () => {
    const fs = [file('b', 'b'), file('a', 'a'), file('c', 'c')];
    const one = assembleRecordedResult(base(['a', 'b', 'c']), fs);
    const two = assembleRecordedResult(base(['a', 'b', 'c']), [...fs].reverse());
    expect(two).toEqual(one);
  });

  it('shrinks or flags control-character text whose JSON form inflates 6x', () => {
    // 60 bytes of control characters per file: inside the file cap, ~6x in JSON
    const ctl = '\u0001'.repeat(60);
    const limits = {
      maxFileBytes: around + 64,
      maxTextBytes: (around + 64) * 4,
      maxMetadataBytes: 4096,
      maxRecordBytes: 1500,
    };
    const names = ['a', 'b', 'c', 'd'];
    const r = assembleRecordedResult(
      base(names),
      names.map((n) => file(n, ctl)),
      limits,
    );
    // sanity: with the full budget the envelope would be exceeded
    const naive = {
      ...base(names),
      changedFiles: names.map((path) => ({ path, text: added(path, ctl) })),
    };
    expect(canonicalJson(naive).length).toBeGreaterThan(limits.maxRecordBytes);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(canonicalJson(r.result).length).toBeLessThanOrEqual(limits.maxRecordBytes);
    const entries = r.result.changedFiles!;
    expect(entries.some((e) => e.truncated === true)).toBe(true);
    const kept = entries.reduce((n, e) => n + e.text.length, 0);
    expect(kept).toBeLessThan(added('a', ctl).length * names.length);
  });

  it('halving is deterministic: same input, same output', () => {
    const ctl = '\u0001'.repeat(60);
    const limits = {
      maxFileBytes: around + 64,
      maxTextBytes: (around + 64) * 4,
      maxRecordBytes: 1500,
    };
    const names = ['a', 'b', 'c', 'd'];
    const run = () =>
      assembleRecordedResult(
        base(names),
        names.map((n) => file(n, ctl)),
        limits,
      );
    expect(run()).toEqual(run());
  });

  it('a file at its per-file cap of control characters never produces an oversized record', () => {
    const limits = {
      maxFileBytes: around + 60,
      maxTextBytes: (around + 60) * 4,
      maxRecordBytes: 1500,
    };
    const names = ['a', 'b', 'c', 'd'];
    const files = names.map((n) => file(n, '\u0002'.repeat(60)));
    const r = assembleRecordedResult(base(names), files, limits);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(canonicalJson(r.result).length).toBeLessThanOrEqual(limits.maxRecordBytes);
    expect(bounded(r.result, { jsonBytes: limits.maxRecordBytes })).toBe(true);
    expect(r.result.changedFiles!.some((e) => e.truncated === true)).toBe(true);
  });

  it('the record envelope default equals the codec default the grader enforces', () => {
    expect(GRADE_INPUT_LIMITS.maxRecordBytes).toBe(PACK_LIMITS.jsonBytes);
  });

  it('returns record_too_large when even zero text cannot fit', () => {
    const r = assembleRecordedResult(base(['a', 'b']), [file('a', 'x'), file('b', 'y')], {
      maxRecordBytes: 50,
    });
    expect(r).toEqual({ ok: false, reason: 'record_too_large' });
  });

  it('omits a path that is not a member of actualFiles and flags the last entry', () => {
    const r = assembleRecordedResult(base(['a', 'c']), [
      file('a', 'a'),
      file('b', 'b'),
      file('c', 'c'),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.omitted).toEqual(['b']);
    expect(r.result.changedFiles).toEqual([
      { path: 'a', text: added('a', 'a') },
      { path: 'c', text: added('c', 'c'), truncated: true },
    ]);
  });

  it('a lone foreign path leaves no entries and no flag to set', () => {
    const r = assembleRecordedResult(base(['a']), [file('x', 'x')]);
    expect(r).toMatchObject({ ok: true, omitted: ['x'] });
    if (r.ok) expect(r.result.changedFiles).toEqual([]);
  });

  it('an unreadable actual file is omitted and flags the last entry', () => {
    const r = assembleRecordedResult(base(['a', 'b']), [
      file('a', 'x'),
      { path: 'b', bytes: null, unreadable: true },
    ]);
    expect(r).toMatchObject({ ok: true, omitted: ['b'] });
    if (r.ok)
      expect(r.result.changedFiles).toEqual([
        { path: 'a', text: added('a', 'x'), truncated: true },
      ]);
  });

  it('records a deleted path as a deleted entry, leaving actualFiles as given', () => {
    const r = assembleRecordedResult(base(['a', 'gone']), [
      file('a', 'x'),
      { path: 'gone', bytes: null },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.actualFiles).toEqual(['a', 'gone']);
    expect(r.result.changedFiles).toEqual([
      { path: 'a', text: added('a', 'x') },
      { path: 'gone', text: removed('gone'), deleted: true },
    ]);
  });

  it('refuses duplicate paths without throwing', () => {
    expect(assembleRecordedResult(base(['a']), [file('a', 'x'), file('a', 'y')])).toEqual({
      ok: false,
      reason: 'duplicate_path',
    });
  });

  it('refuses metadata above its cap', () => {
    const r = assembleRecordedResult(base(['a']), [file('a', 'x')], { maxMetadataBytes: 100 });
    expect(r).toEqual({ ok: false, reason: 'metadata_too_large' });
    // and the same base is fine with the default cap
    expect(assembleRecordedResult(base(['a']), [file('a', 'x')]).ok).toBe(true);
  });

  it('an actualFiles list above 256 entries is an outcome, never a throw', () => {
    const names = Array.from({ length: 257 }, (_, i) => `f${i}`);
    const r = assembleRecordedResult(base(names), [file('f0', 'x')]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(['schema', 'record_too_large']).toContain(r.reason);
  });

  it('a lone surrogate in metadata is an outcome, never a throw', () => {
    const b = base(['a']);
    b.tests = [{ id: 'bad\uD800', status: 'passed' }];
    const r = assembleRecordedResult(b, [file('a', 'x')]);
    expect(r.ok).toBe(false);
  });

  it('a schema-invalid base is refused as schema', () => {
    const b = base(['a']);
    b.actualFiles = ['/abs/path'];
    expect(assembleRecordedResult(b, [])).toEqual({ ok: false, reason: 'schema' });
  });

  it('a cut emoji never leaves a lone surrogate in the record', () => {
    const r = assembleRecordedResult(base(['a']), [file('a', 'ab\u{1F600}cd')], {
      maxFileBytes: head('a').length + 4,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.changedFiles).toEqual([{ path: 'a', text: `${head('a')}ab`, truncated: true }]);
    expect(() => canonicalJson(r.result)).not.toThrow();
  });

  it('hands the real schema and bounds a record with random control-heavy text', () => {
    const noise = randomBytes(2000).toString('latin1').replace(/\x00/g, '\x01');
    const r = assembleRecordedResult(base(['n']), [file('n', noise)], { maxRecordBytes: 3000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(canonicalJson(r.result).length).toBeLessThanOrEqual(3000);
  });

  // End to end through gradeCandidate needs a valid GradingKey (well over 40 lines of
  // synthetic pack material), so this checks the grader's own gates directly: the same
  // recordedResultSchema and bounded() calls gradeImplementation makes on a record.
  it('negative control: text past the record envelope is invalid to bounded, the assembler fits it', () => {
    const names = ['f0', 'f1', 'f2', 'f3'];
    const limits = { maxFileBytes: 400, maxTextBytes: 1600, maxRecordBytes: 1000 };
    const old = {
      ...base(names),
      changedFiles: names.map((path) => ({ path, text: 'x'.repeat(400) })),
    };
    expect(bounded(old, { jsonBytes: limits.maxRecordBytes })).toBe(false);
    // the assembler, fed the same material, yields a record within the envelope
    const r = assembleRecordedResult(
      base(names),
      names.map((n) => file(n, 'x'.repeat(400))),
      limits,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(bounded(r.result, { jsonBytes: limits.maxRecordBytes })).toBe(true);
    expect(recordedResultSchema.safeParse(r.result).success).toBe(true);
    expect(r.result.changedFiles!.every((e) => [...e.text].length <= 400)).toBe(true);
    expect(r.result.changedFiles!.length).toBeLessThanOrEqual(names.length);
  });
});
