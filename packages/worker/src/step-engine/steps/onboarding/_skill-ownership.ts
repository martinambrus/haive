import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  RESOURCE_LIMITS,
  errno,
  lstatNoFollow,
  readdirNoFollow,
  removeFileIfNoFollow,
  removeNoFollow,
  renameNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import type { StepContext } from '../../step-definition.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import {
  loadSkillIndexWrites,
  loadSkillWrites,
  loadUpgradeWrites,
  loadSkillOwnership,
  readTextBytesUnder,
  recordSkillOwnership,
  recordSkillWrite,
  textHashes,
  writeIfAccepted,
} from './_stage-record.js';

/** `<skill id>/<path in the skill>` -> the hashes Haive wrote there, normalised or, for an upgrade,
 *  raw. Ids and slugs come
 *  from stored records: they are only ever map keys here, never paths. */
export type SkillHashes = Map<string, Set<string>>;

type HashTable = Record<string, unknown> | null | undefined;

function addHash(known: SkillHashes, key: string, hash: unknown): void {
  if (typeof hash !== 'string') return;
  const set = known.get(key) ?? new Set<string>();
  known.set(key, set.add(hash));
}

function addSkill(known: SkillHashes, id: string, skill: unknown, subs: unknown): void {
  addHash(known, `${id}/SKILL.md`, skill);
  for (const [slug, hash] of Object.entries((subs as HashTable) ?? {})) {
    addHash(known, `${id}/sub-skills/${slug}.md`, hash);
  }
}

/** The `SkillHashes` key of a repo-relative path, or null for one that is no skill file. */
export function skillFileKey(rel: string): string | null {
  return /^(?:.*\/)?skills\/([^/]+\/(?:SKILL\.md|sub-skills\/[^/]+\.md))$/.exec(rel)?.[1] ?? null;
}

/** Whether the file at `rel` is one Haive recorded writing and now holds none of those bytes. A file
 *  with no record is not one. */
export async function isEditedSkillFile(
  repoPath: string,
  rel: string,
  known: SkillHashes,
): Promise<boolean> {
  const hashes = known.get(skillFileKey(rel) ?? '');
  if (!hashes) return false;
  const stat = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
  if (stat === null) return false;
  if (stat.kind !== 'file') return true;
  const data = await readTextBytesUnder(repoPath, rel, RULES_FILE_READ_CAP);
  if (data === null) return true;
  const current = textHashes(data.toString('utf8'));
  return !hashes.has(current.normalized) && !hashes.has(current.raw);
}

/** This task and every task of its repository, whatever its type. */
async function repositoryTaskIds(db: Database, taskId: string): Promise<string[]> {
  const [task] = await db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId));
  if (!task?.repositoryId) return [taskId];
  const rows = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(eq(schema.tasks.repositoryId, task.repositoryId));
  return [...new Set([taskId, ...rows.map((row) => row.id)])];
}

/** Every file a task of this repository recorded writing into a skill. Both the write events and
 *  the 09_5 / 09_5b outputs: a released install has only the outputs, and a Retry nulls those.
 *  Of the upgrade's records only skill files count: another path there can hold a person's bytes. */
export async function loadHaiveSkillHashes(db: Database, taskId: string): Promise<SkillHashes> {
  const known: SkillHashes = new Map();
  const taskIds = await repositoryTaskIds(db, taskId);
  for (const write of [
    ...(await loadSkillWrites(db, taskIds)),
    ...(await loadSkillOwnership(db, taskIds)),
  ]) {
    addSkill(known, write.id, write.skillHash, write.subSkillHashes);
  }
  for (const { path, hash } of await loadUpgradeWrites(db, taskIds)) {
    const key = skillFileKey(path);
    if (key !== null) addHash(known, key, hash);
  }
  const rows = await db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(
      and(
        inArray(schema.taskSteps.taskId, taskIds),
        inArray(schema.taskSteps.stepId, ['09_5-skill-generation', '09_5b-skill-repair']),
      ),
    );
  for (const row of rows) {
    const output = row.output as Record<string, HashTable> | null;
    for (const [skills, subs] of [
      [output?.skillHashes, output?.skillSubSkillHashes],
      [output?.repairedHashes, output?.repairedSubSkillHashes],
    ]) {
      for (const id of new Set([...Object.keys(skills ?? {}), ...Object.keys(subs ?? {})])) {
        addSkill(known, id, skills?.[id], subs?.[id]);
      }
    }
  }
  return known;
}

/** A skill id or path is repository data and the form and the step caveat are markdown: a code span
 *  with no backtick or line break in it renders as the text it is. */
export const codeSpan = (text: string): string => `\`${text.replace(/[\p{Cc}`]/gu, '?')}\``;

type Accepted = (key: string, hash: string) => boolean;

const acceptor =
  (known: SkillHashes, aboutToWrite: ReadonlyMap<string, string>): Accepted =>
  (key, hash) =>
    known.get(key)?.has(hash) === true || aboutToWrite.get(key) === hash;

/** A file holds what was written as its normalised bytes, or, for an upgrade's record, its raw ones. */
function holdsAccepted(accepted: Accepted, key: string, text: string): boolean {
  const { raw, normalized } = textHashes(text);
  return accepted(key, normalized) || accepted(key, raw);
}

const bytesAccepted = (accepted: Accepted, key: string, data: Buffer): boolean =>
  isUtf8(data) && holdsAccepted(accepted, key, data.toString('utf8'));

/** Whether the skill file at `key` may be replaced: it holds Haive's bytes, or already what is being
 *  written. */
export function skillFileAccept(
  known: SkillHashes,
  aboutToWrite: ReadonlyMap<string, string>,
): (key: string, data: Buffer) => boolean {
  const accepted = acceptor(known, aboutToWrite);
  return (key, data) => bytesAccepted(accepted, key, data);
}

/** The first thing under `<root>/<within>` that Haive did not leave there, as a reason. */
async function foreignEntry(
  wa: { anchor: string; prefix: string },
  root: string,
  id: string,
  within: string,
  accepted: Accepted,
  /** The name a reason gives for `root`, which may be a tree moved aside. */
  shown = root,
): Promise<string | null> {
  const relDir = within ? `${root}/${within}` : root;
  const entries = await readdirNoFollow(wa.anchor, `${wa.prefix}${relDir}`, {
    rethrow: RESOURCE_LIMITS,
  });
  if (entries === null) return `${codeSpan(within ? `${shown}/${within}` : shown)} cannot be read`;
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const inSkill = within ? `${within}/${entry.name}` : entry.name;
    const name = codeSpan(`${shown}/${inSkill}`);
    if (entry.isDirectory()) {
      const reason = await foreignEntry(wa, root, id, inSkill, accepted, shown);
      if (reason) return reason;
    } else if (!entry.isFile()) {
      return `${name} is a link or a special file`;
    } else {
      const data = await readTextBytesUnder(
        wa.anchor,
        `${wa.prefix}${root}/${inSkill}`,
        RULES_FILE_READ_CAP,
      );
      if (data === null) return `${name} cannot be read as a text file`;
      if (!holdsAccepted(accepted, `${id}/${inSkill}`, data.toString('utf8'))) {
        return `${name} was changed or added after Haive wrote it`;
      }
    }
  }
  return null;
}

const hasRecord = (known: SkillHashes, id: string): boolean =>
  [...known.keys()].some((key) => key.startsWith(`${id}/`));

/** The first thing in any `<dir>/<id>` that Haive did not write. `repoPath` may be a worktree. */
async function foreignInSkill(
  repoPath: string,
  dirs: readonly string[],
  id: string,
  known: SkillHashes,
  aboutToWrite: ReadonlyMap<string, string>,
): Promise<string | null> {
  const accepted = acceptor(known, aboutToWrite);
  const wa = workspaceAnchor(repoPath);
  for (const dir of dirs) {
    const root = [...dir.split('/').filter((p) => p.length > 0), id].join('/');
    const stat = await lstatNoFollow(wa.anchor, `${wa.prefix}${root}`, {
      rethrow: RESOURCE_LIMITS,
    });
    if (stat === null) continue;
    if (stat.kind !== 'directory') return `${codeSpan(root)} is not a directory`;
    const reason = await foreignEntry(wa, root, id, '', accepted);
    if (reason) return reason;
  }
  return null;
}

/** Why the directories of skill `id` must not be cleared, or null when everything in every one of
 *  them is what Haive wrote. A missing file is no reason: writing it again loses nothing.
 *  `aboutToWrite` also accepts the bytes the caller is writing, so a write cut short can be run
 *  again, but it is no record that Haive wrote the skill. */
export async function whyNotHaives(
  repoPath: string,
  dirs: readonly string[],
  id: string,
  known: SkillHashes,
  aboutToWrite: ReadonlyMap<string, string> = new Map(),
): Promise<string | null> {
  if (!hasRecord(known, id)) return 'Haive has no record of writing it';
  return foreignInSkill(repoPath, dirs, id, known, aboutToWrite);
}

/** Why skill `id` must not be written or removed. Unlike `whyNotHaives`, a skill that is not there,
 *  or holds only what the caller is writing, needs no record. */
export async function whyNotWritable(
  repoPath: string,
  dirs: readonly string[],
  id: string,
  known: SkillHashes,
  aboutToWrite: ReadonlyMap<string, string> = new Map(),
): Promise<string | null> {
  const reason = await foreignInSkill(repoPath, dirs, id, known, aboutToWrite);
  return reason !== null && !hasRecord(known, id) ? 'Haive has no record of writing it' : reason;
}

/** The repository's records for judging what stands at `<dir>/<id>`: none, and no read, when
 *  nothing does. */
export async function skillHashesFor(
  db: Database,
  taskId: string,
  repoPath: string,
  dirs: readonly string[],
  id: string,
): Promise<SkillHashes> {
  if ((await whyNotWritable(repoPath, dirs, id, new Map())) === null) return new Map();
  return loadHaiveSkillHashes(db, taskId);
}

/** `whyNotWritable` against the repository's records, read only when something on disk is not
 *  already what would be written. */
export async function whyNotWritableByRecords(
  db: Database,
  taskId: string,
  repoPath: string,
  dirs: readonly string[],
  id: string,
  aboutToWrite: ReadonlyMap<string, string> = new Map(),
): Promise<string | null> {
  if ((await whyNotWritable(repoPath, dirs, id, new Map(), aboutToWrite)) === null) return null;
  const known = await loadHaiveSkillHashes(db, taskId);
  return whyNotWritable(repoPath, dirs, id, known, aboutToWrite);
}

/** The hashes `whyNotWritable` compares a write against. */
export function writeHashes(
  id: string,
  skillHash: string,
  subHashes: Record<string, string>,
): Map<string, string> {
  return new Map([
    [`${id}/SKILL.md`, skillHash],
    ...Object.entries(subHashes).map(
      ([slug, hash]) => [`${id}/sub-skills/${slug}.md`, hash] as const,
    ),
  ]);
}

/** Target dir -> the normalised hashes Haive wrote into its `README.md` index. */
export async function loadHaiveReadmeHashes(
  db: Database,
  taskId: string,
): Promise<Map<string, Set<string>>> {
  const known = new Map<string, Set<string>>();
  const taskIds = await repositoryTaskIds(db, taskId);
  for (const { dir, hash } of await loadSkillIndexWrites(db, taskIds)) addHash(known, dir, hash);
  const rows = await db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(
      and(
        inArray(schema.taskSteps.taskId, taskIds),
        inArray(schema.taskSteps.stepId, ['09_5-skill-generation', '09_5b-skill-repair']),
      ),
    );
  for (const row of rows) {
    const output = row.output as Record<string, HashTable> | null;
    for (const table of [output?.skillReadmeHashes, output?.repairedReadmeHashes]) {
      for (const [dir, hash] of Object.entries(table ?? {})) addHash(known, dir, hash);
    }
  }
  return known;
}

const readmeAt = (repoPath: string, dir: string): { anchor: string; rel: string } => {
  const wa = workspaceAnchor(repoPath);
  const parts = [...dir.split('/').filter((p) => p.length > 0), 'README.md'];
  return { anchor: wa.anchor, rel: `${wa.prefix}${parts.join('/')}` };
};

/** Whether README bytes may go: one of the `previous` hashes, what `content` renders to, or what
 *  Haive recorded writing. */
async function isHaiveReadme(
  data: Buffer,
  dir: string,
  content: string | null,
  loadKnown: () => Promise<ReadonlyMap<string, Set<string>>>,
  previous: readonly (string | undefined)[],
): Promise<boolean> {
  if (!isUtf8(data)) return false;
  const current = textHashes(data.toString('utf8')).normalized;
  if (previous.includes(current)) return true;
  if (content !== null && current === textHashes(content).normalized) return true;
  return (await loadKnown()).get(dir)?.has(current) === true;
}

/** Whether `<dir>/README.md` may be replaced by `content`, or removed when `content` is null: it is
 *  absent, or holds bytes that may go (`isHaiveReadme`). `repoPath` may be a worktree. */
export async function mayReplaceReadme(
  repoPath: string,
  dir: string,
  content: string | null,
  loadKnown: () => Promise<ReadonlyMap<string, Set<string>>>,
  previous: readonly (string | undefined)[] = [],
): Promise<boolean> {
  const { anchor, rel } = readmeAt(repoPath, dir);
  const stat = await lstatNoFollow(anchor, rel, { rethrow: RESOURCE_LIMITS });
  if (stat === null) return true;
  if (stat.kind !== 'file') return false;
  const data = await readTextBytesUnder(anchor, rel, RULES_FILE_READ_CAP);
  return data !== null && isHaiveReadme(data, dir, content, loadKnown, previous);
}

/** Writes `<dir>/README.md` as `content`, judging the file it replaces as `mayReplaceReadme` does at
 *  the moment it is replaced. False when it is left. */
export async function replaceHaiveReadme(
  repoPath: string,
  dir: string,
  content: string,
  loadKnown: () => Promise<ReadonlyMap<string, Set<string>>>,
  previous: readonly (string | undefined)[] = [],
): Promise<boolean> {
  const { anchor, rel } = readmeAt(repoPath, dir);
  return writeIfAccepted(anchor, rel, content, (data) =>
    isHaiveReadme(data, dir, content, loadKnown, previous),
  );
}

/** Removes `<dir>/README.md` only while it holds what Haive wrote or one of the `previous` hashes,
 *  judged on the file removed. False when it is kept. `repoPath` may be a worktree. */
export async function removeHaiveReadme(
  repoPath: string,
  dir: string,
  loadKnown: () => Promise<ReadonlyMap<string, Set<string>>>,
  previous: readonly (string | undefined)[] = [],
): Promise<boolean> {
  const { anchor, rel } = readmeAt(repoPath, dir);
  const result = await removeFileIfNoFollow(
    anchor,
    rel,
    (data) => isHaiveReadme(data, dir, null, loadKnown, previous),
    { maxBytes: RULES_FILE_READ_CAP },
  );
  return result !== 'kept';
}

export const keptReadmeNote = (dirs: readonly string[]): string =>
  dirs.length === 0
    ? ''
    : `Skills index left as it is, not written by Haive: ${dirs
        .map((dir) => codeSpan(`${dir}/README.md`))
        .join(', ')}.`;

/** A directory the swap builds or moves aside beside the skill. A run that died leaves it, and it is
 *  no skill. */
export const isRepairStagingName = (name: string): boolean => /^\..+\.haive-(old|new)-/.test(name);

/** What a rename answers when something holds the destination name. */
const NAME_TAKEN: ReadonlySet<string> = new Set(['EEXIST', 'ENOTEMPTY']);

interface Place {
  dir: string;
  /** The skill's own name as a reason gives it. The paths below are from the anchor: */
  shown: string;
  /** the skill's own name, its new tree, its old tree moved aside, and where that one stays when
   *  the name was taken meanwhile. */
  rel: string;
  fresh: string;
  aside: string;
  kept: string;
  moved: boolean;
}

const savedMeanwhile = (rel: string, writer: string): string =>
  `${codeSpan(rel)} was saved while ${writer} ran`;

async function keepAside(
  anchor: string,
  place: Place,
  logger: StepContext['logger'],
): Promise<void> {
  await renameNoFollow(anchor, place.aside, place.kept, { noReplace: true });
  place.moved = false;
  logger.warn({ kept: place.kept }, 'kept a copy of a skill saved while it was being written');
}

/** Moves the old tree back to its name, or beside it when something else holds the name now. */
async function putBack(anchor: string, place: Place, logger: StepContext['logger']): Promise<void> {
  try {
    await renameNoFollow(anchor, place.aside, place.rel, { noReplace: true });
    place.moved = false;
  } catch (err) {
    if (!NAME_TAKEN.has(errno(err) ?? '')) throw err;
    await keepAside(anchor, place, logger);
  }
}

/** Deletes a moved-aside tree, each file only while its bytes pass. False when anything is left. */
async function removeChecked(
  repoPath: string,
  root: string,
  id: string,
  within: string,
  accepted: Accepted,
): Promise<boolean> {
  const relDir = within ? `${root}/${within}` : root;
  const entries = await readdirNoFollow(repoPath, relDir, { rethrow: RESOURCE_LIMITS });
  if (entries === null) return false;
  let emptied = true;
  for (const entry of entries) {
    const inSkill = within ? `${within}/${entry.name}` : entry.name;
    let gone = false;
    if (entry.isDirectory()) {
      gone = await removeChecked(repoPath, root, id, inSkill, accepted);
    } else if (entry.isFile()) {
      const result = await removeFileIfNoFollow(
        repoPath,
        `${root}/${inSkill}`,
        (data) => bytesAccepted(accepted, `${id}/${inSkill}`, data),
        { maxBytes: RULES_FILE_READ_CAP },
      );
      gone = result !== 'kept';
    }
    emptied &&= gone;
  }
  if (!emptied) return false;
  return removeNoFollow(repoPath, relDir).then(
    () => true,
    (err: unknown) => {
      if (NAME_TAKEN.has(errno(err) ?? '')) return false;
      throw err;
    },
  );
}

/** A rendered skill, as `replaceHaiveSkill` puts it in place. */
export interface RenderedSkill {
  id: string;
  description: string;
  skillMd: string;
  subs: readonly { slug: string; content: string }[];
}

export interface SwapOptions {
  /** Where the skill dirs are: the repository unless a task worktree is given. */
  root?: string;
  /** Who is writing, as a reason names it. */
  writer?: string;
  /** False when a skill needs no record if nothing stands there, or only what is being written. */
  needsRecord?: boolean;
  /** False for a writer whose writes the onboarding commit and reset do not read. */
  recordWrites?: boolean;
}

/**
 * Takes skill `id` out of every dir, putting `skill` there when one is given, and deletes only bytes
 * Haive wrote. Each old tree is renamed aside and judged there, so a save made while the check ran
 * is judged too. It goes back when anything in it is not Haive's, or its name was taken meanwhile.
 * Each dir written is recorded as its new tree lands, so 12 commits it and the reset claims it even
 * if a later dir fails. `done` is the dirs that now hold what was asked; `left` says what was left
 * alone, and why.
 */
async function swapHaiveSkill(
  ctx: StepContext,
  dirs: readonly string[],
  known: SkillHashes,
  id: string,
  skill: RenderedSkill | null,
  opts: SwapOptions,
): Promise<{ done: string[]; left: string | null }> {
  const { logger } = ctx;
  const root = opts.root ?? ctx.repoPath;
  const writer = opts.writer ?? 'Repair';
  // A worktree is reached from the repository root, whose own parts the sandbox cannot redirect.
  const { anchor, prefix } = workspaceAnchor(root);
  const files = skill
    ? [
        { path: 'SKILL.md', content: skill.skillMd },
        ...skill.subs.map((sub) => ({ path: `sub-skills/${sub.slug}.md`, content: sub.content })),
      ]
    : [];
  const aboutToWrite = new Map(
    files.map((file) => [`${id}/${file.path}`, textHashes(file.content).normalized]),
  );
  const check = (opts.needsRecord ?? true) ? whyNotHaives : whyNotWritable;
  const why = await check(root, dirs, id, known, aboutToWrite);
  if (why !== null) return { done: [], left: why };
  const record = skill && {
    id,
    slugs: skill.subs.map((sub) => sub.slug),
    description: skill.description,
    skillHash: textHashes(skill.skillMd).normalized,
    subSkillHashes: Object.fromEntries(
      skill.subs.map((sub) => [sub.slug, textHashes(sub.content).normalized]),
    ),
  };
  // Recorded before any tree moves, so a run that dies mid-swap leaves bytes provably Haive's.
  if (record) await recordSkillOwnership(ctx, { dirs: [...dirs], ...record });
  const accepted = acceptor(known, aboutToWrite);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const places: Place[] = dirs.map((dir) => {
    const parent = dir
      .split('/')
      .filter((p) => p.length > 0)
      .join('/');
    const tag = randomUUID();
    const at = (name: string) => `${prefix}${parent}/${name}`;
    return {
      dir,
      shown: `${parent}/${id}`,
      rel: at(id),
      fresh: at(`.${id}.haive-new-${tag}`),
      aside: at(`.${id}.haive-old-${tag}`),
      kept: at(`${id}-kept-${stamp}`),
      moved: false,
    };
  });
  const done: string[] = [];
  let left: string | null = null;
  try {
    // Built whole before any old tree moves, so a write that fails destroys nothing.
    for (const place of places) {
      for (const file of files) {
        await writeFileNoFollow(anchor, `${place.fresh}/${file.path}`, file.content, {
          createParents: true,
        });
      }
    }
    for (const place of places) {
      place.moved = await renameNoFollow(anchor, place.rel, place.aside).then(
        () => true,
        (err: unknown) => {
          if (errno(err) === 'ENOENT') return false;
          throw err;
        },
      );
    }
    for (const place of places) {
      if (place.moved) {
        const stat = await lstatNoFollow(anchor, place.aside, { rethrow: RESOURCE_LIMITS });
        left ??=
          stat?.kind === 'directory'
            ? await foreignEntry({ anchor, prefix: '' }, place.aside, id, '', accepted, place.shown)
            : `${codeSpan(place.shown)} is not a directory`;
      }
      if ((await lstatNoFollow(anchor, place.rel, { rethrow: RESOURCE_LIMITS })) !== null) {
        left ??= savedMeanwhile(place.shown, writer);
      }
    }
    if (left !== null) return { done, left };
    for (const place of places) {
      if (record) {
        try {
          await renameNoFollow(anchor, place.fresh, place.rel, { noReplace: true });
        } catch (err) {
          if (!NAME_TAKEN.has(errno(err) ?? '')) throw err;
          left ??= savedMeanwhile(place.shown, writer);
          if (place.moved) await keepAside(anchor, place, logger);
          continue;
        }
      }
      done.push(place.dir);
      if (record && (opts.recordWrites ?? true)) {
        await recordSkillWrite(ctx, { dirs: [place.dir], ...record, repaired: true });
      }
      if (!place.moved) continue;
      if (await removeChecked(anchor, place.aside, id, '', accepted)) {
        place.moved = false;
      } else {
        left ??= savedMeanwhile(place.shown, writer);
        await keepAside(anchor, place, logger);
      }
    }
    return { done, left };
  } finally {
    for (const place of places) {
      if (place.moved) await putBack(anchor, place, logger);
      if (skill) await removeNoFollow(anchor, place.fresh, { recursive: true });
    }
  }
}

/** Puts `skill` in place in every dir. `written` is the dirs that now hold it. */
export async function replaceHaiveSkill(
  ctx: StepContext,
  dirs: readonly string[],
  known: SkillHashes,
  skill: RenderedSkill,
  opts: SwapOptions = {},
): Promise<{ written: string[]; left: string | null }> {
  const { done, left } = await swapHaiveSkill(ctx, dirs, known, skill.id, skill, opts);
  return { written: done, left };
}

/** Takes skill `id` out of every dir. `removed` is the dirs that no longer hold it. */
export async function removeHaiveSkill(
  ctx: StepContext,
  dirs: readonly string[],
  known: SkillHashes,
  id: string,
  opts: SwapOptions = {},
): Promise<{ removed: string[]; left: string | null }> {
  const { done, left } = await swapHaiveSkill(ctx, dirs, known, id, null, opts);
  return { removed: done, left };
}
