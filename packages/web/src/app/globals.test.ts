import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('uses the dark scheme for native controls and scrollbars throughout the app', () => {
  const css = readFileSync(new URL('./globals.css', import.meta.url), 'utf8');
  expect(css.match(/:root\s*\{[^}]*\}/)?.[0]).toMatch(/color-scheme:\s*dark;/);
});
