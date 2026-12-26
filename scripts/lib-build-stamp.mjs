// Run from the workspace root. Exit 0 only for a hit. On a miss, give build-libs.sh
// the pre-build digest so edits made while pnpm runs still invalidate the next build.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function hashTree(hash, dir) {
  for (const name of readdirSync(dir).sort()) {
    if (name === 'dist' || name === 'node_modules' || name === '.git') continue;
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      hashTree(hash, path);
    } else if (stat.isFile()) {
      const bytes = readFileSync(path);
      hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
    } else {
      // A linked tree could change outside the package. Build without caching it.
      throw new Error(`unsupported input ${path}`);
    }
  }
}

function readStamp(pkg) {
  const path = join(pkg, 'dist/.haive-build-inputs');
  if (!lstatSync(path).isFile()) throw new Error(`invalid stamp ${path}`);
  return readFileSync(path, 'utf8').trim();
}

function digest(pkg) {
  const hash = createHash('sha256');
  hashTree(hash, pkg);
  const base = 'tsconfig.base.json';
  if (lstatSync(base, { throwIfNoEntry: false })) hash.update(readFileSync(base));

  // Earlier packages have already passed their checks or built successfully.
  const libs = ['packages/database', 'packages/shared', 'packages/web-kit'];
  const dependencies =
    pkg === 'packages/shared' ? ['packages/database'] : libs.includes(pkg) ? [] : libs;
  for (const dependency of dependencies) {
    const stamp = readStamp(dependency);
    if (!/^[a-f0-9]{64}$/.test(stamp)) throw new Error(`bad stamp for ${dependency}`);
    hash.update(stamp);
  }
  return hash.digest('hex');
}

const pkg = process.argv[2];
process.exitCode = 1;
try {
  const current = digest(pkg);
  let previous;
  try {
    previous = readStamp(pkg);
  } catch {
    // A missing or unreadable stamp is a cache miss.
  }
  if (previous === current) process.exitCode = 0;
  else process.stdout.write(current);
} catch (err) {
  process.stderr.write(`dev-libs: cannot check ${pkg} (${err.message})\n`);
}
