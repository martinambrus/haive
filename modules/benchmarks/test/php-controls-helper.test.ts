import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readPackDirectory, sealManifest, sha256 } from '../src/pack-codec.js';
import type { Pack } from '../src/contracts.js';

// The PHP control helper validates every pack-supplied name before it creates a scratch directory,
// pins a vendor tree or starts a container. These controls run the real helper against crafted
// packs: it must refuse, name no container, and write nothing outside (or inside) scratch.
const here = dirname(fileURLToPath(import.meta.url));
const moduleRoot = resolve(here, '..');
const helper = join(here, 'fixtures/php-controls.mjs');
const tracked = resolve(moduleRoot, '../../benchmarks/packs/php-reference-claude-v1');

type Tests = { controls: Record<string, any> } & Record<string, unknown>;
const base = await readPackDirectory(dirname(tracked), basename(tracked));
const testsOf = (pack: Pack): Tests =>
  JSON.parse(pack.objects.get(pack.manifest.key.tests.sha256)!.toString()) as Tests;

/** The tracked pack with its tests object rewritten, re-sealed and written as a pack directory. */
async function craft(dir: string, edit: (tests: Tests) => void): Promise<string> {
  const tests = testsOf(base);
  edit(tests);
  const bytes = Buffer.from(JSON.stringify(tests));
  const ref = { sha256: sha256(bytes), bytes: bytes.length };
  const objects = new Map(base.objects);
  objects.delete(base.manifest.key.tests.sha256);
  objects.set(ref.sha256, bytes);
  const manifest = sealManifest({ ...base.manifest, key: { ...base.manifest.key, tests: ref } });
  const root = join(dir, 'pack');
  await mkdir(join(root, 'objects/sha256'), { recursive: true });
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  for (const [hash, data] of objects) await writeFile(join(root, 'objects/sha256', hash), data);
  return root;
}

let work: string;
let scratchParent: string;
beforeAll(async () => {
  // The helper imports the module's built output; build it when a bare checkout has none.
  if (!existsSync(join(moduleRoot, 'dist/control-inputs.js')))
    spawnSync(join(moduleRoot, '../../node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], {
      cwd: moduleRoot,
    });
  work = await mkdtemp(join(tmpdir(), 'php-controls-helper-'));
  scratchParent = join(work, 'scratch-parent');
  await mkdir(scratchParent);
}, 180_000);
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const run = (pack: string) =>
  spawnSync(
    process.execPath,
    [
      helper,
      '--pack',
      pack,
      '--vendor',
      join(work, 'no-vendor'),
      '--scratch-parent',
      scratchParent,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );

describe('PHP control helper refuses crafted packs before writing anything', () => {
  const planted = () => existsSync(join(work, 'planted.txt'));
  const cases: [string, (t: Tests) => void, RegExp][] = [
    [
      'a case name that climbs out of scratch',
      (t) => {
        t.controls.cases['../../planted'] = { base: 'initial' };
      },
      /Unsafe control name/,
    ],
    [
      'an absolute case name',
      (t) => {
        t.controls.cases[join(work, 'planted')] = { base: 'initial' };
      },
      /Unsafe control name/,
    ],
    [
      'a partial that names a case the pack does not declare',
      (t) => {
        t.controls.partials[0].case = 'nowhere';
      },
      /Unknown partial case/,
    ],
    [
      'a partial whose case is a path',
      (t) => {
        t.controls.partials[0].case = '../..';
      },
      /Unsafe control name/,
    ],
    [
      'an absolute mutation reference',
      (t) => {
        t.controls.cases.b.mutation = '/etc/passwd';
      },
      /Unsafe mutation reference/,
    ],
    [
      'a mutation reference with a dot segment',
      (t) => {
        t.controls.cases.b.mutation = 'ideals/../../planted';
      },
      /Unsafe mutation reference/,
    ],
  ];
  it.each(cases)('refuses %s', async (_name, edit, message) => {
    const dir = await mkdtemp(join(work, 'case-'));
    const pack = await craft(dir, edit);
    const result = run(pack);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(message);
    // Validation precedes the vendor pin and mkdtemp: no scratch directory exists, nothing escaped.
    expect(await readdir(scratchParent)).toEqual([]);
    expect(planted()).toBe(false);
    expect(result.stderr).not.toMatch(/Docker|docker run/i);
  });

  it('refuses a pack whose object is a symlink and writes nothing', async () => {
    const dir = await mkdtemp(join(work, 'link-'));
    const pack = await craft(dir, () => undefined);
    const objects = join(pack, 'objects/sha256');
    const victim = (await readdir(objects))[0]!;
    await rm(join(objects, victim));
    await symlink('/etc/hostname', join(objects, victim));
    const result = run(pack);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/symlink|link|Unsafe|Missing|Unsupported/i);
    expect(await readdir(scratchParent)).toEqual([]);
    expect(planted()).toBe(false);
  });

  it('accepts the same pack unmodified up to the vendor pin (control)', async () => {
    const dir = await mkdtemp(join(work, 'ok-'));
    const pack = await craft(dir, () => undefined);
    const result = run(pack);
    // The plan validates; the run then stops at the missing vendor tree, still before any scratch.
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toMatch(/Unsafe|Unknown/);
    expect(result.stderr).toMatch(/ENOENT|no-vendor/);
    expect(await readdir(scratchParent)).toEqual([]);
  });
});
