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
  });
});
it('bounds endpoint values at 2048 characters', () => {
  expect(
    core.projectGeminiSettings(source('GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(2048))).env
      ?.GOOGLE_GEMINI_BASE_URL,
  ).toHaveLength(2048);
  expect(() =>
    core.projectGeminiSettings(source('GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(2049))),
  ).toThrow(expect.objectContaining({ reason: 'bounds' }));
});
