import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { guardDevCache } from '../web-dev-cache.mjs';

function web(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-dev-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src', 'generated'), { recursive: true });
  writeFileSync(join(root, 'src', 'generated', 'module-pages.ts'), 'export {};\n');
  const turbopack = join(root, '.next', 'dev', 'cache', 'turbopack');
  const warm = () => {
    mkdirSync(turbopack, { recursive: true });
    writeFileSync(join(turbopack, 'entry'), 'cached');
  };
  return { root, turbopack, warm };
}

// The T1001 case: the cache was written before gen-modules produced a file globals.css imports.
test('drops the Turbopack cache when a generated file appeared since it was written', (t) => {
  const w = web(t);
  w.warm();
  assert.equal(guardDevCache(w.root), 'dropped', 'a cache with no stamp predates the guard');
  w.warm();
  writeFileSync(join(w.root, 'src', 'generated', 'module-sources.css'), '');
  assert.equal(guardDevCache(w.root), 'dropped');
  assert.equal(existsSync(w.turbopack), false);
});

test('drops it when a generated file changed, and keeps it warm otherwise', (t) => {
  const w = web(t);
  guardDevCache(w.root);
  w.warm();
  assert.equal(guardDevCache(w.root), 'warm');
  assert.equal(existsSync(join(w.turbopack, 'entry')), true);
  writeFileSync(join(w.root, 'src', 'generated', 'module-pages.ts'), 'export const x = 1;\n');
  assert.equal(guardDevCache(w.root), 'dropped');
  assert.equal(existsSync(w.turbopack), false);
});

test('a fresh volume with no .next gets a stamp and nothing to drop', (t) => {
  const w = web(t);
  assert.equal(guardDevCache(w.root), 'stamped');
  assert.equal(existsSync(join(w.root, '.next', 'dev', 'cache', 'haive-generated.sha256')), true);
  assert.equal(guardDevCache(w.root), 'warm');
});

test('ignores a subdirectory under src/generated instead of failing', (t) => {
  const w = web(t);
  mkdirSync(join(w.root, 'src', 'generated', 'nested'));
  assert.equal(guardDevCache(w.root), 'stamped');
  assert.equal(guardDevCache(w.root), 'warm');
});
