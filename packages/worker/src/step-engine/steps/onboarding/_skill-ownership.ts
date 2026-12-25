import { and, inArray } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { RESOURCE_LIMITS, lstatNoFollow, readdirNoFollow } from '@haive/shared/fs-safe';
import { RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import {
  earlierOnboardingTasks,
  loadSkillWrites,
  readTextBytesUnder,
  textHashes,
} from './_stage-record.js';

/** `<skill id>/<path in the skill>` -> the normalised hashes Haive wrote there. Ids and slugs come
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

/** Every file this task and the earlier onboarding tasks of its repository recorded writing into a
 *  skill. Both the write events and the 09_5 / 09_5b outputs: a released install has only the
 *  outputs, and a Retry nulls those. */
export async function loadHaiveSkillHashes(db: Database, taskId: string): Promise<SkillHashes> {
  const known: SkillHashes = new Map();
  const taskIds = [taskId, ...(await earlierOnboardingTasks(db, taskId))];
  for (const write of await loadSkillWrites(db, taskIds)) {
    addSkill(known, write.id, write.skillHash, write.subSkillHashes);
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

/** The first thing under `<root>/<within>` that Haive did not leave there, as a reason. */
async function foreignEntry(
  repoPath: string,
  root: string,
  id: string,
  within: string,
  accepted: (key: string, hash: string) => boolean,
): Promise<string | null> {
  const relDir = within ? `${root}/${within}` : root;
  const entries = await readdirNoFollow(repoPath, relDir, { rethrow: RESOURCE_LIMITS });
  if (entries === null) return `${codeSpan(relDir)} cannot be read`;
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const inSkill = within ? `${within}/${entry.name}` : entry.name;
    const rel = `${root}/${inSkill}`;
    if (entry.isDirectory()) {
      const reason = await foreignEntry(repoPath, root, id, inSkill, accepted);
      if (reason) return reason;
    } else if (!entry.isFile()) {
      return `${codeSpan(rel)} is a link or a special file`;
    } else {
      const data = await readTextBytesUnder(repoPath, rel, RULES_FILE_READ_CAP);
      if (data === null) return `${codeSpan(rel)} cannot be read as a text file`;
      if (!accepted(`${id}/${inSkill}`, textHashes(data.toString('utf8')).normalized)) {
        return `${codeSpan(rel)} was changed or added after Haive wrote it`;
      }
    }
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
  if (![...known.keys()].some((key) => key.startsWith(`${id}/`))) {
    return 'Haive has no record of writing it';
  }
  const accepted = (key: string, hash: string): boolean =>
    known.get(key)?.has(hash) === true || aboutToWrite.get(key) === hash;
  for (const dir of dirs) {
    const root = [...dir.split('/').filter((p) => p.length > 0), id].join('/');
    const stat = await lstatNoFollow(repoPath, root, { rethrow: RESOURCE_LIMITS });
    if (stat === null) continue;
    if (stat.kind !== 'directory') return `${codeSpan(root)} is not a directory`;
    const reason = await foreignEntry(repoPath, root, id, '', accepted);
    if (reason) return reason;
  }
  return null;
}
