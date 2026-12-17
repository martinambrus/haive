import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, cp, rm, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotFromFiles } from '../src/benchmark/assemble-pack.js';
import {
  assertAnchoredRows,
  inspectTree,
  inspectSources,
  SOURCE_INVENTORY_MAX_NAMES,
} from '../src/benchmark/manifest-inputs.js';

describe('benchmark descriptor boundary', () => {
  let template: string;
  let copy: string;
  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), 'benchmark-template-'));
    await mkdir(join(template, 'src'));
    await mkdir(join(template, '.git'));
    await writeFile(join(template, 'src/code.ts'), 'authored');
  });
  afterAll(async () => rm(template, { recursive: true, force: true }));
  beforeEach(async () => {
    copy = await mkdtemp(join(tmpdir(), 'benchmark-copy-'));
    await cp(template, copy, { recursive: true });
  });
  afterEach(async () => rm(copy, { recursive: true, force: true }));
  it('pins bytes, executable modes, directories and untracked additions', async () => {
    const before = await inspectTree(copy);
    expect(before.files.map((f) => f.path)).toEqual(['src/code.ts']);
    expect(before.directories).toEqual(['src']);
    await chmod(join(copy, 'src/code.ts'), 0o755);
    await writeFile(join(copy, 'new.txt'), 'new');
    const after = await inspectTree(copy);
    expect(after.hash).not.toBe(before.hash);
    expect(after.files.find((f) => f.path === 'src/code.ts')!.mode).toBe('100755');
    expect(await inspectSources(copy, ['src/code.ts'])).toEqual({
      'src/code.ts': before.files[0]!.sha256,
    });
  });
  it('reconstructs selected-tree ordering exactly as descriptor inspection does', async () => {
    await mkdir(join(copy, 'a'));
    await writeFile(join(copy, 'a', 'child.php'), 'child');
    await writeFile(join(copy, 'a.txt'), 'sibling');
    await mkdir(join(copy, 'a.b'));
    await writeFile(join(copy, 'a.b', 'other.php'), 'other');
    const inspected = await inspectTree(copy);
    expect(snapshotFromFiles(inspected.files)).toEqual(inspected);
  });
  it('bounds the source inventory by an injectable name limit', async () => {
    expect(SOURCE_INVENTORY_MAX_NAMES).toBe(256);
    await writeFile(join(copy, 'b.ts'), 'b');
    await expect(inspectSources(copy, ['src/code.ts', 'b.ts'], { maxNames: 1 })).rejects.toThrow(
      'Missing/duplicate source inventory',
    );
    expect(
      Object.keys(await inspectSources(copy, ['src/code.ts', 'b.ts'], { maxNames: 2 })),
    ).toEqual(['src/code.ts', 'b.ts']);
  });
  it('refuses only host workspace fields that leave the anchor', () => {
    const anchor = '/srv/repos/u/r';
    const worktreeRow = {
      output: { worktreePath: anchor, sandboxWorktreePath: '/haive/workdir/.haive/worktrees/t' },
    };
    expect(() => assertAnchoredRows([worktreeRow], anchor)).not.toThrow();
    expect(() => assertAnchoredRows([{ output: { localPath: null } }], anchor)).not.toThrow();
    expect(() =>
      assertAnchoredRows([{ output: { nested: { worktreePath: '/elsewhere' } } }], anchor),
    ).toThrow('external workspace');
    expect(() => assertAnchoredRows([{ storagePath: '/other' }], anchor)).toThrow(
      'external workspace',
    );
  });
  it('refuses absent inputs, links and injectable bounds', async () => {
    await expect(inspectSources(copy, ['missing.ts'])).rejects.toThrow();
    await expect(inspectTree(copy, { bytes: 2, entries: 4 })).rejects.toThrow('oversize');
    await expect(inspectTree(copy, { bytes: 32, entries: 1 })).rejects.toThrow('entry limit');
    await symlink(join(template, 'src/code.ts'), join(copy, 'linked.ts'));
    await expect(inspectTree(copy)).rejects.toThrow('link/special');
    await expect(inspectSources(copy, ['linked.ts'])).rejects.toThrow();
  });
});
