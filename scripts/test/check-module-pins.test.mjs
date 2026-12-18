import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkModulePins } from '../check-module-pins.mjs';

const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const lockFor = (versions) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'packages:',
    '',
    ...Object.entries(versions).flatMap(([name, vs]) =>
      [].concat(vs).flatMap((v) => [`  ${name}@${v}:`, '    resolution: {integrity: x}', '']),
    ),
    'snapshots:',
    '',
    ...Object.entries(versions).flatMap(([name, vs]) =>
      [].concat(vs).map((v) => `  ${name}@${v}(foo@1.0.0): {}`),
    ),
    '',
  ].join('\n');

// A root with a host lock and one external module per entry of `modules` (id -> package.json).
const fixture = (t, versions, modules = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'haive-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'pnpm-lock.yaml'), lockFor(versions));
  mkdirSync(join(root, 'external-modules'), { recursive: true });
  for (const [id, pkg] of Object.entries(modules)) {
    mkdirSync(join(root, 'external-modules', id), { recursive: true });
    if (pkg) writeFileSync(join(root, 'external-modules', id, 'package.json'), JSON.stringify(pkg));
  }
  return root;
};

const problems = (t, versions, pkg) => checkModulePins(fixture(t, versions, { mod: pkg }));

describe('check-module-pins', () => {
  it('refuses the incident shape: exact 4.1.1 devDependency against host 4.2.0', (t) => {
    const real = problems(t, { postgres: '4.2.0' }, { devDependencies: { postgres: '4.1.1' } });
    assert.deepEqual(real, ['mod pins postgres 4.1.1 (devDependencies); host lock has 4.2.0']);
  });

  it('admits ^4.2.0 against 4.2.0', (t) => {
    assert.deepEqual(
      problems(t, { postgres: '4.2.0' }, { dependencies: { postgres: '^4.2.0' } }),
      [],
    );
  });

  it('admits ~4.2.0 and refuses ~4.1.0', (t) => {
    assert.deepEqual(
      problems(t, { postgres: '4.2.0' }, { dependencies: { postgres: '~4.2.0' } }),
      [],
    );
    assert.equal(
      problems(t, { postgres: '4.2.0' }, { dependencies: { postgres: '~4.1.0' } }).length,
      1,
    );
  });

  it('applies caret rules for 0.y.z: ^0.45.0 admits 0.45.2, ^0.44.0 does not', (t) => {
    const host = { 'drizzle-orm': '0.45.2' };
    assert.deepEqual(problems(t, host, { peerDependencies: { 'drizzle-orm': '^0.45.0' } }), []);
    assert.equal(problems(t, host, { peerDependencies: { 'drizzle-orm': '^0.44.0' } }).length, 1);
  });

  it('applies caret rules for 0.0.z', (t) => {
    const host = { zod: '0.0.3' };
    assert.deepEqual(problems(t, host, { dependencies: { zod: '^0.0.3' } }), []);
    assert.equal(problems(t, host, { dependencies: { zod: '^0.0.2' } }).length, 1);
  });

  it('requires the range to admit every host version', (t) => {
    const host = { react: ['19.2.0', '18.3.1'] };
    assert.equal(problems(t, host, { dependencies: { react: '^19.2.0' } }).length, 1);
    assert.deepEqual(problems(t, host, { dependencies: { react: '*' } }), []);
    const out = problems(t, host, { dependencies: { react: '^19.2.0' } });
    assert.match(out[0], /host lock has 19\.2\.0, 18\.3\.1|host lock has 18\.3\.1, 19\.2\.0/);
  });

  it('skips workspace:*', (t) => {
    assert.deepEqual(
      problems(t, { hono: '4.13.12' }, { dependencies: { hono: 'workspace:*' } }),
      [],
    );
  });

  for (const range of [
    '>=4.0.0',
    '^4 || ^5',
    '4.x',
    '4.2.0-beta.1',
    'latest',
    'npm:other@4.2.0',
    'https://x/y.tgz',
  ]) {
    it(`refuses the unsupported form ${range}`, (t) => {
      const out = problems(t, { hono: '4.13.12' }, { dependencies: { hono: range } });
      assert.equal(out.length, 1);
      assert.match(out[0], /unsupported/);
    });
  }

  it('passes a module without the package', (t) => {
    assert.deepEqual(problems(t, { postgres: '4.2.0' }, { dependencies: { other: '1.0.0' } }), []);
  });

  it('ignores a package outside the set', (t) => {
    assert.deepEqual(problems(t, { lodash: '4.17.21' }, { dependencies: { lodash: '1.0.0' } }), []);
  });

  it('passes with no external modules, a missing directory or a directory without package.json', (t) => {
    assert.deepEqual(checkModulePins(fixture(t, { postgres: '4.2.0' })), []);
    assert.deepEqual(checkModulePins(fixture(t, { postgres: '4.2.0' }, { empty: null })), []);
    const bare = mkdtempSync(join(tmpdir(), 'haive-pins-'));
    t.after(() => rmSync(bare, { recursive: true, force: true }));
    assert.deepEqual(checkModulePins(bare), []);
  });

  it('exits 1 from the CLI with the fix line and the skip variable', (t) => {
    const root = fixture(
      t,
      { postgres: '4.2.0' },
      { mod: { devDependencies: { postgres: '4.1.1' } } },
    );
    const out = spawnSync('node', [join(scriptsDir, 'check-module-pins.mjs'), root], {
      encoding: 'utf8',
    });
    assert.equal(out.status, 1);
    assert.match(
      out.stdout + out.stderr,
      /mod pins postgres 4\.1\.1 \(devDependencies\); host lock has 4\.2\.0/,
    );
    assert.match(out.stdout + out.stderr, /HAIVE_SKIP_MODULE_PIN_CHECK=1/);
  });
});

describe('dev.sh runs the pin check before it builds or recreates anything', () => {
  // A checkout copy of dev.sh and the checker; a docker stub that only logs its calls.
  const run = (t, args, { bad = true, skip = false } = {}) => {
    const base = mkdtempSync(join(tmpdir(), 'haive-pins-dev-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, 'checkout');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(join(scriptsDir, 'dev.sh'), join(root, 'scripts', 'dev.sh'));
    copyFileSync(
      join(scriptsDir, 'check-module-pins.mjs'),
      join(root, 'scripts', 'check-module-pins.mjs'),
    );
    writeFileSync(join(root, 'pnpm-lock.yaml'), lockFor({ postgres: '4.2.0' }));
    mkdirSync(join(root, 'external-modules', 'mod'), { recursive: true });
    writeFileSync(
      join(root, 'external-modules', 'mod', 'package.json'),
      JSON.stringify({ devDependencies: { postgres: bad ? '4.1.1' : '^4.2.0' } }),
    );
    const bin = join(base, 'bin');
    mkdirSync(bin);
    const log = join(base, 'docker.log');
    writeFileSync(
      join(bin, 'docker'),
      // Drain the piped SQL as psql does: an early exit races dev.sh's printf under pipefail.
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$STUB_DOCKER_LOG"\ncase " $* " in *\' exec -T postgres \'*) cat >/dev/null ;; esac\nexit 0\n',
      {
        mode: 0o755,
      },
    );
    const out = spawnSync('bash', [join(root, 'scripts', 'dev.sh'), ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        TMPDIR: tmpdir(),
        LC_ALL: 'C',
        DOCKER_HOST: 'unix:///nonexistent',
        COMPOSE_PROJECT_NAME: 'proj',
        HAIVE_GPU: 'cpu',
        POSTGRES_USER: '',
        POSTGRES_DB: '',
        POSTGRES_PASSWORD: '',
        MAILPIT_UI_PASSWORD: '',
        STUB_DOCKER_LOG: log,
        ...(skip ? { HAIVE_SKIP_MODULE_PIN_CHECK: '1' } : {}),
      },
    });
    return { out, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
  };

  for (const args of [['libs'], ['restart']]) {
    const name = args.join(' ');
    it(`${name}: a refused pin makes no docker call`, (t) => {
      const { out, calls } = run(t, args);
      assert.equal(out.status, 1, out.stdout + out.stderr);
      assert.match(out.stdout + out.stderr, /mod pins postgres 4\.1\.1/);
      assert.deepEqual(calls, []);
    });

    it(`${name}: HAIVE_SKIP_MODULE_PIN_CHECK=1 bypasses the check and says so`, (t) => {
      const { out, calls } = run(t, args, { skip: true });
      assert.equal(out.status, 0, out.stdout + out.stderr);
      assert.match(out.stdout, /HAIVE_SKIP_MODULE_PIN_CHECK/);
      assert.ok(calls.length > 0);
    });

    it(`${name}: an admitted pin goes on to docker`, (t) => {
      const { out, calls } = run(t, args, { bad: false });
      assert.equal(out.status, 0, out.stdout + out.stderr);
      assert.ok(calls.length > 0);
    });
  }
});
