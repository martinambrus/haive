import { z } from 'zod';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { hashSchema, objectRefSchema, pathSchema } from '@haive/module-benchmarks/contracts';
import {
  chmodNoFollow,
  ensureDirNoFollow,
  lstatNoFollow,
  openFileNoFollow,
  readdirNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';

export const MUTATION_LIMITS = Object.freeze({
  entries: 4096,
  fileBytes: 8 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  depth: 16,
});
export type MutationLimits = { [K in keyof typeof MUTATION_LIMITS]: number };

/** inspectTree hashes with the codec defaults (256 entries, 512 KiB); a candidate is larger. */
const TREE_JSON_LIMITS = { entries: 8192, jsonBytes: 8 * 1024 * 1024 };

export type MutationRefusalCode =
  | 'base_mismatch'
  | 'result_mismatch'
  | 'blob_missing'
  | 'blob_mismatch'
  | 'invalid_manifest'
  | 'conflict'
  | 'limit'
  | 'unsafe';

/** The code is the contract; the message is fixed display copy and never carries file bytes. */
export class MutationRefusal extends Error {
  constructor(
    readonly code: MutationRefusalCode,
    options?: { cause?: unknown },
  ) {
    super(`Mutation refused: ${code}`, options);
    this.name = 'MutationRefusal';
  }
}

export const VIOLATION_CODES = [
  'forbidden_name',
  'invalid_name',
  'link',
  'special_file',
  'hardlink',
  'setuid_setgid_sticky',
  'oversize',
  'unreadable',
] as const;
export type ViolationCode = (typeof VIOLATION_CODES)[number];
export interface TreeViolation {
  path: string;
  code: ViolationCode;
}
export interface CandidateFile {
  path: string;
  mode: '100644' | '100755';
  sha256: string;
  bytes: number;
}
export interface CandidateTree {
  files: CandidateFile[];
  directories: string[];
  /** Recorded permission bits per directory; NOT part of the hash (inspectTree ignores them). */
  directoryModes: { path: string; mode: string }[];
  hash: string;
  excluded: string[];
  violations: TreeViolation[];
}
export interface BlobReader {
  get(sha256: string): Promise<Buffer>;
}

/** Component-wise order: the traversal order of inspectTree (sorted names, parent before child). */
const compareRel = (a: string, b: string): number => {
  const left = a.split('/');
  const right = b.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  return left.length - right.length;
};
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const octal = (mode: number) => (mode & 0o777).toString(8).padStart(4, '0');
const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

const treeHash = (files: CandidateFile[], directories: string[]) =>
  sha256(canonicalJson({ files, directories }, TREE_JSON_LIMITS));

type Regular =
  { ok: true; data: Buffer; mode: '100644' | '100755' } | { ok: false; code: ViolationCode };

/** One held-descriptor read of a regular file; a violation is returned, a moving file refused. */
async function readRegular(anchor: string, rel: string, maxBytes: number): Promise<Regular> {
  const file = await openFileNoFollow(anchor, rel, 'read', { strict: true });
  if (!file) throw new MutationRefusal('unsafe');
  try {
    const before = await file.stat();
    if (before.nlink !== 1) return { ok: false, code: 'hardlink' };
    if (before.mode & 0o7000) return { ok: false, code: 'setuid_setgid_sticky' };
    if (before.size > maxBytes) return { ok: false, code: 'oversize' };
    const data = Buffer.alloc(before.size);
    let at = 0;
    while (at < data.length) {
      const result = await file.read(data, at, data.length - at, at);
      if (!result.bytesRead) throw new MutationRefusal('unsafe');
      at += result.bytesRead;
    }
    const after = await file.stat();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      after.nlink !== 1
    )
      throw new MutationRefusal('unsafe');
    return { ok: true, data, mode: before.mode & 0o111 ? '100755' : '100644' };
  } finally {
    await file.close();
  }
}

const wrapFsError = (err: unknown): never => {
  if (err instanceof MutationRefusal) throw err;
  if ((err as { code?: unknown } | null)?.code === 'EDIRENTRYLIMIT')
    throw new MutationRefusal('limit', { cause: err });
  throw new MutationRefusal('unsafe', { cause: err });
};

/**
 * The candidate working tree, hashed exactly as `inspectTree` hashes it (a clean tree gives the
 * same files, directories and hash). Entries `inspectTree` would throw on are recorded as
 * violations and left out of the hash.
 */
export async function snapshotTree(
  anchor: string,
  opts: { limits?: Partial<MutationLimits> } = {},
): Promise<CandidateTree> {
  const limits = { ...MUTATION_LIMITS, ...opts.limits };
  const files: CandidateFile[] = [];
  const directories: string[] = [];
  const directoryModes: CandidateTree['directoryModes'] = [];
  const excluded: string[] = [];
  const violations: TreeViolation[] = [];
  let count = 0;
  let total = 0;
  const violate = (path: string, code: ViolationCode) => {
    if (violations.length >= limits.entries) throw new MutationRefusal('limit');
    violations.push({ path, code });
  };
  const list = (dir: string) =>
    readdirNoFollow(anchor, dir, {
      strict: true,
      strictNames: true,
      maxEntries: limits.entries,
      onInvalidName: () => violate(dir || '.', 'invalid_name'),
    });
  const denied = (err: unknown) => (err as { code?: unknown } | null)?.code === 'EACCES';
  const walk = async (dir: string, listed: Awaited<ReturnType<typeof list>>): Promise<void> => {
    if (!listed) throw new MutationRefusal('unsafe');
    for (const entry of listed.sort((a, b) => byName(a.name, b.name))) {
      const info =
        dir === '' && entry.name === '.git'
          ? await lstatNoFollow(anchor, '.git', { strict: true })
          : null;
      if (info?.kind === 'directory') {
        excluded.push('.git');
        continue;
      }
      if (++count > limits.entries) throw new MutationRefusal('limit');
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (rel.split('/').length > limits.depth) throw new MutationRefusal('limit');
      if (!pathSchema.safeParse(rel).success) {
        violate(rel, 'forbidden_name');
        continue;
      }
      let stat = info;
      if (!stat) {
        try {
          stat = await lstatNoFollow(anchor, rel, { strict: true });
        } catch (err) {
          if (!denied(err)) throw err;
          violate(rel, 'unreadable');
          continue;
        }
      }
      if (!stat) throw new MutationRefusal('unsafe');
      if (stat.kind === 'directory') {
        let children;
        try {
          children = await list(rel);
        } catch (err) {
          if (!denied(err)) throw err;
          violate(rel, 'unreadable');
          continue;
        }
        directories.push(rel);
        if (stat.stats.mode & 0o7000) violate(rel, 'setuid_setgid_sticky');
        directoryModes.push({ path: rel, mode: octal(stat.stats.mode) });
        await walk(rel, children);
      } else if (stat.kind === 'file') {
        let read: Regular;
        try {
          read = await readRegular(anchor, rel, limits.fileBytes);
        } catch (err) {
          if (!denied(err)) throw err;
          violate(rel, 'unreadable');
          continue;
        }
        if (!read.ok) {
          violate(rel, read.code);
          continue;
        }
        total += read.data.length;
        if (total > limits.totalBytes) throw new MutationRefusal('limit');
        files.push({
          path: rel,
          mode: read.mode,
          sha256: sha256(read.data),
          bytes: read.data.length,
        });
      } else violate(rel, stat.kind === 'symlink' ? 'link' : 'special_file');
    }
  };
  try {
    await walk('', await list(''));
    return {
      files,
      directories,
      directoryModes,
      hash: treeHash(files, directories),
      excluded,
      violations,
    };
  } catch (err) {
    return wrapFsError(err);
  }
}

/** Added or modified files of `result`; a mode-only change is modified and needs its blob too. */
export function changedFiles(base: CandidateTree, result: CandidateTree): CandidateFile[] {
  const baseByPath = new Map(base.files.map((f) => [f.path, `${f.sha256}:${f.mode}`]));
  return result.files.filter((f) => baseByPath.get(f.path) !== `${f.sha256}:${f.mode}`);
}

/** Whether `rel` is a violation of `tree` or lies below a violated directory (`.` is the root). */
export function underViolation(tree: CandidateTree, rel: string): boolean {
  return tree.violations.some(
    (v) => v.path === '.' || rel === v.path || rel.startsWith(`${v.path}/`),
  );
}

/** Files of `base` that are gone from `result`; one a violation hides is not known to be gone. */
export function deletedPaths(base: CandidateTree, result: CandidateTree): string[] {
  const kept = new Set(result.files.map((f) => f.path));
  return base.files
    .map((f) => f.path)
    .filter((path) => !kept.has(path) && !underViolation(result, path));
}

/** The bytes of every snapshot file by hash, re-verified against the snapshot while reading. */
export async function readTreeBlobs(
  anchor: string,
  files: readonly CandidateFile[],
  opts: { limits?: Partial<MutationLimits> } = {},
): Promise<Map<string, Buffer>> {
  const limits = { ...MUTATION_LIMITS, ...opts.limits };
  const blobs = new Map<string, Buffer>();
  try {
    for (const file of files) {
      if (blobs.has(file.sha256)) continue;
      const read = await readRegular(anchor, file.path, limits.fileBytes);
      if (!read.ok) throw new MutationRefusal('blob_mismatch');
      if (read.data.length !== file.bytes || sha256(read.data) !== file.sha256)
        throw new MutationRefusal('blob_mismatch');
      blobs.set(file.sha256, read.data);
    }
  } catch (err) {
    return wrapFsError(err);
  }
  return blobs;
}

const fileInfoSchema = objectRefSchema.extend({ mode: z.enum(['100644', '100755']) }).strict();
const dirModeSchema = z.string().regex(/^0[0-7]{3}$/);
const entrySchema = z.union([
  z.strictObject({
    kind: z.literal('file'),
    op: z.literal('add'),
    path: pathSchema,
    after: fileInfoSchema,
  }),
  z.strictObject({
    kind: z.literal('file'),
    op: z.literal('modify'),
    path: pathSchema,
    before: fileInfoSchema,
    after: fileInfoSchema,
  }),
  z.strictObject({
    kind: z.literal('file'),
    op: z.literal('delete'),
    path: pathSchema,
    before: fileInfoSchema,
  }),
  z.strictObject({
    kind: z.literal('directory'),
    op: z.enum(['add', 'delete']),
    path: pathSchema,
    mode: dirModeSchema,
  }),
]);
export const mutationManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  baseTreeHash: hashSchema,
  resultTreeHash: hashSchema,
  entries: z.array(entrySchema),
  violations: z.array(
    z.strictObject({ path: z.string().min(1).max(1024), code: z.enum(VIOLATION_CODES) }),
  ),
  excluded: z.array(z.literal('.git')),
});
export type MutationManifest = z.infer<typeof mutationManifestSchema>;
export type MutationEntry = MutationManifest['entries'][number];

export const mutationManifestJson = (manifest: MutationManifest): string =>
  canonicalJson(manifest, TREE_JSON_LIMITS);

const collisionKey = (rel: string) => rel.normalize('NFC').toLowerCase();

/** Strict, structural validation; never needs the tree. */
export function validateMutationManifest(
  value: unknown,
  opts: { limits?: Partial<MutationLimits> } = {},
): MutationManifest {
  const limits = { ...MUTATION_LIMITS, ...opts.limits };
  const raw = value as { entries?: unknown; violations?: unknown } | null;
  for (const list of [raw?.entries, raw?.violations])
    if (Array.isArray(list) && list.length > limits.entries) throw new MutationRefusal('limit');
  const parsed = mutationManifestSchema.safeParse(value);
  if (!parsed.success) throw new MutationRefusal('invalid_manifest');
  const manifest = parsed.data;
  let total = 0;
  for (const entry of manifest.entries) {
    if (entry.path.split('/').length > limits.depth) throw new MutationRefusal('limit');
    for (const side of ['before', 'after'] as const) {
      const info = (entry as { before?: { bytes: number }; after?: { bytes: number } })[side];
      if (!info) continue;
      if (info.bytes > limits.fileBytes) throw new MutationRefusal('limit');
      if (side === 'after') total += info.bytes;
    }
    if (entry.kind === 'file' && entry.op === 'modify') {
      const same =
        entry.before.sha256 === entry.after.sha256 &&
        entry.before.mode === entry.after.mode &&
        entry.before.bytes === entry.after.bytes;
      if (same) throw new MutationRefusal('invalid_manifest');
    }
  }
  if (total > limits.totalBytes) throw new MutationRefusal('limit');
  for (let i = 1; i < manifest.entries.length; i++)
    if (compareRel(manifest.entries[i - 1]!.path, manifest.entries[i]!.path) >= 0)
      throw new MutationRefusal('invalid_manifest');
  const byPath = new Map<string, MutationEntry>();
  const keys = new Set<string>();
  for (const entry of manifest.entries) {
    if (entry.op !== 'delete') {
      const key = collisionKey(entry.path);
      if (keys.has(key)) throw new MutationRefusal('conflict');
      keys.add(key);
    }
    byPath.set(entry.path, entry);
  }
  for (const entry of manifest.entries) {
    for (let up = parentOf(entry.path); up; up = parentOf(up)) {
      const ancestor = byPath.get(up);
      if (!ancestor) continue;
      if (ancestor.kind === 'file') throw new MutationRefusal('conflict');
      if (ancestor.op === 'delete' && entry.op !== 'delete') throw new MutationRefusal('conflict');
    }
  }
  return manifest;
}

/** Pure: the difference between two snapshots of the same working tree. */
export function buildMutationManifest(
  base: CandidateTree,
  result: CandidateTree,
): MutationManifest {
  if (base.violations.length) throw new MutationRefusal('unsafe');
  const info = (f: CandidateFile) => ({ mode: f.mode, sha256: f.sha256, bytes: f.bytes });
  const baseFiles = new Map(base.files.map((f) => [f.path, f]));
  const resultFiles = new Map(result.files.map((f) => [f.path, f]));
  const baseDirs = new Map(base.directoryModes.map((d) => [d.path, d.mode]));
  const resultDirs = new Map(result.directoryModes.map((d) => [d.path, d.mode]));
  const entries: MutationEntry[] = [];
  for (const [path, before] of baseFiles) {
    if (resultDirs.has(path)) throw new MutationRefusal('conflict');
    const after = resultFiles.get(path);
    if (!after) entries.push({ kind: 'file', op: 'delete', path, before: info(before) });
    else if (
      after.sha256 !== before.sha256 ||
      after.mode !== before.mode ||
      after.bytes !== before.bytes
    )
      entries.push({ kind: 'file', op: 'modify', path, before: info(before), after: info(after) });
  }
  for (const [path, after] of resultFiles) {
    if (baseDirs.has(path)) throw new MutationRefusal('conflict');
    if (!baseFiles.has(path)) entries.push({ kind: 'file', op: 'add', path, after: info(after) });
  }
  for (const [path, mode] of baseDirs)
    if (!resultDirs.has(path)) entries.push({ kind: 'directory', op: 'delete', path, mode });
  for (const [path, mode] of resultDirs)
    if (!baseDirs.has(path)) entries.push({ kind: 'directory', op: 'add', path, mode });
  entries.sort((a, b) => compareRel(a.path, b.path));
  return validateMutationManifest({
    schemaVersion: 1,
    baseTreeHash: base.hash,
    resultTreeHash: result.hash,
    entries,
    violations: [...result.violations].sort(
      (a, b) => compareRel(a.path, b.path) || byName(a.code, b.code),
    ),
    excluded: result.excluded,
  });
}

/** The tree the manifest would leave, computed without touching the disk. */
function simulate(base: CandidateTree, manifest: MutationManifest, limits: MutationLimits): string {
  const files = new Map(base.files.map((f) => [f.path, f]));
  const dirs = new Set(base.directories);
  const same = (a: CandidateFile, b: { mode: string; sha256: string; bytes: number }) =>
    a.mode === b.mode && a.sha256 === b.sha256 && a.bytes === b.bytes;
  for (const entry of manifest.entries) {
    const { path } = entry;
    if (entry.kind === 'directory') {
      if (entry.op === 'add') {
        if (dirs.has(path) || files.has(path)) throw new MutationRefusal('conflict');
        dirs.add(path);
      } else if (!dirs.delete(path)) throw new MutationRefusal('conflict');
      continue;
    }
    const current = files.get(path);
    if (entry.op === 'add') {
      if (current || dirs.has(path)) throw new MutationRefusal('conflict');
      files.set(path, { path, ...entry.after });
      continue;
    }
    if (!current || !same(current, entry.before)) throw new MutationRefusal('conflict');
    if (entry.op === 'delete') files.delete(path);
    else files.set(path, { path, ...entry.after });
  }
  for (const path of [...files.keys(), ...dirs]) {
    const parent = parentOf(path);
    if (parent && !dirs.has(parent)) throw new MutationRefusal('conflict');
  }
  // The result must fit the same budget a snapshot enforces, before anything is written.
  let total = 0;
  for (const f of files.values()) total += f.bytes;
  if (files.size + dirs.size > limits.entries || total > limits.totalBytes)
    throw new MutationRefusal('limit');
  return treeHash(
    [...files.values()].sort((a, b) => compareRel(a.path, b.path)),
    [...dirs].sort(compareRel),
  );
}

/**
 * Rebuild the recorded result on a restored base tree. Every refusal that can be known from the
 * manifest, the blobs and the base tree happens before the first write.
 */
export async function applyMutationManifest(
  anchor: string,
  manifestValue: unknown,
  blobs: BlobReader,
  opts: { limits?: Partial<MutationLimits> } = {},
): Promise<CandidateTree> {
  const manifest = validateMutationManifest(manifestValue, opts);
  const needed = new Map<string, number>();
  for (const entry of manifest.entries)
    if (entry.kind === 'file' && entry.op !== 'delete') {
      // One hash, one length: a second claim cannot overwrite the first and slip past the blob check.
      const claimed = needed.get(entry.after.sha256);
      if (claimed !== undefined && claimed !== entry.after.bytes)
        throw new MutationRefusal('invalid_manifest');
      needed.set(entry.after.sha256, entry.after.bytes);
    }
  const data = new Map<string, Buffer>();
  for (const [hash, bytes] of needed) {
    let body: Buffer;
    try {
      body = await blobs.get(hash);
    } catch (err) {
      throw new MutationRefusal('blob_missing', { cause: err });
    }
    if (!Buffer.isBuffer(body)) throw new MutationRefusal('blob_missing');
    if (body.length !== bytes || sha256(body) !== hash) throw new MutationRefusal('blob_mismatch');
    data.set(hash, body);
  }
  const base = await snapshotTree(anchor, opts);
  if (base.violations.length) throw new MutationRefusal('unsafe');
  if (base.hash !== manifest.baseTreeHash) throw new MutationRefusal('base_mismatch');
  if (simulate(base, manifest, { ...MUTATION_LIMITS, ...opts.limits }) !== manifest.resultTreeHash)
    throw new MutationRefusal('result_mismatch');
  try {
    const added = manifest.entries.filter((e) => e.kind === 'directory' && e.op === 'add');
    for (const dir of added)
      await ensureDirNoFollow(anchor, dir.path, {
        mode: Number.parseInt((dir as { mode: string }).mode, 8) | 0o700,
      });
    for (const entry of manifest.entries) {
      if (entry.kind !== 'file' || entry.op === 'delete') continue;
      await writeFileNoFollow(anchor, entry.path, data.get(entry.after.sha256)!, {
        mode: entry.op === 'add' ? 'create-exclusive' : 'replace-atomic',
        fileMode: entry.after.mode === '100755' ? 0o755 : 0o644,
      });
    }
    for (const entry of manifest.entries)
      if (entry.kind === 'file' && entry.op === 'delete') await removeNoFollow(anchor, entry.path);
    for (const entry of [...manifest.entries].reverse())
      if (entry.kind === 'directory' && entry.op === 'delete')
        await removeNoFollow(anchor, entry.path);
    for (const dir of [...added].reverse())
      await chmodNoFollow(anchor, dir.path, Number.parseInt((dir as { mode: string }).mode, 8));
  } catch (err) {
    return wrapFsError(err);
  }
  const result = await snapshotTree(anchor, opts);
  if (result.violations.length) throw new MutationRefusal('unsafe');
  if (result.hash !== manifest.resultTreeHash) throw new MutationRefusal('result_mismatch');
  return result;
}
