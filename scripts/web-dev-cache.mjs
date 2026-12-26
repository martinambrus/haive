// Run by the web's `dev` script after gen-modules, before `next dev`.
//
// Turbopack keeps its dev cache in `.next/dev/cache/turbopack`, which outlives the container
// (`haive_web_next`). It also keeps a FAILED resolve: a pull that made globals.css import
// `../generated/module-sources.css` reached the running server before gen-modules wrote that file,
// and every page that compiles CSS then answered 500 across `pnpm docker restart web`. Touching the
// file did not help, since a failed resolve records no dependency; only a rebuild that wiped `.next`
// did (T1001, measured). The generated files are what such a resolve points at, so the cache is
// dropped whenever they changed since it was written. Otherwise a restart stays warm.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function generatedDigest(web) {
  const dir = join(web, 'src', 'generated');
  const hash = createHash('sha256');
  let names = [];
  try {
    names = readdirSync(dir).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const name of names) {
    hash
      .update(name)
      .update('\0')
      .update(readFileSync(join(dir, name)))
      .update('\0');
  }
  return hash.digest('hex');
}

/** Returns true when it dropped the cache. */
export function guardDevCache(web) {
  const cache = join(web, '.next', 'dev', 'cache');
  const stamp = join(cache, 'haive-generated.sha256');
  const digest = generatedDigest(web);
  let previous = null;
  try {
    previous = readFileSync(stamp, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (previous === digest) return false;
  rmSync(join(cache, 'turbopack'), { recursive: true, force: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(stamp, digest + '\n');
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const web = resolve(
    process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'web'),
  );
  if (guardDevCache(web))
    process.stdout.write(
      'web-dev-cache: generated files changed; dropped the Turbopack dev cache\n',
    );
}
