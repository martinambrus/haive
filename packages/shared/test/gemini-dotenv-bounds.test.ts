import { beforeEach, expect, it, vi } from 'vitest';
const parser = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock('dotenv', async (original) => {
  const real = await original<typeof import('dotenv')>();
  parser.parse.mockImplementation(real.parse);
  return { ...real, parse: parser.parse };
});
import * as core from '../src/tooling/project-tooling.js';
const source = (text: string) => [
  { path: '.gemini/settings.json', bytes: Buffer.from('{}') },
  { path: '.gemini/.env', bytes: Buffer.from(text) },
];
const prefix = 'GOOGLE_GEMINI_BASE_URL=x\n';
beforeEach(() => {
  parser.parse.mockClear();
});
it('skips parsing without the literal endpoint key and reuses a capture across preview and reveal', () => {
  core.projectGeminiSettings(source('OTHER=inactive'));
  expect(parser.parse).not.toHaveBeenCalled();
  const inputs = source(prefix);
  const binding = {
    ownerId: '',
    repositoryId: '',
    family: 'gemini' as const,
    cwdRel: '.',
    loaderContract: core.GEMINI_LOADER_CONTRACT,
  };
  core.projectGeminiSettings(inputs);
  core.toolingPreviewForm(binding, inputs, null, 'now');
  core.toolingPreviewWithheld(inputs, 'gemini');
  core.toolingRestorableText(inputs, true, 'gemini');
  expect(parser.parse).toHaveBeenCalledTimes(1);
});
it.each([
  ['whitespace/newlines', '\n'.repeat(4), '\n'.repeat(5), { dotenvWhitespace: 4 }],
  ['key-like run', 'A'.repeat(32), 'A'.repeat(33), { dotenvLineBytes: 32 }],
  ...["'", '"', '`'].map(
    (quote) =>
      [
        `unclosed ${quote}`,
        `A=${quote}${'x'.repeat(29)}`,
        `A=${quote}${'x'.repeat(30)}`,
        { dotenvLineBytes: 32 },
      ] as const,
  ),
  ['comment', '#' + 'x'.repeat(31), '#' + 'x'.repeat(32), { dotenvLineBytes: 32 }],
  ['short lines', 'A=1\n'.repeat(4), 'A=1\n'.repeat(5), { dotenvBytes: prefix.length + 16 }],
] as const)('bounds %s before invoking dotenv', (_name, at, over, limits) => {
  // The key-bearing line is separated from the measured whitespace run by a comment.
  const head = prefix + (_name === 'whitespace/newlines' ? '#' : '');
  const extra = limits;
  core.projectGeminiSettings(source(head + at), {}, extra);
  parser.parse.mockClear();
  expect(() => core.projectGeminiSettings(source(head + over), {}, extra)).toThrow(
    expect.objectContaining({ reason: 'bounds' }),
  );
  expect(parser.parse).not.toHaveBeenCalled();
});
it('pins the measured production limits', () => {
  expect(core.TOOLING_LIMITS).toMatchObject({
    dotenvBytes: 16_384,
    dotenvLineBytes: 4096,
    dotenvWhitespace: 64,
    endpointChars: 2048,
  });
});
it('bounds endpoint values at the injected limit', () => {
  const limit = { endpointChars: 8 };
  expect(
    core.projectGeminiSettings(source('GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(8)), {}, limit).env
      ?.GOOGLE_GEMINI_BASE_URL,
  ).toHaveLength(8);
  expect(() =>
    core.projectGeminiSettings(source('GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(9)), {}, limit),
  ).toThrow(expect.objectContaining({ reason: 'bounds' }));
});

// Room for the key-bearing head, so only the payload can put a file over the limit.
const fileLimit = { dotenvBytes: Buffer.byteLength(prefix + '#') + 6 };
const unparsedShapes = [
  ['file size', Buffer.from('A=1\n'.repeat(9)), fileLimit, 'bounds'],
  ['long line', Buffer.from('A=' + 'x'.repeat(31)), { dotenvLineBytes: 32 }, 'bounds'],
  ['blank lines', Buffer.from('\n'.repeat(5)), { dotenvWhitespace: 4 }, 'bounds'],
  ['indent', Buffer.from(' '.repeat(5) + 'A=1'), { dotenvWhitespace: 4 }, 'bounds'],
  ['non-UTF-8', Buffer.from([0xff]), {}, 'malformed'],
  ['NUL', Buffer.from('A=\0'), {}, 'malformed'],
] as const;
it.each(unparsedShapes)(
  'ignores selected keyless %s bytes without validation or parsing',
  (_name, bytes, limits) => {
    const inputs = source('');
    inputs[1]!.bytes = bytes;
    expect(core.hasRestorableGeminiTooling(inputs, {}, limits)).toBe(false);
    expect(core.projectGeminiSettings(inputs, {}, limits)).toEqual({});
    expect(parser.parse).not.toHaveBeenCalled();
  },
);
it.each(unparsedShapes)(
  'still refuses selected key-bearing %s before parsing',
  (_name, bytes, limits, reason) => {
    const inputs = source('');
    inputs[1]!.bytes = Buffer.concat([Buffer.from(prefix + '#'), bytes]);
    for (const project of [core.hasRestorableGeminiTooling, core.projectGeminiSettings])
      expect(() => project(inputs, {}, limits)).toThrow(expect.objectContaining({ reason }));
    expect(parser.parse).not.toHaveBeenCalled();
  },
);
it('parses a selected key-bearing file at the size limit', () => {
  const inputs = source(prefix + '#' + 'x'.repeat(6));
  expect(core.projectGeminiSettings(inputs, {}, fileLimit).env?.GOOGLE_GEMINI_BASE_URL).toBe('x');
  expect(parser.parse).toHaveBeenCalledTimes(1);
});
it.each(['', prefix])(
  'never validates or parses shadowed key-bearing bytes behind %j',
  (nearest) => {
    const inputs = [
      ...source(nearest),
      { path: '.env', bytes: Buffer.from(prefix + 'x'.repeat(16_384)) },
    ];
    expect(core.hasRestorableGeminiTooling(inputs)).toBe(Boolean(nearest));
    expect(core.projectGeminiSettings(inputs)).toEqual(
      nearest ? { env: { GOOGLE_GEMINI_BASE_URL: 'x' } } : {},
    );
    expect(parser.parse).toHaveBeenCalledTimes(nearest ? 1 : 0);
    if (nearest) expect(parser.parse).toHaveBeenCalledWith(nearest);
  },
);

it.each([
  ['# GOOGLE_GEMINI_BASE_URL=https://example.test\n', false],
  ['OTHER="first\nGOOGLE_GEMINI_BASE_URL=inside\nlast"', false],
  ['OTHER=GOOGLE_GEMINI_BASE_URL', false],
  ['export GOOGLE_GEMINI_BASE_URL=', true],
  ['# comment\r\nGOOGLE_GEMINI_BASE_URL: https://example.test', true],
] as const)(
  'agrees on Gemini endpoint presence before and after review for %j',
  (text, present) => {
    const inputs = source(text);
    const binding = {
      ownerId: '',
      repositoryId: '',
      family: 'gemini' as const,
      cwdRel: '.',
      loaderContract: core.GEMINI_LOADER_CONTRACT,
    };
    expect(core.hasRestorableGeminiTooling(inputs)).toBe(present);
    expect(parser.parse).not.toHaveBeenCalled();
    expect(core.toolingReview(binding, inputs, null, 'now').empty).toBe(!present);
    expect(Boolean(core.projectGeminiSettings(inputs).env)).toBe(present);
  },
);
