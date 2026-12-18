import { bounded, recordedResultSchema } from '@haive/module-benchmarks/graders';
import type { RecordedResult } from '@haive/module-benchmarks/graders';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';

/** Bounds on what the trusted grader inputs may carry. `maxRecordBytes` equals the
 * codec's default `jsonBytes`, the envelope the implementation grader enforces. */
export const GRADE_INPUT_LIMITS = Object.freeze({
  maxFiles: 40,
  maxFileBytes: 64 * 1024,
  maxTextBytes: 256 * 1024,
  maxMetadataBytes: 128 * 1024,
  maxRecordBytes: 512 * 1024,
});
export type GradeInputLimits = { [K in keyof typeof GRADE_INPUT_LIMITS]: number };
/** `bytes: null` is a deleted file; `unreadable: true` (with `bytes: null`) is a file that exists
 * but could not be read, which counts as omitted coverage, never as a deletion. */
export type ChangedFileInput = { path: string; bytes: Uint8Array | null; unreadable?: true };
export type ChangedFileText = { path: string; text: string; truncated?: boolean };

export class GradeInputRefusal extends Error {
  constructor(readonly code: 'duplicate_path' | 'invalid_limits') {
    super(`grade input refused: ${code}`);
  }
}

const resolveLimits = (limits?: Partial<GradeInputLimits>): GradeInputLimits => {
  const used = { ...GRADE_INPUT_LIMITS, ...limits };
  if (Object.values(used).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new GradeInputRefusal('invalid_limits');
  return used;
};

/** Code point order, the order `canonicalJson` sorts keys in. */
const compareCodePoints = (a: string, b: string): number => {
  const left = Array.from(a, (s) => s.codePointAt(0)!);
  const right = Array.from(b, (s) => s.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
};

const assertDistinct = (files: readonly ChangedFileInput[]): void => {
  if (new Set(files.map((f) => f.path)).size !== files.length)
    throw new GradeInputRefusal('duplicate_path');
};

/** Longest prefix of well-formed `text` within `maxBytes` of UTF-8, cut between code points. */
const cutText = (text: string, maxBytes: number): { text: string; cut: boolean } => {
  if (Buffer.byteLength(text) <= maxBytes) return { text, cut: false };
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (used + size > maxBytes) break;
    used += size;
    end += ch.length;
  }
  return { text: text.slice(0, end), cut: true };
};

const decode = (bytes: Uint8Array): string | null => {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

function select(
  files: readonly ChangedFileInput[],
  used: GradeInputLimits,
  preOmitted: readonly string[],
): { entries: ChangedFileText[]; omitted: string[] } {
  const entries: ChangedFileText[] = [];
  const omitted = [...preOmitted];
  let remaining = used.maxTextBytes;
  const sorted = [...files].sort((a, b) => compareCodePoints(a.path, b.path));
  for (const f of sorted) {
    if (f.unreadable) {
      omitted.push(f.path);
      continue;
    }
    if (f.bytes === null) continue;
    if (entries.length >= used.maxFiles) {
      omitted.push(f.path);
      continue;
    }
    const decoded = decode(f.bytes);
    if (decoded === null) {
      entries.push({ path: f.path, text: '', truncated: true });
      continue;
    }
    if (decoded.length > 0 && remaining === 0) {
      omitted.push(f.path);
      continue;
    }
    const { text, cut } = cutText(decoded, Math.min(used.maxFileBytes, remaining));
    remaining -= Buffer.byteLength(text);
    entries.push(cut ? { path: f.path, text, truncated: true } : { path: f.path, text });
  }
  omitted.sort(compareCodePoints);
  // The grader has no other signal for incomplete coverage than a flagged entry.
  const last = entries.length - 1;
  if (omitted.length > 0 && last >= 0) entries[last] = { ...entries[last]!, truncated: true };
  return { entries, omitted };
}

/** Sorted, bounded, well-formed changed-file text. Deleted files (`bytes: null`) are skipped; unreadable ones are omitted. */
export function selectChangedFiles(
  files: readonly ChangedFileInput[],
  limits?: Partial<GradeInputLimits>,
): { entries: ChangedFileText[]; omitted: string[] } {
  const used = resolveLimits(limits);
  assertDistinct(files);
  return select(files, used, []);
}

export type AssembleOutcome =
  | { ok: true; result: RecordedResult; omitted: string[] }
  | { ok: false; reason: 'metadata_too_large' | 'record_too_large' | 'schema' | 'duplicate_path' };

/** Always yields a record the implementation grader accepts as to shape and size, or a refusal. */
export function assembleRecordedResult(
  base: Omit<RecordedResult, 'changedFiles'>,
  files: readonly ChangedFileInput[],
  limits?: Partial<GradeInputLimits>,
): AssembleOutcome {
  const used = resolveLimits(limits);
  try {
    assertDistinct(files);
  } catch (error) {
    if (error instanceof GradeInputRefusal && error.code === 'duplicate_path')
      return { ok: false, reason: 'duplicate_path' };
    throw error;
  }
  let metadataBytes: number;
  try {
    metadataBytes = Buffer.byteLength(JSON.stringify(base));
  } catch {
    return { ok: false, reason: 'schema' };
  }
  if (metadataBytes > used.maxMetadataBytes) return { ok: false, reason: 'metadata_too_large' };
  try {
    canonicalJson(base);
  } catch {
    return { ok: false, reason: 'schema' };
  }
  const actual = new Set(base.actualFiles);
  const foreign = files
    .filter((f) => (f.bytes !== null || f.unreadable) && !actual.has(f.path))
    .map((f) => f.path);
  const eligible = files.filter((f) => actual.has(f.path));
  for (let budget = used.maxTextBytes; ; budget = Math.floor(budget / 2)) {
    const picked = select(eligible, { ...used, maxTextBytes: budget }, foreign);
    const result: RecordedResult = { ...base, changedFiles: picked.entries };
    let fits = true;
    try {
      canonicalJson(result, { jsonBytes: used.maxRecordBytes });
    } catch {
      fits = false;
    }
    if (fits) {
      // Production replay grades with the grader's default options.
      if (!recordedResultSchema.safeParse(result).success || !bounded(result))
        return { ok: false, reason: 'schema' };
      return { ok: true, result, omitted: picked.omitted };
    }
    if (budget === 0) return { ok: false, reason: 'record_too_large' };
  }
}
