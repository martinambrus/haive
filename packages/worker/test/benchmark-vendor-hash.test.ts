import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotTree } from '../src/benchmark/mutation.js';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { snapshotVendor } from '../src/benchmark/protected-materialize.js';

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function vendorDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bench-vendor-hash-'));
  made.push(dir);
  await mkdir(path.join(dir, 'composer'), { recursive: true });
  await mkdir(path.join(dir, 'bin'), { recursive: true });
  await writeFile(path.join(dir, 'autoload.php'), '<?php // autoload\n');
  await writeFile(path.join(dir, 'composer/real.php'), '<?php // real\n');
  await writeFile(path.join(dir, 'bin/phpunit'), '<?php // proxy\n', { mode: 0o755 });
  return dir;
}
async function bench(argv: string[], deps: BenchDeps = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBenchCommand(argv, {
    ...deps,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, err, lines: out.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('bench vendor-hash', () => {
  it('prints the hash the materializer compares, with entry and byte counts', async () => {
    const dir = await vendorDir();
    const got = await bench(['vendor-hash', '--dir', dir]);
    const tree = await snapshotVendor(dir);
    expect(got.code).toBe(0);
    expect(got.lines).toEqual([
      {
        treeSha256: tree.hash,
        entries: tree.files.length + tree.directories.length,
        bytes: tree.files.reduce((sum, f) => sum + f.bytes, 0),
      },
    ]);
    // the vendor walk only raises the limits: the same canonical JSON as the candidate walk
    expect(tree.hash).toBe((await snapshotTree(dir)).hash);
    expect(got.lines[0]).toMatchObject({
      entries: 5,
      bytes: Buffer.byteLength('<?php // autoload\n<?php // real\n<?php // proxy\n'),
    });
  });

  it('refuses a tree with a link and prints no hash', async () => {
    const dir = await vendorDir();
    await symlink('/etc/hostname', path.join(dir, 'bin/link'));
    const got = await bench(['vendor-hash', '--dir', dir]);
    expect(got.code).toBe(3);
    expect(got.lines).toEqual([{ result: 'refused', code: 'unsafe_tree' }]);
  });

  it('refuses a tree over an injected small limit with the limit code', async () => {
    const dir = await vendorDir();
    const got = await bench(['vendor-hash', '--dir', dir], { vendorLimits: { entries: 2 } });
    expect(got.code).toBe(3);
    expect(got.lines).toEqual([{ result: 'refused', code: 'limit' }]);
  });

  it('is a usage error without an absolute directory', async () => {
    expect((await bench(['vendor-hash'])).code).toBe(2);
    expect((await bench(['vendor-hash', '--dir', 'relative/vendor'])).code).toBe(2);
  });
});
