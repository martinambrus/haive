import { describe, expect, it } from 'vitest';
import { looksLikeMarkdown } from './looks-like-markdown';

describe('looksLikeMarkdown', () => {
  it('detects a heading line', () => {
    expect(looksLikeMarkdown('## A heading')).toBe(true);
    expect(looksLikeMarkdown('prose\n### deeper heading\nmore prose')).toBe(true);
  });

  it('detects fenced code, inline code, bold and links', () => {
    expect(looksLikeMarkdown('```\ncode\n```')).toBe(true);
    expect(looksLikeMarkdown('~~~\ncode\n~~~')).toBe(true);
    expect(looksLikeMarkdown('run `make build` now')).toBe(true);
    expect(looksLikeMarkdown('a **bold** run')).toBe(true);
    expect(looksLikeMarkdown('see [docs](https://example.com) here')).toBe(true);
  });

  it('keeps newlines in a note with escaped repository text', () => {
    const note = 'run \\`make\\`\ncheck \\*\\*status\\*\\*\nsee \\[docs\\](url)';
    expect(looksLikeMarkdown(note)).toBe(false);
  });

  it.each([0, 1, 2, 3, 4])('checks for a heading after %i backslashes', (count) => {
    expect(looksLikeMarkdown('note\n' + '\\'.repeat(count) + '# x')).toBe(count === 0);
  });

  it.each([
    ['   # x', true],
    ['    # x', false],
    ['\t# x', false],
  ] as const)('checks heading indentation in %j', (body, expected) => {
    expect(looksLikeMarkdown(body)).toBe(expected);
  });

  it.each(['`code`', '**bold**', '[docs](url)'])(
    'recognizes %s only after an even number of backslashes',
    (signal) => {
      for (const count of [0, 1, 2, 3, 4]) {
        const body = 'note\n' + '\\'.repeat(count) + signal;
        expect(looksLikeMarkdown(body), body).toBe(count % 2 === 0);
      }
    },
  );

  it.each(['`code\\`', '`C:\\`', '`\\`', '`code\\\\`'])(
    'keeps backslashes literal inside %s',
    (body) => {
      expect(looksLikeMarkdown(body)).toBe(true);
    },
  );

  it.each(['**bold\\**', '[docs\\](url)', '[docs]\\(url)', '[docs](url\\)'])(
    'ignores an escaped delimiter inside %s',
    (body) => {
      expect(looksLikeMarkdown(body)).toBe(false);
    },
  );

  it('still finds real markup alongside escaped delimiters', () => {
    expect(looksLikeMarkdown('\\`literal\\`\nsee [a\\]b](url)')).toBe(true);
    expect(looksLikeMarkdown('**a\\*b**')).toBe(true);
  });

  it('stays conservative on plain text that merely looks markedy', () => {
    // The heuristic decides only the line-break policy, so a false positive
    // would hard-wrap prose that was meant to keep its newlines.
    expect(looksLikeMarkdown('Just a sentence.')).toBe(false);
    expect(looksLikeMarkdown('- a bullet-like line\n- another')).toBe(false);
    expect(looksLikeMarkdown('2 * 3 * 4 = 24')).toBe(false);
    expect(looksLikeMarkdown('snake_case_name and _emphasis_')).toBe(false);
    expect(looksLikeMarkdown('a single `backtick')).toBe(false);
    expect(looksLikeMarkdown('[bracket] (paren) without a link')).toBe(false);
  });

  it('does not span lines for inline constructs', () => {
    expect(looksLikeMarkdown('**starts here\nand ends** later')).toBe(false);
  });
});
