import { describe, expect, it } from 'vitest';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { TESTER_TRACE_LIMITS, readTesterTrace } from './_tester-trace.js';

describe('08a tester trace', () => {
  const row = { action: 'click', target: 'Save', result: 'Saved', screenshot: '01-save.webp' };
  const report = (...trace: unknown[]) => ({ candidate: { passed: true, trace }, cut: false });

  it('pins production limits and counts whole rows omitted before validation', () => {
    expect(TESTER_TRACE_LIMITS).toEqual({
      rows: 40,
      bytes: 8192,
      action: 32,
      target: 120,
      result: 200,
      screenshot: 96,
    });
    const rows = report(
      null,
      row,
      { ...row, result: ' ' },
      { ...row, target: 3 },
      { ...row, screenshot: false },
      { ...row, action: 'assert', extra: 'ignored' },
      row,
    );
    expect(readTesterTrace(rows, { rows: 6 })).toEqual({
      status: 'reported',
      rows: [row, { ...row, action: 'assert' }],
      omitted: 5,
    });
  });

  it.each([
    [null, undefined],
    ['', undefined],
    ['  ', undefined],
    ['.haive/screenshots/01-save.webp', row.screenshot],
    ['/tmp/shots/01-save.webp', row.screenshot],
    ['C:\\shots\\01-save.webp', row.screenshot],
    ['shots/..', undefined],
    ['shots/', undefined],
    ['shots/a?secret', undefined],
    ['shots/a?redirect=/secret', undefined],
    ['shots/a\nb', undefined],
  ])('keeps the action with screenshot %j', (screenshot, expected) => {
    const { action, target, result } = row;
    expect(readTesterTrace(report({ ...row, screenshot }))).toStrictEqual({
      status: 'reported',
      rows: [{ action, target, result, ...(expected ? { screenshot: expected } : {}) }],
      omitted: 0,
    });
  });

  it('ignores a repaired trace and marks missing and unusable evidence unavailable', () => {
    for (const input of [
      null,
      { candidate: { passed: true }, cut: false },
      { ...report(row), cut: true },
      report(),
      report({}),
    ]) {
      expect(readTesterTrace(input)).toMatchObject({ status: 'unavailable', rows: [] });
    }
  });

  it('strips bidi and invisible controls before scrubbing and clipping every label', () => {
    const hidden =
      '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200b\u200c\u200d\u200e\u200f\ufeff\u061c\u2060\u00ad';
    const input = report({
      action: 'cl' + hidden + 'ick',
      target: 'Sa' + hidden + 've',
      result: 'gh' + hidden + 'p_' + 'a1B2c3'.repeat(6),
      screenshot: '01-' + hidden + 'save.webp',
    });
    expect(readTesterTrace(input, { target: 4 }).rows).toEqual([
      { ...row, result: CREDENTIAL_WITHHELD },
    ]);
  });

  it('scrubs each field before clipping by Unicode code point', () => {
    const secret = 'ghp_' + 'a1B2c3'.repeat(6);
    const input = report({
      ...row,
      action: secret,
      target: '👀ok',
      result: secret,
      screenshot: '🖼️x.webp',
    });
    expect(readTesterTrace(input, { action: 5, target: 2, result: 7, screenshot: 3 }).rows).toEqual(
      [
        {
          action: CREDENTIAL_WITHHELD.slice(0, 5),
          target: '👀o',
          result: CREDENTIAL_WITHHELD.slice(0, 7),
          screenshot: '🖼x.',
        },
      ],
    );
  });

  it('includes JSON escaping, metadata and UTF-8 in the serialized limit', () => {
    const entry = { ...row, result: '"👀"' };
    const one = { status: 'reported', rows: [entry], omitted: 1 };
    const bytes = Buffer.byteLength(JSON.stringify(one));
    const input = report(entry, entry);
    expect(readTesterTrace(input, { bytes })).toEqual(one);
    const under = readTesterTrace(input, { bytes: bytes - 1 });
    expect(under).toEqual({ status: 'unavailable', rows: [], omitted: 2 });
    expect(Buffer.byteLength(JSON.stringify(under))).toBeLessThan(bytes);
  });
});
