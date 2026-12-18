import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseExternalModules } from '../external-modules-matrix.mjs';

const script = new URL('../external-modules-matrix.mjs', import.meta.url).pathname;

test('accepts one or two valid entries', () => {
  assert.deepEqual(parseExternalModules('foo=owner/repo-x'), [{ id: 'foo', repo: 'owner/repo-x' }]);
  assert.deepEqual(parseExternalModules('  a1=O-w/r.e_p b-2=o/r '), [
    { id: 'a1', repo: 'O-w/r.e_p' },
    { id: 'b-2', repo: 'o/r' },
  ]);
});

test('an empty or absent variable means skip', () => {
  for (const value of [undefined, '', '   ']) assert.deepEqual(parseExternalModules(value), []);
});

test('rejects a bad id, a bad repo, injection attempts, duplicates and empty entries', () => {
  const bad = [
    'Foo=o/r',
    '-foo=o/r',
    `${'a'.repeat(24)}=o/r`,
    'foo=',
    '=o/r',
    'foo',
    'foo=o',
    'foo=o/r/x',
    'foo=o_/r',
    'foo=o/r;rm',
    'x=a/b;rm',
    'foo=$(id)/r',
    'foo=o/$(id)',
    'foo=o/`id`',
    'foo=o/r\nbar=o/r2',
    'foo=o/r\tbar=o/r2',
    'foo=o/r\r',
    'foo=o/r  bar=o/r2',
    'foo=o/r foo=o/other',
    'foo=o/r bar=o/r2 foo=o/r3',
  ];
  for (const value of bad)
    assert.throws(() => parseExternalModules(value), Error, JSON.stringify(value));
});

function run(env) {
  const dir = mkdtempSync(join(tmpdir(), 'haive-ext-matrix-'));
  const out = join(dir, 'output');
  const result = spawnSync('node', [script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
  });
  let output = '';
  try {
    output = readFileSync(out, 'utf8');
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  return { ...result, output };
}

test('cli emits a matrix and run=true when configured and the token exists', () => {
  const r = run({ HAIVE_EXTERNAL_MODULES: 'foo=o/r bar=o/r2', HAS_TOKEN: 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.output, /^run=true$/m);
  const matrix = r.output.match(/^matrix=(.*)$/m)[1];
  assert.deepEqual(JSON.parse(matrix), {
    include: [
      { id: 'foo', repo: 'o/r' },
      { id: 'bar', repo: 'o/r2' },
    ],
  });
});

test('cli skips with a notice when the variable or the token is missing', () => {
  for (const env of [
    { HAS_TOKEN: 'true' },
    { HAIVE_EXTERNAL_MODULES: ' ', HAS_TOKEN: 'true' },
    { HAIVE_EXTERNAL_MODULES: 'foo=o/r' },
    { HAIVE_EXTERNAL_MODULES: 'foo=o/r', HAS_TOKEN: 'false' },
  ]) {
    const r = run(env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^::notice::/m);
    assert.match(r.output, /^run=false$/m);
    assert.doesNotMatch(r.output, /matrix=/);
  }
});

test('cli fails loudly on a malformed entry', () => {
  const r = run({ HAIVE_EXTERNAL_MODULES: 'x=a/b;rm', HAS_TOKEN: 'true' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /^::error::/m);
  assert.equal(r.output, '');
});
