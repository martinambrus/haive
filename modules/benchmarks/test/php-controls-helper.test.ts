import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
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

/** True when the built output is missing or any source file is newer than it. */
function distIsStale(srcDir: string, built: string): boolean {
  if (!existsSync(built)) return true;
  const builtAt = statSync(built).mtimeMs;
  const newer = (dir: string): boolean =>
    readdirSync(dir, { withFileTypes: true }).some((e) =>
      e.isDirectory() ? newer(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs > builtAt,
    );
  return newer(srcDir);
}

let work: string;
let scratchParent: string;
beforeAll(async () => {
  // The helper imports the module's built output; a missing or stale build is redone here, so the
  // refusals below are those of the current source, never of an older dist.
  if (distIsStale(join(moduleRoot, 'src'), join(moduleRoot, 'dist/control-inputs.js'))) {
    const built = spawnSync(
      join(moduleRoot, '../../node_modules/.bin/tsc'),
      ['-p', 'tsconfig.json'],
      {
        cwd: moduleRoot,
        encoding: 'utf8',
      },
    );
    if (built.status !== 0) throw new Error(`dist build failed: ${built.stdout}${built.stderr}`);
  }
  work = await mkdtemp(join(tmpdir(), 'php-controls-helper-'));
  scratchParent = join(work, 'scratch', 'parent');
  await mkdir(scratchParent, { recursive: true });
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

describe('the dist the helper imports is rebuilt when it is stale', () => {
  it('is stale when a source file is newer than the built output, or the output is missing', async () => {
    const dir = await mkdtemp(join(work, 'stale-'));
    await mkdir(join(dir, 'src/graders'), { recursive: true });
    await mkdir(join(dir, 'dist'));
    const built = join(dir, 'dist/control-inputs.js');
    await writeFile(join(dir, 'src/graders/a.ts'), 'a');
    expect(distIsStale(join(dir, 'src'), built)).toBe(true);
    await writeFile(built, 'b');
    await utimes(join(dir, 'src/graders/a.ts'), new Date(1000), new Date(1000));
    expect(distIsStale(join(dir, 'src'), built)).toBe(false);
    await utimes(join(dir, 'src/graders/a.ts'), new Date(), new Date(Date.now() + 5000));
    expect(distIsStale(join(dir, 'src'), built)).toBe(true);
  });
});

describe('PHP control helper refuses crafted packs before writing anything', () => {
  // A climbing name resolves against the helper's own scratch directory (<scratch-parent>/s4-php-*/),
  // so it lands beside or above scratch-parent; an absolute one lands where it points. Instead of a
  // guessed landing spot, list everything under work (the crafted packs aside) before and after.
  const tree = async (dir: string, rel = ''): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (!rel && /^(?:case|link|ok|stale)-/.test(e.name)) continue;
      out.push(`${rel}${e.name}`);
      if (e.isDirectory()) out.push(...(await tree(join(dir, e.name), `${rel}${e.name}/`)));
    }
    return out.sort();
  };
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
    const before = await tree(work);
    const result = run(pack);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(message);
    // Validation precedes the vendor pin and mkdtemp: no scratch directory exists, nothing escaped.
    expect(await readdir(scratchParent)).toEqual([]);
    expect(await tree(work)).toEqual(before);
    expect(result.stderr).not.toMatch(/Docker|docker run/i);
  });

  it('refuses a pack whose object is a symlink and writes nothing', async () => {
    const dir = await mkdtemp(join(work, 'link-'));
    const pack = await craft(dir, () => undefined);
    const objects = join(pack, 'objects/sha256');
    const victim = (await readdir(objects))[0]!;
    await rm(join(objects, victim));
    await symlink('/etc/hostname', join(objects, victim));
    const before = await tree(work);
    const result = run(pack);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/symlink|link|Unsafe|Missing|Unsupported/i);
    expect(await readdir(scratchParent)).toEqual([]);
    expect(await tree(work)).toEqual(before);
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
