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
 */
import { logger } from '@haive/shared';
import { isBranchName } from '@haive/shared/git-args';
import { PERSONA_ID_PATTERN_SOURCE } from '@haive/shared/modularity';
import { readGitBlobs } from '../repo/git-blobs.js';
import { gitRun, type GitRunResult } from '../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import {
  secretMaskDeniesPath,
  type SecretMaskPolicy,
} from '../queues/cli-exec/secret-mask-policy.js';
import { parseAgentFile } from '../step-engine/steps/workflow/_agent-loader.js';
import { MAX_PERSONA_BODY_BYTES, type PersonaBodiesResult } from './agent-isolation.js';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PERSONA_ID = new RegExp(`^${PERSONA_ID_PATTERN_SOURCE}$`);
/** One `git ls-tree -z -l` record: mode, type, object id, size (`-` for a tree), a tab, the path. */
const LS_TREE_RECORD =
  /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)\t([^\0]*)$/;
/** A regular file. Mode 120000 is a link and 160000 a submodule; neither is a persona. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** The commit the task branched from: `git merge-base HEAD <baseBranch>` in the invocation's tree,
 *  as the review diff computes it; `_dependency-policy.ts` resolves through this function. Null
 *  when the name is not one git accepts as a branch (it reaches argv) or git has no answer. Never
 *  falls back to HEAD, which is the change under review. */
export async function resolveForkPoint(
  workerTree: string,
  baseBranch: string,
  io: { signal?: AbortSignal; onResult?: (result: GitRunResult) => void } = {},
): Promise<string | null> {
  if (!isBranchName(baseBranch)) return null;
  const result = await gitRun(
    workerTree,
    ['--no-optional-locks', 'merge-base', 'HEAD', baseBranch],
    STORED_OBJECTS_GIT_ENV,
    { signal: io.signal },
  );
  io.onResult?.(result);
  const commit = result.stdout.trim();
  return result.code === 0 && OBJECT_ID.test(commit) ? commit : null;
}

/** The regular files `rels` name in the tree of `commit`, by exact path: object id and size. A path
 *  reached through a linked directory is not in the tree, and a link or submodule entry is dropped.
 *  Null means the tree read failed; an empty map means no regular files matched. */
export async function listForkPointFiles(
  workerTree: string,
  commit: string,
  rels: readonly string[],
): Promise<Map<string, { oid: string; size: number }> | null> {
  const found = new Map<string, { oid: string; size: number }>();
  if (rels.length === 0) return found;
  const wanted = new Set(rels);
  const result = await gitRun(
    workerTree,
    ['--no-optional-locks', 'ls-tree', '-z', '-l', commit, '--', ...rels],
    STORED_OBJECTS_GIT_ENV,
  );
  if (result.code !== 0) return null;
  for (const record of result.stdout.split('\0')) {
    const match = LS_TREE_RECORD.exec(record);
    if (!match || match[2] !== 'blob' || !REGULAR_FILE_MODES.has(match[1]!)) continue;
    if (!wanted.has(match[5]!)) continue;
    found.set(match[5]!, { oid: match[3]!, size: Number(match[4]) });
  }
  return found;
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
  baseBranch: string;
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
