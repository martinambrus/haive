import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertOutsideRepo,
  build,
  BuildRefusal,
  dockerArgs,
  findLinks,
  parseArgs,
} from '../benchmark/build-vendor-tree.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const made = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-vendor-tree-'));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const ID = `sha256:${'a'.repeat(64)}`;
const HASH = 'b'.repeat(64);
const refusal = (fn) => {
  try {
    fn();
  } catch (err) {
    return err instanceof BuildRefusal ? err.code : 'other';
  }
  return null;
};

/** A docker port that records its calls and lets a test act as composer inside the bind mount. */
function fakeDocker(onRun) {
  const calls = [];
  const port = (args) => {
    calls.push(args);
    if (args[0] === 'image') return { status: 0, stdout: `${ID}\n` };
    if (args[0] === 'run') {
      const out = args[args.indexOf('--mount') + 1].match(/src=([^,]+)/)[1];
      writeFileSync(args[args.indexOf('--cidfile') + 1], 'c'.repeat(64));
      mkdirSync(join(out, 'vendor/bin'), { recursive: true });
      writeFileSync(join(out, 'vendor/autoload.php'), '<?php\n');
      onRun?.(join(out, 'vendor'));
    }
    return { status: 0, stdout: '' };
  };
  return { calls, port };
}
const inputs = () => {
  const dir = temp();
  writeFileSync(join(dir, 'composer.json'), '{}');
  writeFileSync(join(dir, 'composer.lock'), '{}');
  return { composerJson: join(dir, 'composer.json'), composerLock: join(dir, 'composer.lock') };
};
const hashPort = (seen) => (dir) => {
  seen.push(dir);
  return { status: 0, stdout: `${JSON.stringify({ treeSha256: HASH, entries: 3, bytes: 6 })}\n` };
};

describe('build-vendor-tree', () => {
  it('refuses an out directory inside the repository, through a link, or containing it', () => {
    const holder = temp();
    symlinkSync(join(root, 'packages'), join(holder, 'into-repo'));
    for (const out of [
      join(root, 'vendor-out'),
      join(root, 'packages/worker/out'),
      root,
      join(holder, 'into-repo/new'),
      dirname(root),
    ])
      assert.equal(
        refusal(() => assertOutsideRepo(out, root)),
        'out_inside_repo',
        out,
      );
    assert.equal(
      refusal(() => assertOutsideRepo(join(temp(), 'tree'), root)),
      null,
    );
  });

  it('refuses it before running docker or writing anything', () => {
    const { calls, port } = fakeDocker();
    const out = join(root, 'vendor-out-never');
    const args = { ...inputs(), out, image: ID, owner: 'x', cacheDir: null };
    assert.equal(
      refusal(() => build(args, { docker: port, hash: hashPort([]) })),
      'out_inside_repo',
    );
    assert.deepEqual(calls, []);
  });

  it('refuses a vendor tree that still holds a link and never prints a hash', () => {
    const { port } = fakeDocker((vendor) =>
      symlinkSync('../x/phpunit', join(vendor, 'bin/phpunit')),
    );
    const seen = [];
    const args = { ...inputs(), out: join(temp(), 'tree'), image: ID, owner: 'x', cacheDir: null };
    assert.equal(
      refusal(() => build(args, { docker: port, hash: hashPort(seen) })),
      'links_in_vendor',
    );
    assert.deepEqual(seen, []);
    // the refusal names the path and leaves the link where it was
    assert.ok(lstatSync(join(args.out, 'vendor/bin/phpunit')).isSymbolicLink());
    assert.deepEqual(findLinks(join(args.out, 'vendor')), ['bin/phpunit']);
  });

  it('refuses a cache mount that would hold the private cidfile directory', () => {
    // a cache dir equal to, or a parent of, the temp base would let the installer write the cidfile
    for (const shape of ['equal', 'parent']) {
      const { calls, port } = fakeDocker();
      const cacheDir = temp();
      const tmp = shape === 'equal' ? cacheDir : join(cacheDir, 'tmp');
      mkdirSync(tmp, { recursive: true });
      const args = { ...inputs(), out: join(temp(), 'tree'), image: ID, owner: 'x', cacheDir };
      assert.equal(
        refusal(() => build(args, { docker: port, hash: hashPort([]), tmp })),
        'cid_inside_mount',
        shape,
      );
      assert.deepEqual(calls, [], shape);
    }
  });

  it('refuses a non-empty out directory', () => {
    const out = temp();
    writeFileSync(join(out, 'stale'), 'x');
    const args = { ...inputs(), out, image: ID, owner: 'x', cacheDir: null };
    assert.equal(
      refusal(() => build(args, { docker: fakeDocker().port, hash: hashPort([]) })),
      'out_not_empty',
    );
  });

  it('builds a link-free tree, hashes that exact directory and removes the cidfile', () => {
    const { calls, port } = fakeDocker();
    const out = join(temp(), 'tree');
    const seen = [];
    const result = build(
      { ...inputs(), out, image: null, owner: 'owner-1', cacheDir: null },
      { docker: port, hash: hashPort(seen), log: () => {} },
    );
    assert.deepEqual(result, {
      vendor: join(out, 'vendor'),
      treeSha256: HASH,
      entries: 3,
      bytes: 6,
    });
    assert.deepEqual(seen, [join(out, 'vendor')]);
    // the default image is the local composer:2 id, then the exact container id is removed
    assert.deepEqual(calls[0].slice(0, 3), ['image', 'inspect', 'composer:2']);
    assert.deepEqual(calls.at(-1), ['rm', '--force', 'c'.repeat(64)]);
    assert.equal(readFileSync(join(out, 'composer.lock'), 'utf8'), '{}');
    assert.throws(() => readFileSync(join(out, '.cid')));
    // the cidfile names what cleanup removes: it lives in a private host directory the installer cannot write
    const run = calls.find((c) => c[0] === 'run');
    const cid = run[run.indexOf('--cidfile') + 1];
    assert.ok(!cid.startsWith(out + sep), `cidfile ${cid} is inside the installer's /app mount`);
    assert.throws(() => readFileSync(cid));
    assert.throws(() => lstatSync(dirname(cid)));
  });

  it('runs composer unprivileged, never pulling, with the owner label and proxy binaries', () => {
    const args = dockerArgs({
      image: ID,
      out: '/o',
      cidFile: '/o/.cid',
      owner: 'owner-1',
      cacheDir: null,
      uid: 1000,
      gid: 1000,
    });
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(at('--pull'), 'never');
    assert.equal(at('--label'), 'haive.benchmark.owner=owner-1');
    assert.equal(at('--user'), '1000:1000');
    assert.equal(at('--cap-drop'), 'ALL');
    assert.ok(args.includes('--read-only') && args.includes('--rm'));
    assert.ok(args.includes('COMPOSER_BIN_COMPAT=full'));
    assert.equal(args.includes('--network'), false);
    assert.deepEqual(args.slice(args.indexOf(ID) + 1), [
      'install',
      '--no-scripts',
      '--no-plugins',
      '--no-interaction',
      '--prefer-dist',
    ]);
    assert.equal(args.filter((a) => a === '--mount').length, 1);
  });

  it('parses its arguments strictly', () => {
    const ok = ['--composer-json', 'a', '--composer-lock', 'b', '--out', '/x'];
    assert.equal(parseArgs(ok).out, '/x');
    for (const bad of [
      [],
      ok.slice(0, 4),
      [...ok, '--out', '/y'],
      [...ok, '--image', 'composer:2'],
      [...ok, '--owner', 'has space'],
      ['--composer-json', 'a', '--composer-lock', 'b', '--out', 'relative'],
      [...ok, '--cache-dir', 'relative'],
      [...ok, '--unknown', '1'],
    ])
      assert.ok(refusal(() => parseArgs(bad)) !== null, bad.join(' '));
  });
});
