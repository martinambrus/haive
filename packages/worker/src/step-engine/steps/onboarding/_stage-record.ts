import { isUtf8 } from 'node:buffer';
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  AGENT_MOVES_EVENT,
  COMMIT_BYTES_EVENT,
  GENERATED_WRITES_EVENT,
  KB_REVIEW_BASELINE_EVENT,
  KB_WRITES_EVENT,
  SKILL_WRITES_EVENT,
  UPGRADE_APPLY_PATHS_EVENT,
  normalizeContent,
  sha256Hex,
} from '@haive/shared';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import { RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import type { StepContext } from '../../step-definition.js';

/** A Retry nulls the step output, so what a run wrote is also kept in the task's events, from
 *  which the onboarding commit reads it. Paths are repo-relative. */
async function insertRecord(
  ctx: StepContext,
  eventType: string,
  payload: Record<string, unknown>,
  failure: string,
): Promise<void> {
  try {
    await ctx.db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, taskStepId: ctx.taskStepId, eventType, payload });
  } catch (err) {
    ctx.logger.warn({ err, ...payload }, failure);
  }
}

async function loadRecords<T>(
  db: Database,
  taskIds: string | string[],
  eventType: string,
  after?: Date,
): Promise<T[]> {
  const rows = await db
    .select({ payload: schema.taskEvents.payload, createdAt: schema.taskEvents.createdAt })
    .from(schema.taskEvents)
    .where(
      and(
        inArray(schema.taskEvents.taskId, [taskIds].flat()),
        eq(schema.taskEvents.eventType, eventType),
        after ? gt(schema.taskEvents.createdAt, after) : undefined,
      ),
    );
  // Oldest first, so the latest record of a path wins.
  return [...rows]
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
    .flatMap((r) => (r.payload ? [r.payload as T] : []));
}

export async function recordKbWrites(
  ctx: StepContext,
  paths: { add?: string[]; remove?: string[] },
): Promise<void> {
  const { add = [], remove = [] } = paths;
  if (add.length === 0 && remove.length === 0) return;
  await insertRecord(
    ctx,
    KB_WRITES_EVENT,
    { add, remove },
    'kb write could not be recorded for the commit',
  );
}

export async function loadKbWrites(
  db: Database,
  taskId: string,
): Promise<{ add: string[]; remove: string[] }> {
  const payloads = await loadRecords<{ add?: string[]; remove?: string[] }>(
    db,
    taskId,
    KB_WRITES_EVENT,
  );
  return {
    add: payloads.flatMap((p) => p.add ?? []),
    remove: payloads.flatMap((p) => p.remove ?? []),
  };
}

/** The earlier onboarding tasks of this task's repository. */
async function earlierOnboardingTasks(db: Database, taskId: string): Promise<string[]> {
  const [task] = await db
    .select({ repositoryId: schema.tasks.repositoryId, createdAt: schema.tasks.createdAt })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId));
  if (!task?.repositoryId) return [];
  const earlier = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.repositoryId, task.repositoryId),
        eq(schema.tasks.type, 'onboarding'),
        lt(schema.tasks.createdAt, task.createdAt),
      ),
    );
  return earlier.map((t) => t.id);
}

/** The pages the earlier onboarding tasks of this task's repository recorded writing. */
export async function loadEarlierKbAdds(db: Database, taskId: string): Promise<string[]> {
  const earlier = await earlierOnboardingTasks(db, taskId);
  if (earlier.length === 0) return [];
  const payloads = await loadRecords<{ add?: string[] }>(db, earlier, KB_WRITES_EVENT);
  return payloads.flatMap((p) => p.add ?? []);
}

export interface SkillWrite {
  dirs: string[];
  id: string;
  slugs: string[];
  description: string;
  /** The normalised hashes of what was written, by which the onboarding reset claims it: a record
   *  without them predates them and claims nothing. */
  skillHash?: string;
  subSkillHashes?: Record<string, string>;
  /** Set by 09_5b, which clears the skill directory before writing it. */
  repaired?: boolean;
}

export async function recordSkillWrite(ctx: StepContext, write: SkillWrite): Promise<void> {
  await insertRecord(
    ctx,
    SKILL_WRITES_EVENT,
    { ...write },
    'skill write could not be recorded for the commit',
  );
}

export async function loadSkillWrites(
  db: Database,
  taskId: string,
  after?: Date,
): Promise<SkillWrite[]> {
  return loadRecords<SkillWrite>(db, taskId, SKILL_WRITES_EVENT, after);
}

export async function recordAgentMoves(
  ctx: StepContext,
  entry: { moved?: { from: string; to: string }[]; wrote?: string[] },
): Promise<void> {
  const { moved = [], wrote = [] } = entry;
  if (moved.length === 0 && wrote.length === 0) return;
  await insertRecord(
    ctx,
    AGENT_MOVES_EVENT,
    { moved, wrote },
    'agent move could not be recorded for the commit',
  );
}

export async function loadAgentMoves(
  db: Database,
  taskId: string,
): Promise<{ moved: { from: string; to: string }[]; wrote: string[] }> {
  const payloads = await loadRecords<{ moved?: { from: string; to: string }[]; wrote?: string[] }>(
    db,
    taskId,
    AGENT_MOVES_EVENT,
  );
  return {
    moved: payloads.flatMap((p) => p.moved ?? []),
    wrote: payloads.flatMap((p) => p.wrote ?? []),
  };
}

/** `raw` proves the exact bytes Haive wrote; `normalized` is what a reset compares. */
export interface TextHashes {
  raw: string;
  normalized: string;
}

export function textHashes(text: string): TextHashes {
  return { raw: sha256Hex(text), normalized: sha256Hex(normalizeContent(text)) };
}

/** The hashes of the text on disk, or null when it cannot be read whole: then it is not ours. */
export async function diskHashes(repoPath: string, rel: string): Promise<TextHashes | null> {
  const read = await readFileNoFollow(repoPath, rel, { maxBytes: RULES_FILE_READ_CAP }).catch(
    () => null,
  );
  if (read === null || read.data.length >= RULES_FILE_READ_CAP) return null;
  return textHashes(read.data.toString('utf8'));
}

/** Record what 07 wrote at a path. */
export async function recordGeneratedWrite(
  ctx: StepContext,
  path: string,
  hashes: TextHashes,
): Promise<void> {
  await insertRecord(
    ctx,
    GENERATED_WRITES_EVENT,
    { path, ...hashes },
    'generated file could not be recorded for the commit',
  );
}

/** The latest hashes 07 recorded for each path. */
export async function loadGeneratedWrites(
  db: Database,
  taskId: string,
): Promise<Map<string, TextHashes>> {
  const payloads = await loadRecords<{ path: string } & TextHashes>(
    db,
    taskId,
    GENERATED_WRITES_EVENT,
  );
  return new Map(payloads.map(({ path, raw, normalized }) => [path, { raw, normalized }]));
}

/** The exact bytes 07 left at a path: `raw` hashes the text, `bytes` is its length in UTF-8. It
 *  says what the onboarding commit may take, and claims nothing as Haive's. */
export interface CommitBytes {
  raw: string;
  bytes: number;
}

export function commitBytesOf(text: string): CommitBytes {
  return { raw: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8') };
}

/** Null for anything but a regular UTF-8 file read whole under `cap`. */
async function readTextBytesUnder(
  repoPath: string,
  rel: string,
  cap: number,
): Promise<Buffer | null> {
  const read = await readFileNoFollow(repoPath, rel, { maxBytes: cap }).catch(() => null);
  if (read === null || read.data.length >= cap || !isUtf8(read.data)) return null;
  return read.data;
}

export async function readCommitBytes(repoPath: string, rel: string): Promise<CommitBytes | null> {
  const data = await readTextBytesUnder(repoPath, rel, RULES_FILE_READ_CAP);
  return data === null ? null : commitBytesOf(data.toString('utf8'));
}

/** The bytes `rel` holds when they are the ones `expected` records, else null. */
export async function heldCommitBytes(
  repoPath: string,
  rel: string,
  expected: CommitBytes,
): Promise<Buffer | null> {
  const data = await readTextBytesUnder(repoPath, rel, expected.bytes + 1);
  return data !== null && sha256Hex(data.toString('utf8')) === expected.raw ? data : null;
}

export async function recordCommitBytes(
  ctx: StepContext,
  path: string,
  value: CommitBytes,
): Promise<void> {
  await insertRecord(
    ctx,
    COMMIT_BYTES_EVENT,
    { path, ...value },
    'file bytes could not be recorded for the commit',
  );
}

/** The latest bytes 07 recorded for each path. */
export async function loadCommitBytes(
  db: Database,
  taskId: string,
): Promise<Map<string, CommitBytes>> {
  const payloads = await loadRecords<{ path: string } & CommitBytes>(
    db,
    taskId,
    COMMIT_BYTES_EVENT,
  );
  return new Map(payloads.map(({ path, raw, bytes }) => [path, { raw, bytes }]));
}

export async function recordKbReviewBaseline(
  ctx: StepContext,
  invocationId: string,
  baseline: Record<string, string>,
): Promise<void> {
  await insertRecord(
    ctx,
    KB_REVIEW_BASELINE_EVENT,
    { invocationId, baseline },
    'kb baseline could not be recorded for the commit',
  );
}

export interface KbReviewBaseline {
  invocationId: string;
  baseline: Record<string, string>;
}

export async function loadKbReviewBaselines(
  db: Database,
  taskId: string,
): Promise<KbReviewBaseline[]> {
  return loadRecords(db, taskId, KB_REVIEW_BASELINE_EVENT);
}

/** The 09_3 baselines of the earlier onboarding tasks of this task's repository, oldest first. */
export async function loadEarlierKbReviewBaselines(
  db: Database,
  taskId: string,
): Promise<KbReviewBaseline[]> {
  const earlier = await earlierOnboardingTasks(db, taskId);
  if (earlier.length === 0) return [];
  return loadRecords(db, earlier, KB_REVIEW_BASELINE_EVENT);
}

/** Record a path the upgrade wrote (its raw hash) or removed (null). */
export async function recordAppliedPath(
  ctx: StepContext,
  path: string,
  hash: string | null,
): Promise<void> {
  await insertRecord(
    ctx,
    UPGRADE_APPLY_PATHS_EVENT,
    { path, hash },
    'upgraded path could not be recorded for the commit',
  );
}

/** Record that the upgrade's change at a path is being taken back, so 03 leaves the path out until an
 *  attempt writes it again: it may then hold edits the person has not committed. No catch, unlike
 *  the other records: unrecorded, 03 could commit them. */
export async function recordRestoredPath(ctx: StepContext, path: string): Promise<void> {
  await ctx.db.insert(schema.taskEvents).values({
    taskId: ctx.taskId,
    taskStepId: ctx.taskStepId,
    eventType: UPGRADE_APPLY_PATHS_EVENT,
    payload: { path, restored: true },
  });
}

type AppliedPath = { path: string; hash: string | null; restored?: undefined };
type RestoredPath = { path: string; restored: true };

async function latestAppliedPaths(
  db: Database,
  taskId: string,
): Promise<(AppliedPath | RestoredPath)[]> {
  const payloads = await loadRecords<AppliedPath | RestoredPath>(
    db,
    taskId,
    UPGRADE_APPLY_PATHS_EVENT,
  );
  return [...new Map(payloads.map((p) => [p.path, p])).values()];
}

/** The latest upgrade record for each path, those taken back left out. */
export async function loadAppliedPaths(
  db: Database,
  taskId: string,
): Promise<Map<string, string | null>> {
  const latest = await latestAppliedPaths(db, taskId);
  return new Map(latest.flatMap((p) => (p.restored ? [] : [[p.path, p.hash]])));
}

/** The paths whose latest upgrade record is a change taken back. */
export async function loadRestoredPaths(db: Database, taskId: string): Promise<Set<string>> {
  const latest = await latestAppliedPaths(db, taskId);
  return new Set(latest.filter((p) => p.restored).map((p) => p.path));
}
