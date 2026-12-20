import { createHash } from 'node:crypto';
import { findPackageJSON } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  lstatNoFollow,
  openFileNoFollow,
  readdirNoFollow,
  readLinkNoFollow,
} from '@haive/shared/fs-safe';
import { canonicalJson, parseStrictJson, sha256 } from '@haive/module-benchmarks/pack-codec';

/** Changing coverage or a formula requires a new version, not just another build stamp. */
export const COHORT_RECIPE = Object.freeze({
  version: 'bench-cohort-v1',
  inventory: 'raw bytes; 100644/100755; logical POSIX code-point order; two stable passes',
  worker:
    'executable installation src under tsx, otherwise dist; package.json and dependency closure',
  workspace:
    'resolved @haive packages: dist, package.json; database migrations; dependency closure',
  dependencies: 'whole resolved runtime packages and assets; node_modules is a resolver boundary',
  sourceToolingBoundary:
    'source mode measures worker src and declared runtime dependencies only; excludes tsx and its loader/transpiler dependency closure, all tsconfig files (cwd/ancestor discovery, extends and TSX_TSCONFIG_PATH), loader caches, NODE_OPTIONS/preloads and the Node executable bytes; Node is identified only by process version/platform/arch; ambient loader/configuration is not installation-bounded',
  excluded: ['*.map', '*.d.ts', '*.d.mts', '*.d.cts', '*.tsbuildinfo'],
  roles: [
    'libraries',
    'benchmark-module',
    'worker',
    'adapter',
    'apply',
    'parser',
    'grader',
    'acceptance',
  ],
  apply: { nativeApplyBuild: null, mutationReplay: 'enabled' },
  acceptance: 'transport-acceptance-v1',
  capture: 'validated preparation before workspace binding; verify current recorded sources',
  judge: 'buildJudgeSpec neutral probe then judgeConfigSha256; measured build and derived egress',
});
export const COHORT_RECIPE_HASH = sha256(canonicalJson(COHORT_RECIPE));
export type MeasurementRefusalCode =
  | 'cohort_measurement_unavailable'
  | 'cohort_measurement_changed'
  | 'cohort_recipe_unsupported'
  | 'cohort_measurement_mismatch'
  | 'plan_invalid'
  | 'build_unattested'
  | 'runtime_document_missing';
export class CohortMeasurementRefusal extends Error {
  constructor(
    readonly code: MeasurementRefusalCode,
    readonly paths: string[] = [],
  ) {
    super(code);
    this.name = 'CohortMeasurementRefusal';
  }
}
const unavailable = (): never => {
  throw new CohortMeasurementRefusal('cohort_measurement_unavailable');
};
const changed = (): never => {
  throw new CohortMeasurementRefusal('cohort_measurement_changed');
};
export type ExecutionMode = 'source' | 'dist';
export interface InventoryTarget {
  /** Trusted installed-package anchor, never a command-line root. */
  anchor: string;
  rel: string;
  logical: string;
}
export interface InventoryEntry {
  path: string;
  mode: '100644' | '100755';
  bytes: number;
  sha256: string;
}
export const INVENTORY_LIMITS = Object.freeze({
  entries: 100_000,
  bytes: 4 * 1024 * 1024 * 1024,
  fileBytes: 512 * 1024 * 1024,
  depth: 64,
  packages: 1024,
  manifestBytes: 1024 * 1024,
  jsonBytes: 32 * 1024 * 1024,
});
export type InventoryLimits = Partial<{ [K in keyof typeof INVENTORY_LIMITS]: number }>;
const limitsOf = (overrides: InventoryLimits) => {
  const limits = { ...INVENTORY_LIMITS, ...overrides };
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new RangeError('Invalid inventory limits');
  return limits;
};
// Array.from preserves Unicode code points (locale and enumeration order must not affect identity).
const compare = (a: string, b: string): number => {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
};
const excluded = (name: string) =>
  COHORT_RECIPE.excluded.some((pattern) => name.endsWith(pattern.slice(1)));
const safeName = (name: string) =>
  name !== '' &&
  name !== '.' &&
  name !== '..' &&
  !/[\\/:\x00-\x1f\x7f]/.test(name) &&
  name.isWellFormed();
type FileStat = Awaited<
  ReturnType<NonNullable<Awaited<ReturnType<typeof openFileNoFollow>>>['stat']>
>;
const sharedFile = (s: FileStat) => s.isFile() && s.nlink > 1;
const stamp = (s: FileStat, shared = sharedFile(s)) =>
  [...[s.dev, s.ino, s.mode, s.size, s.mtimeMs], ...(shared ? [] : [s.ctimeMs, s.nlink])].join(':');

/** Bounded descriptor read with before/after identity, bytes and permission checks.
 * Store hardlink churn changes ctime and nlink without changing executable bytes.
 * A file measured as shared keeps that policy even if external links are removed.
 * Symbolic links below an approved package anchor always refuse. */
async function readInstalled(
  anchor: string,
  rel: string,
  maxBytes: number,
  retain: boolean,
  shared?: boolean,
) {
  const fh = await openFileNoFollow(anchor, rel, 'read', { strict: true });
  if (!fh) return unavailable();
  try {
    const before = await fh.stat();
    shared ??= sharedFile(before);
    if (!(before.mode & 0o444) || before.size > maxBytes) return unavailable();
    const data = retain ? Buffer.alloc(before.size) : null;
    const chunk = Buffer.alloc(Math.min(64 * 1024, before.size));
    const digest = createHash('sha256');
    let at = 0;
    while (at < before.size) {
      const read = await fh.read(chunk, 0, Math.min(chunk.length, before.size - at), at);
      if (!read.bytesRead) return changed();
      digest.update(chunk.subarray(0, read.bytesRead));
      if (data) chunk.copy(data, at, 0, read.bytesRead);
      at += read.bytesRead;
    }
    if (stamp(before, shared) !== stamp(await fh.stat(), shared)) return changed();
    const named = await lstatNoFollow(anchor, rel, { strict: true });
    if (!named || stamp(before, shared) !== stamp(named.stats, shared)) return changed();
    return {
      data,
      sha256: digest.digest('hex'),
      bytes: before.size,
      stamp: stamp(before, shared),
      mode: (before.mode & 0o111 ? '100755' : '100644') as InventoryEntry['mode'],
    };
  } finally {
    await fh.close();
  }
}
export async function readInstallationFile(anchor: string, rel: string, maxBytes: number) {
  const result = await readInstalled(anchor, rel, maxBytes, true);
  return { ...result, data: result.data! };
}

export function inventoryDigest(
  role: string,
  executionMode: ExecutionMode,
  entries: readonly InventoryEntry[],
  overrides: InventoryLimits = {},
): string {
  const limits = limitsOf(overrides);
  if (executionMode !== 'source' && executionMode !== 'dist')
    throw new CohortMeasurementRefusal('cohort_recipe_unsupported');
  const sorted = [...entries].sort((a, b) => compare(a.path, b.path));
  if (new Set(sorted.map((e) => e.path)).size !== sorted.length) return unavailable();
  return sha256(
    canonicalJson(
      { recipeVersion: COHORT_RECIPE.version, role, executionMode, entries: sorted },
      { entries: limits.entries, jsonBytes: limits.jsonBytes },
    ),
  );
}

/** Low-level inventory seam for synthetic controls. Production targets come only from resolveInstallation. */
export async function readInventory(
  role: string,
  executionMode: ExecutionMode,
  targets: readonly InventoryTarget[],
  overrides: InventoryLimits = {},
) {
  const limits = limitsOf(overrides);
  try {
    if (!targets.length) return unavailable();
    const sharedFiles = new Map<string, boolean>();
    const pass = async (hashBytes = true) => {
      const entries: InventoryEntry[] = [];
      const stamps: string[] = [];
      let count = 0;
      let files = 0;
      let bytes = 0;
      const walk = async (
        target: InventoryTarget,
        rel: string,
        logical: string,
        depth: number,
      ): Promise<void> => {
        if (++count > limits.entries || depth > limits.depth) return unavailable();
        const info = await lstatNoFollow(target.anchor, rel, { strict: true });
        if (!info || !(info.stats.mode & 0o444)) return unavailable();
        if (!sharedFiles.has(logical)) sharedFiles.set(logical, sharedFile(info.stats));
        const shared = sharedFiles.get(logical)!;
        stamps.push(`${logical}:${stamp(info.stats, shared)}`);
        if (info.kind === 'directory') {
          const listing = await readdirNoFollow(target.anchor, rel, {
            strict: true,
            strictNames: true,
            maxEntries: limits.entries,
          });
          if (!listing) return unavailable();
          for (const entry of listing.sort((a, b) => compare(a.name, b.name))) {
            if (!safeName(entry.name)) return unavailable();
            // Resolver-owned dependency edges are separately anchored and measured, never followed by this walker.
            if (entry.name === 'node_modules') continue;
            if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()))
              return unavailable();
            if (excluded(entry.name)) continue;
            await walk(
              target,
              rel ? `${rel}/${entry.name}` : entry.name,
              `${logical}/${entry.name}`,
              depth + 1,
            );
          }
        } else if (info.kind === 'file') {
          files++;
          if (!hashBytes) return;
          const read = await readInstalled(
            target.anchor,
            rel,
            Math.min(limits.fileBytes, limits.bytes - bytes),
            false,
            shared,
          );
          if (read.stamp !== stamp(info.stats, shared)) return changed();
          bytes += read.bytes;
          entries.push({
            path: logical,
            mode: read.mode,
            bytes: read.bytes,
            sha256: read.sha256,
          });
        } else return unavailable();
      };
      for (const target of [...targets].sort((a, b) => compare(a.logical, b.logical))) {
        if (!target.logical.split('/').every(safeName)) return unavailable();
        const start = files;
        await walk(target, target.rel, target.logical, 0);
        if (files === start) return unavailable();
      }
      entries.sort((a, b) => compare(a.path, b.path));
      return { entries, stamps };
    };
    const first = await pass();
    const second = await pass().catch(() => changed());
    const encoding = { entries: limits.entries * 2, jsonBytes: limits.jsonBytes };
    if (canonicalJson(first, encoding) !== canonicalJson(second, encoding)) return changed();
    const result = {
      entries: first.entries,
      hash: inventoryDigest(role, executionMode, first.entries, overrides),
      // File identity/mode/size/mtime and every directory listing must still match.
      // Single-link files also retain ctime and nlink.
      // This witness is local to this measurement, never serialized or supplied by an operator.
      async verifyUnchanged(): Promise<void> {
        try {
          const current = await pass(false);
          if (canonicalJson(first.stamps, encoding) !== canonicalJson(current.stamps, encoding))
            return changed();
        } catch {
          return changed();
        }
      },
    };
    Object.defineProperty(result, 'verifyUnchanged', { enumerable: false });
    return result;
  } catch (error) {
    if (error instanceof CohortMeasurementRefusal) throw error;
    return unavailable();
  }
}

export const EXECUTION_MODE: ExecutionMode = import.meta.url.endsWith('.ts') ? 'source' : 'dist';
const WORKER_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export { INSTALLATION_ROOT } from '../installation-root.js';
interface InstalledPackage {
  name: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** Node resolves each dependency from its executing parent's installation, including pnpm's package anchors.
 * Only those resolver-selected anchor boundaries may follow package-manager links. Everything below them is no-follow.
 */
export async function resolveInstallation(
  overrides: InventoryLimits = {},
  /** Synthetic mode control; production always uses this executable's mode. */
  executionMode: ExecutionMode = EXECUTION_MODE,
) {
  const limits = limitsOf(overrides);
  try {
    const targetsFor = async (seeds: { file: string; logical: string }[]) => {
      const seen = new Map<string, string>();
      const targets: InventoryTarget[] = [];
      const pending = [...seeds];
      while (pending.length) {
        const next = pending.shift()!;
        const logical = next.logical;
        // findPackageJSON preserves package-manager aliases; resolve the held manifest's
        // kernel identity before resolving its dependencies (pnpm keeps them beside the real package).
        const handle = await openFileNoFollow(path.dirname(next.file), 'package.json', 'read', {
          strict: true,
        });
        if (!handle) return unavailable();
        let file: string;
        try {
          const resolved = await readLinkNoFollow('/proc/self/fd', String(handle.fd), {
            strict: true,
          });
          if (!resolved || !path.isAbsolute(resolved) || !resolved.endsWith('/package.json'))
            return unavailable();
          file = resolved;
        } finally {
          await handle.close();
        }
        const anchor = path.dirname(file);
        const info = await lstatNoFollow(anchor, '', { strict: true, bigint: true });
        if (!info || info.kind !== 'directory') return unavailable();
        const id = `${info.stats.dev}:${info.stats.ino}`;
        // Include each resolution edge in the logical path, even where an already visited package closes a cycle.
        if (seen.has(id)) {
          targets.push({ anchor, rel: 'package.json', logical: `${logical}/package.json` });
          continue;
        }
        if (seen.size >= limits.packages) return unavailable();
        seen.set(id, logical);
        const pkg = parseStrictJson(
          (await readInstallationFile(anchor, 'package.json', limits.manifestBytes)).data,
          { entries: limits.entries, jsonBytes: limits.manifestBytes },
        ) as InstalledPackage;
        if (!pkg || typeof pkg.name !== 'string') return unavailable();
        if (pkg.name.startsWith('@haive/')) {
          targets.push({ anchor, rel: 'package.json', logical: `${logical}/package.json` });
          const tree =
            pkg.name === '@haive/worker' ? (executionMode === 'source' ? 'src' : 'dist') : 'dist';
          targets.push({ anchor, rel: tree, logical: `${logical}/${tree}` });
          if (pkg.name === '@haive/database')
            targets.push({ anchor, rel: 'migrations', logical: `${logical}/migrations` });
        } else targets.push({ anchor, rel: '', logical });
        const required = new Set(Object.keys(pkg.dependencies ?? {}));
        for (const name of Object.keys(pkg.peerDependencies ?? {}))
          if (!pkg.peerDependenciesMeta?.[name]?.optional) required.add(name);
        const optional = new Set([
          ...Object.keys(pkg.optionalDependencies ?? {}),
          ...Object.keys(pkg.peerDependencies ?? {}).filter(
            (n) => pkg.peerDependenciesMeta?.[n]?.optional,
          ),
        ]);
        for (const name of [...new Set([...required, ...optional])].sort(compare)) {
          if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) return unavailable();
          let dependency: string | undefined;
          try {
            dependency = findPackageJSON(name, pathToFileURL(file));
          } catch {
            /* Missing required dependencies refuse below. */
          }
          if (!dependency) {
            if (required.has(name) && !optional.has(name)) return unavailable();
            continue; // An absent optional/platform package executes no bytes; its declaration is in package.json.
          }
          if (pending.length + targets.length >= limits.entries) return unavailable();
          pending.push({ file: dependency, logical: `${logical}/dependencies/${name}` });
        }
      }
      return targets;
    };
    const resolve = (name: string) => {
      const file = findPackageJSON(name, pathToFileURL(path.join(WORKER_ROOT, 'package.json')));
      if (!file) return unavailable();
      return file;
    };
    const libraries = await targetsFor([
      { file: resolve('@haive/shared'), logical: 'shared' },
      { file: resolve('@haive/database'), logical: 'database' },
    ]);
    const module = await targetsFor([
      { file: resolve('@haive/module-benchmarks'), logical: 'benchmarks' },
    ]);
    const worker = await targetsFor([
      { file: path.join(WORKER_ROOT, 'package.json'), logical: 'worker' },
    ]);
    return { executionMode, libraries, module, worker };
  } catch (error) {
    if (error instanceof CohortMeasurementRefusal) throw error;
    return unavailable();
  }
}
