import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const script = join(import.meta.dirname, '..', 'build-libs.sh');
const database = 'packages/database';
const shared = 'packages/shared';
const kit = 'packages/web-kit';
const local = 'modules/local';
const external = 'external-modules/example';
const packages = [database, shared, kit, local, external];
const stamp = 'dist/.haive-build-inputs';

function run(root, fail = '') {
  const log = join(root, 'built');
  writeFileSync(log, '');
  const result = spawnSync('sh', [script], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, APP_DIR: root, PATH: `${root}:${process.env.PATH}`, FAIL: fail },
  });
  assert.equal(result.status, fail ? 17 : 0, result.stderr);
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

const template = mkdtempSync(join(tmpdir(), 'build-libs-'));
after(() => rmSync(template, { recursive: true, force: true }));
before(() => {
  for (const pkg of packages) {
    mkdirSync(join(template, pkg, 'src'), { recursive: true });
    writeFileSync(join(template, pkg, 'package.json'), '{"scripts":{"build":"compile"}}');
    writeFileSync(join(template, pkg, 'src/index.ts'), 'original');
  }
  // Accept both the original wildcard filters and individual workspace paths.
  writeFileSync(
    join(template, 'pnpm'),
    `#!/bin/sh
set -e
if [ "$1" = -r ]; then
  if [ -n "$FAIL_LIST" ]; then echo "ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL listing"; exit 1; fi
  [ "$*" = "-r --sort --workspace-concurrency=1 --filter ./modules/* --filter ./external-modules/* exec /bin/pwd" ]
  if [ -f module-order ]; then
    cat module-order
  else
    printf '%s\\n' "$PWD/${local}" "$PWD/${external}"
  fi
  exit 0
fi
while [ "$1" = --filter ]; do
  case "$2" in
    @haive/*) filter=packages/$(basename "$2") ;;
    ./*) filter="$2" ;;
    *) exit 2 ;;
  esac
  for path in $filter; do
    pkg=\${path#./}
    [ -f "$pkg/package.json" ] || continue
    echo "$pkg" >> built
    if [ -f "$pkg/dist/.tsbuildinfo" ]; then echo "$pkg" >> incremental; fi
    mkdir -p "$pkg/dist/js"
    cp "$pkg/src/index.ts" "$pkg/dist/js/index.js"
    : > "$pkg/dist/.tsbuildinfo"
    if [ "$pkg" = "$FAIL" ]; then exit 17; fi
  done
  shift 2
done
[ "$1" = build ]
`,
    { mode: 0o755 },
  );
  assert.deepEqual(run(template), packages);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'build-libs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template, root, { recursive: true });
  return root;
}

function ctimes(root) {
  return packages.flatMap((pkg) => {
    const dist = join(root, pkg, 'dist');
    return ['', ...readdirSync(dist, { recursive: true }).sort()].map((name) => [
      pkg,
      name,
      statSync(join(dist, name), { bigint: true }).ctimeNs,
    ]);
  });
}

test('identical inputs skip every build and preserve all dist ctimes', (t) => {
  const root = fixture(t);
  const before = ctimes(root);
  writeFileSync(join(root, local, 'src/index.ts'), 'original');
  mkdirSync(join(root, shared, 'node_modules'));
  writeFileSync(join(root, shared, 'node_modules/installed'), 'ignored');
  const built = run(root);
  assert.deepEqual(ctimes(root), before);
  assert.deepEqual(built, []);
});

test('a host build that replaced output but left the stamp forces a rebuild', (t) => {
  const root = fixture(t);
  const output = join(root, shared, 'dist/js/index.js');
  writeFileSync(output, 'branch B');
  assert.deepEqual(run(root), [shared]);
  assert.equal(readFileSync(output, 'utf8'), 'original');
  assert.deepEqual(run(root), []);
});

// Incremental tsc trusts dist/.tsbuildinfo, so an output changed behind the stamp needs it gone.
test('a dist changed behind the stamp builds without .tsbuildinfo; a source edit keeps it', (t) => {
  const root = fixture(t);
  const incremental = () =>
    existsSync(join(root, 'incremental'))
      ? readFileSync(join(root, 'incremental'), 'utf8').split('\n').filter(Boolean)
      : [];
  writeFileSync(join(root, shared, 'dist/js/index.js'), 'hand edit');
  assert.deepEqual(run(root), [shared]);
  assert.deepEqual(incremental(), []);
  writeFileSync(join(root, local, 'src/index.ts'), 'changed');
  assert.deepEqual(run(root), [local]);
  assert.deepEqual(incremental(), [local]);
});

test('host run artifacts leave every dist untouched', (t) => {
  const root = fixture(t);
  const before = ctimes(root);
  for (const dir of ['.turbo', 'coverage', '.vitest', '.next', 'src/node_modules']) {
    mkdirSync(join(root, shared, dir));
    writeFileSync(join(root, shared, dir, 'turbo-test.log'), 'timings');
  }
  writeFileSync(join(root, shared, 'tsconfig.tsbuildinfo'), 'incremental state');
  assert.deepEqual(run(root), []);
  assert.deepEqual(ctimes(root), before);
});

test('a dist directory inside the source tree is an input', (t) => {
  const root = fixture(t);
  const dir = join(root, local, 'src/x/dist');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.ts'), 'new source');
  assert.deepEqual(run(root), [local]);
});

for (const file of ['pnpm-lock.yaml', 'package.json', 'external-modules/.lock/pnpm-lock.yaml']) {
  test(`a change to ${file} invalidates every package`, (t) => {
    const root = fixture(t);
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), '{}');
    assert.deepEqual(run(root), packages);
  });
}

test('a failed module listing builds nothing and prints the pnpm error', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'built'), '');
  const result = spawnSync('sh', [script], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, APP_DIR: root, PATH: `${root}:${process.env.PATH}`, FAIL_LIST: '1' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot list modules:\nERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL listing/);
  assert.equal(readFileSync(join(root, 'built'), 'utf8'), '');
});

test('pnpm workspace order takes precedence over module directory order', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'module-order'), `${root}/${external}\n${root}/${local}\n`);
  for (const pkg of [local, external]) writeFileSync(join(root, pkg, 'src/index.ts'), 'modified');
  assert.deepEqual(run(root), [external, local]);
});

test('a source edit rebuilds only that module, including an external clone', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, external, 'src/index.ts'), 'modified');
  assert.deepEqual(run(root), [external]);
  mkdirSync(join(root, local, 'migrations'));
  writeFileSync(join(root, local, 'migrations/new.sql'), 'select 1');
  assert.deepEqual(run(root), [local]);
});

test('shared invalidates both module trees, database also invalidates shared', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, shared, 'src/index.ts'), 'modified');
  assert.deepEqual(run(root), [shared, local, external]);
  writeFileSync(join(root, database, 'src/index.ts'), 'modified');
  assert.deepEqual(run(root), [database, shared, local, external]);
});

test('deleted dist and bad stamps rebuild only the affected packages', (t) => {
  const root = fixture(t);
  rmSync(join(root, kit, 'dist'), { recursive: true });
  writeFileSync(join(root, local, stamp), 'stale');
  assert.deepEqual(run(root), [kit, local]);
  assert.deepEqual(run(root), []);
});

test('web-kit changes reach every module and the inherited config reaches every package', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, kit, 'tsconfig.json'), '{}');
  assert.deepEqual(run(root), [kit, local, external]);
  writeFileSync(join(root, 'tsconfig.base.json'), '{}');
  assert.deepEqual(run(root), packages);
});

test('an unreadable input forces a build without caching an incomplete digest', (t) => {
  const root = fixture(t);
  symlinkSync('missing', join(root, external, 'src/broken'));
  assert.deepEqual(run(root), [external]);
  assert.equal(existsSync(join(root, external, stamp)), false);
  assert.deepEqual(run(root), [external]);
});

test('a partial build stops the chain and invalidates the old stamp even after a revert', (t) => {
  const root = fixture(t);
  const source = join(root, shared, 'src/index.ts');
  writeFileSync(source, 'modified');
  assert.deepEqual(run(root, shared), [shared]);
  assert.equal(existsSync(join(root, shared, stamp)), false);
  writeFileSync(source, 'original');
  assert.deepEqual(run(root), [shared]);
  assert.equal(readFileSync(join(root, shared, 'dist/js/index.js'), 'utf8'), 'original');
});

test('ownership repair after failure leaves a correctly owned file untouched', (t) => {
  const root = fixture(t);
  const marker = join(root, external, 'dist/marker');
  writeFileSync(marker, '');
  const before = statSync(marker, { bigint: true }).ctimeNs;
  const { uid, gid } = statSync(root);
  const other = process.getgroups().find((group) => group !== gid);
  if (other === undefined) return t.skip('No supplementary group available to create a mismatch');
  const repair = join(root, kit, 'dist/js/index.js');
  chownSync(repair, uid, other);
  writeFileSync(join(root, database, 'src/index.ts'), 'modified');
  run(root, database);
  assert.equal(statSync(marker, { bigint: true }).ctimeNs, before);
  assert.equal(statSync(repair).gid, gid);
});
