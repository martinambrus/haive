import { z } from 'zod';
import { toSafeRel } from './fs-safe.js';
import { namesGitData } from './project-state/names.js';

/* The tracked files an onboarding reset removed, kept until a commit stages their removal. The api
 * writes the record and the worker reads it; both go through here. Node only, so it is a subpath
 * and never in the root barrel. */

export interface OnboardingResetRemoval {
  path: string;
  /** The blob id the path had in HEAD when the reset removed it. */
  oid: string;
}

/** Bounds on the record, so a reset cannot store, or hand git, an unbounded list. */
export const RESET_REMOVAL_LIMITS = { entries: 10_000, pathBytes: 512 * 1024 } as const;
/** The most bytes of pathspecs one git argv holds. */
export const PATHSPEC_CHUNK_BYTES = 64 * 1024;
const BLOB_MODES = new Set(['100644', '100755', '120000']);

/** A path as it may be recorded and named to git, or null. The rule of `repoRel` in the worker's
 *  `_stage-paths.ts`. */
export function resetRemovalPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const rel = toSafeRel(raw);
    return rel === '' || namesGitData(rel) ? null : rel;
  } catch {
    return null;
  }
}

const storedSchema = z.array(
  z.object({
    path: z.string().transform((raw, ctx) => {
      const rel = resetRemovalPath(raw);
      if (rel !== null) return rel;
      ctx.addIssue({ code: 'custom', message: 'not a recordable path' });
      return z.NEVER;
    }),
    oid: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  }),
);

/** The stored column. Anything but a well-formed list reads as empty. */
export function readResetRemovals(stored: unknown): OnboardingResetRemoval[] {
  const parsed = storedSchema.safeParse(stored);
  return parsed.success ? parsed.data : [];
}

/** The record after another reset: the fresh id wins for a path, and a path at or under one the
 *  reset moved away is dropped. `omitted` counts the entries the caps cut. */
export function mergeResetRemovals(
  stored: unknown,
  fresh: readonly OnboardingResetRemoval[],
  moved: readonly string[],
  limits: { entries: number; pathBytes: number } = RESET_REMOVAL_LIMITS,
): { entries: OnboardingResetRemoval[]; omitted: number } {
  const byPath = new Map<string, string>();
  for (const { path, oid } of [...readResetRemovals(stored), ...fresh]) byPath.set(path, oid);
  const gone = moved.map(resetRemovalPath).filter((p): p is string => p !== null);
  const all = [...byPath]
    .filter(([path]) => !gone.some((from) => path === from || path.startsWith(`${from}/`)))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: OnboardingResetRemoval[] = [];
  let bytes = 0;
  for (const [path, oid] of all) {
    bytes += Buffer.byteLength(path);
    if (entries.length >= limits.entries || bytes > limits.pathBytes) break;
    entries.push({ path, oid });
  }
  return { entries, omitted: all.length - entries.length };
}

/** `:(literal)` pathspecs for `paths`, split so one git argv stays under `maxBytes`. */
export function literalPathspecChunks(
  paths: readonly string[],
  maxBytes: number = PATHSPEC_CHUNK_BYTES,
): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const spec = `:(literal)${path}`;
    const size = Buffer.byteLength(spec) + 1;
    if (chunk.length > 0 && bytes + size > maxBytes) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(spec);
    bytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/** The files and links in `git ls-tree -z` output, by path, with their blob ids. A directory and a
 *  submodule are not blobs. */
export function parseHeadBlobs(lsTreeZ: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const record of lsTreeZ.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , oid] = record.slice(0, tab).split(' ');
    if (mode && oid && BLOB_MODES.has(mode)) blobs.set(record.slice(tab + 1), oid);
  }
  return blobs;
}
