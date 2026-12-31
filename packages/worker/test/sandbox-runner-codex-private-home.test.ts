import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  privateHomeCopyPrelude,
  codexCredentialLinksPrelude,
} from '../src/sandbox/private-home-preparation.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'private-home-preparation-'));
  roots.push(root);
  const from = join(root, "source 'quoted"),
    home = join(root, "home 'quoted");
  mkdirSync(from);
  mkdirSync(home);
  return { root, from, home };
}
it.each([false, true])(
  'copies settings and controls credential-directory exclusion (%s)',
  (shared) => {
    const { from, home } = fixture();
    mkdirSync(join(from, '.haive-cred'));
    writeFileSync(join(from, '.haive-cred/auth.json'), 'synthetic');
    writeFileSync(join(from, 'config.toml'), 'settings');
    const result = spawnSync('sh', ['-c', privateHomeCopyPrelude(from, home, shared)]);
    expect(result.status).toBe(0);
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('settings');
    expect(readdirSync(home).includes('.haive-cred')).toBe(!shared);
  },
);
it('replaces inherited credential paths with precisely the two shared links', () => {
  const { home } = fixture();
  mkdirSync(join(home, '.haive-cred'));
  writeFileSync(join(home, 'auth.json'), 'old');
  mkdirSync(join(home, 'auth.lock'));
  writeFileSync(join(home, 'config.toml'), 'settings');
  expect(spawnSync('sh', ['-c', codexCredentialLinksPrelude(home)]).status).toBe(0);
  expect(readlinkSync(join(home, 'auth.json'))).toBe('/haive/codex-cred/auth.json');
  expect(readlinkSync(join(home, 'auth.lock'))).toBe('/haive/codex-cred/auth.lock');
  expect(readdirSync(home).sort()).toEqual(['auth.json', 'auth.lock', 'config.toml']);
  expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('settings');
});
it('stops with exit 97 when credential linking fails', () => {
  const { root, home } = fixture();
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ln'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = spawnSync('sh', ['-c', codexCredentialLinksPrelude(home) + 'echo MODEL_STARTED'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  expect(result.status).toBe(97);
  expect(result.stdout).toBe('');
});
