import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { treeState } from '../scripts/check-serena-launcher.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'haive-tree-state-'));
  writeFileSync(join(root, 'a.php'), '<?php // one\n', { mode: 0o644 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('is the same for an untouched tree', () => {
  expect(treeState(root)).toBe(treeState(root));
});

it.each([
  ['an edited file', () => writeFileSync(join(root, 'a.php'), '<?php // two\n')],
  ['a new file', () => writeFileSync(join(root, 'b.php'), '')],
  ['a deleted file', () => rmSync(join(root, 'a.php'))],
  ['a changed mode', () => chmodSync(join(root, 'a.php'), 0o600)],
])('changes with %s', (_name, change) => {
  const before = treeState(root);
  change();
  expect(treeState(root)).not.toBe(before);
});
