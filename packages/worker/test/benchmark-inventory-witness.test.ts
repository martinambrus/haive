import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { readInventory } from '../src/benchmark/cohort-inventory.js';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
it.each(['bytes', 'mode', 'addition', 'deletion', 'replacement', 'link'] as const)(
  'the retained inventory witness refuses %s changes without trusting a build stamp',
  async (change) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'bench-witness-'));
    roots.push(root);
    await mkdir(path.join(root, 'runtime'));
    const file = path.join(root, 'runtime/a.js');
    await writeFile(file, 'before');
    const measured = await readInventory('worker', 'source', [
      { anchor: root, rel: 'runtime', logical: 'worker' },
    ]);
    await measured.verifyUnchanged();
    if (change === 'bytes') await writeFile(file, 'after!');
    if (change === 'mode') await chmod(file, 0o755);
    if (change === 'addition') await writeFile(path.join(root, 'runtime/b.js'), 'new');
    if (change === 'deletion') await rm(file);
    if (change === 'replacement') {
      await writeFile(path.join(root, 'other'), 'before');
      await rename(path.join(root, 'other'), file);
    }
    if (change === 'link') {
      await rm(file);
      await symlink('../other', file);
    }
    await expect(measured.verifyUnchanged()).rejects.toMatchObject({
      code: 'cohort_measurement_changed',
    });
  },
);

it('hardlinked installed files tolerate external link churn but still refuse content changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-witness-links-'));
  roots.push(root);
  await mkdir(path.join(root, 'runtime'));
  const file = path.join(root, 'runtime/a.js');
  await writeFile(file, 'before');
  await link(file, path.join(root, 'store'));
  const measured = await readInventory('worker', 'source', [
    { anchor: root, rel: 'runtime', logical: 'worker' },
  ]);
  await link(file, path.join(root, 'other-install'));
  await measured.verifyUnchanged();
  await rm(path.join(root, 'other-install'));
  await rm(path.join(root, 'store'));
  await measured.verifyUnchanged();
  await writeFile(file, 'after!');
  await expect(measured.verifyUnchanged()).rejects.toMatchObject({
    code: 'cohort_measurement_changed',
  });
});
