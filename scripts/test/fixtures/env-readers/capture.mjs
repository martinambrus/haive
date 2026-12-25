// What Docker Compose reads from each corpus entry. `node capture.mjs` rewrites compose-values.json.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const corpus = JSON.parse(readFileSync(join(import.meta.dirname, 'corpus.json'), 'utf8'));
export const fixturePath = join(import.meta.dirname, 'compose-values.json');
export const HAS_COMPOSE = spawnSync('docker', ['compose', 'version']).status === 0;

// `value: null` is unset; `error: true` is a .env Compose refuses.
export function capture() {
  const dir = mkdtempSync(join(tmpdir(), 'haive-env-oracle-'));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  try {
    return Object.fromEntries(
      corpus.map(({ name, key, text }) => {
        writeFileSync(join(dir, '.env'), text);
        writeFileSync(
          join(dir, 'compose.yml'),
          `services:\n  a:\n    image: x\n    environment:\n      V: "\${${key}:-__unset__}"\n`,
        );
        const out = spawnSync('docker', ['compose', 'config', '--format', 'json'], {
          cwd: dir,
          env,
          encoding: 'utf8',
        });
        if (out.status !== 0) return [name, { error: true }];
        // `config` prints a literal `$` as `$$`.
        const value = JSON.parse(out.stdout).services.a.environment.V.replaceAll('$$', '$');
        return [name, { value: value === '__unset__' ? null : value }];
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  writeFileSync(fixturePath, `${JSON.stringify(capture(), null, 2)}\n`);
