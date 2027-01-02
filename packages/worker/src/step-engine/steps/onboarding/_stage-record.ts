import { safeErrorDetails } from '@haive/shared/logger';
import { isUtf8 } from 'node:buffer';
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  AGENT_MOVES_EVENT,
  COMMIT_BYTES_EVENT,
  GENERATED_WRITES_EVENT,
  KB_REVIEW_BASELINE_EVENT,
  KB_WRITES_EVENT,
  SKILL_INDEX_WRITES_EVENT,
  SKILL_WRITES_EVENT,
  UPGRADE_APPLY_PATHS_EVENT,
  SKILL_OWNERSHIP_EVENT,
  normalizeContent,
  sha256Hex,
} from '@haive/shared';
import {
  ParkedFileError,
  RESOURCE_LIMITS,
  errno,
  lstatNoFollow,
  readFileNoFollow,
  rewriteFileIfNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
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
    ctx.logger.warn({ taskStepId: ctx.taskStepId, eventType, ...safeErrorDetails(err) }, failure);
  }
}

/** Oldest first, so the latest record of a path wins. */
async function loadRows(
  db: Database,
  taskIds: string | string[],
  eventTypes: string[],
  after?: Date,
): Promise<{ eventType: string; payload: unknown }[]> {
  const rows = await db
    .select({
      eventType: schema.taskEvents.eventType,
      payload: schema.taskEvents.payload,
      createdAt: schema.taskEvents.createdAt,
    })
    .from(schema.taskEvents)
    .where(
      and(
        inArray(schema.taskEvents.taskId, [taskIds].flat()),
        inArray(schema.taskEvents.eventType, eventTypes),
        after ? gt(schema.taskEvents.createdAt, after) : undefined,
      ),
    );
  return [...rows].sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
}

async function loadRecords<T>(
  db: Database,
  taskIds: string | string[],
  eventType: string,
  after?: Date,
): Promise<T[]> {
  const rows = await loadRows(db, taskIds, [eventType], after);
  return rows.flatMap((r) => (r.payload ? [r.payload as T] : []));
}

/** A page written over whose content went to another page. */
export interface PageMove {
  from: string;
  to: string;
}

/** `into` names the pages the removed ones' content may have gone to. */
export async function recordKbWrites(
  ctx: StepContext,
  paths: { add?: string[]; remove?: string[]; into?: string | string[]; over?: PageMove[] },
): Promise<void> {
  const { add = [], remove = [], into, over = [] } = paths;
  if (add.length === 0 && remove.length === 0) return;
  await insertRecord(
    ctx,
    KB_WRITES_EVENT,
    {
      add,
      remove,
      ...(into === undefined ? {} : { into }),
      ...(over.length === 0 ? {} : { over }),
    },
    'kb write could not be recorded for the commit',
  );
}

export async function loadKbWrites(
  db: Database,
  taskId: string,
): Promise<{
  add: string[];
  remove: string[];
  moved: PageMove[];
  over: PageMove[];
  dropped: string[];
  rewritten: string[];
}> {
  const payloads = await loadRecords<{
    add?: string[];
    remove?: string[];
    into?: string | string[];
    over?: PageMove[];
  }>(db, taskId, KB_WRITES_EVENT);
  // In record order: removed last, and written again after a removal.
  const dropped = new Set<string>();
  const rewritten = new Set<string>();
  for (const { add = [], remove = [], into = [] } of payloads) {
    for (const rel of [...add, ...[into].flat()]) {
      if (dropped.delete(rel)) rewritten.add(rel);
    }
    for (const rel of remove) {
      dropped.add(rel);
      rewritten.delete(rel);
    }
  }
  return {
    over: payloads.flatMap((p) => p.over ?? []),
    dropped: [...dropped],
    rewritten: [...rewritten],
    add: payloads.flatMap((p) => p.add ?? []),
    remove: payloads.flatMap((p) => p.remove ?? []),
    moved: payloads.flatMap(movesOf),
  };
}

/** Where a KB write record says the content of each page it removed went. */
function movesOf({ remove = [], into = [] }: { remove?: string[]; into?: string | string[] }) {
  return remove.flatMap((from) => [into].flat().map((to) => ({ from, to })));
}

/** The earlier onboarding tasks of this task's repository. */
export async function earlierOnboardingTasks(db: Database, taskId: string): Promise<string[]> {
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

/** The moves the earlier onboarding tasks of this task's repository recorded, and the pages they
 *  wrote over whose content went to another. */
export async function loadEarlierKbMoves(
  db: Database,
  taskId: string,
): Promise<{ moved: PageMove[]; over: PageMove[] }> {
  const earlier = await earlierOnboardingTasks(db, taskId);
  if (earlier.length === 0) return { moved: [], over: [] };
  const payloads = await loadRecords<{
    remove?: string[];
    into?: string | string[];
    over?: PageMove[];
  }>(db, earlier, KB_WRITES_EVENT);
  return { moved: payloads.flatMap(movesOf), over: payloads.flatMap((p) => p.over ?? []) };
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
  /** The write stopped short: what earlier records list and it did not reach still counts. */
  partial?: boolean;
}

export async function recordSkillWrite(ctx: StepContext, write: SkillWrite): Promise<void> {
  await insertRecord(
    ctx,
    SKILL_WRITES_EVENT,
    { ...write },
    'skill write could not be recorded for the commit',
  );
}

/** Writes `content` at `rel` only while the file it replaces passes `accept`, judged at the moment it
 *  is replaced, or creates it exclusively where there is none. False when what stands there is left,
 *  a save made while it was judged included. */
export async function writeIfAccepted(
  anchor: string,
  rel: string,
  content: string,
  accept: (data: Buffer) => boolean | Promise<boolean>,
): Promise<boolean> {
  // A directory there is no save of the file, so the write fails, as a plain write onto it does.
  if ((await lstatNoFollow(anchor, rel, { rethrow: RESOURCE_LIMITS }))?.kind === 'directory') {
    throw new Error(`${rel} is a directory, not a file`);
  }
  let accepted = false;
  try {
    const result = await rewriteFileIfNoFollow(
      anchor,
      rel,
      async (data) => {
        accepted = await accept(data);
        return accepted ? Buffer.from(content, 'utf8') : null;
      },
      { maxBytes: RULES_FILE_READ_CAP },
    );
    if (result !== 'absent') return result === 'rewritten';
    await writeFileNoFollow(anchor, rel, content, {
      mode: 'create-exclusive',
      createParents: true,
    });
    return true;
  } catch (err) {
    // The name was taken meanwhile, so the save stays there. A file that was not accepted and could
    // not be put back stays parked, and the error that says where goes on.
    if (err instanceof ParkedFileError ? accepted : errno(err) === 'EEXIST') return false;
    throw err;
  }
}

/** Writes a skill into one destination and records what landed there, also when a later write
 *  throws: 12 commits a skill file only while it holds what a record says, and the reset claims by
 *  it. A file is replaced only while it passes `accept` (`writeIfAccepted`). Returns the files left
 *  as they are, and writes no sub-skill beside a `SKILL.md` it left. */
export async function writeSkillMirror(
  ctx: StepContext,
  dir: string,
  skill: {
    id: string;
    description: string;
    skillMd: string;
    subs: readonly { slug: string; content: string }[];
  },
  accept: (key: string, data: Buffer) => boolean,
): Promise<{ wrote: boolean; left: string[] }> {
  const root = [...dir.split('/').filter((p) => p.length > 0), skill.id].join('/');
  const hash = (text: string) => sha256Hex(normalizeContent(text));
  const landed: { slug: string; content: string }[] = [];
  const left: string[] = [];
  let wrote = false;
  const put = async (path: string, content: string): Promise<boolean> => {
    const rel = `${root}/${path}`;
    const written = await writeIfAccepted(ctx.repoPath, rel, content, (data) =>
      accept(`${skill.id}/${path}`, data),
    );
    if (!written) left.push(rel);
    return written;
  };
  try {
    wrote = await put('SKILL.md', skill.skillMd);
    // It creates missing parents, which is also why the sub-skill loop needs no length guard of its
    // own: it cannot create an empty `sub-skills/`.
    for (const sub of wrote ? skill.subs : []) {
      if (await put(`sub-skills/${sub.slug}.md`, sub.content)) landed.push(sub);
    }
  } finally {
    if (wrote) {
      await recordSkillWrite(ctx, {
        dirs: [dir],
        id: skill.id,
        slugs: landed.map((sub) => sub.slug),
        description: skill.description,
        skillHash: hash(skill.skillMd),
        subSkillHashes: Object.fromEntries(landed.map((sub) => [sub.slug, hash(sub.content)])),
        ...(landed.length < skill.subs.length ? { partial: true } : {}),
      });
    }
  }
  return { wrote, left };
}

export async function loadSkillWrites(
  db: Database,
  taskIds: string | string[],
  after?: Date,
): Promise<SkillWrite[]> {
  return loadRecords<SkillWrite>(db, taskIds, SKILL_WRITES_EVENT, after);
}

/** Called before the write, so one cut short is still provably Haive's. */
export async function recordSkillOwnership(ctx: StepContext, write: SkillWrite): Promise<void> {
  await insertRecord(
    ctx,
    SKILL_OWNERSHIP_EVENT,
    { ...write },
    'skill ownership could not be recorded',
  );
}

export async function loadSkillOwnership(db: Database, taskIds: string[]): Promise<SkillWrite[]> {
  return loadRecords<SkillWrite>(db, taskIds, SKILL_OWNERSHIP_EVENT);
}

export async function recordSkillIndexWrite(
  ctx: StepContext,
  dir: string,
  hash: string,
): Promise<void> {
  await insertRecord(
    ctx,
    SKILL_INDEX_WRITES_EVENT,
    { dir, hash },
    'skills index write could not be recorded',
  );
}

export async function loadSkillIndexWrites(
  db: Database,
  taskIds: string[],
): Promise<{ dir: string; hash: string }[]> {
  return loadRecords(db, taskIds, SKILL_INDEX_WRITES_EVENT);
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

/** The exact bytes a step left at a path: `raw` hashes the text, `bytes` is its length in UTF-8.
 *  It says what the onboarding commit may take, and claims nothing as Haive's. */
export interface CommitBytes {
  raw: string;
  bytes: number;
}

/** The writing steps other than 07, whose records carry no writer. */
export type CommitWriter = '01_5' | '08' | '09_3' | '09_5' | '09_5b';

/** What a skill file was written as, from its `onboarding.skill_writes` record: hashed normalised,
 *  by which the reset claims it too. */
export interface NormalizedHash {
  normalized: string;
}

/** What a step left at a path. */
export type LeftContent = CommitBytes | NormalizedHash;

/** A record no file holds: the path carries what a person left there, so 12 leaves it out. */
export const PERSON_EDITS: CommitBytes = { raw: '', bytes: 0 };

/** A record that ends an earlier onboarding's mark: nothing uncommitted is left at the path, or where
 *  its content went. No file holds it either. */
export const SETTLED: CommitBytes = { raw: 'settled', bytes: 0 };

export function isPersonEdits(left: LeftContent | undefined): boolean {
  return left !== undefined && 'raw' in left && left.raw === '';
}

export type RecordedContent = LeftContent & { writer?: CommitWriter };

export function holdsContent(text: string, left: LeftContent): boolean {
  return 'normalized' in left
    ? sha256Hex(normalizeContent(text)) === left.normalized
    : sha256Hex(text) === left.raw;
}

export function commitBytesOf(text: string): CommitBytes {
  return { raw: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8') };
}

/** Null for anything but a regular UTF-8 file read whole under `cap`. */
export async function readTextBytesUnder(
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
  expected: LeftContent,
): Promise<Buffer | null> {
  const cap = 'normalized' in expected ? RULES_FILE_READ_CAP : expected.bytes + 1;
  const data = await readTextBytesUnder(repoPath, rel, cap);
  return data !== null && holdsContent(data.toString('utf8'), expected) ? data : null;
}

export async function recordCommitBytes(
  ctx: StepContext,
  path: string,
  value: CommitBytes,
  writer?: CommitWriter,
): Promise<void> {
  await insertRecord(
    ctx,
    COMMIT_BYTES_EVENT,
    { path, ...value, ...(writer === undefined ? {} : { writer }) },
    'file bytes could not be recorded for the commit',
  );
}

/** Write a file and note its bytes, so 12 commits it only while it holds them. `personEdits` says
 *  what was written carries a person's edits, so 12 leaves the file out. */
export async function writeNoted(
  ctx: StepContext,
  rel: string,
  content: string,
  writer: CommitWriter,
  mode: 'replace-atomic' | 'create-exclusive' = 'replace-atomic',
  personEdits = false,
): Promise<void> {
  await writeFileNoFollow(ctx.repoPath, rel, content, { mode, createParents: true });
  await recordCommitBytes(ctx, rel, personEdits ? PERSON_EDITS : commitBytesOf(content), writer);
}

/** Record a file a step moved or had written for it, as it stands. */
export async function recordLeftBytes(
  ctx: StepContext,
  rel: string,
  writer: CommitWriter,
): Promise<void> {
  const left = await readCommitBytes(ctx.repoPath, rel);
  if (left !== null) await recordCommitBytes(ctx, rel, left, writer);
}

/** The files a skill write record names, with the hashes it carries: one without them predates them
 *  and says nothing. */
function skillContent({
  dirs,
  id,
  skillHash,
  subSkillHashes,
  repaired,
}: SkillWrite): [string, RecordedContent][] {
  const writer: CommitWriter = repaired ? '09_5b' : '09_5';
  if (!skillHash) return [];
  return dirs.flatMap((dir) => {
    const files: [string, string][] = [
      [`${dir}/${id}/SKILL.md`, skillHash],
      ...Object.entries(subSkillHashes ?? {}).map(([slug, hash]): [string, string] => [
        `${dir}/${id}/sub-skills/${slug}.md`,
        hash,
      ]),
    ];
    return files.map(([path, normalized]): [string, RecordedContent] => [
      path,
      { normalized, writer },
    ]);
  });
}

/** The latest content recorded for each path: the bytes a step noted, or what a skill step's write
 *  record says it wrote. */
async function latestContent(
  db: Database,
  taskIds: string | string[],
): Promise<Map<string, RecordedContent>> {
  const rows = await loadRows(db, taskIds, [COMMIT_BYTES_EVENT, SKILL_WRITES_EVENT]);
  return new Map(
    rows.flatMap(({ eventType, payload }): [string, RecordedContent][] => {
      if (!payload) return [];
      if (eventType === SKILL_WRITES_EVENT) return skillContent(payload as SkillWrite);
      const { path, raw, bytes, writer } = payload as { path: string } & CommitBytes & {
          writer?: CommitWriter;
        };
      return [[path, { raw, bytes, ...(writer === undefined ? {} : { writer }) }]];
    }),
  );
}

/** What this task recorded leaving at each path. */
export async function loadCommitBytes(
  db: Database,
  taskId: string,
): Promise<Map<string, RecordedContent>> {
  return latestContent(db, taskId);
}

/** What the earlier onboarding tasks of the repository recorded leaving at each path. */
export async function loadEarlierCommitBytes(
  db: Database,
  taskId: string,
): Promise<Map<string, RecordedContent>> {
  const earlier = await earlierOnboardingTasks(db, taskId);
  return earlier.length === 0 ? new Map() : latestContent(db, earlier);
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

/** Every upgrade record of the tasks, superseded ones too. */
export async function loadUpgradeWrites(
  db: Database,
  taskIds: string[],
): Promise<{ path: string; hash: string | null }[]> {
  return loadRecords(db, taskIds, UPGRADE_APPLY_PATHS_EVENT);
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
