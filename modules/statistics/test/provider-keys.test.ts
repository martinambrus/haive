import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keys both provider lists by the SQL provider/auth grouping', () => {
  const page = readFileSync(new URL('../src/web/stats-page.tsx', import.meta.url), 'utf8');
  expect(page.match(/key=\{JSON.stringify\(\[p.provider, p.authMode\]\)\}/g)).toHaveLength(2);
  expect(page).not.toContain('key={p.provider}');
});
