import { and, eq, inArray, lt } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  AGENT_MOVES_EVENT,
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
): Promise<T[]> {
  const rows = await db
    .select({ payload: schema.taskEvents.payload, createdAt: schema.taskEvents.createdAt })
    .from(schema.taskEvents)
    .where(
      and(
        inArray(schema.taskEvents.taskId, [taskIds].flat()),
        eq(schema.taskEvents.eventType, eventType),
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

/** The pages the earlier onboarding tasks of this task's repository recorded writing. */
export async function loadEarlierKbAdds(db: Database, taskId: string): Promise<string[]> {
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
  if (earlier.length === 0) return [];
  const payloads = await loadRecords<{ add?: string[] }>(
    db,
    earlier.map((t) => t.id),
    KB_WRITES_EVENT,
  );
  return payloads.flatMap((p) => p.add ?? []);
}

export interface SkillWrite {
  dirs: string[];
  id: string;
  slugs: string[];
  description: string;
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

export async function loadSkillWrites(db: Database, taskId: string): Promise<SkillWrite[]> {
  return loadRecords<SkillWrite>(db, taskId, SKILL_WRITES_EVENT);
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

export async function loadKbReviewBaselines(
  db: Database,
  taskId: string,
): Promise<{ invocationId: string; baseline: Record<string, string> }[]> {
  return loadRecords(db, taskId, KB_REVIEW_BASELINE_EVENT);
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

/** The latest upgrade record for each path. */
export async function loadAppliedPaths(
  db: Database,
  taskId: string,
): Promise<Map<string, string | null>> {
  const payloads = await loadRecords<{ path: string; hash: string | null }>(
    db,
    taskId,
    UPGRADE_APPLY_PATHS_EVENT,
  );
  return new Map(payloads.map((p) => [p.path, p.hash]));
}
