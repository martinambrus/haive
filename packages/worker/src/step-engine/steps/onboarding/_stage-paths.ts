import { ToolOutputError } from '../../../tool-output-error.js';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  RESOURCE_LIMITS,
  lstatNoFollow,
  readFileNoFollow,
  readTextNoFollow,
  relUnder,
  toSafeRel,
} from '@haive/shared/fs-safe';
import { KB_DIR, LEGACY_KNOWLEDGE_MIGRATIONS } from '@haive/shared/knowledge-paths';
import { isProjectStateJournalPath, namesGitData } from '@haive/shared/project-state';
import { LEGACY_IMPORT_SUBDIR } from './_kb-legacy.js';
import { schema, type Database } from '@haive/database';
import { safeErrorMessage } from '@haive/shared/logger';
import { inArray } from 'drizzle-orm';
import { RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import { cleanCommitMessage } from '../../../repo/git-commit.js';
import { GIT_MAX_BUFFER, gitExec, gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import {
  GitOperationUnreadableError,
  gitOperationMarker,
  gitOperationWord,
} from '../../../repo/git-operation.js';
import { gitWorkspaceStatus, requireUsableGit } from '../../../repo/git-workspace.js';
import { loadPreviousStepOutput, isSkillPathId, filterCatalogSkillDirs } from './_helpers.js';
import {
  heldCommitBytes,
  isPersonEdits,
  recordCommitBytes,
  SETTLED,
  loadAgentMoves,
  loadCommitBytes,
  loadEarlierCommitBytes,
  loadEarlierKbAdds,
  loadEarlierKbMoves,
  loadEarlierKbReviewBaselines,
  loadKbReviewBaselines,
  loadKbWrites,
  loadSkillWrites,
  PERSON_EDITS,
  readCommitBytes,
  type CommitBytes,
  type CommitWriter,
  type KbReviewBaseline,
  type LeftContent,
  type PageMove,
} from './_stage-record.js';
import type { StepContext } from '../../step-definition.js';
import {
  isEditedSkillFile,
  loadHaiveReadmeHashes,
  loadHaiveSkillHashes,
  mayReplaceReadme,
  skillFileKey,
} from './_skill-ownership.js';
import { snapshotKnowledgeBase } from './_kb-agent-files.js';
import { kbIndexLine, sanitizeKbRelPath } from './_kb-write.js';

const DEFAULT_SKILLS_DIR = '.claude/skills';
const GLOBAL_KB_FILE_PATH_PREFIX = 'global-kb:';

export interface StagePlan {
  /** Paths to add if they exist. */
  add: string[];
  /** Paths to take out of the index if they are gone from disk. */
  remove: string[];
}

/** What the writing steps' own traces add to their records, for the commit. */
export interface StageEvidence {
  /** Bytes a 09_3 run's time window proves it left, which decide over any record. */
  proven: Map<string, CommitBytes>;
  /** What an earlier onboarding recorded leaving at the pages added for it. */
  earlier: Map<string, LeftContent>;
  /** Paths whose content went to other paths: the removal of one, or a write over it, waits for
   *  those. */
  movedTo: Map<string, string[]>;
  /** Paths onboarding removed or moved away: a destination among them is not lost when gone. */
  removed: Set<string>;
}

export function newStageEvidence(): StageEvidence {
  return { proven: new Map(), earlier: new Map(), movedTo: new Map(), removed: new Set() };
}

function addMove(movedTo: Map<string, string[]>, from: string, to: string): void {
  if (from !== to) movedTo.set(from, [...(movedTo.get(from) ?? []), to]);
}

/** Content that moved between two paths that are both still there: both go in, or neither. */
function addSwap(movedTo: Map<string, string[]>, a: string, b: string): void {
  addMove(movedTo, a, b);
  addMove(movedTo, b, a);
}

/** Those of `paths` whose content went, directly or through later moves, to one of `unready`,
 *  each with that one. */
export function waitingOnLeftOut(
  paths: readonly string[],
  movedTo: ReadonlyMap<string, readonly string[]>,
  unready: ReadonlySet<string>,
): Map<string, string> {
  const waiting = new Map<string, string>();
  for (const from of paths) {
    // Not seeded with `from`: a swap leads back to it, and it may be the one left out.
    const seen = new Set<string>();
    const queue = [...(movedTo.get(from) ?? [])];
    while (queue.length > 0) {
      const to = queue.pop()!;
      if (seen.has(to)) continue;
      if (unready.has(to)) {
        waiting.set(from, to);
        break;
      }
      seen.add(to);
      queue.push(...(movedTo.get(to) ?? []));
    }
  }
  return waiting;
}

type Json = Record<string, unknown> | null | undefined;

function field(obj: unknown, key: string): unknown {
  return (obj as Json)?.[key];
}

function list(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : [];
}

/** A persisted step output is replayed, so every path in it is validated again. One naming git
 *  data is refused: a record from before the writers refused it may hold one, and git fails the
 *  whole `add` on an alias spelling such as `.GIT./x`. */
function repoRel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const rel = toSafeRel(raw);
    return rel === '' || namesGitData(rel) || isProjectStateJournalPath(rel) ? null : rel;
  } catch {
    return null;
  }
}

function rels(raw: unknown): string[] {
  return list(raw)
    .map(repoRel)
    .filter((p): p is string => p !== null);
}

function strings(raw: unknown): string[] {
  return list(raw).filter((s): s is string => typeof s === 'string');
}

/** Whether HEAD holds `data` at `rel`, as git would store it. */
export async function headHolds(repoPath: string, rel: string, data: Buffer): Promise<boolean> {
  const head = await gitRun(repoPath, ['rev-parse', '-q', '--verify', `HEAD:${rel}`]);
  if (head.code !== 0) return false;
  const oid = await gitRun(repoPath, ['hash-object', `--path=${rel}`, '--stdin'], undefined, {
    input: data,
  });
  return oid.code === 0 && oid.stdout.trim() === head.stdout.trim();
}

/** Whether the file at `rel` holds what HEAD holds at `headRel`. */
async function fileHoldsHead(repoPath: string, rel: string, headRel: string): Promise<boolean> {
  const read = await readFileNoFollow(repoPath, rel, { maxBytes: RULES_FILE_READ_CAP }).catch(
    () => null,
  );
  return read !== null && !read.truncated && headHolds(repoPath, headRel, read.data);
}

/** The paths git tracks under `specs` with no uncommitted change. Status says nothing of a file
 *  inside a submodule or nested repository, so only a path this repository tracks is one. */
async function trackedClean(repoPath: string, specs: readonly string[]): Promise<Set<string>> {
  const options = { cwd: repoPath, maxBuffer: GIT_MAX_BUFFER };
  const listed = await gitExec(['ls-files', '-z', '--', ...specs], options);
  const clean = new Set(listed.stdout.split('\0').filter((p) => p.length > 0));
  const { stdout } = await gitExec(
    ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=no', '--', ...specs],
    options,
  );
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i]!;
    if (!entry) continue;
    clean.delete(entry.slice(3));
    // A rename or copy is followed by the path it came from.
    if (/[RC]/.test(entry.slice(0, 2))) clean.delete(fields[(i += 1)] ?? '');
  }
  return clean;
}

/** The paths not proven tracked and unchanged, all of them when git gives no answer. */
export async function uncommittedOf(repoPath: string, paths: readonly string[]): Promise<string[]> {
  const all = [...paths];
  if (all.length === 0) return all;
  try {
    if (!(await requireUsableGit(repoPath))) return all;
    const clean = await trackedClean(repoPath, literal(all));
    return all.filter((rel) => !clean.has(rel));
  } catch {
    return all;
  }
}

/** The legacy knowledge files git holds as they are, read before 08 moves them: one that is not
 *  among them takes a person's uncommitted edits with it. Null where there is no repository. */
export async function cleanLegacyFiles(repoPath: string): Promise<Set<string> | null> {
  try {
    if (!(await requireUsableGit(repoPath))) return null;
    const specs = literal(LEGACY_KNOWLEDGE_MIGRATIONS.map(({ from }) => from));
    return await trackedClean(repoPath, specs);
  } catch {
    return new Set();
  }
}

/** Whether each path is committed as it stands, or is neither on disk nor in HEAD. */
async function nothingUncommitted(repoPath: string, paths: Iterable<string>): Promise<boolean> {
  const present: string[] = [];
  for (const rel of paths) {
    const entry = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
    if (entry !== null) present.push(rel);
    else if (await inHead(repoPath, rel)) return false;
  }
  return (await uncommittedOf(repoPath, present)).length === 0;
}

/** The files among `rels` holding what a person left uncommitted: not what git has, not what a
 *  record says onboarding left there, and not what a 09_3 run's time window proves a run wrote. A
 *  step asks before it writes, so what it adds never takes the person's edits into the commit, and
 *  an ask ends each mark, this task's or an earlier one's, whose page, and all it went to, is
 *  committed. None where there is no repository, since the first commit there takes the whole
 *  tree. */
export async function personEditedPaths(
  ctx: StepContext,
  rels: readonly string[],
  writer: CommitWriter,
): Promise<Set<string>> {
  const { db, taskId, repoPath } = ctx;
  const edited = new Set<string>();
  if ((await gitWorkspaceStatus(repoPath)) === 'absent') return edited;
  const files: string[] = [];
  for (const rel of new Set(rels)) {
    const entry = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
    if (entry?.kind === 'file') files.push(rel);
  }
  const uncommitted = await uncommittedOf(repoPath, files);
  const earlier = await loadEarlierCommitBytes(db, taskId);
  const own = await loadCommitBytes(db, taskId);
  const records = new Map([...earlier, ...own]);
  const marks = [...records].flatMap(([rel, left]) => (isPersonEdits(left) ? [rel] : []));
  if (uncommitted.length === 0 && marks.length === 0) return edited;
  const runs = [
    ...(await loadEarlierKbReviewBaselines(db, taskId)),
    ...(await loadKbReviewBaselines(db, taskId)),
  ];
  const evidence = newStageEvidence();
  await readReviewPages(repoPath, db, runs, new Set(), [], evidence);
  addRecordedMoves(evidence.movedTo, await loadKbWrites(db, taskId));
  const movedTo = await withEarlierMoves(db, taskId, evidence.movedTo);
  for (const mark of marks) {
    const went = new Set([mark]);
    for (const rel of went) for (const to of movedTo.get(rel) ?? []) went.add(to);
    if (!(await nothingUncommitted(repoPath, went))) continue;
    await recordCommitBytes(ctx, mark, SETTLED, writer);
    own.set(mark, SETTLED);
    records.set(mark, SETTLED);
  }
  const held = personHeldPaths(own, earlier, movedTo);
  for (const rel of uncommitted) {
    if (!held.has(rel)) {
      const left = records.get(rel);
      if (left && (await heldCommitBytes(repoPath, rel, left)) !== null) continue;
      if (evidence.proven.has(rel)) continue;
    }
    edited.add(rel);
  }
  return edited;
}

/** The paths carrying a person's edits, and wherever their content went: what this task marked
 *  (`own`), and on a path this task recorded nothing at, what an earlier onboarding marked. A path
 *  this task recorded was asked about before it was written (`personEditedPaths`). */
export function personHeldPaths(
  own: ReadonlyMap<string, LeftContent>,
  earlier: ReadonlyMap<string, LeftContent>,
  movedTo: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const marked = (records: ReadonlyMap<string, LeftContent>): Set<string> => {
    const held = new Set(
      [...records].filter(([, left]) => isPersonEdits(left)).map(([rel]) => rel),
    );
    // A Set walks what is added while it is walked, so every chain of moves is followed.
    for (const rel of held) for (const to of movedTo.get(rel) ?? []) held.add(to);
    return held;
  };
  const held = marked(own);
  for (const rel of marked(new Map([...earlier, ...own]))) if (!own.has(rel)) held.add(rel);
  return held;
}

/** `movedTo` with the moves the earlier onboarding tasks of the repository recorded, so what one of
 *  them marked is followed to where its content went. */
export async function withEarlierMoves(
  db: Database,
  taskId: string,
  movedTo: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, string[]>> {
  const all = new Map([...movedTo].map(([from, to]) => [from, [...to]]));
  const { moved, over } = await loadEarlierKbMoves(db, taskId);
  for (const { from, to } of moved) addMove(all, from, to);
  for (const { from, to } of over) addSwap(all, from, to);
  return all;
}

export async function inHead(repoPath: string, rel: string): Promise<boolean> {
  const res = await gitRun(repoPath, ['cat-file', '-e', `HEAD:${rel}`]);
  if (gitGaveNoAnswer(res)) {
    throw new Error(`could not tell whether ${rel} is in HEAD: git gave no answer`);
  }
  return res.code === 0;
}

/** The legacy knowledge move, read from git and the disk instead of a record, so an 08 Retry that
 *  found the move already done changes nothing. A legacy file tracked in HEAD and gone from disk
 *  was moved: its deletion is staged, and so is the file at the slot 08 gave it. An untracked one
 *  is the person's own, so its destination is left to them, as with 07's quarantine. Without a
 *  record of the slot, it is the one holding what HEAD holds at the old name, and the other file is
 *  a person's page; where neither holds it, each must hold what a record says was left there. */
async function collectLegacyMoves(
  repoPath: string,
  plan: StagePlan,
  evidence: StageEvidence,
): Promise<void> {
  for (const { from, to } of LEGACY_KNOWLEDGE_MIGRATIONS) {
    const tree = await gitRun(repoPath, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', from]);
    if (gitGaveNoAnswer(tree)) {
      throw new Error(`could not list ${from} in HEAD: git gave no answer`);
    }
    if (tree.code !== 0) continue;
    for (const srcRel of tree.stdout.split('\0')) {
      const src = repoRel(srcRel);
      if (src === null || !src.startsWith(`${from}/`)) continue;
      if ((await lstatNoFollow(repoPath, src, { rethrow: RESOURCE_LIMITS })) !== null) continue;
      plan.remove.push(src);
      const rel = src.slice(from.length + 1);
      const slots = [`${to}/${LEGACY_IMPORT_SUBDIR}/${rel}`, `${to}/${rel}`];
      const files: string[] = [];
      for (const slot of slots) {
        const entry = await lstatNoFollow(repoPath, slot, { rethrow: RESOURCE_LIMITS });
        if (entry?.kind === 'file') files.push(slot);
      }
      // 08 records which slot it gave a file. Without a record it is one of those there.
      const recorded = evidence.movedTo.get(src);
      if (recorded) {
        plan.add.push(...files.filter((file) => recorded.includes(file)));
        continue;
      }
      const holding: string[] = [];
      for (const file of files) {
        if (await fileHoldsHead(repoPath, file, src)) holding.push(file);
      }
      const dests = holding.length > 0 ? holding : files;
      for (const dest of dests) addMove(evidence.movedTo, src, dest);
      plan.add.push(...dests);
      if (holding.length > 0) continue;
      // Nothing but a record can say such a file is not a person's.
      for (const file of files) {
        if (!evidence.earlier.has(file)) evidence.earlier.set(file, PERSON_EDITS);
      }
    }
  }
}

/** The skill files 09_5 wrote (`skills` is its output) and 09_5b rewrote, each dir's index, and
 *  what the repair rewrote where. Ids and slugs are as persisted: a caller staging them checks. */
export function writtenSkillPaths(
  skills: unknown,
  repair: { output: unknown; detect: unknown } | null,
): { files: string[]; readmes: string[]; repairDirs: string[]; repaired: string[] } {
  const files = new Set<string>();
  const readmes = new Set<string>();
  for (const w of list(field(skills, 'written'))) {
    const id = field(w, 'id');
    if (typeof id !== 'string' || !isSkillPathId(id)) continue;
    const slugs = strings(field(w, 'subSkillSlugs'));
    for (const dir of filterCatalogSkillDirs(strings(field(w, 'mirroredDirs')))) {
      readmes.add(`${dir}/README.md`);
      files.add(`${dir}/${id}/SKILL.md`);
      for (const slug of slugs) files.add(`${dir}/${id}/sub-skills/${slug}.md`);
    }
  }

  const repaired = strings(field(repair?.output, 'repaired')).filter(isSkillPathId);
  let repairDirs: string[] = [];
  if (repaired.length > 0) {
    const targets = filterCatalogSkillDirs(strings(field(repair?.detect, 'skillTargetDirs')));
    repairDirs = Array.isArray(field(repair?.detect, 'skillTargetDirs'))
      ? targets
      : [DEFAULT_SKILLS_DIR];
    for (const dir of repairDirs) {
      readmes.add(`${dir}/README.md`);
      for (const id of repaired) {
        const slugs = strings(field(field(repair?.output, 'repairedSubSkillSlugs'), id));
        files.add(`${dir}/${id}/SKILL.md`);
        for (const s of slugs) files.add(`${dir}/${id}/sub-skills/${s}.md`);
      }
    }
  }
  return { files: [...files], readmes: [...readmes], repairDirs, repaired };
}

/** The `SKILL.md` paths 12-post-onboarding's commit will hold, by which the index lists skills:
 *  what HEAD tracks and what this task's 09_5 and 09_5b runs wrote. A skill of the person's that is
 *  neither would be linked by the committed index and missing from the commit. Null where the commit
 *  takes the whole tree (no usable repository) or HEAD gave no answer: every skill on disk. */
export async function indexableSkillFiles(
  ctx: StepContext,
  dirs: readonly string[],
  repaired: readonly string[],
): Promise<Set<string> | null> {
  if ((await gitWorkspaceStatus(ctx.repoPath)) !== 'ok') return null;
  const roots = literal(dirs.map((dir) => `${dir}/`));
  const tree = await gitRun(ctx.repoPath, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    'HEAD',
    '--',
    ...roots,
  ]);
  if (gitGaveNoAnswer(tree)) return null;
  // A repository with no commit yet tracks nothing.
  const files = new Set(tree.code === 0 ? tree.stdout.split('\0') : []);
  const generated = await loadPreviousStepOutput(ctx.db, ctx.taskId, '09_5-skill-generation');
  for (const rel of writtenSkillPaths(generated?.output, null).files) files.add(rel);
  const recorded = await loadSkillWrites(ctx.db, ctx.taskId).catch((err) => {
    ctx.logger.warn({ err }, 'earlier skill writes could not be read for the index');
    return [];
  });
  for (const { id, dirs: written } of recorded) {
    for (const dir of written) files.add(`${dir}/${id}/SKILL.md`);
  }
  // This run's own, whether or not their record landed.
  for (const dir of dirs) for (const id of repaired) files.add(`${dir}/${id}/SKILL.md`);
  return files;
}

/** The repair clears a skill's whole directory, so every file HEAD tracks under it that is gone
 *  from the disk was dropped by it, whichever step wrote it. Not one the latest write lists: that
 *  one was deleted since. `strict` is for a caller that knows there is a HEAD, so a listing git
 *  refuses is a failure rather than an empty tree; `filesystemAnchor` is a worktree's repository. */
export async function collectRepairRemovals(
  repoPath: string,
  skillRoots: ReadonlySet<string>,
  plan: StagePlan,
  written: ReadonlySet<string>,
  options: { filesystemAnchor?: string; strict?: boolean } = {},
): Promise<void> {
  const anchor = options.filesystemAnchor ?? repoPath;
  for (const root of skillRoots) {
    const tree = await gitRun(repoPath, [
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      'HEAD',
      '--',
      ...literal([`${root}/`]),
    ]);
    if (gitGaveNoAnswer(tree)) {
      throw new Error(`could not list ${root} in HEAD: git gave no answer`);
    }
    if (tree.code !== 0) {
      if (options.strict) {
        throw new ToolOutputError(`git tracked paths read failed: ${tree.stderr || tree.stdout}`);
      }
      continue;
    }
    for (const srcRel of tree.stdout.split('\0')) {
      const src = repoRel(srcRel);
      if (src === null || !src.startsWith(`${root}/`) || written.has(src)) continue;
      const found = await lstatNoFollow(anchor, relUnder(anchor, path.join(repoPath, src)), {
        strict: options.strict,
        rethrow: RESOURCE_LIMITS,
      });
      if (found === null) plan.remove.push(src);
    }
  }
}

/** The pages an earlier onboarding of the repository recorded writing, or one of its 09_3 runs
 *  changed and apply never recorded, that this run's KB index links: without them the committed
 *  index would dangle. */
async function collectEarlierPages(
  repoPath: string,
  db: Database,
  taskId: string,
  add: Set<string>,
  warnings: string[],
  evidence: StageEvidence,
): Promise<void> {
  const index = await readTextNoFollow(repoPath, `${KB_DIR}/INDEX.md`);
  if (index === null) return;
  const lines = index.split('\n');
  const baselines = await loadEarlierKbReviewBaselines(db, taskId);
  // Only what those runs wrote: a page one removed stays as HEAD has it.
  const reviewed = (await readReviewPages(repoPath, db, baselines, add, warnings, evidence)).add;
  const pages: string[] = [];
  for (const rel of [...rels(await loadEarlierKbAdds(db, taskId)), ...rels(reviewed)]) {
    if (!rel.startsWith(`${KB_DIR}/`)) continue;
    const page = rel.slice(KB_DIR.length + 1);
    const safe = sanitizeKbRelPath(page);
    if (!safe.ok || safe.normalized !== page || page === 'INDEX.md') continue;
    if (!lines.some((line) => line.startsWith(kbIndexLine(page, '')))) continue;
    const entry = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
    if (entry?.kind !== 'file') continue;
    add.add(rel);
    pages.push(rel);
  }
  if (pages.length === 0) return;
  const recorded = await loadEarlierCommitBytes(db, taskId);
  for (const rel of pages) {
    const left = recorded.get(rel);
    if (left) evidence.earlier.set(rel, left);
  }
}

export interface ReviewRun {
  /** The KB pages and hashes when the run was dispatched. */
  baseline: Record<string, string>;
  /** When the run was live, in epoch ms; null when the worker did not measure its end. */
  window: { from: number; to: number } | null;
  exitCode: number | null;
  errorMessage: string | null;
}

/** Adds to `movedTo` the moves a task's KB write records name. */
function addRecordedMoves(
  movedTo: Map<string, string[]>,
  { moved, over }: { moved: readonly PageMove[]; over: readonly PageMove[] },
): void {
  for (const [moves, record] of [
    [moved, addMove],
    [over, addSwap],
  ] as const) {
    for (const move of moves) {
      const from = repoRel(move.from);
      const to = repoRel(move.to);
      if (from !== null && to !== null) record(movedTo, from, to);
    }
  }
}

/** Whether a file time falls in a run's window. The window's ends are whole milliseconds and a
 *  file time is not, so a write made in the end's own millisecond is inside it. */
function stampedWithin(at: number, window: { from: number; to: number }): boolean {
  return at >= window.from && Math.floor(at) <= window.to;
}

/** The KB pages a 09_3 agent run changed, for a run that failed or was cancelled before apply
 *  could record them: a page that differs from the run's baseline and was last written while the
 *  run was live. Only a run whose end the worker measured (`durationMs`) has a window: a restart
 *  stamps `endedAt` at boot, so it would take in edits made while the worker was down. A deleted
 *  page has no write time: it is taken from a failed run only when the next dispatch's baseline
 *  already lacks it, which narrows the deletion to the time before that dispatch, and nothing says
 *  it was moved: no page that baseline changed holds its bytes, the run wrote every changed page
 *  still standing as that baseline saw it, and one edited since is committed too. A rename keeps
 *  the write time, so it is read from the change time of the new name, or of a directory above it:
 *  the bytes of a baseline name that no longer holds them (gone, or written over), under a name
 *  that did not. A page an earlier run renamed is read back through the baselines, and every name
 *  it had that is gone and Haive's (in `add`, or tracked in HEAD) is removed. `runs` are oldest first, `add` holds every
 *  other write, since the conditions above read it, and only what these runs add and remove is
 *  returned. `found` is filled with every page a window proves a run left, and where pages moved. */
export function decideReviewPages({
  runs,
  current,
  times,
  add,
  tracked,
  found,
}: {
  runs: readonly ReviewRun[];
  current: Record<string, string>;
  times: Record<string, { mtimeMs: number; ctimeMs: number }>;
  add: ReadonlySet<string>;
  tracked: ReadonlySet<string>;
  /** `removed` takes only what failed runs did: a successful one's apply records its removals. */
  found?: { written: Set<string>; movedTo: Map<string, string[]>; removed?: Set<string> };
}): { add: string[]; remove: string[] } {
  const added = new Set(add);
  const remove = new Set<string>();
  const renamed = new Set<string>();
  const written = found?.written ?? new Set<string>();
  const movedTo = found?.movedTo ?? new Map<string, string[]>();
  const stampedIn = (
    window: { from: number; to: number },
    rel: string,
    stamp: 'mtimeMs' | 'ctimeMs',
  ): boolean => {
    const at = times[rel]?.[stamp];
    return at !== undefined && stampedWithin(at, window);
  };
  // A renamed directory's pages keep their own times.
  const movedIn = (window: { from: number; to: number }, rel: string): boolean => {
    let at = rel;
    do {
      if (stampedIn(window, at, 'ctimeMs')) return true;
      at = path.posix.dirname(at);
    } while (at.startsWith(`${KB_DIR}/`));
    return false;
  };
  const owned = (rel: string): boolean => added.has(rel) || tracked.has(rel);
  /** `name`, and the names those bytes had at earlier dispatches. */
  const namesBefore = (run: number, name: string, hash: string): string[] => {
    const names = [name];
    for (let i = run - 1; i >= 0; i -= 1) {
      const { baseline } = runs[i]!;
      const next = runs[i + 1]!.baseline;
      const latest = names.at(-1)!;
      if (baseline[latest] === hash || next[latest] !== hash) continue;
      const older = Object.keys(baseline)
        .sort()
        .find((rel) => baseline[rel] === hash && next[rel] !== hash && !(rel in current));
      if (older !== undefined) names.push(older);
    }
    return names;
  };
  const failed = ({ exitCode, errorMessage }: ReviewRun): boolean =>
    exitCode !== 0 || !!errorMessage;
  const moveAway = (run: number, names: readonly string[], to: string): void => {
    for (const old of names) {
      if (!owned(old)) continue;
      // Written over rather than gone: a swap, or a page displaced to another name.
      if (old in current) addSwap(movedTo, old, to);
      else {
        remove.add(old);
        addMove(movedTo, old, to);
        if (failed(runs[run]!)) found?.removed?.add(old);
      }
    }
  };
  for (const [run, { baseline, window }] of runs.entries()) {
    if (!window) continue;
    for (const [rel, hash] of Object.entries(current)) {
      const was = baseline[rel];
      if (was === hash || !stampedIn(window, rel, 'mtimeMs')) continue;
      added.add(rel);
      written.add(rel);
      // Renamed by an earlier run, edited by this one.
      if (was !== undefined) moveAway(run, namesBefore(run, rel, was), rel);
    }
    // Names that no longer hold those bytes: deleted, or written over.
    const gone = Object.keys(baseline)
      .filter((rel) => current[rel] !== baseline[rel])
      .sort();
    for (const rel of Object.keys(current).sort()) {
      const hash = current[rel]!;
      if (baseline[rel] === hash || !movedIn(window, rel)) continue;
      const at = gone.findIndex(
        (old) => baseline[old] === hash && namesBefore(run, old, hash).some(owned),
      );
      if (at < 0) continue;
      const names = namesBefore(run, gone.splice(at, 1)[0]!, hash);
      added.add(rel);
      written.add(rel);
      renamed.add(rel);
      moveAway(run, names, rel);
    }
  }
  for (const [i, run] of runs.entries()) {
    const { baseline, window } = run;
    // Only a failed run: apply records a successful one's deletions, and where apply never ran
    // one is missed rather than guessed.
    const next = runs[i + 1]?.baseline;
    if (!window || !next || !failed(run)) continue;
    const moved = new Set(Object.entries(next).flatMap(([r, h]) => (baseline[r] === h ? [] : [h])));
    // A page changed before the next dispatch that the run did not write may be where a removed
    // one went, edited since the move (a move keeps its write time). One edited since that
    // dispatch keeps no write time from the run either, so the removal waits for it to be
    // committed.
    let unexplained = false;
    const since: string[] = [];
    for (const [rel, hash] of Object.entries(next)) {
      if (baseline[rel] === hash) continue;
      // One gone or renamed since may hold it too: the removal waits for where that one went.
      if (
        rel in current &&
        !renamed.has(rel) &&
        !(current[rel] === hash ? stampedIn(window, rel, 'mtimeMs') : added.has(rel))
      ) {
        unexplained = true;
        break;
      }
      since.push(rel);
    }
    if (unexplained) continue;
    for (const [rel, hash] of Object.entries(baseline)) {
      if (rel in next || moved.has(hash)) continue;
      remove.add(rel);
      found?.removed?.add(rel);
      for (const to of since) addMove(movedTo, rel, to);
    }
  }
  return { add: [...added].filter((rel) => !add.has(rel)), remove: [...remove] };
}

/** The write and change times of the pages, and of the KB directories above them. */
async function kbTimes(
  repoPath: string,
  pages: readonly string[],
): Promise<Record<string, { mtimeMs: number; ctimeMs: number }>> {
  const times: Record<string, { mtimeMs: number; ctimeMs: number }> = {};
  for (const page of pages) {
    let rel = page;
    do {
      if (!(rel in times)) {
        const entry = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
        if (entry) times[rel] = { mtimeMs: entry.stats.mtimeMs, ctimeMs: entry.stats.ctimeMs };
      }
      rel = path.posix.dirname(rel);
    } while (rel.startsWith(`${KB_DIR}/`));
  }
  return times;
}

/** The bytes at `rel`, or null when it was written again after `mtimeMs` was read. */
async function bytesAsStamped(
  repoPath: string,
  rel: string,
  mtimeMs: number,
): Promise<CommitBytes | null> {
  const left = await readCommitBytes(repoPath, rel);
  const entry = await lstatNoFollow(repoPath, rel, { rethrow: RESOURCE_LIMITS });
  return entry?.stats.mtimeMs === mtimeMs ? left : null;
}

/** Reads what `decideReviewPages` needs and gives its answer for the runs of `baselines`: nothing,
 *  with a warning, when the runs or the knowledge base cannot be read. What a run's window proves
 *  it left, and where pages moved, go into `evidence`. */
async function readReviewPages(
  repoPath: string,
  db: Database,
  baselines: KbReviewBaseline[],
  add: ReadonlySet<string>,
  warnings: string[],
  evidence: StageEvidence,
): Promise<{ add: string[]; remove: string[] }> {
  let decided = { add: [] as string[], remove: [] as string[] };
  if (baselines.length === 0) return decided;
  try {
    const invocations = await db
      .select({
        id: schema.cliInvocations.id,
        startedAt: schema.cliInvocations.startedAt,
        endedAt: schema.cliInvocations.endedAt,
        durationMs: schema.cliInvocations.durationMs,
        exitCode: schema.cliInvocations.exitCode,
        errorMessage: schema.cliInvocations.errorMessage,
      })
      .from(schema.cliInvocations)
      .where(
        inArray(
          schema.cliInvocations.id,
          baselines.map((b) => b.invocationId),
        ),
      );
    const current = await snapshotKnowledgeBase(repoPath);
    const times = await kbTimes(repoPath, Object.keys(current));
    const tree = await gitRun(repoPath, [
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      'HEAD',
      '--',
      KB_DIR,
    ]);
    if (gitGaveNoAnswer(tree)) {
      throw new Error(`could not list ${KB_DIR} in HEAD: git gave no answer`);
    }
    const runs = baselines.map(({ invocationId, baseline }) => {
      const run = invocations.find((r) => r.id === invocationId);
      const from = run?.startedAt;
      const to = run?.endedAt;
      return {
        baseline,
        window:
          run && from && to && run.durationMs !== null
            ? { from: from.getTime(), to: to.getTime() }
            : null,
        exitCode: run?.exitCode ?? null,
        errorMessage: run?.errorMessage ?? null,
      };
    });
    const found = {
      written: new Set<string>(),
      movedTo: evidence.movedTo,
      removed: evidence.removed,
    };
    decided = decideReviewPages({
      runs,
      current,
      times,
      add,
      tracked: new Set(tree.code === 0 ? tree.stdout.split('\0') : []),
      found,
    });
    const stamped = new Map(
      [...found.written].flatMap((rel) => (times[rel] ? [[rel, times[rel].mtimeMs]] : [])),
    );
    // The index is in no baseline: a write in a run's window is read from its time alone.
    const index = `${KB_DIR}/INDEX.md`;
    const at = (await lstatNoFollow(repoPath, index, { rethrow: RESOURCE_LIMITS }))?.stats.mtimeMs;
    if (at !== undefined && runs.some((r) => r.window && stampedWithin(at, r.window)))
      stamped.set(index, at);
    for (const [rel, mtimeMs] of stamped) {
      const left = await bytesAsStamped(repoPath, rel, mtimeMs);
      if (left) evidence.proven.set(rel, left);
    }
  } catch (err) {
    warnings.push(`knowledge base review edits were not checked: ${safeErrorMessage(err)}`);
  }
  return decided;
}

/** Merges what this task's own 09_3 runs changed into `add` and `remove`. Called after every other
 *  write is in `add`. */
async function collectReviewPages(
  repoPath: string,
  db: Database,
  taskId: string,
  add: Set<string>,
  remove: Set<string>,
  warnings: string[],
  evidence: StageEvidence,
): Promise<void> {
  const baselines = await loadKbReviewBaselines(db, taskId);
  const decided = await readReviewPages(repoPath, db, baselines, add, warnings, evidence);
  for (const rel of decided.add) add.add(rel);
  for (const rel of decided.remove) remove.add(rel);
}

/** The paths this task's own onboarding steps recorded writing or removing, plus the pages of an
 *  earlier onboarding that the KB index links. A directory is never named: a person's untracked or
 *  ignored file beside Haive's is not in any record. */
export async function collectOnboardingStagePaths(
  repoPath: string,
  db: Database,
  taskId: string,
  warnings: string[] = [],
  evidence: StageEvidence = newStageEvidence(),
): Promise<StagePlan> {
  const add = new Set<string>();
  const remove = new Set<string>();
  const stepOutput = async (stepId: string) =>
    (await loadPreviousStepOutput(db, taskId, stepId))?.output ?? null;

  const ripgrep = repoRel(field(await stepOutput('01_5-ripgrep-config'), 'path'));
  if (ripgrep !== null) add.add(ripgrep);

  const generated = await stepOutput('07-generate-files');
  const quarantineReadmes = new Set<string>();
  const movedReadmes = new Set<string>();
  // Also what an earlier run moved before a Retry nulled its output.
  const agentMoves = await loadAgentMoves(db, taskId);
  for (const q of [...list(field(generated, 'quarantinedAgentFiles')), ...agentMoves.moved]) {
    const from = repoRel(field(q, 'from'));
    const to = repoRel(field(q, 'to'));
    if (from === null || to === null) continue;
    const readme = `${path.posix.dirname(to)}/README.md`;
    quarantineReadmes.add(readme);
    // A definition git never tracked is the person's file, so its move is theirs to commit.
    if (!(await inHead(repoPath, from))) continue;
    add.add(to);
    remove.add(from);
    addMove(evidence.movedTo, from, to);
    evidence.removed.add(from);
    movedReadmes.add(readme);
  }
  for (const rel of [...rels(field(generated, 'wroteFiles')), ...rels(agentMoves.wrote)]) {
    if (!quarantineReadmes.has(rel) || movedReadmes.has(rel)) add.add(rel);
  }

  for (const rel of rels(field(generated, 'alreadyCurrent'))) add.add(rel);

  const knowledge = await stepOutput('08-knowledge-acquisition');
  if (knowledge) {
    add.add(`${KB_DIR}/INDEX.md`);
    for (const w of list(field(knowledge, 'written'))) {
      const filePath = field(w, 'filePath');
      if (typeof filePath !== 'string' || filePath.startsWith(GLOBAL_KB_FILE_PATH_PREFIX)) continue;
      try {
        add.add(relUnder(repoPath, filePath));
      } catch {
        continue;
      }
    }
    for (const rel of rels(field(knowledge, 'removedPaths'))) remove.add(rel);
    for (const merged of strings(field(knowledge, 'mergedRemoved'))) {
      const safe = sanitizeKbRelPath(merged);
      if (safe.ok) remove.add(`${KB_DIR}/${safe.normalized}`);
    }
  }

  // Also what an earlier run wrote or removed before a Retry nulled its output.
  const recorded = await loadKbWrites(db, taskId);
  for (const rel of rels(recorded.add)) add.add(rel);
  for (const rel of rels(recorded.remove)) remove.add(rel);
  addRecordedMoves(evidence.movedTo, recorded);
  if (knowledge) await collectEarlierPages(repoPath, db, taskId, add, warnings, evidence);

  const review = await stepOutput('09_3-qa-review');
  for (const w of list(field(review, 'kbWritten'))) {
    const rel = field(w, 'relPath');
    const safe = typeof rel === 'string' ? sanitizeKbRelPath(rel) : null;
    if (safe?.ok) add.add(`${KB_DIR}/${safe.normalized}`);
  }
  await collectReviewPages(repoPath, db, taskId, add, remove, warnings, evidence);
  // The records' order decides over what the pages show now.
  for (const rel of rels(recorded.rewritten)) evidence.removed.delete(rel);
  for (const rel of rels(recorded.dropped)) evidence.removed.add(rel);

  const skills = await stepOutput('09_5-skill-generation');
  const repair = await loadPreviousStepOutput(db, taskId, '09_5b-skill-repair');
  const written = writtenSkillPaths(skills, repair);
  for (const rel of [...written.files, ...written.readmes]) add.add(rel);
  const repairRoots = new Set<string>();
  for (const dir of written.repairDirs) {
    for (const id of written.repaired) repairRoots.add(`${dir}/${id}`);
  }

  // Also what an earlier run of 09_5 or 09_5b wrote before a Retry nulled its output.
  const latest = new Map<string, string[]>();
  for (const record of await loadSkillWrites(db, taskId)) {
    const { id } = record;
    if (!isSkillPathId(id)) continue;
    for (const dir of filterCatalogSkillDirs(strings(record.dirs))) {
      add.add(`${dir}/README.md`);
      const root = `${dir}/${id}`;
      // A write cut short retires nothing: what it did not reach is still as listed before.
      const kept = record.partial ? (latest.get(root) ?? []) : [];
      latest.set(root, [...new Set([...kept, ...strings(record.slugs)])]);
      if (record.repaired) repairRoots.add(root);
    }
  }
  const latestFiles = new Map(
    [...latest].map(([root, slugs]) => [
      root,
      [`${root}/SKILL.md`, ...slugs.map((slug) => `${root}/sub-skills/${slug}.md`)],
    ]),
  );
  const listed = new Set([...latestFiles.values()].flat());
  for (const rel of listed) add.add(rel);

  // A skill file a person edited since Haive wrote it, and a skills README that is not Haive's,
  // stay theirs to commit.
  let skillHashes: ReturnType<typeof loadHaiveSkillHashes> | undefined;
  let readmeHashes: ReturnType<typeof loadHaiveReadmeHashes> | undefined;
  const knownReadmes = () => (readmeHashes ??= loadHaiveReadmeHashes(db, taskId));
  const leftOut: string[] = [];
  for (const rel of [...add]) {
    const dir = path.posix.dirname(rel);
    const isIndex =
      path.posix.basename(rel) === 'README.md' && filterCatalogSkillDirs([dir]).length > 0;
    const theirs = isIndex
      ? !(await mayReplaceReadme(repoPath, dir, null, knownReadmes))
      : skillFileKey(rel) !== null &&
        (await isEditedSkillFile(
          repoPath,
          rel,
          await (skillHashes ??= loadHaiveSkillHashes(db, taskId)),
        ));
    if (theirs && add.delete(rel)) leftOut.push(rel);
  }
  if (leftOut.length > 0) {
    const more = leftOut.length > 10 ? ` (+${leftOut.length - 10} more)` : '';
    warnings.push(
      `Left out of the commit, since Haive did not write what they hold: ${leftOut
        .slice(0, 10)
        .join(', ')}${more}. If the change is yours, commit it yourself.`,
    );
  }

  // Ids and slugs above are interpolated into paths, so the finished ones are checked once more.
  const clean = (paths: Set<string>): string[] => [...paths].filter((p) => repoRel(p) === p);
  const plan = { add: clean(add), remove: clean(remove) };
  if (knowledge) await collectLegacyMoves(repoPath, plan, evidence);
  await collectRepairRemovals(repoPath, repairRoots, plan, listed);
  // What a repair dropped from a skill went into what it wrote there.
  for (const root of repairRoots) {
    const under = (paths: readonly string[]) => paths.filter((p) => p.startsWith(`${root}/`));
    // The record's list where there is one: an output also names files the repair removed.
    const written = latestFiles.get(root) ?? under(plan.add);
    for (const from of under(plan.remove)) {
      for (const to of written) addMove(evidence.movedTo, from, to);
    }
  }
  return plan;
}

/** Pathspecs that match the names given and nothing wider. */
export function literal(paths: readonly string[]): string[] {
  return paths.map((p) => `:(literal)${p}`);
}

/** Add `add` (forced: a curated deliverable may sit under an excluded or ignored path) and drop
 *  `remove` from the index. A path git never tracked is skipped. */
export async function stageNamed(
  repoPath: string,
  add: readonly string[],
  remove: readonly string[],
  env?: NodeJS.ProcessEnv,
  options: { filesystemAnchor?: string; gitCwd?: string } = {},
): Promise<void> {
  const anchor = options.filesystemAnchor ?? repoPath;
  // Only a file or a link is named: a directory standing at a recorded path would be added whole.
  const files: string[] = [];
  for (const rel of add) {
    if (isProjectStateJournalPath(toSafeRel(rel))) continue;
    const entry = await lstatNoFollow(anchor, relUnder(anchor, path.join(repoPath, rel)), {
      strict: options.filesystemAnchor !== undefined,
      rethrow: RESOURCE_LIMITS,
    });
    if (entry && (entry.kind === 'file' || entry.kind === 'symlink')) files.push(rel);
  }
  if (files.length > 0) {
    await gitExec(['add', '-f', '--', ...literal(files)], {
      cwd: options.gitCwd ?? repoPath,
      env,
      maxBuffer: GIT_MAX_BUFFER,
    });
  }
  if (remove.length > 0) {
    await gitExec(['rm', '--cached', '--ignore-unmatch', '-q', '--', ...literal(remove)], {
      cwd: options.gitCwd ?? repoPath,
      env,
      maxBuffer: GIT_MAX_BUFFER,
    });
  }
}

/** The paths the index changes against HEAD: those among `only`, or every one without it. */
export async function stagedChanges(
  repoPath: string,
  only?: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const { stdout } = await gitExec(
    [
      'diff',
      '--cached',
      '--no-renames',
      '--name-only',
      '-z',
      ...(only ? ['--', ...literal(only)] : []),
    ],
    { cwd: repoPath, env, maxBuffer: GIT_MAX_BUFFER },
  );
  const changed = stdout.split('\0').filter((s) => s.length > 0);
  if (!only) return changed;
  // A pathspec reaches into a directory standing at a named path; only the names themselves count.
  const named = new Set(only);
  return changed.filter((p) => named.has(p));
}

/** Compare only exact owned names with a captured commit, never an implicit, moving HEAD. */
async function staleIndexPaths(
  run: (args: string[]) => Promise<{ stdout: string }>,
  head: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const named = new Set(paths);
  const listed = await run([
    'diff-index',
    '--cached',
    '--name-only',
    '--no-renames',
    '-z',
    head,
    '--',
    ...literal(paths),
  ]);
  // A pathspec also reaches below a name that became a directory. Those children are not owned.
  return listed.stdout.split('\0').filter((p) => named.has(p));
}

/** Stage `add` and `remove` into a private index built from HEAD and commit what that changes among
 *  those names. The real index is never read for them, so a blob another writer stages there in the
 *  meantime cannot enter the commit; afterwards the real index agrees with HEAD for the committed
 *  names only, and keeps whatever else the person staged. Returns the committed names. */
/** Set exactly the real-index entries of `paths` to the commit's, never a pathspec that would reach
 *  what the person staged under a name that is now a directory. */
async function syncRealIndex(
  run: (args: string[]) => Promise<{ stdout: string }>,
  commit: string,
  paths: readonly string[],
): Promise<void> {
  // Another writer may have committed on top since; sync to the HEAD that is current, never behind it.
  const readHead = async () =>
    (await run(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim();
  const head = await readHead();
  if (head !== commit) {
    const descends = await run(['merge-base', '--is-ancestor', commit, head]).then(
      () => true,
      () => false,
    );
    if (!descends) return;
  }
  const listed = await run(['ls-tree', '-z', head, '--', ...literal(paths)]);
  const entries = new Map<string, string>();
  for (const line of listed.stdout.split('\0')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , oid] = line.slice(0, tab).split(' ');
    entries.set(line.slice(tab + 1), `${mode},${oid}`);
  }
  const kept = paths.filter((p) => entries.has(p));
  const gone = paths.filter((p) => !entries.has(p));
  if (kept.length > 0) {
    await run([
      'update-index',
      '--add',
      ...kept.flatMap((p) => ['--cacheinfo', `${entries.get(p)},${p}`]),
    ]);
  }
  if (gone.length > 0) await run(['update-index', '--force-remove', '--', ...gone]);
  if ((await readHead()) !== head) throw new Error('HEAD moved while the index was synced');
}

/** The names among `names` staged as something other than git's form of the bytes their check
 *  passed on, so saved since. Where the index already holds CRLF, git stages the bytes as they are. */
export async function savedSinceCheck(
  repoPath: string,
  names: readonly string[],
  checked: ReadonlyMap<string, Buffer>,
  index: { GIT_INDEX_FILE: string },
): Promise<string[]> {
  const verify = names.filter((rel) => checked.has(rel));
  if (verify.length === 0) return [];
  const { stdout } = await gitExec(['ls-files', '-s', '-z', '--', ...literal(verify)], {
    cwd: repoPath,
    env: index,
    maxBuffer: GIT_MAX_BUFFER,
  });
  const saved: string[] = [];
  for (const line of stdout.split('\0')) {
    const tab = line.indexOf('\t');
    const rel = line.slice(tab + 1);
    const bytes = tab < 0 ? undefined : checked.get(rel);
    if (!bytes) continue;
    const oid = line.split(' ')[1]!;
    const asIs = createHash(oid.length === 64 ? 'sha256' : 'sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');
    if (asIs === oid) continue;
    const converted = await gitRun(repoPath, ['hash-object', `--path=${rel}`, '--stdin'], index, {
      input: bytes,
    });
    if (converted.code !== 0) {
      throw new ToolOutputError(`could not hash ${rel}: ${converted.stderr.trim()}`);
    }
    if (converted.stdout.trim() !== oid) saved.push(rel);
  }
  return saved;
}

export async function commitRecorded(
  repoPath: string,
  plan: StagePlan,
  message: string,
  env: NodeJS.ProcessEnv,
  warnings?: string[],
  onCommitted?: (sha: string) => void,
  options: {
    /** A contained worktree keeps filesystem traversal rooted at its repository. */
    filesystemAnchor?: string;
    /** Held-directory cwd for Git, kept open by the caller through this operation. */
    gitCwd?: string;
    expectedHead?: string;
    /** Names to put back to the parent's entry once staged: git reads each file again after any
     *  check made on it. */
    putBack?: (index: { GIT_INDEX_FILE: string }) => Promise<string[]>;
    repairUnchangedIndex?: boolean;
    waitForIndexRetry?: (ms: number) => Promise<void>;
  } = {},
): Promise<string[]> {
  const anchor = options.filesystemAnchor ?? repoPath;
  const cwd = options.gitCwd ?? repoPath;
  const run = (args: string[], extra?: NodeJS.ProcessEnv) =>
    gitExec(args, { cwd, env: { ...env, ...extra }, maxBuffer: GIT_MAX_BUFFER });
  const waitForIndexRetry =
    options.waitForIndexRetry ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryIndexSync = async (sync: () => Promise<void>): Promise<boolean> => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt > 0) await waitForIndexRetry(100 * 2 ** attempt);
      if (
        await sync().then(
          () => true,
          () => false,
        )
      )
        return true;
    }
    return false;
  };
  let open: string | null;
  try {
    open = await gitOperationMarker(repoPath, anchor, cwd);
  } catch (err) {
    if (!(err instanceof GitOperationUnreadableError)) throw err;
    throw new Error(`could not check for a ${gitOperationWord(err.entry)}: ${err.message}`, {
      cause: err,
    });
  }
  if (open !== null)
    throw new Error(`cannot do a partial commit during a ${gitOperationWord(open)}`);
  const head = await gitRun(cwd, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  if (head.code !== 0 && head.code !== 1) {
    throw new ToolOutputError(
      `could not read HEAD before partial commit: ${(head.stderr || head.stdout).trim()} (git exited ${head.code})`,
    );
  }
  const parent = head.code === 0 ? head.stdout.trim() : '';
  if (options.expectedHead !== undefined && parent !== options.expectedHead)
    throw new Error('HEAD changed before the commit was made');
  const indexFile = path.join(tmpdir(), `${randomUUID()}.index`);
  const temp = { GIT_INDEX_FILE: indexFile };
  try {
    if (parent !== '') await run(['read-tree', parent], temp);
    await stageNamed(repoPath, plan.add, plan.remove, { ...env, ...temp }, options);
    // A name that became a directory after its check is added whole; put whatever lies under it back.
    const named = new Set([...plan.add, ...plan.remove]);
    const listed = await run(['ls-files', '-z', '--', ...literal([...named])], temp);
    const children = listed.stdout.split('\0').filter((p) => p.length > 0 && !named.has(p));
    const turned = [...named].filter((n) => children.some((c) => c.startsWith(`${n}/`)));
    // A removal recreated after its check would be committed as a deletion; keep HEAD's entry instead.
    const recreated: string[] = [];
    for (const rel of plan.remove) {
      if (
        (await lstatNoFollow(anchor, relUnder(anchor, path.join(repoPath, rel)), {
          strict: options.filesystemAnchor !== undefined,
          rethrow: RESOURCE_LIMITS,
        })) !== null
      )
        recreated.push(rel);
    }
    const refused = (await options.putBack?.(temp)) ?? [];
    const strays = [...children, ...turned, ...recreated, ...refused];
    if (strays.length > 0) {
      await run(
        parent !== ''
          ? ['reset', '-q', parent, '--', ...literal(strays)]
          : ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...literal(strays)],
        temp,
      );
    }
    const changed = await stagedChanges(cwd, [...named], {
      ...env,
      ...temp,
    });
    if (changed.length === 0) {
      // A prior commit may have landed while the real index was locked. Repair its named
      // entries on a repeat too, without creating a commit or touching unrelated staged work.
      if (options.repairUnchangedIndex && parent !== '') {
        // Only inspect the real index here. An already-clean no-op needs no index lock.
        // A pathspec reaches into a directory standing at a named path (and, with none, into
        // everything staged); only the names themselves are repaired, never what the person staged.
        const stale = await staleIndexPaths(run, parent, [...named]);
        if (stale.length === 0) return [];
        const synced = await retryIndexSync(() => syncRealIndex(run, parent, stale));
        if (!synced)
          warnings?.push(
            `the git index could not be synced for ${stale.length} paths: ${stale.slice(0, 10).join(', ')}`,
          );
      }
      return [];
    }
    const tree = (await run(['write-tree'], temp)).stdout.trim();
    const cleaned = await cleanCommitMessage(cwd, message);
    const commit = (
      await run(['commit-tree', tree, ...(parent !== '' ? ['-p', parent] : []), '-m', cleaned])
    ).stdout.trim();
    const subject = cleaned.split('\n')[0]!;
    await run(['update-ref', '-m', `commit: ${subject}`, 'HEAD', commit, parent]);
    onCommitted?.(commit);
    // The commit has landed; a real index another writer holds locked is retried, then reported.
    const synced = await retryIndexSync(() => syncRealIndex(run, commit, changed));
    if (!synced) {
      warnings?.push(
        `committed, but the git index could not be synced (locked, or HEAD kept moving), so these files may show as staged changes until you run \`git reset -- <file>\`: ${changed.length} paths: ${changed.slice(0, 10).join(', ')}`,
      );
    }
    if (options.repairUnchangedIndex) {
      // An unrepairable stale name must never block the names this Save just committed.
      const committed = new Set(changed);
      let stale: string[] = [];
      const repaired = await retryIndexSync(async () => {
        // Recompute against the held commit; syncRealIndex follows newer descendant HEADs.
        stale = (await staleIndexPaths(run, commit, [...named])).filter((p) => !committed.has(p));
        if (stale.length > 0) await syncRealIndex(run, commit, stale);
      });
      if (!repaired)
        warnings?.push(
          `committed, but the git index could not be checked or synced for other owned paths: ${stale.length} paths: ${stale.slice(0, 10).join(', ')}`,
        );
    }
    return changed;
  } finally {
    await rm(indexFile, { force: true });
  }
}
