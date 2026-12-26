// Run from the workspace root. The check exits 0 only for a hit. On a miss, give build-libs.sh
// the pre-build digest so edits made while pnpm runs still invalidate the next build.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const stampPath = (pkg) => join(pkg, 'dist/.haive-build-inputs');

function hashFile(hash, path) {
  const bytes = readFileSync(path);
  hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
}

function hashTree(hash, dir, ignore) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (ignore(path, name, stat)) continue;
    if (stat.isDirectory()) {
      hashTree(hash, path, ignore);
    } else if (stat.isFile()) {
      hashFile(hash, path);
    } else {
      // A linked tree could change outside the package. Build without caching it.
      throw new Error(`unsupported input ${path}`);
    }
  }
}

function readStamp(pkg) {
  const path = stampPath(pkg);
  if (!lstatSync(path).isFile()) throw new Error(`invalid stamp ${path}`);
  const stamp = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64} [a-f0-9]{64}$/.test(stamp)) throw new Error(`bad stamp for ${pkg}`);
  return stamp;
}

// Host builds and Turbo restores can replace dist without removing our stamp.
function outputDigest(pkg) {
  const hash = createHash('sha256');
  const stamp = stampPath(pkg);
  hashTree(hash, join(pkg, 'dist'), (path) => path === stamp);
  return hash.digest('hex');
}

function inputDigest(pkg) {
  const hash = createHash('sha256');
  const dist = join(pkg, 'dist');
  hashTree(hash, pkg, (path, name, stat) => {
    if (path === dist || name === 'node_modules' || name === '.git') return true;
    if (stat.isDirectory()) return ['.turbo', 'coverage', '.vitest', '.next'].includes(name);
    return stat.isFile() && name.endsWith('.tsbuildinfo');
  });
  // external-modules/.lock holds the lockfile local mode installs from (scripts/local-modules.cjs).
  const roots = ['tsconfig.base.json', 'pnpm-lock.yaml', 'package.json'];
  for (const file of [...roots, 'external-modules/.lock/pnpm-lock.yaml']) {
    if (lstatSync(file, { throwIfNoEntry: false })) hashFile(hash, file);
  }

  // Earlier packages have already passed their checks or built successfully.
  const libs = ['packages/database', 'packages/shared', 'packages/web-kit'];
  const dependencies =
    pkg === 'packages/shared' ? ['packages/database'] : libs.includes(pkg) ? [] : libs;
  for (const dependency of dependencies) hash.update(readStamp(dependency));
  return hash.digest('hex');
}

const [, , pkg, action, inputs] = process.argv;
try {
  if (action === '--stamp') {
    writeFileSync(stampPath(pkg), `${inputs} ${outputDigest(pkg)}\n`, { flag: 'wx' });
  } else {
    const current = inputDigest(pkg);
    let hit = false;
    try {
      const [previous, output] = readStamp(pkg).split(' ');
      hit = previous === current && output === outputDigest(pkg);
    } catch {
      // A missing or unreadable stamp is a cache miss.
    }
    if (!hit) {
      process.exitCode = 1;
      process.stdout.write(current);
    }
  }
} catch (err) {
  process.exitCode = 1;
  process.stderr.write(
    `dev-libs: cannot ${action === '--stamp' ? 'stamp' : 'check'} ${pkg} (${err.message})\n`,
  );
}
