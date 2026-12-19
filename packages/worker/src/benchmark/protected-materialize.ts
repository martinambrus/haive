import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  chmodNoFollow,
  copyFileNoFollow,
  ensureDirNoFollow,
  lstatNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  MutationRefusal,
  snapshotTree,
  type CandidateTree,
  type MutationLimits,
} from './mutation.js';
import {
  canonicalizePlan,
  validateVerificationPlan,
  type FaultOrigin,
  type VerificationPlan,
} from './verify-plan.js';

export type MaterializeRefusalCode = 'plan' | 'unsafe_tree' | 'vendor_mismatch' | 'limit' | 'io';

/** The message is fixed display copy: repository paths and bytes never reach it. */
export class MaterializeRefusal extends Error {
  readonly code: MaterializeRefusalCode;
  /** `candidate` only when reading the candidate's own tree refused it; every other refusal is the verifier's. */
  readonly origin: FaultOrigin;
  /** Set when the partial root could not be removed: the caller owns the cleanup. */
  leftover?: string;
  constructor(
    code: MaterializeRefusalCode,
    options?: { cause?: unknown; leftover?: string; origin?: FaultOrigin },
  ) {
    super(`Materialization refused: ${code}`, options);
    this.name = 'MaterializeRefusal';
    this.code = code;
    this.origin = options?.origin ?? 'harness';
    if (options?.leftover !== undefined) this.leftover = options.leftover;
  }
}

/** What a refused materialization means for the grade: invalid when the candidate's own files caused
 * it, unavailable when the verifier did. */
export function verdictOfRefusal(
  err: MaterializeRefusal,
):
  | { status: 'invalid'; reason: 'unsafe_tree' | 'tree_limit' }
  | { status: 'unavailable'; reason: string } {
  if (err.origin === 'candidate')
    return { status: 'invalid', reason: err.code === 'limit' ? 'tree_limit' : 'unsafe_tree' };
  return { status: 'unavailable', reason: `materialize_${err.code}` };
}

export type Materialized = {
  root: string;
  candidate: string;
  grading: string;
  report: string;
  /** Candidate `.php` files the copy dropped, kept by path for lint only; never part of `treeHash`. */
  dropped: string;
  /** Sorted relative paths copied under `dropped`. */
  droppedFiles: string[];
  touched: { path: string; kind: 'edited' | 'deleted' | 'added' }[];
  treeHash: string;
  /** sha256 of the canonical validated plan this was materialized from: a canary reference is
   * refused unless it was built from the same plan as the candidate. */
  planSha256: string;
  /** The candidate snapshot limits actually used; undefined when the defaults were. */
  snapshotLimits?: Partial<MutationLimits>;
  release(): Promise<void>;
};

/** A pinned dependency tree is far larger than a candidate. */
export const VENDOR_LIMITS: MutationLimits = {
  entries: 200_000,
  fileBytes: 64 * 1024 * 1024,
  totalBytes: 2 * 1024 * 1024 * 1024,
  depth: 32,
};

const DIR_MODE = 0o755;
const FILE_MODE = 0o644;
const EXEC_MODE = 0o755;

const fold = (text: string) => text.normalize('NFC').toLowerCase();
const isUnder = (folded: string, dir: string) => folded === dir || folded.startsWith(`${dir}/`);
const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

/** Who a refusal belongs to, per kind: a read error is always the verifier's. */
type Owners = { violation: FaultOrigin; limit: FaultOrigin };
const CANDIDATE_TREE: Owners = { violation: 'candidate', limit: 'candidate' };
const VENDOR_TREE: Owners = { violation: 'harness', limit: 'harness' };
/** The copy the verifier wrote: what is in it is the verifier's doing, but how big it is is the
 * candidate's, since the verifier adds only the plan's few files and the vendor mount point: a
 * candidate at its own cap must not be able to push the copy over it and be called unavailable. */
const WRITTEN_COPY: Owners = { violation: 'harness', limit: 'candidate' };

async function snapshot(
  anchor: string,
  limits: Partial<MutationLimits>,
  owners: Owners,
): Promise<CandidateTree> {
  try {
    const tree = await snapshotTree(anchor, { limits });
    if (tree.violations.length)
      // An unreadable entry means the tree cannot be fully read: never the candidate's fault.
      throw new MaterializeRefusal('unsafe_tree', {
        origin: tree.violations.some((v) => v.code === 'unreadable') ? 'harness' : owners.violation,
      });
    return tree;
  } catch (err) {
    if (err instanceof MaterializeRefusal) throw err;
    if (err instanceof MutationRefusal && err.code === 'limit')
      throw new MaterializeRefusal('limit', { cause: err, origin: owners.limit });
    throw new MaterializeRefusal('unsafe_tree', { cause: err });
  }
}

/** The vendor snapshot `vendor_mismatch` compares; `bench vendor-hash` prints the same hash. */
export const snapshotVendor = (
  anchor: string,
  limits: Partial<MutationLimits> = {},
): Promise<CandidateTree> => snapshot(anchor, { ...VENDOR_LIMITS, ...limits }, VENDOR_TREE);

async function assertRealDirectory(dir: string): Promise<void> {
  const resolved = path.resolve(dir);
  const info = await lstatNoFollow(path.dirname(resolved), path.basename(resolved), {
    strict: true,
  }).catch(() => null);
  if (!info || info.kind !== 'directory') throw new MaterializeRefusal('io');
}

/**
 * The verification copy of a stopped candidate: three fresh private roots. Every read and check
 * happens before the first write; the original tests, harness files and hidden tests are written
 * from the plan, the candidate's own copies of them are never carried over, and the pinned vendor
 * tree is a mount point only (the bytes are mounted read-only by the container task).
 */
export async function materializeVerification(input: {
  candidateAnchor: string;
  vendorAnchor: string;
  plan: VerificationPlan;
  scratchParent: string;
  limits?: { candidate?: Partial<MutationLimits>; vendor?: Partial<MutationLimits> };
  ports?: { copyFile?: typeof copyFileNoFollow; remove?: typeof removeNoFollow };
}): Promise<Materialized> {
  let plan: VerificationPlan;
  try {
    plan = validateVerificationPlan(input.plan);
  } catch (err) {
    throw new MaterializeRefusal('plan', { cause: err });
  }
  const copyFile = input.ports?.copyFile ?? copyFileNoFollow;
  const removeFile = input.ports?.remove ?? removeNoFollow;
  const candidateLimits = input.limits?.candidate ?? {};

  const source = await snapshot(input.candidateAnchor, candidateLimits, CANDIDATE_TREE);
  const vendor = await snapshotVendor(input.vendorAnchor, input.limits?.vendor);
  if (vendor.hash !== plan.vendor.treeSha256) throw new MaterializeRefusal('vendor_mismatch');
  await assertRealDirectory(input.scratchParent);

  const restoreFolded = new Set(Object.keys(plan.restore).map(fold));
  const hiddenFolded = new Set(Object.keys(plan.hidden).map(fold));
  const protectedFolded = plan.protectedDirs.map(fold);
  const planned = [...restoreFolded, ...hiddenFolded];
  const underProtected = (folded: string) => protectedFolded.some((dir) => isUnder(folded, dir));
  // The path itself or any ancestor directory of it: a file below a planned file path cannot exist.
  const plannedOrBelow = (folded: string) => {
    for (let at = folded.indexOf('/'); at >= 0; at = folded.indexOf('/', at + 1))
      if (restoreFolded.has(folded.slice(0, at)) || hiddenFolded.has(folded.slice(0, at)))
        return true;
    return restoreFolded.has(folded) || hiddenFolded.has(folded);
  };
  const isDropped = (rel: string) => {
    const folded = fold(rel);
    return folded.split('/')[0] === 'vendor' || underProtected(folded) || plannedOrBelow(folded);
  };
  // A candidate FILE standing where a planned path needs a directory would block the write.
  const fileBlocks = (folded: string) => planned.some((target) => target.startsWith(`${folded}/`));

  const sourceByPath = new Map(source.files.map((file) => [file.path, file]));
  const touched: Materialized['touched'] = [];
  for (const [rel, text] of Object.entries(plan.restore)) {
    const have = sourceByPath.get(rel);
    if (!have) touched.push({ path: rel, kind: 'deleted' });
    else if (have.sha256 !== sha256(Buffer.from(text))) touched.push({ path: rel, kind: 'edited' });
  }
  const restoreExact = new Set(Object.keys(plan.restore));
  for (const file of source.files)
    if (underProtected(fold(file.path)) && !restoreExact.has(file.path))
      touched.push({ path: file.path, kind: 'added' });

  touched.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const keepFiles = source.files.filter(
    (file) => !isDropped(file.path) && !fileBlocks(fold(file.path)),
  );
  const keepDirs = source.directories.filter((dir) => {
    const folded = fold(dir);
    return folded.split('/')[0] !== 'vendor' && !underProtected(folded) && !plannedOrBelow(folded);
  });
  // A dropped file is still the candidate's own evidence: lint reads these bytes, never the copy.
  const droppedFiles = source.files
    .filter(
      (file) =>
        file.path.endsWith('.php') &&
        fold(file.path).split('/')[0] !== 'vendor' &&
        (isDropped(file.path) || fileBlocks(fold(file.path))),
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const expected = new Map<string, { sha256: string; mode: '100644' | '100755' }>();
  for (const file of keepFiles) expected.set(file.path, { sha256: file.sha256, mode: file.mode });
  for (const [rel, text] of Object.entries(plan.restore))
    expected.set(rel, { sha256: sha256(Buffer.from(text)), mode: '100644' });

  const name = `verify-${randomUUID()}`;
  const parent = path.resolve(input.scratchParent);
  const root = path.join(parent, name);
  const candidate = path.join(root, 'candidate');
  const grading = path.join(root, 'grading');
  const report = path.join(root, 'report');
  const droppedRoot = path.join(root, 'dropped');
  const remove = () =>
    removeFile(parent, name, { recursive: true, repairPermissions: true }).then(() => undefined);

  try {
    await ensureDirNoFollow(parent, name, { mode: 0o700 });
    await chmodNoFollow(parent, name, 0o700);
    await ensureDirNoFollow(root, 'candidate', { mode: DIR_MODE });
    await ensureDirNoFollow(root, 'grading', { mode: DIR_MODE });
    await ensureDirNoFollow(root, 'dropped', { mode: DIR_MODE });
    await ensureDirNoFollow(root, 'report', { mode: 0o777 });
    await chmodNoFollow(root, 'candidate', DIR_MODE);
    await chmodNoFollow(root, 'grading', DIR_MODE);
    await chmodNoFollow(root, 'dropped', DIR_MODE);
    await chmodNoFollow(root, 'report', 0o777);

    const ensureDir = async (anchor: string, rel: string) => {
      let at = '';
      for (const segment of rel.split('/').filter(Boolean)) {
        at = at ? `${at}/${segment}` : segment;
        await ensureDirNoFollow(anchor, at, { mode: DIR_MODE });
        await chmodNoFollow(anchor, at, DIR_MODE);
      }
    };
    for (const dir of keepDirs) await ensureDir(candidate, dir);
    for (const file of keepFiles) {
      await copyFile(input.candidateAnchor, file.path, candidate, file.path, {
        noReplace: true,
        preserveMode: false,
        mode: file.mode === '100755' ? EXEC_MODE : FILE_MODE,
      });
      await chmodNoFollow(candidate, file.path, file.mode === '100755' ? EXEC_MODE : FILE_MODE);
    }
    for (const file of droppedFiles) {
      await ensureDir(droppedRoot, parentOf(file.path));
      await copyFile(input.candidateAnchor, file.path, droppedRoot, file.path, {
        noReplace: true,
        preserveMode: false,
        mode: file.mode === '100755' ? EXEC_MODE : FILE_MODE,
      });
      await chmodNoFollow(droppedRoot, file.path, file.mode === '100755' ? EXEC_MODE : FILE_MODE);
    }
    await ensureDir(candidate, 'vendor');
    const write = async (anchor: string, files: Record<string, string>) => {
      for (const [rel, text] of Object.entries(files)) {
        await ensureDir(anchor, parentOf(rel));
        await writeFileNoFollow(anchor, rel, text, {
          mode: 'create-exclusive',
          fileMode: FILE_MODE,
        });
        await chmodNoFollow(anchor, rel, FILE_MODE);
      }
    };
    await write(candidate, plan.restore);
    await write(grading, plan.hidden);

    const made = await snapshot(candidate, candidateLimits, WRITTEN_COPY);
    const paths = new Set(made.files.map((file) => file.path));
    if (paths.size !== expected.size) throw new MaterializeRefusal('unsafe_tree');
    for (const file of made.files) {
      const want = expected.get(file.path);
      const folded = fold(file.path);
      if (
        !want ||
        want.sha256 !== file.sha256 ||
        want.mode !== file.mode ||
        folded.split('/')[0] === 'vendor' ||
        hiddenFolded.has(folded) ||
        (underProtected(folded) && !restoreExact.has(file.path))
      )
        throw new MaterializeRefusal('unsafe_tree');
    }
    if (made.directories.some((dir) => fold(dir).startsWith('vendor/')))
      throw new MaterializeRefusal('unsafe_tree');

    let released = false;
    return {
      snapshotLimits: Object.keys(candidateLimits).length > 0 ? candidateLimits : undefined,
      root,
      candidate,
      grading,
      report,
      dropped: droppedRoot,
      droppedFiles: droppedFiles.map((file) => file.path),
      touched,
      treeHash: made.hash,
      planSha256: sha256(Buffer.from(canonicalizePlan(plan))),
      release: async () => {
        if (released) return;
        await remove();
        released = true;
      },
    };
  } catch (err) {
    const leftover = await remove().then(
      () => undefined,
      () => root,
    );
    if (err instanceof MaterializeRefusal) {
      if (leftover !== undefined) err.leftover = leftover;
      throw err;
    }
    throw new MaterializeRefusal('io', { cause: err, leftover });
  }
}
