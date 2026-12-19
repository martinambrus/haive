import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  link,
  chmod,
  stat,
  readdir,
  readFile,
  cp,
} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { inspectTree } from '../src/benchmark/manifest-inputs.js';
import {
  applyMutationManifest,
  buildMutationManifest,
  MUTATION_LIMITS,
  mutationManifestJson,
  readTreeBlobs,
  snapshotTree,
  validateMutationManifest,
  type BlobReader,
  type MutationManifest,
} from '../src/benchmark/mutation.js';

const BIN = randomBytes(300);
const BIN2 = randomBytes(257);
const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
const scratch = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bench-mutation-'));
  made.push(dir);
  return dir;
};
const put = async (root: string, rel: string, data: string | Buffer, mode?: number) => {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data);
  if (mode !== undefined) await chmod(target, mode);
};
const makeBase = async (root: string) => {
  await put(root, 'README.md', 'hello\n');
  await put(root, 'src/a.ts', 'export const a = 1;\n');
  await put(root, 'src/deep/b.ts', 'export const b = 2;\n');
  await put(root, 'src/deep/er/c.txt', 'c\n');
  await put(root, 'bin/run.sh', '#!/bin/sh\n', 0o755);
  await put(root, 'blob.bin', BIN);
  await put(root, 'empty.txt', '');
  await put(root, 'a.txt', 'file a\n');
  await put(root, 'a/child', 'child\n');
  await put(root, 'z-last.txt', 'z\n');
  await put(root, 'gone/x.txt', 'x\n');
  await put(root, 'gone/sub/y.txt', 'y\n');
  await mkdir(path.join(root, 'emptydir'));
  await mkdir(path.join(root, '.git'));
  await put(root, '.git/HEAD', 'ref: refs/heads/main\n');
};
const mutate = async (root: string) => {
  await put(root, 'src/new.ts', 'new\n');
  await put(root, 'README.md', 'hello changed\n');
  await rm(path.join(root, 'z-last.txt'));
  await chmod(path.join(root, 'src/a.ts'), 0o755);
  await chmod(path.join(root, 'bin/run.sh'), 0o644);
  await rm(path.join(root, 'src/deep/b.ts'));
  await put(root, 'src/deep/b2.ts', 'export const b = 2;\n');
  await put(root, 'notes/todo.txt', 'untracked\n');
  await put(root, 'assets/img.bin', BIN2);
  await put(root, 'assets/empty.dat', '');
  await mkdir(path.join(root, 'newempty'));
  await rm(path.join(root, 'gone'), { recursive: true });
  await put(root, 'blob.bin', BIN2);
};
const reader = (files: Map<string, Buffer>): BlobReader => ({
  get: async (hash) => {
    const found = files.get(hash);
    if (!found) throw new Error('absent');
    return found;
  },
});
const codeOf = async (run: () => unknown) => {
  try {
    await run();
  } catch (err) {
    return (err as { code?: string }).code ?? `no-code:${String(err)}`;
  }
  return 'none';
};
// The base tree and the mutated tree are built once; each test that writes gets its own copy.
let baseTemplate = '';
let mutatedTemplate = '';
let preparedOnce: {
  base: Awaited<ReturnType<typeof snapshotTree>>;
  result: Awaited<ReturnType<typeof snapshotTree>>;
  blobs: Map<string, Buffer>;
  manifest: MutationManifest;
};
beforeAll(async () => {
  baseTemplate = await mkdtemp(path.join(os.tmpdir(), 'bench-mutation-base-'));
  mutatedTemplate = await mkdtemp(path.join(os.tmpdir(), 'bench-mutation-mutated-'));
  await makeBase(baseTemplate);
  await makeBase(mutatedTemplate);
  await mutate(mutatedTemplate);
  const base = await snapshotTree(baseTemplate);
  const result = await snapshotTree(mutatedTemplate);
  preparedOnce = {
    base,
    result,
    blobs: await readTreeBlobs(mutatedTemplate, result.files),
    manifest: buildMutationManifest(base, result),
  };
});
afterAll(async () => {
  for (const dir of [baseTemplate, mutatedTemplate])
    await rm(dir, { recursive: true, force: true });
});
const prepared = async () => preparedOnce;
const fresh = async () => {
  const dir = await scratch();
  await cp(baseTemplate, dir, { recursive: true, preserveTimestamps: true });
  return dir;
};
const dirModes = async (root: string, snap: Awaited<ReturnType<typeof snapshotTree>>) =>
  Promise.all(
    snap.directories.map(async (d) => [
      d,
      ((await stat(path.join(root, d))).mode & 0o777).toString(8),
    ]),
  );

describe('candidate tree parity with inspectTree', () => {
  it('hashes a clean tree exactly as inspectTree does', async () => {
    const dir = await fresh();
    const mine = await snapshotTree(dir);
    const theirs = await inspectTree(dir);
    expect(mine.files).toEqual(theirs.files);
    expect(mine.directories).toEqual(theirs.directories);
    expect(mine.hash).toBe(theirs.hash);
    expect(mine.excluded).toEqual(['.git']);
    expect(mine.violations).toEqual([]);
    expect(mine.files.find((f) => f.path === 'bin/run.sh')?.mode).toBe('100755');
  });
  it('control: a tree that differs by one byte hashes differently', async () => {
    const dir = await fresh();
    const other = await fresh();
    await put(other, 'README.md', 'hellp\n');
    expect((await snapshotTree(dir)).hash).not.toBe((await snapshotTree(other)).hash);
  });
});

describe('mutation round trip', () => {
  it('rebuilds the exact result tree on fresh copies, deterministically', async () => {
    const { base, result, blobs, manifest } = await prepared();
    expect(validateMutationManifest(manifest)).toEqual(manifest);
    expect(manifest.baseTreeHash).toBe(base.hash);
    expect(manifest.resultTreeHash).toBe(result.hash);
    const again = buildMutationManifest(base, result);
    expect(mutationManifestJson(again)).toBe(mutationManifestJson(manifest));
    const ops = manifest.entries.map((e) => `${e.kind}:${e.op}:${e.path}`);
    expect(ops).toContain('file:modify:src/a.ts');
    expect(ops).toContain('file:delete:src/deep/b.ts');
    expect(ops).toContain('file:add:src/deep/b2.ts');
    expect(ops).toContain('directory:add:newempty');
    expect(ops).toContain('directory:delete:gone');
    expect(ops).toContain('directory:delete:gone/sub');
    const one = await fresh();
    const two = await fresh();
    const r1 = await applyMutationManifest(one, manifest, reader(blobs));
    const r2 = await applyMutationManifest(two, manifest, reader(blobs));
    expect(r1.hash).toBe(manifest.resultTreeHash);
    expect((await snapshotTree(one)).hash).toBe(result.hash);
    expect((await snapshotTree(two)).hash).toBe(result.hash);
    expect(r1).toEqual(r2);
    expect(await dirModes(one, r1)).toEqual(await dirModes(two, r2));
    expect(await readdir(one)).toContain('.git');
  });
  it('preserves a recorded directory mode and builds the empty change as an empty manifest', async () => {
    const baseDir = await fresh();
    const resultDir = await fresh();
    await mkdir(path.join(resultDir, 'locked'));
    await put(resultDir, 'locked/f.txt', 'f\n');
    await chmod(path.join(resultDir, 'locked'), 0o750);
    const base = await snapshotTree(baseDir);
    const result = await snapshotTree(resultDir);
    const manifest = buildMutationManifest(base, result);
    expect(manifest.entries.find((e) => e.path === 'locked')).toMatchObject({ mode: '0750' });
    const target = await fresh();
    await applyMutationManifest(
      target,
      manifest,
      reader(await readTreeBlobs(resultDir, result.files)),
    );
    expect(((await stat(path.join(target, 'locked'))).mode & 0o777).toString(8)).toBe('750');
    const same = buildMutationManifest(base, base);
    expect(same.entries).toEqual([]);
  });
});

describe('rename that differs only by case or normalization', () => {
  const renameCase = async (from: string, to: string) => {
    const baseDir = await scratch();
    const resultDir = await scratch();
    await put(baseDir, from, 'same body\n');
    await put(baseDir, 'keep.txt', 'k\n');
    await put(resultDir, to, 'same body\n');
    await put(resultDir, 'keep.txt', 'k\n');
    const base = await snapshotTree(baseDir);
    const result = await snapshotTree(resultDir);
    const manifest = buildMutationManifest(base, result);
    const target = await scratch();
    await put(target, from, 'same body\n');
    await put(target, 'keep.txt', 'k\n');
    const applied = await applyMutationManifest(
      target,
      manifest,
      reader(await readTreeBlobs(resultDir, result.files)),
    );
    expect(applied.hash).toBe(result.hash);
    expect(await readdir(target)).toContain(to);
    expect(await readdir(target)).not.toContain(from);
    return manifest;
  };
  it('builds and applies a case-only rename', async () => {
    const manifest = await renameCase('readme.md', 'README.md');
    expect(manifest.entries.map((e) => `${e.op}:${e.path}`)).toEqual([
      'add:README.md',
      'delete:readme.md',
    ]);
  });
  it('builds and applies an NFC to NFD rename', async () => {
    await renameCase('caf\u00e9.txt', 'cafe\u0301.txt');
  });
  it('still refuses two added names that fold together', async () => {
    const baseDir = await scratch();
    const resultDir = await scratch();
    await put(baseDir, 'keep.txt', 'k\n');
    await put(resultDir, 'keep.txt', 'k\n');
    await put(resultDir, 'Name.txt', 'a\n');
    await put(resultDir, 'name.txt', 'b\n');
    const base = await snapshotTree(baseDir);
    const result = await snapshotTree(resultDir);
    expect(await codeOf(() => buildMutationManifest(base, result))).toBe('conflict');
  });
});

describe('violations are recorded, never silent', () => {
  it('records forbidden names, links, setuid and hardlinks outside files and the hash', async () => {
    const dir = await fresh();
    const clean = await snapshotTree(dir);
    await put(dir, '.env', 'x\n');
    await put(dir, 'sub/.env.local', 'x\n');
    await put(dir, '.npmrc', 'x\n');
    await put(dir, 'sub/.git/config', 'x\n');
    await put(dir, 'with:colon', 'x\n');
    await symlink('README.md', path.join(dir, 'link'));
    await put(dir, 'suid', 'x\n', 0o4755);
    await put(dir, 'h1', 'same\n');
    await link(path.join(dir, 'h1'), path.join(dir, 'h2'));
    const snap = await snapshotTree(dir);
    const got = Object.fromEntries(snap.violations.map((v) => [v.path, v.code]));
    expect(got['.env']).toBe('forbidden_name');
    expect(got['sub/.env.local']).toBe('forbidden_name');
    expect(got['.npmrc']).toBe('forbidden_name');
    expect(got['sub/.git']).toBe('forbidden_name');
    expect(got['with:colon']).toBe('forbidden_name');
    expect(got['link']).toBe('link');
    expect(got['suid']).toBe('setuid_setgid_sticky');
    expect(got['h1']).toBe('hardlink');
    expect(got['h2']).toBe('hardlink');
    const names = snap.files.map((f) => f.path);
    for (const bad of [
      '.env',
      '.npmrc',
      'with:colon',
      'link',
      'suid',
      'h1',
      'h2',
      'sub/.env.local',
    ])
      expect(names).not.toContain(bad);
    expect(snap.directories).not.toContain('sub/.git');
    expect(snap.directories).toContain('sub');
    expect(snap.excluded).toEqual(['.git']);
    expect(snap.hash).not.toBe(clean.hash);
    const manifest = buildMutationManifest(clean, snap);
    expect(validateMutationManifest(manifest).violations).toEqual(snap.violations);
  });
  it('records a setgid directory as a violation and keeps the hash unchanged', async () => {
    const dir = await fresh();
    const clean = await snapshotTree(dir);
    expect(clean.violations).toEqual([]);
    await chmod(path.join(dir, 'emptydir'), 0o2755);
    const snap = await snapshotTree(dir);
    expect(snap.violations).toEqual([{ path: 'emptydir', code: 'setuid_setgid_sticky' }]);
    expect(snap.directories).toContain('emptydir');
    expect(snap.hash).toBe(clean.hash);
    expect(snap.hash).toBe((await inspectTree(dir)).hash);
    expect(await codeOf(() => buildMutationManifest(snap, snap))).toBe('unsafe');
  });
  it('records an oversize file as a violation', async () => {
    const dir = await fresh();
    await put(dir, 'big.bin', Buffer.alloc(8 * 1024 * 1024 + 1));
    const snap = await snapshotTree(dir);
    expect(snap.violations).toContainEqual({ path: 'big.bin', code: 'oversize' });
    expect(snap.files.map((f) => f.path)).not.toContain('big.bin');
  });
});

describe('apply refusals leave the tree untouched', () => {
  const untouched = async (dir: string, run: () => Promise<unknown>, code: string) => {
    const before = await snapshotTree(dir);
    expect(await codeOf(run)).toBe(code);
    expect((await snapshotTree(dir)).hash).toBe(before.hash);
  };
  it('base_mismatch for a base that differs by one byte', async () => {
    const { manifest, blobs } = await prepared();
    const dir = await fresh();
    await put(dir, 'README.md', 'hellp\n');
    await untouched(
      dir,
      () => applyMutationManifest(dir, manifest, reader(blobs)),
      'base_mismatch',
    );
  });
  it.each([
    ['totalBytes', { totalBytes: 1 }],
    ['entries', { entries: 1 }],
  ])('a result tree over the %s limit is refused before the first write', async (_n, limits) => {
    const dir = await scratch();
    await put(dir, 'a', 'x');
    const target = await scratch();
    await put(target, 'a', 'x');
    await put(target, 'b', 'y');
    const base = await snapshotTree(dir);
    const result = await snapshotTree(target);
    const manifest = buildMutationManifest(base, result);
    const blobs = await readTreeBlobs(target, result.files);
    expect(
      await codeOf(() => applyMutationManifest(dir, manifest, reader(blobs), { limits })),
    ).toBe('limit');
    expect((await readdir(dir)).sort()).toEqual(['a']);
    expect(await readFile(path.join(dir, 'a'), 'utf8')).toBe('x');
  });
  it('result_mismatch before the first write when resultTreeHash is wrong', async () => {
    const { manifest, blobs } = await prepared();
    const dir = await fresh();
    const bad = { ...manifest, resultTreeHash: sha256('other') };
    await untouched(dir, () => applyMutationManifest(dir, bad, reader(blobs)), 'result_mismatch');
  });
  it('blob_missing and blob_mismatch before the first write', async () => {
    const { manifest, blobs } = await prepared();
    const dir = await fresh();
    const some = [...blobs.keys()][0]!;
    const without = new Map(blobs);
    without.delete(some);
    await untouched(
      dir,
      () => applyMutationManifest(dir, manifest, reader(without)),
      'blob_missing',
    );
    const sameLength = new Map(blobs);
    const original = blobs.get(some)!;
    sameLength.set(some, Buffer.from(original.map((b) => b ^ 1)));
    await untouched(
      dir,
      () => applyMutationManifest(dir, manifest, reader(sameLength)),
      'blob_mismatch',
    );
    const shorter = new Map(blobs);
    shorter.set(some, Buffer.concat([original, Buffer.from('x')]));
    await untouched(
      dir,
      () => applyMutationManifest(dir, manifest, reader(shorter)),
      'blob_mismatch',
    );
  });
  it('two entries claiming different lengths for one hash are refused before any write', async () => {
    const dir = await fresh();
    const base = await snapshotTree(dir);
    const body = Buffer.from('new\n');
    const claim = (path: string, bytes: number) => ({
      kind: 'file' as const,
      op: 'add' as const,
      path,
      after: { mode: '100644' as const, sha256: sha256(body), bytes },
    });
    // The tree the manifest claims to leave, including the wrong length on the first record.
    const files = [
      ...base.files,
      { path: 'new1', mode: '100644', sha256: sha256(body), bytes: 5 },
      { path: 'new2', mode: '100644', sha256: sha256(body), bytes: body.length },
    ].sort((a, b) => {
      const l = a.path.split('/');
      const r = b.path.split('/');
      for (let i = 0; i < Math.min(l.length, r.length); i++)
        if (l[i] !== r[i]) return l[i]! < r[i]! ? -1 : 1;
      return l.length - r.length;
    });
    const manifest: MutationManifest = {
      schemaVersion: 1,
      baseTreeHash: base.hash,
      resultTreeHash: sha256(
        canonicalJson(
          { files, directories: base.directories },
          { entries: 8192, jsonBytes: 8 * 1024 * 1024 },
        ),
      ),
      entries: [claim('new1', 5), claim('new2', body.length)],
      violations: [],
      excluded: base.excluded as never,
    };
    const before = await snapshotTree(dir);
    expect(
      await codeOf(() =>
        applyMutationManifest(dir, manifest, reader(new Map([[sha256(body), body]]))),
      ),
    ).toBe('invalid_manifest');
    const after = await snapshotTree(dir);
    expect(after.hash).toBe(before.hash);
    expect(after.files).toEqual(before.files);
  });
  it('conflict when an add lands on an existing path', async () => {
    const dir = await fresh();
    const base = await snapshotTree(dir);
    const body = Buffer.from('new\n');
    const manifest: MutationManifest = {
      schemaVersion: 1,
      baseTreeHash: base.hash,
      resultTreeHash: base.hash,
      entries: [
        {
          kind: 'file',
          op: 'add',
          path: 'README.md',
          after: { mode: '100644', sha256: sha256(body), bytes: 4 },
        },
      ],
      violations: [],
      excluded: ['.git'],
    };
    await untouched(
      dir,
      () => applyMutationManifest(dir, manifest, reader(new Map([[sha256(body), body]]))),
      'conflict',
    );
  });
  it('refuses a base tree that carries violations', async () => {
    const { manifest, blobs } = await prepared();
    const dir = await fresh();
    await symlink('README.md', path.join(dir, 'link'));
    expect(await codeOf(() => applyMutationManifest(dir, manifest, reader(blobs)))).toBe('unsafe');
  });
});

describe('an unreadable entry is a recorded violation', () => {
  const rootUser = process.getuid?.() === 0;
  const undo: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const fn of undo.splice(0)) await fn().catch(() => undefined);
  });
  const lock = async (target: string, mode: number, restore: number) => {
    await chmod(target, mode);
    undo.push(() => chmod(target, restore));
  };
  it.skipIf(rootUser)(
    'an unreadable file and directory are recorded as unreadable and left out of the hash',
    async () => {
      const dir = await scratch();
      await put(dir, 'a.txt', 'a\n');
      const without = await snapshotTree(dir);
      await put(dir, 'locked.txt', 'x\n');
      await put(dir, 'dir/inner.txt', 'y\n');
      await lock(path.join(dir, 'locked.txt'), 0o000, 0o644);
      await lock(path.join(dir, 'dir'), 0o000, 0o755);
      const snap = await snapshotTree(dir);
      expect(snap.violations).toEqual([
        { path: 'dir', code: 'unreadable' },
        { path: 'locked.txt', code: 'unreadable' },
      ]);
      expect(snap.files.map((f) => f.path)).toEqual(['a.txt']);
      expect(snap.directories).not.toContain('dir');
      expect(snap.directoryModes.map((d) => d.path)).not.toContain('dir');
      expect(snap.hash).toBe(without.hash);
      const manifest = buildMutationManifest(without, snap);
      expect(validateMutationManifest(manifest).violations).toEqual(snap.violations);
    },
  );
  it.skipIf(rootUser)(
    'a listable directory whose children cannot be statted does not throw',
    async () => {
      const dir = await scratch();
      await put(dir, 'a.txt', 'a\n');
      await put(dir, 'half/one.txt', '1\n');
      await put(dir, 'half/two.txt', '2\n');
      await lock(path.join(dir, 'half'), 0o600, 0o755);
      const snap = await snapshotTree(dir);
      expect(snap.violations).toEqual([
        { path: 'half/one.txt', code: 'unreadable' },
        { path: 'half/two.txt', code: 'unreadable' },
      ]);
      expect(snap.files.map((f) => f.path)).toEqual(['a.txt']);
    },
  );
  it.skipIf(rootUser)('an unreadable root still throws a refusal', async () => {
    const dir = await scratch();
    await put(dir, 'a.txt', 'a\n');
    await lock(dir, 0o000, 0o755);
    expect(await codeOf(() => snapshotTree(dir))).toBe('unsafe');
  });
});

describe('manifest validation', () => {
  const file = (p: string, op: 'add' | 'delete' = 'add') => {
    const info = { mode: '100644' as const, sha256: sha256(p), bytes: 1 };
    return op === 'add'
      ? ({ kind: 'file', op, path: p, after: info } as const)
      : ({ kind: 'file', op, path: p, before: info } as const);
  };
  const dirEntry = (p: string, op: 'add' | 'delete' = 'add') =>
    ({ kind: 'directory', op, path: p, mode: '0755' }) as const;
  const wrap = (entries: unknown[]) => ({
    schemaVersion: 1,
    baseTreeHash: sha256('b'),
    resultTreeHash: sha256('r'),
    entries,
    violations: [],
    excluded: [],
  });
  const code = (value: unknown) => codeOf(() => validateMutationManifest(value));
  it('accepts a sorted unique manifest', async () => {
    expect(await code(wrap([dirEntry('d'), file('d/x'), file('e')]))).toBe('none');
  });
  it('refuses duplicate and unsorted entries', async () => {
    expect(await code(wrap([file('a'), file('a')]))).toBe('invalid_manifest');
    expect(await code(wrap([file('b'), file('a')]))).toBe('invalid_manifest');
    expect(await code(wrap([file('a.txt'), dirEntry('a'), file('a/child')]))).toBe(
      'invalid_manifest',
    );
  });
  it('refuses collisions and parent/file conflicts', async () => {
    expect(await code(wrap([file('Foo.txt'), file('foo.txt')]))).toBe('conflict');
    expect(await code(wrap([file('x'), file('x/y')]))).toBe('conflict');
    expect(await code(wrap([dirEntry('d', 'delete'), file('d/n')]))).toBe('conflict');
  });
  it('refuses inconsistent entries, unknown fields and unsafe paths', async () => {
    const modifyNoBefore = { kind: 'file', op: 'modify', path: 'a', after: file('a').after };
    expect(await code(wrap([modifyNoBefore]))).toBe('invalid_manifest');
    expect(await code(wrap([{ ...file('a'), extra: 1 }]))).toBe('invalid_manifest');
    expect(await code(wrap([file('.env')]))).toBe('invalid_manifest');
    expect(await code(wrap([file('../x')]))).toBe('invalid_manifest');
    expect(await code({ ...wrap([]), schemaVersion: 2 })).toBe('invalid_manifest');
    expect(await code('nope')).toBe('invalid_manifest');
  });
  it('refuses a modify that changes nothing', async () => {
    const info = file('a').after;
    expect(
      await code(wrap([{ kind: 'file', op: 'modify', path: 'a', before: info, after: info }])),
    ).toBe('invalid_manifest');
  });
});

describe('limits', () => {
  const small = { entries: 4, fileBytes: 10, depth: 3 };
  const wrap = (e: unknown[]) => ({
    schemaVersion: 1,
    baseTreeHash: sha256('b'),
    resultTreeHash: sha256('r'),
    entries: e,
    violations: [],
    excluded: [],
  });
  const add = (i: number, bytes = 1) => ({
    kind: 'file',
    op: 'add',
    path: `f${String(i).padStart(5, '0')}`,
    after: { mode: '100644', sha256: sha256('x'), bytes },
  });
  it('pins the production limits', () => {
    expect({ ...MUTATION_LIMITS }).toEqual({
      entries: 4096,
      fileBytes: 8 * 1024 * 1024,
      totalBytes: 64 * 1024 * 1024,
      depth: 16,
    });
  });
  it('refuses one entry over the limit and accepts exactly the limit', async () => {
    const ok = await scratch();
    await mkdir(path.join(ok, 'd1'));
    await mkdir(path.join(ok, 'd2'));
    for (let i = 0; i < 2; i++) await writeFile(path.join(ok, i % 2 ? 'd1' : 'd2', `f${i}`), '');
    expect((await snapshotTree(ok, { limits: small })).files).toHaveLength(2);
    const over = await scratch();
    await mkdir(path.join(over, 'd1'));
    await mkdir(path.join(over, 'd2'));
    for (let i = 0; i < 3; i++) await writeFile(path.join(over, i % 2 ? 'd1' : 'd2', `f${i}`), '');
    expect(await codeOf(() => snapshotTree(over, { limits: small }))).toBe('limit');
  });
  it('refuses a flat directory over the entry limit', async () => {
    const dir = await scratch();
    for (let i = 0; i < 5; i++) await writeFile(path.join(dir, `f${i}`), '');
    expect(await codeOf(() => snapshotTree(dir, { limits: small }))).toBe('limit');
  });
  it('refuses a total byte budget overrun and a path deeper than the limit', async () => {
    const dir = await fresh();
    expect(await codeOf(() => snapshotTree(dir, { limits: { totalBytes: 10 } }))).toBe('limit');
    const deep = await scratch();
    await mkdir(path.join(deep, 'd', 'd', 'd', 'd'), { recursive: true });
    expect(await codeOf(() => snapshotTree(deep, { limits: small }))).toBe('limit');
    expect(await codeOf(() => snapshotTree(deep))).toBe('none');
  });
  it('refuses a manifest over the entry or per-file limits', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => add(i));
    expect(await codeOf(() => validateMutationManifest(wrap(entries), { limits: small }))).toBe(
      'limit',
    );
    expect(
      await codeOf(() => validateMutationManifest(wrap(entries.slice(0, 4)), { limits: small })),
    ).toBe('none');
    expect(
      await codeOf(() => validateMutationManifest(wrap([add(0, 11)]), { limits: small })),
    ).toBe('limit');
    expect(
      await codeOf(() => validateMutationManifest(wrap([add(0, 10)]), { limits: small })),
    ).toBe('none');
    expect(canonicalJson({ ok: true })).toBeTypeOf('string');
  });
  it('refuses a file over the per-file limit when reading blobs', async () => {
    const dir = await fresh();
    const snap = await snapshotTree(dir);
    expect(await codeOf(() => readTreeBlobs(dir, snap.files, { limits: { fileBytes: 3 } }))).toBe(
      'blob_mismatch',
    );
  });
});
