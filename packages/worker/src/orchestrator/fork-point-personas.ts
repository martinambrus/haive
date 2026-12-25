/**
 * Persona bodies for the seats that JUDGE a change, read from the commit the task branched from.
 *
 * A reviewer's persona is a repository file, and the change under review is written in the same
 * repository: an implementer that rewrites `.claude/agents/peer-reviewer.md` would steer the review
 * of its own diff. So these seats take the persona from the fork point, by object id, the way
 * `_dependency-policy.ts` reads ownership (it resolves through `resolveForkPoint`). Nothing here
 * reads the working tree, and nothing falls back to it: a fork point that cannot be established, a
 * persona that is absent there, a link, an oversize file or a masked path all mean "no persona",
 * and the prompt keeps its embedded protocol.
 * A prompt step that judges the change has no embedded protocol to fall back on:
 * `readForkPointTemplatePersonas` reads the same way and FAILS on each of those instead.
 */
import { logger } from '@haive/shared';
import { isBranchName } from '@haive/shared/git-args';
import { PERSONA_ID_PATTERN_SOURCE } from '@haive/shared/modularity';
import { readGitBlobs } from '../repo/git-blobs.js';
import { gitRun, type GitRunResult } from '../repo/git-exec.js';
import type { ForkBase } from '../repo/task-worktree.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import {
  secretMaskDeniesPath,
  type SecretMaskPolicy,
} from '../queues/cli-exec/secret-mask-policy.js';
import { parseAgentFile } from '../step-engine/steps/workflow/_agent-loader.js';
import {
  MAX_PERSONA_BODY_BYTES,
  personaFromText,
  pickTemplatePersonas,
  templatePersonaCandidates,
  templatePersonaFailure,
  type PersonaBodiesResult,
  type PersonaFileOutcome,
  type PersonaFormat,
  type TemplatePersonasResult,
} from './agent-isolation.js';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PERSONA_ID = new RegExp(`^${PERSONA_ID_PATTERN_SOURCE}$`);
/** One `git ls-tree -z -l` record: mode, type, object id, size (`-` for a tree), a tab, the path. */
const LS_TREE_RECORD =
  /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)\t([^\0]*)$/;
/** A regular file. Mode 120000 is a link and 160000 a submodule; neither is a persona. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** A whole tree listing: far above a large monorepo's, and past it the read fails. */
const LS_TREE_MAX_BYTES = 128 * 1024 * 1024;

/** Whether `merge-base` answered: 0, 1 for "no", or 128 for a name it cannot resolve. Any other
 *  status (no exit, time limit) said nothing. */
export function mergeBaseAnswered(result: Pick<GitRunResult, 'code'>): boolean {
  return result.code === 0 || result.code === 1 || result.code === 128;
}

/** The commit the task branched from, in the invocation's tree. With no recorded commit it is
 *  `git merge-base <head> <branch>`. A recorded one stands instead when the branch name has since
 *  moved where that answer would no longer be the task's own change: reset back or aside, or
 *  moved to hold all of `head`. A base merged or rebased into the task branch moves the answer
 *  forward. Null when the name is not one git accepts as a branch (it reaches argv) or git has no
 *  answer. Never falls back to HEAD, which is the change under review. */
export async function resolveForkPoint(
  workerTree: string,
  base: string | ForkBase,
  io: {
    head?: string;
    signal?: AbortSignal;
    timeout?: number;
    maxBuffer?: number;
    onResult?: (result: GitRunResult) => void;
  } = {},
): Promise<string | null> {
  const branch = typeof base === 'string' ? base : base.branch;
  if (!isBranchName(branch)) return null;
  const commit = typeof base === 'string' ? null : base.commit;
  const recorded = commit !== null && OBJECT_ID.test(commit) ? commit : null;
  const head = io.head ?? 'HEAD';
  const run = async (args: string[]): Promise<GitRunResult> => {
    const result = await gitRun(
      workerTree,
      ['--no-optional-locks', 'merge-base', ...args],
      STORED_OBJECTS_GIT_ENV,
      { signal: io.signal, timeout: io.timeout, maxBuffer: io.maxBuffer },
    );
    io.onResult?.(result);
    return result;
  };
  // By its full ref, so a tag of the same name cannot answer; a base that is not a local branch
  // falls back to the plain name, unless a commit was recorded.
  let merge = await run(['--end-of-options', head, `refs/heads/${branch}`]);
  if (merge.code === 128 && recorded === null) {
    merge = await run(['--end-of-options', head, branch]);
  }
  if (!mergeBaseAnswered(merge)) return null;
  const sha = merge.stdout.trim();
  const merged = merge.code === 0 && OBJECT_ID.test(sha) ? sha : null;
  if (recorded === null || recorded === merged) return merged;

  const isAncestor = async (ancestor: string, of: string): Promise<boolean | null> => {
    const result = await run(['--is-ancestor', '--end-of-options', ancestor, of]);
    return mergeBaseAnswered(result) ? result.code === 0 : null;
  };
  const onHead = await isAncestor(recorded, head);
  if (onHead === null) return null;
  if (!onHead) return merged;
  if (merged === null) return recorded;
  const headInBase = await isAncestor(head, merged);
  if (headInBase === null) return null;
  if (headInBase) return recorded;
  const movedBack = await isAncestor(merged, recorded);
  if (movedBack === null) return null;
  return movedBack ? recorded : merged;
}

export interface ForkPointEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  oid: string;
  /** Bytes of a blob, 0 for a tree or a submodule. */
  size: number;
}

/** Every entry `paths` name in the tree of `commit`, by exact path, whatever its kind. One call per
 *  depth: a path that is a prefix of another makes `ls-tree` list the directory's content instead of
 *  its entry. Null means a tree read failed. */
export async function listForkPointEntries(
  workerTree: string,
  commit: string,
  paths: readonly string[],
): Promise<Map<string, ForkPointEntry> | null> {
  const byDepth = new Map<number, string[]>();
  for (const path of new Set(paths)) {
    const depth = path.split('/').length;
    byDepth.set(depth, [...(byDepth.get(depth) ?? []), path]);
  }
  const found = new Map<string, ForkPointEntry>();
  for (const group of byDepth.values()) {
    const wanted = new Set(group);
    const result = await gitRun(
      workerTree,
      ['--no-optional-locks', 'ls-tree', '-z', '-l', commit, '--', ...group],
      STORED_OBJECTS_GIT_ENV,
    );
    if (result.code !== 0) return null;
    for (const record of result.stdout.split('\0')) {
      const match = LS_TREE_RECORD.exec(record);
      if (!match || !wanted.has(match[5]!)) continue;
      found.set(match[5]!, {
        mode: match[1]!,
        type: match[2] as ForkPointEntry['type'],
        oid: match[3]!,
        size: match[4] === '-' ? 0 : Number(match[4]),
      });
    }
  }
  return found;
}

/** Every file, link and submodule in the tree of `commit`, by path. Null means the read failed. */
export async function listForkPointTree(
  workerTree: string,
  commit: string,
  maxBytes: number = LS_TREE_MAX_BYTES,
): Promise<Map<string, ForkPointEntry> | null> {
  const result = await gitRun(
    workerTree,
    ['--no-optional-locks', 'ls-tree', '-r', '-z', '-l', commit],
    STORED_OBJECTS_GIT_ENV,
    { maxBuffer: maxBytes },
  );
  if (result.code !== 0) return null;
  const found = new Map<string, ForkPointEntry>();
  for (const record of result.stdout.split('\0')) {
    const match = LS_TREE_RECORD.exec(record);
    if (!match) continue;
    found.set(match[5]!, {
      mode: match[1]!,
      type: match[2] as ForkPointEntry['type'],
      oid: match[3]!,
      size: match[4] === '-' ? 0 : Number(match[4]),
    });
  }
  return found;
}

export const isRegularFile = (entry: ForkPointEntry): boolean =>
  entry.type === 'blob' && REGULAR_FILE_MODES.has(entry.mode);

/** The regular files `rels` name in the tree of `commit`, by exact path: object id and size. A path
 *  reached through a linked directory is not in the tree, and a link or submodule entry is dropped.
 *  Null means the tree read failed; an empty map means no regular files matched. */
export async function listForkPointFiles(
  workerTree: string,
  commit: string,
  rels: readonly string[],
): Promise<Map<string, { oid: string; size: number }> | null> {
  const entries = await listForkPointEntries(workerTree, commit, rels);
  if (entries === null) return null;
  return new Map(
    [...entries]
      .filter(([, entry]) => isRegularFile(entry))
      .map(([rel, { oid, size }]) => [rel, { oid, size }]),
  );
}

export interface ForkPointPersonasResult {
  /** Body and repository-relative path by marker id, for every id whose file could be pasted. */
  personas: Record<string, { body: string; rel: string }>;
  /** Raw file bytes consumed, before template personas share the remainder. */
  used: number;
  /** Ids whose file exists at the fork point but did not fit the remaining budget, with its size. */
  oversized: PersonaBodiesResult['oversized'];
}

/**
 * One persona body per marker id, from `<projectAgentsDir>/<id>.md` as the fork point holds it.
 *
 * The same rules as `readPersonaBodies` where they apply: by filename, one file per id, one shared
 * budget spent in the caller’s declared id order, a file that does not fit is reported and never truncated, one the
 * frontmatter parser rejects or with an empty body is missing, and so is a path the invocation's
 * secret-mask policy denies unless the worktree tracks it (the same rule `assertPastedPersonasStillAllowed`
 * applies at exec, so a body pasted here cannot then fail that recheck). Differences, all because the
 * bytes come from git: an entry must be a regular file in the tree, and an id that is not a plain
 * persona id is never put in a path.
 */
export async function readForkPointPersonas(args: {
  workerTree: string;
  baseBranch: string | ForkBase;
  projectAgentsDir: string;
  ids: readonly string[];
  policy: SecretMaskPolicy;
  loadTracked: () => Promise<Set<string> | null>;
  budget?: number;
}): Promise<ForkPointPersonasResult> {
  const result: ForkPointPersonasResult = { personas: {}, oversized: [], used: 0 };
  const commit = await resolveForkPoint(args.workerTree, args.baseBranch);
  if (commit === null) return result;
  const ids = [...new Set(args.ids)].filter((id) => PERSONA_ID.test(id));
  const relOf = (id: string): string => `${args.projectAgentsDir}/${id}.md`;
  const entries = await listForkPointFiles(args.workerTree, commit, ids.map(relOf));
  if (entries === null) return result;
  let tracked: Promise<Set<string> | null> | undefined;
  let remaining = args.budget ?? MAX_PERSONA_BODY_BYTES;

  for (const id of ids) {
    if (remaining <= 0) break;
    const rel = relOf(id);
    const entry = entries.get(rel);
    if (!entry) continue;
    if (secretMaskDeniesPath(args.policy, rel)) {
      tracked ??= args.loadTracked();
      if (secretMaskDeniesPath({ ...args.policy, tracked: await tracked }, rel)) continue;
    }
    if (entry.size > remaining) {
      result.oversized.push({ id, rel, size: entry.size });
      continue;
    }
    let text: string;
    try {
      const blob = (
        await readGitBlobs(args.workerTree, [entry], entry.size, { env: STORED_OBJECTS_GIT_ENV })
      ).get(entry.oid);
      if (!blob) continue;
      text = blob.toString('utf8');
    } catch (err) {
      logger.warn({ err, rel }, 'could not read a persona from the fork point');
      continue;
    }
    const body = parseAgentFile(text)?.body.trim();
    if (!body) continue;
    result.personas[id] = { body, rel };
    remaining -= entry.size;
    result.used += entry.size;
  }
  return result;
}

/** The paths leading to `rel` and `rel` itself, each a key `listForkPointEntries` can answer. */
export const pathsTo = (rel: string): string[] => {
  const parts = rel.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
};

/** What one candidate path holds at the fork point, by the rules the worktree reader applies: a
 *  component that is not a directory (a link, a submodule, a file) refuses the path, as does
 *  anything but a regular file at the end of it. */
function atForkPoint(
  entries: ReadonlyMap<string, ForkPointEntry>,
  rel: string,
): 'absent' | 'refused' | ForkPointEntry {
  for (const ancestor of pathsTo(rel).slice(0, -1)) {
    const entry = entries.get(ancestor);
    if (!entry) return 'absent';
    if (entry.type !== 'tree') return 'refused';
  }
  const entry = entries.get(rel);
  if (!entry) return 'absent';
  return isRegularFile(entry) ? entry : 'refused';
}

/**
 * The template personas of a prompt step that judges the change, as `commit` holds them: the same
 * directories, formats, mask policy and budget as `readTemplatePersonas`, and the same failures.
 * Nothing is read from the working tree.
 */
export async function readForkPointTemplatePersonas(args: {
  workerTree: string;
  commit: string;
  providerAgentsDir: string | null;
  ids: readonly string[];
  policy: SecretMaskPolicy;
  loadTracked: () => Promise<Set<string> | null>;
  budget?: number;
  /** What a failure calls `commit`, when it is not known to be where the task started. */
  commitName?: string;
}): Promise<TemplatePersonasResult> {
  const startingCommit = `${args.commitName ?? 'the commit this task started from'} (${args.commit.slice(0, 7)})`;
  const candidates = args.ids.flatMap((id) =>
    templatePersonaCandidates(args.providerAgentsDir, id),
  );
  const entries = await listForkPointEntries(
    args.workerTree,
    args.commit,
    candidates.flatMap((c) => pathsTo(c.rel)),
  );
  if (entries === null) {
    return {
      ok: false,
      failure: templatePersonaFailure(
        args.ids[0]!,
        `the files of ${startingCommit} could not be read`,
      ),
      unread: true,
    };
  }
  let tracked: Promise<Set<string> | null> | undefined;
  let unread = false;

  const read = async (candidate: {
    rel: string;
    format: PersonaFormat;
    remaining: number;
  }): Promise<PersonaFileOutcome> => {
    const found = atForkPoint(entries, candidate.rel);
    if (found === 'absent') return { kind: 'absent' };
    if (secretMaskDeniesPath(args.policy, candidate.rel)) {
      tracked ??= args.loadTracked();
      if (secretMaskDeniesPath({ ...args.policy, tracked: await tracked }, candidate.rel)) {
        return { kind: 'masked' };
      }
    }
    if (found === 'refused') return { kind: 'refused' };
    if (found.size > candidate.remaining) return { kind: 'oversized', size: found.size };
    try {
      const blob = (
        await readGitBlobs(args.workerTree, [found], found.size, { env: STORED_OBJECTS_GIT_ENV })
      ).get(found.oid);
      if (blob) return personaFromText(blob.toString('utf8'), candidate.format, found.size);
    } catch (err) {
      logger.warn({ err, rel: candidate.rel }, 'could not read a persona from the fork point');
    }
    unread = true;
    return { kind: 'unreadable' };
  };

  const result = await pickTemplatePersonas({
    providerAgentsDir: args.providerAgentsDir,
    ids: args.ids,
    budget: args.budget,
    read,
    source: {
      where: `at ${startingCommit}`,
      missing: 'Commit it on the base branch and start a new task',
      invalid: 'Fix it on the base branch and start a new task',
    },
  });
  if (!result.ok) return unread ? { ...result, unread } : result;
  for (const persona of Object.values(result.personas)) persona.fromForkPoint = true;
  return result;
}
