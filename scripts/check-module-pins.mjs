// Refuses a dev-stack build when an external module pins a host-shared package to a range
// that does not admit every version the host lock resolves (two copies break the module build).
// Usage: node scripts/check-module-pins.mjs [root]   (root defaults to the repository root)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOST_SHARED = ['postgres', 'drizzle-orm', 'hono', 'react', 'react-dom', 'zod', 'next'];
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

const parse = (v) => VERSION.exec(v)?.slice(1).map(Number);
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function hostVersions(lockText) {
  const found = new Map(HOST_SHARED.map((name) => [name, []]));
  let inPackages = false;
  for (const line of lockText.split('\n')) {
    if (/^\S/.test(line)) inPackages = line.startsWith('packages:');
    if (!inPackages) continue;
    const key = /^ {2}'?([^@\s'][^@]*)@([^:'(]+)'?:\s*$/.exec(line);
    if (key && found.has(key[1]) && !found.get(key[1]).includes(key[2]))
      found.get(key[1]).push(key[2]);
  }
  return found;
}

// true/false when the range is supported, null when it is not.
function admits(range, host) {
  if (range === '*') return parse(host) !== undefined;
  const m = /^([\^~]?)(\d+\.\d+\.\d+)$/.exec(range);
  if (!m) return null;
  const base = parse(m[2]);
  if (m[1] === '') return range === host;
  const v = parse(host);
  if (!v) return false;
  let upper;
  if (m[1] === '~') upper = [base[0], base[1] + 1, 0];
  else if (base[0] > 0) upper = [base[0] + 1, 0, 0];
  else if (base[1] > 0) upper = [0, base[1] + 1, 0];
  else upper = [0, 0, base[2] + 1];
  return cmp(v, base) >= 0 && cmp(v, upper) < 0;
}

export function checkModulePins(root) {
  const modulesDir = join(root, 'external-modules');
  if (!existsSync(modulesDir)) return [];
  const hosts = hostVersions(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
  const problems = [];
  for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
    const file = join(modulesDir, entry.name, 'package.json');
    if (!entry.isDirectory() || !existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    for (const field of FIELDS) {
      for (const [name, range] of Object.entries(pkg[field] ?? {})) {
        const versions = hosts.get(name);
        if (!versions || range === 'workspace:*') continue;
        const verdicts = versions.map((v) => admits(range, v));
        const where = `${entry.name} pins ${name} ${range} (${field})`;
        if (verdicts.includes(null)) problems.push(`${where}: unsupported range form`);
        else if (verdicts.includes(false)) {
          problems.push(`${where}; host lock has ${versions.join(', ') || 'none'}`);
        }
      }
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const problems = checkModulePins(root);
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    console.error(
      "Update the module's pin to admit the host version. HAIVE_SKIP_MODULE_PIN_CHECK=1 skips this check for one run.",
    );
    process.exit(1);
  }
}
