import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// docs/architecture/statistics.md: report text is neutral-400 or lighter on the dark background.
// neutral-500 and darker fall below WCAG AA for body text there.
const WEB = fileURLToPath(new URL('../../src/web', import.meta.url));
const TOO_DARK = /\btext-neutral-(?:500|600|700|800|900|950)\b/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : /\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

describe('statistics text contrast', () => {
  it('uses no text class darker than neutral-400', () => {
    const files = sources(WEB);
    expect(files.length).toBeGreaterThan(0);
    const hits = files.flatMap((f) =>
      (readFileSync(f, 'utf8').match(TOO_DARK) ?? []).map((m) => `${f.slice(WEB.length)}: ${m}`),
    );
    expect(hits).toEqual([]);
  });
});
