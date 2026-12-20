import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { findPackageJSON } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  COHORT_RECIPE,
  COHORT_RECIPE_HASH,
  INVENTORY_LIMITS,
  inventoryDigest,
  readInventory,
  readInstallationFile,
  resolveInstallation,
} from '../src/benchmark/cohort-inventory.js';
import * as safe from '@haive/shared/fs-safe';

vi.mock('node:module', async (original) => {
  const actual = await original<typeof import('node:module')>();
  return { ...actual, findPackageJSON: vi.fn(actual.findPackageJSON) };
});
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function tree(order = ['a.js', 'b.js']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-cohort-inv-'));
  roots.push(root);
  for (const name of order) await writeFile(path.join(root, name), `${name}\r\n`, { mode: 0o644 });
  return { root, targets: [{ anchor: root, rel: '', logical: 'runtime' }] };
}
const read = (targets: Parameters<typeof readInventory>[2]) =>
  readInventory('test', 'source', targets);

describe('cohort inventory recipe v1', () => {
  it('pins the production inventory limits', () => {
    expect(INVENTORY_LIMITS).toEqual({
      entries: 100_000,
      bytes: 4 * 1024 * 1024 * 1024,
      fileBytes: 512 * 1024 * 1024,
      depth: 64,
      packages: 1024,
      manifestBytes: 1024 * 1024,
      jsonBytes: 32 * 1024 * 1024,
    });
  });
  it('pins the versioned recipe identity', () => {
    expect(COHORT_RECIPE.version).toBe('bench-cohort-v1');
    expect(COHORT_RECIPE_HASH).toBe(
      'd0d09951fdac8e0f2358ca809d24587a19aaae8ec6277e157b8430b067c74d8e',
    );
  });

  it('states the ambient source-loader boundary without claiming to measure it', () => {
    for (const boundary of [
      'tsx',
      'tsconfig',
      'TSX_TSCONFIG_PATH',
      'NODE_OPTIONS',
      'Node executable bytes',
    ])
      expect(COHORT_RECIPE.sourceToolingBoundary).toContain(boundary);
  });
  it('pins raw bytes, logical order and executable modes independently of relocation/enumeration', async () => {
    const a = await tree();
    const b = await tree(['b.js', 'a.js']);
    const measured = await read(a.targets);
    expect(measured.entries).toEqual(
      ['a.js', 'b.js'].map((name) => ({
        path: `runtime/${name}`,
        mode: '100644',
        bytes: 6,
        sha256: sha256(`${name}\r\n`),
      })),
    );
    expect(measured.hash).toBe(
      sha256(
        canonicalJson({
          recipeVersion: COHORT_RECIPE.version,
          role: 'test',
          executionMode: 'source',
          entries: measured.entries,
        }),
      ),
    );
    expect(await read(b.targets)).toEqual(measured);
    expect(inventoryDigest('test', 'source', [...measured.entries].reverse())).toBe(measured.hash);
    expect(inventoryDigest('other', 'source', measured.entries)).not.toBe(measured.hash);
    expect(inventoryDigest('test', 'dist', measured.entries)).not.toBe(measured.hash);
  });
  it.each(['bytes', 'mode', 'add', 'delete'] as const)(
    'changes the digest for %s',
    async (edit) => {
      const t = await tree();
      const before = await read(t.targets);
      if (edit === 'bytes') await writeFile(path.join(t.root, 'a.js'), 'a.js\n');
      if (edit === 'mode') await chmod(path.join(t.root, 'a.js'), 0o755);
      if (edit === 'add') await writeFile(path.join(t.root, 'c.wasm'), 'asset');
      if (edit === 'delete') await rm(path.join(t.root, 'a.js'));
      expect((await read(t.targets)).hash).not.toBe(before.hash);
    },
  );
  it('excludes only declared metadata and inventories runtime assets', async () => {
    const t = await tree();
    const before = await read(t.targets);
    for (const pattern of COHORT_RECIPE.excluded)
      await writeFile(path.join(t.root, `a${pattern.slice(1)}`), 'metadata');
    expect((await read(t.targets)).hash).toBe(before.hash);
    for (const name of ['query.sql', 'a.map.js', 'a.d.ts.js', 'a.tsbuildinfo.js'])
      await writeFile(path.join(t.root, name), 'runtime asset');
    expect((await read(t.targets)).hash).not.toBe(before.hash);
  });
  it.each(['link', 'missing', 'unreadable', 'empty'])(
    'refuses %s inventories without exposing paths',
    async (kind) => {
      const t = await tree();
      if (kind === 'link') await symlink('a.js', path.join(t.root, 'link'));
      if (kind === 'missing') t.targets[0]!.rel = 'absent';
      if (kind === 'unreadable') await chmod(path.join(t.root, 'a.js'), 0);
      if (kind === 'empty')
        await Promise.all(['a.js', 'b.js'].map((p) => rm(path.join(t.root, p))));
      await expect(read(t.targets)).rejects.toMatchObject({
        code: 'cohort_measurement_unavailable',
        message: 'cohort_measurement_unavailable',
      });
    },
  );
  it('refuses changes during either pass, including same bytes replaced by another inode', async () => {
    const t = await tree();
    const original = safe.readdirNoFollow;
    let calls = 0;
    vi.spyOn(safe, 'readdirNoFollow').mockImplementation(async (...args) => {
      if (++calls === 2) {
        await rm(path.join(t.root, 'a.js'));
        await writeFile(path.join(t.root, 'a.js'), 'a.js\r\n');
      }
      return original(...args);
    });
    await expect(read(t.targets)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
  });
  it('orders code points rather than locale collation', async () => {
    const t = await tree(['Z.js', 'a.js']);
    const names = (await read(t.targets)).entries.map((e) => e.path);
    expect(names).toEqual(['runtime/Z.js', 'runtime/a.js']);
    expect([...names].sort((a, b) => a.localeCompare(b))).not.toEqual(names);
  });
  it.each(['source', 'dist'] as const)('selects the worker %s anchor tree', async (mode) => {
    const resolved = await resolveInstallation({}, mode);
    const worker = resolved.worker.filter((target) => target.logical.startsWith('worker/'));
    expect(resolved.executionMode).toBe(mode);
    expect(
      worker.find((target) => target.logical === `worker/${mode === 'source' ? 'src' : 'dist'}`),
    ).toMatchObject({ rel: mode === 'source' ? 'src' : 'dist' });
    expect(
      worker.some((target) => target.logical === `worker/${mode === 'source' ? 'dist' : 'src'}`),
    ).toBe(false);
  });
  it('refuses a change during the FIRST inventory pass', async () => {
    const t = await tree();
    const listing = vi.spyOn(safe, 'readdirNoFollow');
    const original = safe.openFileNoFollow;
    let changed = false;
    vi.spyOn(safe, 'openFileNoFollow').mockImplementation(async (...args) => {
      if (!changed && args[0] === t.root && args[1] === 'a.js') {
        changed = true;
        await chmod(path.join(t.root, 'a.js'), 0o755);
      }
      return original(...args);
    });
    await expect(read(t.targets)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
    expect(changed).toBe(true);
    expect(listing).toHaveBeenCalledTimes(1);
  });
  it('checks the held file stamp after reading bytes', async () => {
    const t = await tree();
    const original = safe.openFileNoFollow;
    vi.spyOn(safe, 'openFileNoFollow').mockImplementation(async (...args) => {
      const handle = await original(...args);
      if (handle) {
        const stat = handle.stat.bind(handle);
        let stats = 0;
        vi.spyOn(handle, 'stat').mockImplementation(async () => {
          if (++stats === 2) await chmod(path.join(t.root, 'a.js'), 0o755);
          return stat();
        });
      }
      return handle;
    });
    await expect(readInstallationFile(t.root, 'a.js', 64)).rejects.toMatchObject({
      code: 'cohort_measurement_changed',
    });
  });
  it.each(['replacement', 'missing'])('checks the named file stamp: %s', async (kind) => {
    const t = await tree();
    const original = safe.lstatNoFollow;
    vi.spyOn(safe, 'lstatNoFollow').mockImplementation(async (...args) => {
      await rm(path.join(t.root, 'a.js'));
      if (kind === 'replacement') await writeFile(path.join(t.root, 'a.js'), 'a.js\r\n');
      return original(...args);
    });
    await expect(readInstallationFile(t.root, 'a.js', 64)).rejects.toMatchObject({
      code: 'cohort_measurement_changed',
    });
  });
  it('uses small injected bounds for files, bytes, depth and packages', async () => {
    const t = await tree();
    for (const limits of [{ entries: 1 }, { bytes: 4 }, { fileBytes: 4 }])
      await expect(readInventory('test', 'source', t.targets, limits)).rejects.toMatchObject({
        code: 'cohort_measurement_unavailable',
      });
    await mkdir(path.join(t.root, 'nested'));
    await writeFile(path.join(t.root, 'nested', 'x'), 'x');
    await expect(readInventory('test', 'source', t.targets, { depth: 0 })).rejects.toMatchObject({
      code: 'cohort_measurement_unavailable',
    });
    await expect(resolveInstallation({ manifestBytes: 1 })).rejects.toMatchObject({
      code: 'cohort_measurement_unavailable',
    });
    await expect(resolveInstallation({ packages: 1 })).rejects.toMatchObject({
      code: 'cohort_measurement_unavailable',
    });
  });
  it('compiled module bytes change identity in source execution with build unchanged', async () => {
    const t = await tree(['runtime.js']);
    const before = await readInventory('benchmark-module', 'source', t.targets);
    await writeFile(path.join(t.root, 'runtime.js'), 'stale compiled module');
    expect((await readInventory('benchmark-module', 'source', t.targets)).hash).not.toBe(
      before.hash,
    );
  });
  it('reports an inventory deleted between passes as changed', async () => {
    const t = await tree();
    const original = safe.readdirNoFollow;
    let calls = 0;
    vi.spyOn(safe, 'readdirNoFollow').mockImplementation(async (...args) => {
      if (++calls === 2)
        await Promise.all(['a.js', 'b.js'].map((name) => rm(path.join(t.root, name))));
      return original(...args);
    });
    await expect(read(t.targets)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
  });
  it('measures pnpm regular-file hardlinks and detects edits through either name', async () => {
    const t = await tree();
    await link(path.join(t.root, 'a.js'), path.join(t.root, 'shared.js'));
    const before = await read(t.targets);
    await writeFile(path.join(t.root, 'shared.js'), 'updated via store link');
    const after = await read(t.targets);
    expect(after.hash).not.toBe(before.hash);
    expect(after.entries.find((e) => e.path.endsWith('/a.js'))!.sha256).toBe(
      after.entries.find((e) => e.path.endsWith('/shared.js'))!.sha256,
    );
  });
  it('refuses unsupported and missing required dependency resolution', async () => {
    vi.mocked(findPackageJSON).mockReturnValueOnce(undefined);
    await expect(resolveInstallation()).rejects.toMatchObject({
      code: 'cohort_measurement_unavailable',
    });
    const t = await tree();
    await writeFile(
      path.join(t.root, 'package.json'),
      JSON.stringify({ name: '@haive/shared', dependencies: { missing: '1' } }),
    );
    const resolver = vi.mocked(findPackageJSON);
    const real = resolver.getMockImplementation()!;
    resolver.mockImplementation((specifier, base) => {
      if (specifier === '@haive/shared' || specifier === '@haive/database')
        return path.join(t.root, 'package.json');
      if (specifier === 'missing') return undefined;
      return real(specifier, base);
    });
    try {
      await expect(resolveInstallation()).rejects.toMatchObject({
        code: 'cohort_measurement_unavailable',
      });
    } finally {
      resolver.mockImplementation(real);
    }
  });
});
