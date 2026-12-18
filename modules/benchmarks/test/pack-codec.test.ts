import { mkdtemp, mkdir, writeFile, rm, symlink, link } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  parseStrictJson,
  validatePack,
  sealManifest,
  readPackDirectory,
  PACK_LIMITS,
  assertSafeData,
  JsonLimitError,
} from '../src/pack-codec.js';
import { fixture, hash, secret } from './fixture.js';

const pack = () => {
  const f = fixture();
  return { ...f, manifest: sealManifest(f.manifest) };
};
describe('pack codec v1', () => {
  it.each(['nested string', 'array element', 'object key'])(
    'refuses quoted assignments in an original %s',
    (kind) => {
      const assignment = `api_key = "${secret()}"`;
      const value =
        kind === 'nested string'
          ? { nested: { text: assignment } }
          : kind === 'array element'
            ? { nested: [assignment] }
            : { nested: { [assignment]: 'value' } };
      expect(() => assertSafeData(value)).toThrow('Secret-looking material refused');
    },
  );
  it('accepts clean original strings and keys while retaining JSON bounds', () => {
    expect(() =>
      assertSafeData({ nested: ['ordinary "quoted" text', { clean: true }] }),
    ).not.toThrow();
    expect(() => assertSafeData({ values: [1, 2] }, { '/values': 1 })).toThrow(/JSON entry limit/);
  });
  it('round-trips byte-stably with canonical object ordering and meaningful arrays', () => {
    const p = pack();
    const bytes = Buffer.from(canonicalJson(p.manifest));
    const decoded = validatePack({
      manifest: parseStrictJson(bytes) as typeof p.manifest,
      objects: new Map(p.objects),
    });
    expect(Buffer.from(canonicalJson(decoded.manifest))).toEqual(bytes);
    expect(decoded.manifest).toEqual(p.manifest);
    expect(canonicalJson({ z: 1, a: { y: 1, x: 2 } })).toBe('{"a":{"x":2,"y":1},"z":1}');
    expect(canonicalJson({ '\u{10000}': 1, '\ue000': 2 })).toBe('{"\ue000":2,"\u{10000}":1}');
    expect(canonicalJson([2, 1])).toBe('[2,1]');
  });
  it('counts manifest and raw object bytes exactly', () => {
    const p = pack();
    const rawBytes =
      Buffer.byteLength(canonicalJson(p.manifest)) +
      [...p.objects.values()].reduce((sum, data) => sum + data.length, 0);
    expect(validatePack(p, { packBytes: rawBytes }).manifest).toEqual(p.manifest);
    expect(() => validatePack(p, { packBytes: rawBytes - 1 })).toThrow();
  });
  it('changes only input identity for contestant input edits', () => {
    const f = fixture();
    const old = sealManifest(f.manifest);
    f.manifest.inputs.fixtures[0]!.seat = 'peer' as never;
    const changed = sealManifest(f.manifest);
    expect(changed.inputHash).not.toBe(old.inputHash);
    expect(changed.keyHash).toBe(old.keyHash);
  });
  it('changes only key identity for answer corrections', () => {
    const f = fixture();
    const old = sealManifest(f.manifest);
    f.manifest.key.rubric = { sha256: hash('correction'), bytes: 10 };
    const changed = sealManifest(f.manifest);
    expect(changed.inputHash).toBe(old.inputHash);
    expect(changed.keyHash).not.toBe(old.keyHash);
  });
  it.each([NaN, Infinity, undefined, new Date(), () => 1])('refuses non-JSON values %s', (v) =>
    expect(() => canonicalJson({ v })).toThrow(),
  );
  it('refuses sparse/accessor arrays without invoking accessors, and respects exact JSON byte limits', () => {
    const sparse = Array(1);
    (sparse as unknown as Record<string, unknown>).extra = 1;
    expect(() => canonicalJson(sparse)).toThrow();
    let called = false;
    const accessor = [1];
    Object.defineProperty(accessor, '0', {
      get() {
        called = true;
        return 1;
      },
    });
    expect(() => canonicalJson(accessor)).toThrow();
    expect(called).toBe(false);
    expect(canonicalJson({ a: 1 }, { jsonBytes: 7 })).toBe('{"a":1}');
    expect(() => canonicalJson({ a: 1 }, { jsonBytes: 6 })).toThrow();
  });
  it.each(['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '\ufeff{}', '{"n":1e999}', '{', '{} trailing'])(
    'refuses malformed/ambiguous JSON %s',
    (raw) => expect(() => parseStrictJson(Buffer.from(raw))).toThrow(),
  );
  it.each([
    '../escape',
    '/absolute',
    'x/../y',
    './x',
    'x//y',
    'x\\y',
    'x/',
    'C:/x',
    '.git/config',
    '.env',
  ])('refuses unsafe file path %s', (path) => {
    const p = pack();
    p.manifest.inputs.files[0]!.path = path;
    expect(() => sealManifest(p.manifest)).toThrow();
  });
  it('refuses duplicate and colliding file entries', () => {
    const p = pack();
    p.manifest.inputs.files.push(p.manifest.inputs.files[0]!);
    expect(() => sealManifest(p.manifest)).toThrow();
    p.manifest.inputs.files[1] = { ...p.manifest.inputs.files[0]!, path: 'src/main.php/child' };
    expect(() => sealManifest(p.manifest)).toThrow();
  });
  it.each([
    ['src/Main.php', 'src/main.php'],
    ['Src/a.php', 'src/a.php'],
    ['Src/a.php', 'src/b.php'],
    ['src/é.php', 'src/e\u0301.php'],
    ['é/a.php', 'e\u0301/b.php'],
    ['src/İ.php', 'src/i\u0307.php'],
    ['src/straße.php', 'src/STRASSE.php'],
    ['src/ſ.php', 'src/s.php'],
    ['src/ΑΣ', 'src/ασ'],
    ['straße/a.php', 'STRASSE/b.php'],
    ['SRC', 'src/child.php'],
    ['src/child.php', 'SRC'],
  ])('refuses folded path/parent collisions: %s + %s', (left, right) => {
    const p = pack();
    const file = p.manifest.inputs.files[0]!;
    p.manifest.inputs.files = [
      { ...file, path: left },
      { ...file, path: right },
    ];
    // Hash independently so validation cannot pass by merely detecting stale hashes.
    const { inputHash: _i, keyHash: _k, key, ...body } = p.manifest;
    p.manifest.inputHash = hash(canonicalJson(body));
    p.manifest.keyHash = hash(canonicalJson(key));
    expect(() => sealManifest(p.manifest)).toThrow(/colli/i);
    expect(() => validatePack(p)).toThrow(/colli/i);
  });
  it('allows ordinary siblings with shared parent spelling', () => {
    const p = pack();
    p.manifest.inputs.files.push({ ...p.manifest.inputs.files[0]!, path: 'src/other.php' });
    expect(() => sealManifest(p.manifest)).not.toThrow();
  });
  it('keeps distinct Unicode paths after case folding', () => {
    const p = pack();
    const file = p.manifest.inputs.files[0]!;
    p.manifest.inputs.files = [
      { ...file, path: 'src/straße.php' },
      { ...file, path: 'src/strase.php' },
      { ...file, path: 'src/ά.php' },
      { ...file, path: 'src/α.php' },
    ];
    p.manifest = sealManifest(p.manifest);
    expect(() => validatePack(p)).not.toThrow();
  });
  it.each(['120000', '160000', '010644'])('refuses links and special modes %s', (mode) => {
    const p = pack();
    p.manifest.inputs.files[0]!.mode = mode as never;
    expect(() => sealManifest(p.manifest)).toThrow();
  });
  it('refuses unknown fields, versions, incomplete fixtures, and missing reads', () => {
    const p = pack();
    for (const manifest of [
      { ...p.manifest, schemaVersion: 2 },
      { ...p.manifest, repository: { ...p.manifest.repository, commit: 'a'.repeat(41) } },
      { ...p.manifest, repository: { ...p.manifest.repository, tree: 'b'.repeat(63) } },
      { ...p.manifest, plugin: 'code' },
      { ...p.manifest, inputs: { ...p.manifest.inputs, state: null } },
      { ...p.manifest, inputs: { ...p.manifest.inputs, fixtures: [{}] } },
    ])
      expect(() => sealManifest(manifest)).toThrow();
  });
  it('refuses missing, unreferenced, wrong-size and wrong-hash objects and manifest tampering', () => {
    const p = pack();
    const first = [...p.objects.keys()][0]!;
    const cases = [
      new Map(),
      new Map([...p.objects, [hash('extra'), Buffer.from('extra')]]),
      new Map([...p.objects, [first, Buffer.from('different')]]),
    ];
    for (const objects of cases) expect(() => validatePack({ ...p, objects })).toThrow();
    p.manifest.inputs.tasks[0]!.bytes++;
    expect(() => validatePack(p)).toThrow();
  });
  it('enforces injectable total, JSON, depth, entry, source-byte and file-count bounds', () => {
    const p = pack();
    expect(PACK_LIMITS).toMatchObject({
      packBytes: 2 * 1024 * 1024,
      sourceBytes: 128 * 1024,
      sourceFiles: 40,
      entries: 256,
      depth: 16,
      jsonBytes: 512 * 1024,
    });
    for (const limits of [
      { packBytes: 4 },
      { jsonBytes: 4 },
      { depth: 2 },
      { entries: 1 },
      { sourceBytes: 1 },
      { sourceFiles: 0 },
    ])
      expect(() => validatePack(p, limits)).toThrow();
  });
  it.each(['assignment', 'provider', 'private-key', 'url', 'nul'])(
    'refuses secret-looking %s material without reflecting it',
    (kind) => {
      const f = fixture();
      const value = secret();
      const text = {
        assignment: `api_key = "${value}"`,
        provider: `sk-proj-${value}`,
        'private-key': '-----BEGIN PRIVATE KEY-----',
        url: `https://user:${value}@example.invalid`,
        nul: `\0password="${value}"`,
      }[kind]!;
      const data = Buffer.from(text);
      const ref = { sha256: hash(data), bytes: data.length };
      f.manifest.key.facts = ref;
      f.objects.set(ref.sha256, data);
      const p = { manifest: sealManifest(f.manifest), objects: f.objects };
      expect(() => validatePack(p)).toThrow(/secret/i);
      try {
        validatePack(p);
      } catch (e) {
        expect(String(e)).not.toContain(value);
      }
    },
  );
  it('reads directory transport and refuses symlinks, extra files, directories and FIFOs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bench-codec-'));
    try {
      const p = pack();
      await mkdir(join(root, 'pack/objects/sha256'), { recursive: true });
      await writeFile(join(root, 'pack/manifest.json'), canonicalJson(p.manifest));
      for (const [sha, data] of p.objects)
        await writeFile(join(root, 'pack/objects/sha256', sha), data);
      expect((await readPackDirectory(root, 'pack')).manifest).toEqual(p.manifest);
      const extra = join(root, 'pack/extra');
      await symlink('/etc/passwd', extra);
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
      await rm(extra);
      await writeFile(extra, 'extra');
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
      await rm(extra);
      await mkdir(extra);
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
      await rm(extra, { recursive: true });
      execFileSync('mkfifo', [extra]);
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
      await rm(extra);
      const sha = [...p.objects.keys()][0]!;
      const file = join(root, 'pack/objects/sha256', sha);
      const original = join(root, 'original');
      await writeFile(original, p.objects.get(sha)!);
      await rm(file);
      await link(original, file);
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
      await rm(file);
      await symlink('/etc/passwd', file);
      await expect(readPackDirectory(root, 'pack')).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('JsonLimitError', () => {
  const limitOf = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    return undefined;
  };

  it('marks every JSON limit by class and keeps its message', () => {
    const cases: [() => unknown, string][] = [
      [() => canonicalJson({ a: 'x'.repeat(64) }, { jsonBytes: 16 }), 'JSON byte limit'],
      [() => canonicalJson([[[[1]]]], { depth: 2 }), 'JSON depth limit'],
      [() => canonicalJson([1, 2, 3], { entries: 2 }), 'JSON entry limit or sparse array'],
      [() => canonicalJson([1, 2, 3], {}, { '': 2 }), 'JSON entry limit or sparse array'],
      [() => parseStrictJson(Buffer.from('[1,2,3]'), { jsonBytes: 4 }), 'JSON byte limit'],
      [() => parseStrictJson(Buffer.from('[[[[1]]]]'), { depth: 2 }), 'JSON depth limit'],
      [() => parseStrictJson(Buffer.from('[1,2,3]'), { entries: 2 }), 'JSON entry limit'],
    ];
    for (const [fn, message] of cases) {
      const err = limitOf(fn);
      expect(err).toBeInstanceOf(JsonLimitError);
      expect((err as Error).message).toBe(message);
    }
  });

  it('leaves malformed and non-JSON input a plain error', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    for (const fn of [
      () => canonicalJson(sparse),
      () => canonicalJson({ f: () => 1 }),
      () => canonicalJson(Number.NaN),
      () => parseStrictJson(Buffer.from('{"a":1,"a":2}')),
    ]) {
      const err = limitOf(fn);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(JsonLimitError);
    }
  });
});
