import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EXIT, scripts } from '../src/benchmark/credential-broker-volume.js';

const token = 'antigravity-oauth-token-unified';
const session = `${token}-session`;
const generated = () => randomBytes(24).toString('hex');

it.each(['pair', 'source-changed', 'blank-token', 'empty-session', 'absent-home', 'codex'])(
  'executes real carry shell: %s',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'credential-carry-'));
    try {
      const home = join(root, 'home');
      const source = join(root, 'source');
      await mkdir(home);
      await mkdir(source);
      const run = (script: string, src = home, dst = source) =>
        spawnSync('sh', ['-c', script.replaceAll('/src', src).replaceAll('/dst', dst)], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH },
        });
      const name = mode === 'codex' ? 'auth.json' : mode === 'empty-session' ? session : token;
      const original = generated();
      const refreshed = mode === 'blank-token' || mode === 'empty-session' ? '' : generated();
      await writeFile(join(source, name), original);
      const fingerprint = run(scripts.fingerprint(name), source);
      expect(fingerprint.status).toBe(0);
      expect(fingerprint.stdout.trim()).toMatch(/^[a-f0-9]{32}$/);
      if (mode !== 'absent-home') await writeFile(join(home, name), refreshed);
      const allowEmpty = name === session;
      const check = run(scripts.checkCarry(name, allowEmpty));
      expect(check.status).toBe(
        mode === 'blank-token' ? EXIT.emptyHome : mode === 'absent-home' ? EXIT.homeAbsent : 0,
      );
      const concurrent = generated();
      if (mode === 'source-changed') await writeFile(join(source, name), concurrent);
      // Codex uses the legacy string with neither allowEmpty nor a preFp guard.
      const carry = run(
        mode === 'codex'
          ? scripts.carry(name, generated())
          : scripts.carry(name, generated(), allowEmpty, fingerprint.stdout.trim()),
      );
      expect(carry.status).toBe(
        mode === 'source-changed'
          ? EXIT.sourceChanged
          : mode === 'blank-token'
            ? EXIT.emptyHome
            : mode === 'absent-home'
              ? EXIT.homeAbsent
              : 0,
      );
      const expected =
        mode === 'source-changed'
          ? concurrent
          : mode === 'blank-token' || mode === 'absent-home'
            ? original
            : refreshed;
      expect((await readFile(join(source, name), 'utf8')) === expected).toBe(true);
      if (mode === 'pair') {
        expect(run(scripts.fingerprint(session), source).stdout.trim()).toBe('absent');
        await writeFile(join(home, session), '');
        expect(run(scripts.checkCarry(session, true)).status).toBe(0);
        expect(run(scripts.carry(session, generated(), true, 'absent')).status).toBe(0);
        expect(await readFile(join(source, session), 'utf8')).toBe('');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
