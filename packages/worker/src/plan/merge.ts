import { ToolOutputError, withToolOutput } from '../tool-output-error.js';
import type { PriorRef } from './merge-prior.js';
import { randomUUID } from 'node:crypto';
import { headBoundaryWants, originTrackingArgs } from '../repo/git-fetch.js';
import { HAIVE_DATA_FILES, logger } from '@haive/shared';
import {
  LOG_DETAILS_ONLY,
  safeErrorDetails,
  safeErrorMessage,
  scrubErrorPaths,
} from '@haive/shared/logger';
import { gitGaveNoAnswer } from '../repo/git-exec.js';
import { code } from '../step-engine/markdown-literal.js';
import { mergeBlockers } from '../repo/merge-blockers.js';
import { originGitRun, buildCredentialHelper, gitRun, scrubSecret } from '../repo/git-push.js';
import { gitOperationInProgress, mergeStateHeld } from '../repo/git-operation.js';
import { lstatNoFollow, relUnder } from '@haive/shared/fs-safe';
import { ensureSandboxWritableTree } from '../repo/worktree-permissions.js';
import { WORKTREE_SUBDIR } from '../repo/worktree-paths.js';
import {
  assertWorktreePathAvailable,
  detachedWorktrees,
  isWorktreeRegistered,
  pruneWorktreesBeforeAdd,
  worktreeLockReason,
} from '../repo/git-workspace.js';
import {
  abortMerge as abortGitMerge,
  handBackAfterMove,
  isHaiveProjection,
  mergeBlockerPaths,
  openMerge,
  utf8Name,
} from '../step-engine/git-merge.js';
import { resolveHaiveProjectionConflicts } from './projection-merge.js';
import type { Database } from '@haive/database';

/**
 * Integrating a remote into a plan checkout.
 *
 * Until this existed both directions stopped at a diverged branch: `save()` never
 * fetched at all, and `pull()` was `git merge --ff-only` with a message telling the
 * user to reconcile the two checkouts in Git themselves. That was defensible while
 * there was no resolver, but it meant a plan could not reach a GitHub repository
 * created with a README — the ordinary way to create one — because a blank Haive
 * repo and a GitHub-initialised one share NO commit at all.
 *
 * Everything here is pure git: no task, no step row, no database except for
 * credential lookups. That is deliberate — the mirror queue (a plain BullMQ job) and
 * the conflict-resolution step both drive it, and only one of them has a task.
 */

/** The scratch worktree a plan merge conversation owns.
 *
 *  NOT the main checkout. A conflicted merge can sit unresolved for as long as a
 *  person takes to answer, and the main checkout is mounted into agent sandboxes and
 *  read by every other plan operation — leaving it mid-merge would hand half-merged
 *  files to anything that looked. Here the checkout is untouched until the merge is
 *  resolved AND confirmed, and abandoning costs one `worktree remove`. */
const PLAN_MERGE_DIR = 'plan-merge';

export function planMergeWorktreePath(repoPath: string): string {
  return `${repoPath}/${WORKTREE_SUBDIR}/${PLAN_MERGE_DIR}`;
}

/**
 * The scratch worktree, checked out DETACHED at the current HEAD.
 *
 * Detached rather than on a branch for two reasons that both matter: the main
 * checkout already holds the branch and git refuses to check the same one out twice,
 * and a merge started here descends from the main checkout's HEAD, which lets
 * `landPlanMerge` fast-forward the real branch onto the result while that HEAD
 * stays put. The main branch therefore only ever
 * moves forward; it is never reset, rebased or force-updated.
 *
 * Mirrors `ensureBaseWorktree` in merge-resolver.ts — prune, ask git whether the path
 * is registered, then add only in a missing or empty directory.
 */
/** The task states a conversation is live in, the one list `findOpenPlanMerge` (api) reads too. */
export { PLAN_MERGE_LIVE_STATUSES } from '@haive/shared';

export async function ensurePlanMergeWorktree(repoPath: string): Promise<string> {
  const worktreePath = planMergeWorktreePath(repoPath);
  await preparePlanMergeWorktree(repoPath);
  return worktreePath;
}

/** Only a checkout this pass created can be discarded on refusal. Pin its starting commit
 * so that a commit made while the fetch is in flight survives too. */
export async function preparePlanMergeWorktree(
  repoPath: string,
  options: { conversation?: boolean } = {},
): Promise<string | null> {
  const worktreePath = planMergeWorktreePath(repoPath);
  await pruneWorktreesBeforeAdd(repoPath);
  const head = await headCommit(repoPath);
  const created = !(await isWorktreeRegistered(repoPath, worktreePath));
  if (created) {
    await assertWorktreePathAvailable(repoPath, worktreePath);
    const add = await gitRun(repoPath, ['worktree', 'add', '--detach', worktreePath, head]);
    if (add.code !== 0) {
      throw Object.assign(
        new Error(`git worktree add (plan merge) failed: ${add.stderr || add.stdout}`),
        {
          code: add.code,
          [LOG_DETAILS_ONLY]: true,
        },
      );
    }
    await recordScratchBase(worktreePath, head);
  } else {
    await finishScratchMove(worktreePath);
    const scratch = await headCommit(worktreePath);
    if (scratch !== head && (await idleScratch(repoPath, worktreePath))) {
      // A detached commit outside the checkout's history may be the agent's answer.
      if (
        // Only a conversation needs to reuse a rewritten base. Save and Pull
        // can use a temporary worktree without losing the detached reference.
        (options.conversation && scratch === (await commitOf(worktreePath, PLAN_BASE_REF))) ||
        (await isAncestor(repoPath, scratch, head))
      ) {
        await moveScratch(worktreePath, scratch, head, [
          'checkout',
          '--detach',
          '--no-overwrite-ignore',
          head,
        ]);
      }
    }
  }
  await ensureSandboxWritableTree(repoPath, relUnder(repoPath, worktreePath));
  return created ? head : null;
}

/** Per worktree, so no other checkout reads it. The sandbox cannot write it, since `.git` is masked
 *  there. It holds the commit a scratch move started from until what the move wrote is handed back. */
export const PLAN_MOVE_REF = 'refs/worktree/haive-plan-move-from';

// The checkout tip can itself be a merge. Its parents never belong to the scratch history.
const PLAN_BASE_REF = 'refs/worktree/haive-plan-base';

async function recordScratchBase(dir: string, base: string): Promise<void> {
  const result = await gitRun(dir, ['update-ref', PLAN_BASE_REF, base]);
  if (result.code !== 0)
    throw new Error(`git update-ref (plan base) failed (exit ${result.code}).`);
}

/** Run a git command that moves the scratch worktree from `from` to `to`, and hand back what it
 *  wrote. Git can write files and then fail, and the worker can stop before the hand-back. In both
 *  cases the recorded start lets a later pass finish it, since the scratch HEAD alone no longer
 *  says what moved. */
async function moveScratch(dir: string, from: string, to: string, args: string[]): Promise<void> {
  const record = await gitRun(dir, ['update-ref', PLAN_MOVE_REF, from]);
  if (record.code !== 0)
    throw new Error(`git update-ref (plan merge) failed (exit ${record.code}).`);
  const move = await gitRun(dir, args);
  if (move.code !== 0) {
    await handBackAfterMove(dir, from, false, to);
    await clearScratchMove(dir);
    throw new Error(`git ${args[0]} (plan merge) failed (exit ${move.code}).`);
  }
  await recordScratchBase(dir, to);
  await handBackAfterMove(dir, from);
  await clearScratchMove(dir);
}

/** Hand back what an earlier scratch move wrote when that pass did not, then drop its record. */
async function finishScratchMove(dir: string): Promise<void> {
  const from = await commitOf(dir, PLAN_MOVE_REF);
  if (from === null) return;
  // A stop before the command ran leaves the old answer at HEAD and its base unchanged.
  const current = await headCommit(dir);
  if (current !== from) await recordScratchBase(dir, current);
  await handBackAfterMove(dir, from);
  await clearScratchMove(dir);
}

async function clearScratchMove(dir: string): Promise<void> {
  const cleared = await gitRun(dir, ['update-ref', '-d', PLAN_MOVE_REF]);
  if (cleared.code !== 0)
    throw new Error(`git update-ref (plan merge) failed (exit ${cleared.code}).`);
}

export async function idleScratch(
  repoPath: string,
  worktreePath: string,
  createdHere = false,
): Promise<boolean> {
  if (await gitOperationInProgress(worktreePath, repoPath)) return false;
  if (createdHere) {
    // Checkout filters can leave a fresh worktree dirty. Still protect an
    // answer staged between the two transactions that take the merge lock.
    const staged = await gitRun(worktreePath, ['diff', '--cached', '--quiet', 'HEAD', '--']);
    if (staged.code === 0 || staged.code === 1) return staged.code === 0;
    throw new Error(`git diff (plan merge) failed (exit ${staged.code}).`);
  }
  const status = await gitRun(worktreePath, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignored',
  ]);
  if (status.code !== 0) throw new Error(`git status (plan merge) failed (exit ${status.code}).`);
  return !status.stdout;
}

export async function removeUnusedPlanMergeWorktree(
  repoPath: string,
  initial: string,
): Promise<void> {
  const path = planMergeWorktreePath(repoPath);
  if ((await headCommit(path)) !== initial || !(await idleScratch(repoPath, path))) return;
  const removed = await gitRun(repoPath, ['worktree', 'remove', path]);
  if (removed.code !== 0)
    logger.warn({ code: removed.code }, 'Could not remove unused plan merge worktree');
}

// Like projection moves, confirmations run in the install's single worker. A cancel
// can reach cleanup before a running pass exits. A stopped worker leaves no live owner.
const activeConfirmations = new Set<string>();
const confirmationName =
  /^plan-confirm-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function removeConfirmation(repoPath: string, dir: string, stale = false): Promise<void> {
  // A worker killed inside `git worktree add` leaves its "initializing" lock, which only a
  // second --force overrides. No live confirmation owns an abandoned one.
  const abandoned = stale && (await worktreeLockReason(repoPath, dir)) === 'initializing';
  const force = abandoned ? ['--force', '--force'] : ['--force'];
  const removed = await gitRun(repoPath, ['worktree', 'remove', ...force, dir]);
  if (removed.code !== 0)
    logger.warn({ code: removed.code }, 'Could not remove plan confirmation worktree');
}

async function removeAbandonedConfirmations(repoPath: string): Promise<void> {
  const parent = `${repoPath}/${WORKTREE_SUBDIR}/`;
  for (const dir of await detachedWorktrees(repoPath)) {
    if (!dir.startsWith(parent) || !confirmationName.test(dir.slice(parent.length))) continue;
    if (activeConfirmations.has(dir)) continue;
    await removeConfirmation(repoPath, dir, true);
  }
}

export async function removePlanMergeWorktree(repoPath: string): Promise<void> {
  const worktreePath = planMergeWorktreePath(repoPath);
  await gitRun(repoPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => undefined);
  await removeAbandonedConfirmations(repoPath).catch((err: unknown) => {
    logger.warn(safeErrorDetails(err), 'Could not clean up abandoned plan confirmations');
  });
  await pruneWorktreesBeforeAdd(repoPath).catch(() => undefined);
}

export type OriginBranch = 'present' | 'absent';

export const MAX_PLAN_DEEPEN_COMMITS = 500;

interface OriginAccess {
  db: Database;
  userId: string;
  credentialId?: string | null;
  remoteUrl?: string | null;
}

/** The initial authenticated fetch uses an exact remote read after failure to
 * distinguish an empty origin from a failed transport. A verified absence belongs to this attempt,
 * not to the potentially stale origin/<branch> ref, which is left untouched. */
export async function fetchOrigin(
  args: OriginAccess & {
    repoPath: string;
    branch: string;
    deepen?: number;
  },
): Promise<OriginBranch> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  const argv: string[] = [];
  let secret: string | null = null;
  if (args.credentialId) {
    const helper = await buildCredentialHelper(
      args.db,
      args.credentialId,
      args.userId,
      args.remoteUrl,
    );
    secret = helper.secret;
    Object.assign(env, helper.env);
    argv.push(...helper.argv);
  }
  const run = (wants: string[]) =>
    originGitRun(
      args.repoPath,
      [
        ...argv,
        'fetch',
        ...(args.deepen ? [`--deepen=${args.deepen}`] : []),
        ...originTrackingArgs(args.branch),
        ...wants,
      ],
      { db: args.db, userId: args.userId },
      env,
    );
  // A deepen also asks for HEAD's own boundaries, so both sides of the fork deepen.
  const wants = args.deepen ? await headBoundaryWants(args.repoPath) : [];
  let res = await run(wants);
  if (res.code !== 0 && wants.length > 0) {
    logger.warn(
      { userId: args.userId, code: res.code },
      'Plan merge deepen of the checkout side was refused; deepening the branch only',
    );
    res = await run([]);
  }
  if (res.code === 0) return 'present';
  // Deepening only starts with a known tracking ref. If the branch disappeared
  // meanwhile, that ref can no longer tell us what to merge.
  if (args.deepen) {
    const detail = scrubErrorPaths(scrubSecret(res.stderr || res.stdout, secret).trim());
    const error = Object.assign(
      new Error(
        `Could not deepen the shallow history (git fetch exit ${res.code}). Nothing was merged.${detail ? ` ${detail}` : ''}`,
      ),
      { code: res.code, [LOG_DETAILS_ONLY]: true },
    );
    logger.warn({ ...safeErrorDetails(error), userId: args.userId }, 'Plan merge deepen failed');
    throw error;
  }
  // ls-remote --exit-code exits 2 only when the remote answered with no matching
  // refs. Empty stdout with exit 0, malformed output, authentication/transport
  // errors and a run that gave no answer are all still failures, never absence.
  const probe = await originGitRun(
    args.repoPath,
    [...argv, 'ls-remote', '--exit-code', '--refs', '--', 'origin', `refs/heads/${args.branch}`],
    { db: args.db, userId: args.userId },
    env,
  );
  if (probe.code === 2 && probe.stdout === '') return 'absent';
  throw Object.assign(
    new Error(`git fetch failed: ${scrubSecret(res.stderr || res.stdout, secret)}`),
    {
      code: res.code,
      [LOG_DETAILS_ONLY]: true,
    },
  );
}

async function isShallow(repoPath: string): Promise<boolean> {
  const result = await gitRun(repoPath, ['rev-parse', '--is-shallow-repository']);
  const state = result.stdout.trim();
  if (result.code !== 0 || (state !== 'true' && state !== 'false')) {
    throw new Error(`git rev-parse --is-shallow-repository failed (exit ${result.code}).`);
  }
  return state === 'true';
}

export class ShallowHistoryError extends Error {
  override readonly name = 'ShallowHistoryError';
}

function shallowHistoryError(branch: string | undefined, deepened: number): Error {
  const after = deepened ? `Haive asked Git to deepen the history by ${deepened} commits. ` : '';
  const comparison = branch ? `with "origin/${branch}"` : 'between the merge parents';
  return new ShallowHistoryError(
    `This checkout is shallow. ${after}Git found no common history ${comparison}. Nothing was merged. ` +
      'In the repository terminal, run "git fetch --unshallow <previous address>" if you used Change remote. ' +
      'Replace "<previous address>" with the old remote address. Otherwise, run "git fetch --unshallow". Then retry. ' +
      'To re-import instead, clone the current remote in full on your own machine and add it with Upload archive (zip/tar) or Local directory. ' +
      'Re-importing does not carry over this repository’s plan or its local commits.',
  );
}

/** How far apart the checkout and the fetched remote are.
 *
 *  Keyed on counts and on exit codes, never on git's stderr. A push
 *  rejection prints a multi-line hint that git is free to reword at any release
 *  (`pushBranch` throws it verbatim), so branching on it would break silently on a
 *  git upgrade — and silently is the worst way for this to break, because the
 *  symptom would be a push that stops integrating. Verified remote absence from
 *  this fetch attempt takes priority over a stale tracking ref. Otherwise only a
 *  missing `origin/<branch>` reads as "nothing to pull"; every failed read throws. */
export async function divergence(
  repoPath: string,
  branch: string,
  originBranch: OriginBranch = 'present',
  access?: OriginAccess & { maxDeepenCommits?: number },
): Promise<{ ahead: number; behind: number; unrelated: boolean }> {
  const failed = (cmd: string, res: { stdout: string; stderr: string }): Error =>
    new ToolOutputError(
      `git ${cmd} failed in ${repoPath}: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  const count = async (range: string): Promise<number> => {
    const res = await gitRun(repoPath, ['rev-list', '--count', range]);
    const n = Number.parseInt(res.stdout.trim(), 10);
    if (res.code !== 0 || !Number.isFinite(n)) throw failed('rev-list', res);
    return n;
  };
  if (originBranch === 'absent') return { ahead: await count('HEAD'), behind: 0, unrelated: true };
  // By full name: a tag called `origin/<branch>` would win over the remote-tracking ref.
  const remote = `refs/remotes/origin/${branch}`;
  const ref = await gitRun(repoPath, ['rev-parse', '--verify', '--quiet', `${remote}^{commit}`]);
  if (ref.code === 1) return { ahead: await count('HEAD'), behind: 0, unrelated: true };
  if (ref.code !== 0) throw failed('rev-parse', ref);
  // Exit 1 only rules out a common ancestor in the history Git can see.
  // Recheck both the ancestry and the boundary after each fetch.
  let unrelated = false;
  const limit = Math.min(access?.maxDeepenCommits ?? Infinity, MAX_PLAN_DEEPEN_COMMITS);
  let deepened = 0;
  for (let step = 50; ; step *= 2) {
    const base = await gitRun(repoPath, ['merge-base', 'HEAD', remote]);
    if (base.code === 0) break;
    if (base.code !== 1) throw failed('merge-base', base);
    if (!(await isShallow(repoPath))) {
      unrelated = true;
      break;
    }
    if (!access || !Number.isSafeInteger(limit) || deepened >= limit) {
      throw shallowHistoryError(branch, deepened);
    }
    // Git adds each deepen to the current boundary, so only spend the remaining depth.
    const deepen = Math.min(step, limit - deepened);
    await fetchOrigin({ ...access, repoPath, branch, deepen });
    deepened += deepen;
  }
  // With no common ancestor the two-dot ranges are meaningless (git errors), so the
  // whole of each side counts as unmerged. `behind > 0` is what callers branch on.
  if (unrelated) {
    return { ahead: await count('HEAD'), behind: await count(remote), unrelated };
  }
  return {
    ahead: await count(`${remote}..HEAD`),
    behind: await count(`HEAD..${remote}`),
    unrelated,
  };
}

/** Unmerged paths judged on their bytes: a valid UTF-8 name is listed, any other only counted. */
export interface ConflictedPaths {
  paths: string[];
  undecodable: number;
  /** The undecodable names as a person can be shown them (U+FFFD for each bad byte), never acted on. */
  undecodableShown: string[];
}

export const conflictCount = (found: ConflictedPaths): number =>
  found.paths.length + found.undecodable;

/** Read with `-z` and as latin1, so each byte of a name stays one character until it is judged. */
export async function conflictedPaths(worktreePath: string): Promise<ConflictedPaths> {
  const res = await gitRun(
    worktreePath,
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    undefined,
    { encoding: 'latin1' },
  );
  if (res.code !== 0) {
    throw new ToolOutputError(
      `git diff --diff-filter=U failed in ${worktreePath}: ${(res.stderr || res.stdout).trim()}`,
    );
  }
  const found: ConflictedPaths = { paths: [], undecodable: 0, undecodableShown: [] };
  for (const raw of new Set(res.stdout.split('\0').filter(Boolean))) {
    const name = utf8Name(raw);
    if (name === null) {
      found.undecodable += 1;
      found.undecodableShown.push(Buffer.from(raw, 'latin1').toString('utf8'));
    } else found.paths.push(name);
  }
  return found;
}

export interface PlanMergeAttempt {
  /** Clean once no path is left unmerged — the plan files having been auto-resolved. */
  clean: boolean;
  /** Unmerged paths a person or an agent has to decide, plan files excluded. */
  conflicts: string[];
  /** Further unmerged paths whose names are not UTF-8, so none can be listed. */
  undecodable: number;
  /** Those names for a person to read, not to act on. */
  undecodableShown: string[];
  /** Plan-mirror files resolved automatically, reported so the caller can say so. */
  autoResolved: string[];
  /** Plan-mirror files that fell back to the incoming side, or kept the side that was not deleted. */
  warnings: string[];
  unrelated: boolean;
}

/**
 * Merge `origin/<branch>` into the scratch worktree and report what is left.
 *
 * `--allow-unrelated-histories` only when there genuinely is no common ancestor,
 * as determined by `merge-base` with complete history. The flag exists to stop
 * an accidental merge of two unrelated projects, and a blanket pass would
 * disable that guard for every ordinary merge too.
 */
export async function mergeOriginInto(
  worktreePath: string,
  branch: string,
  unrelated: boolean,
  // An ordinary merge with nothing to resolve COMMITS, so it needs an identity just as much
  // as `commitMerge` does. Passing it only to the latter made every clean merge die
  // on "Committer identity unknown" — the container runs as root with no git config.
  gitEnv: Record<string, string>,
  // A revision must compare even a clean index with the earlier answer before committing.
  revising = false,
): Promise<PlanMergeAttempt> {
  // A checkout can become shallow between the comparison and opening the scratch merge.
  if (unrelated) await requireCompleteHistory(worktreePath, branch);
  // Merged by full name (a same-named tag would win), with the message the short name gives.
  const flags = [
    '--no-edit',
    ...(revising ? ['--no-commit'] : []),
    '-m',
    // The scratch worktree is detached, so git's own message names HEAD as the destination.
    `Merge remote-tracking branch 'origin/${branch}' into HEAD`,
    ...(unrelated ? ['--allow-unrelated-histories'] : []),
  ];
  const opened = await openMerge(worktreePath, `refs/remotes/origin/${branch}`, flags, gitEnv);
  if (opened.kind === 'merged') {
    return {
      clean: true,
      conflicts: [],
      undecodable: 0,
      undecodableShown: [],
      autoResolved: [],
      warnings: [],
      unrelated,
    };
  }
  // A refusal opens no merge, so reading it off the conflict list would report it as clean.
  if (opened.kind === 'refused') {
    throw new ToolOutputError(`git merge could not start: ${opened.detail}`);
  }
  const { resolved: autoResolved, warnings } = await resolveHaiveProjectionConflicts(worktreePath);
  if (warnings.length > 0)
    // A fallback's reason can carry git output: log the count, the merge result keeps the text.
    logger.warn({ worktreePath, count: warnings.length }, 'plan merge fell back on a file');
  const left = await conflictedPaths(worktreePath);
  return {
    clean: conflictCount(left) === 0,
    conflicts: left.paths,
    undecodable: left.undecodable,
    undecodableShown: left.undecodableShown,
    autoResolved,
    warnings,
    unrelated,
  };
}

export async function abortMerge(worktreePath: string): Promise<void> {
  await abortGitMerge(worktreePath).catch(() => undefined);
}

async function commitOf(worktreePath: string, spec: string): Promise<string | null> {
  const res = await gitRun(worktreePath, ['rev-parse', '-q', '--verify', `${spec}^{commit}`]);
  if (res.code === 0) return res.stdout.trim();
  if (res.code === 1) return null;
  throw new ToolOutputError(`git rev-parse failed: ${(res.stderr || res.stdout).trim()}`);
}

/** The merge commit HEAD is, while it has not landed on the branch; null when HEAD is no such merge.
 *  `head` is its immediate first parent, which can itself be an earlier answer. */
export async function unlandedResolvedMerge(args: {
  repoPath: string;
  worktreePath: string;
  branch: string;
}): Promise<PriorRef | null> {
  const { repoPath, worktreePath, branch } = args;
  const sha = await commitOf(worktreePath, 'HEAD');
  if (sha === null || (await commitOf(worktreePath, `${sha}^2`)) === null) return null;
  const base = await commitOf(worktreePath, PLAN_BASE_REF);
  if (sha === base) return null;
  const head = await commitOf(worktreePath, `${sha}^1`);
  if (head === null) return null;
  const landed = await gitRun(repoPath, [
    'merge-base',
    '--is-ancestor',
    sha,
    `refs/heads/${branch}`,
  ]);
  if (landed.code === 0) return null;
  if (landed.code === 1) return { sha, head, ...(base ? { base } : {}) };
  throw new ToolOutputError(`git merge-base failed: ${(landed.stderr || landed.stdout).trim()}`);
}

export async function requireCompleteHistory(dir: string, branch: string): Promise<void> {
  if (await isShallow(dir)) throw shallowHistoryError(branch, 0);
}

async function parentsShareHistory(dir: string, first: string, other: string): Promise<boolean> {
  const base = await gitRun(dir, ['merge-base', first, other]);
  if (base.code === 0) return true;
  if (base.code === 1) return false;
  throw new Error(`git merge-base (plan merge) failed (exit ${base.code}).`);
}

// A scratch result may predate the shallow-history guard or a change of remote.
// Check both sides of every scratch merge. A shallow boundary can hide the
// fork of a merge already accepted upstream, just as it can for the checkout.
export async function checkPlanMergeHistory(
  dir: string,
  before: string,
  sha: string,
  branch?: string,
): Promise<void> {
  if (sha === before || !(await isShallow(dir))) return;
  const origin = branch ? await commitOf(dir, `refs/remotes/origin/${branch}`) : null;
  const merges = await gitRun(dir, [
    'rev-list',
    '--merges',
    '--parents',
    `${before}..${sha}`,
    ...(origin ? ['--not', origin] : []),
  ]);
  if (merges.code !== 0) throw new Error(`git rev-list (plan merge) failed (exit ${merges.code}).`);
  for (const line of merges.stdout.trim().split('\n')) {
    if (!line) continue;
    const ids = line.split(' ');
    if (ids.length < 3 || !ids.every((id) => objectId.test(id)))
      throw new Error('git rev-list (plan merge) returned an invalid parent list.');
    for (const parent of ids.slice(2)) {
      if (!(await parentsShareHistory(dir, ids[1]!, parent)))
        throw shallowHistoryError(undefined, 0);
    }
  }
}

/** The confirmation pass needs no new merge when the fetched tip is already a parent
 * of the answer and its parents share visible history. A stale tracking ref after a verified
 * absence cannot establish that. */
export async function resolvedWithOrigin(args: {
  repoPath: string;
  worktreePath: string;
  branch: string;
}): Promise<boolean> {
  const resolved = await unlandedResolvedMerge(args);
  if (!resolved) return false;
  const tip = await commitOf(args.repoPath, `refs/remotes/origin/${args.branch}`);
  return (
    tip !== null &&
    (resolved.head === tip || (await commitOf(args.worktreePath, `${resolved.sha}^2`)) === tip) &&
    (await parentsShareHistory(args.worktreePath, `${resolved.sha}^1`, `${resolved.sha}^2`))
  );
}

async function isAncestor(dir: string, older: string, newer: string): Promise<boolean> {
  const result = await gitRun(dir, ['merge-base', '--is-ancestor', older, newer]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(`git merge-base (plan merge) failed (exit ${result.code}).`);
}

// A legacy scratch has no base ref. Its first parent can be another answer,
// but also a checkout merge dropped by a reset, even one from the same origin.
// Cross an earlier merge only if the scratch itself moved from its first parent
// to that merge. If the reflog expired, leave the ambiguous answer for Revise.
async function legacyAnswerBase(
  dir: string,
  head: string,
  answer: string,
  checkoutRoot: string | null,
): Promise<string> {
  const log = await gitRun(dir, ['reflog', 'show', '--format=%H%x09%gs', 'HEAD']);
  if (log.code !== 0) throw new Error(`git reflog (plan merge) failed (exit ${log.code}).`);
  // A fast-forward into the checkout leaves the scratch reflog untouched. Once
  // the checkout drops that landing, crossing it would silently undo the reset.
  // Revise needs every scratch resolution, including those that once landed.
  let landed: Set<string> | undefined;
  let checkoutUnchanged = false;
  if (checkoutRoot) {
    const checkout = await gitRun(checkoutRoot, ['reflog', 'show', '--format=%H', 'HEAD']);
    if (checkout.code !== 0)
      throw new Error(`git reflog (plan checkout) failed (exit ${checkout.code}).`);
    const history = checkout.stdout.trim().split('\n');
    // Expiry can erase both the landing and the reset, leaving an apparently
    // continuous log. Only trust a log unchanged since before this scratch.
    const options = { strict: true, bigint: true } as const;
    const journal = await lstatNoFollow(checkoutRoot, '.git/logs/HEAD', options);
    const scratch = await lstatNoFollow(checkoutRoot, relUnder(checkoutRoot, dir), options);
    checkoutUnchanged =
      history[0] === head &&
      journal?.kind === 'file' &&
      scratch?.kind === 'directory' &&
      journal.stats.ctimeNs < scratch.stats.birthtimeNs;
    landed = new Set(history);
  }
  const entries = log.stdout.split('\n');
  const tips = entries.map((line) => line.split('\t', 1)[0]);
  let index = tips.indexOf(answer);
  let current = answer;
  while (!(await isAncestor(dir, current, head))) {
    if (!(await commitOf(dir, `${current}^2`))) break;
    const parent = await commitOf(dir, `${current}^1`);
    if (!parent) break;
    if (landed?.has(current)) break;
    // A divergent checkout cannot fast-forward to the answer. It can still
    // use the immediate parent to diagnose that ordinary refusal, but it
    // must not cross an earlier answer without proof either.
    if (
      landed &&
      !checkoutUnchanged &&
      (current !== answer || (await isAncestor(dir, head, answer)))
    )
      break;
    // A forward checkout or reset records the same pair as a merge made here.
    if (index >= 0 && /\t(?:checkout|reset):/.test(entries[index]!)) break;
    if (
      (landed || current !== answer) &&
      (index < 0 || tips[index] !== current || tips[index + 1] !== parent)
    )
      break;
    current = parent;
    if (index >= 0) index++;
  }
  return current;
}

// Detect can stack another origin merge on an answer while confirmation is parked.
// Only a chain of scratch merges back to the recorded checkout can be carried forward.
// Older worktrees have no proof of that boundary, so they cannot add a merge.
async function checkoutAdvancedFromAnswer(
  dir: string,
  head: string,
  answer: string,
): Promise<boolean> {
  const base = await commitOf(planMergeWorktreePath(dir), PLAN_BASE_REF);
  if (!base) {
    const prior = await legacyAnswerBase(planMergeWorktreePath(dir), head, answer, dir);
    if (!(await isAncestor(dir, prior, head))) throw new PlanCheckoutMovedBackError();
    return false;
  }
  if (!(await isAncestor(dir, base, head))) throw new PlanCheckoutMovedBackError();
  let merge = answer;
  while (merge !== base) {
    if (!(await commitOf(dir, `${merge}^2`))) return false;
    const parent = await commitOf(dir, `${merge}^1`);
    if (!parent) return false;
    merge = parent;
  }
  return true;
}

// Revise builds a fresh merge even when a reset and new commits have left the
// checkout and answer on different lines of history. Never reuse a dropped tip.
export async function planRevisionBase(repoPath: string, branch: string): Promise<string> {
  const head = await commitOf(repoPath, `refs/heads/${branch}`);
  if (!head) throw new Error('The checkout branch is unavailable. Restore it and retry this step.');
  return head;
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// A temporary merge gets its own index and HEAD. A crash leaves it to the same
// reaper whether it belonged to Confirm or to an automatic Save or Pull.
export async function withTemporaryPlanWorktree<T>(
  dir: string,
  head: string,
  run: (worktree: string) => Promise<T>,
): Promise<T> {
  const worktree = `${dir}/${WORKTREE_SUBDIR}/plan-confirm-${randomUUID()}`;
  let created = false;
  // A stop inside an earlier temporary merge leaves its worktree. Removing the scratch is not
  // the only time to reap it: Save and Pull keep a scratch that holds an answer.
  await removeAbandonedConfirmations(dir).catch((err: unknown) => {
    logger.warn(safeErrorDetails(err), 'Could not clean up abandoned plan confirmations');
  });
  activeConfirmations.add(worktree);
  try {
    const added = await gitRun(dir, ['worktree', 'add', '--detach', worktree, head]);
    if (added.code !== 0)
      throw new Error(`git worktree add (temporary plan merge) failed (exit ${added.code}).`);
    created = true;
    return await run(worktree);
  } finally {
    try {
      if (created) await removeConfirmation(dir, worktree);
    } finally {
      activeConfirmations.delete(worktree);
    }
  }
}

// The projection resolver needs a real index and MERGE_HEAD. Only a projection-only
// conflict pays for a temporary worktree, so both the checkout and the saved answer
// stay intact if the resolver fails or the landing is held.
async function confirmationProjectionTree(
  dir: string,
  head: string,
  answer: string,
  gitEnv: Record<string, string>,
): Promise<string | null> {
  return withTemporaryPlanWorktree(dir, head, async (worktree) => {
    // The answer is merged into the checkout, so a contested projection field keeps the
    // answer's value, as an ordinary merge keeps origin's, and the reconcile after landing
    // asks when the database holds another one. The final commit has the checkout first.
    const opened = await openMerge(worktree, answer, ['--no-commit'], gitEnv);
    if (opened.kind === 'refused')
      throw new Error('Git could not open the plan confirmation merge.');
    const { warnings } = await resolveHaiveProjectionConflicts(worktree);
    if (warnings.length)
      logger.warn(
        { head, answer, count: warnings.length },
        'Plan confirmation used a projection fallback',
      );
    if (conflictCount(await conflictedPaths(worktree))) return null;
    const result = await gitRun(worktree, ['write-tree']);
    const tree = result.stdout.trim();
    if (result.code !== 0 || !objectId.test(tree))
      throw new Error(`git write-tree (plan confirmation) failed (exit ${result.code}).`);
    return tree;
  });
}

export class PlanCheckoutMovedBackError extends Error {
  constructor() {
    super(
      'The checkout moved back or Haive could not verify the starting point of the saved merge. Nothing was pushed. Revise with “Change something” to merge on the current checkout, or choose “Discard” here or Cancel on the task page.',
    );
  }
}

/** Add a merge when the checkout advanced beyond the scratch base. A fast-forward
 * alone cannot tell an unchanged checkout from one that dropped local commits. */
export async function planConfirmationTip(
  dir: string,
  head: string,
  answer: string,
  gitEnv: Record<string, string>,
): Promise<string | null> {
  if (head === answer || (await isAncestor(dir, answer, head))) return answer;
  if (await isAncestor(dir, head, answer)) {
    const base =
      (await commitOf(planMergeWorktreePath(dir), PLAN_BASE_REF)) ??
      (await legacyAnswerBase(planMergeWorktreePath(dir), head, answer, dir));
    if (base !== head && !(await isAncestor(dir, base, head)))
      throw new PlanCheckoutMovedBackError();
    return answer;
  }
  if (!(await checkoutAdvancedFromAnswer(dir, head, answer))) {
    return answer;
  }

  // Keep the scratch answer intact for Revise, even if the landing is held or fails.
  // Git merges the trees including deletions, renames and modes without touching either index.
  const merged = await gitRun(
    dir,
    ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, answer],
    undefined,
    { encoding: 'latin1' },
  );
  const [auto, ...names] = merged.stdout.split('\0');
  if ((merged.code !== 0 && merged.code !== 1) || !auto || !objectId.test(auto))
    throw new Error(`git merge-tree (plan merge) failed (exit ${merged.code}).`);
  let tree = auto;
  if (merged.code === 1) {
    const conflicts = names.filter(Boolean);
    if (!conflicts.length || !conflicts.every(isHaiveProjection)) return null;
    const resolved = await confirmationProjectionTree(dir, head, answer, gitEnv);
    if (!resolved) return null;
    tree = resolved;
  }
  const commit = await gitRun(
    dir,
    [
      'commit-tree',
      tree,
      '-p',
      head,
      '-p',
      answer,
      '-m',
      'Merge resolved plan into updated checkout',
    ],
    gitEnv,
  );
  const tip = commit.stdout.trim();
  if (commit.code !== 0 || !objectId.test(tip))
    throw new Error(`git commit-tree (plan merge) failed (exit ${commit.code}).`);
  return tip;
}

// A new checkout can agree with origin on a path the person resolved differently.
// Compare the staged result, excluding paths still unmerged. Replaying only the scratch
// merges distinguishes earlier resolutions from unrelated edits on the new checkout.
export async function replacedResolutions(dir: string, prior: PriorRef): Promise<string[]> {
  if ((await headCommit(dir)) !== prior.head || !(await commitOf(dir, prior.sha))) return [];
  const bytes = { encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 } as const;
  const changed = await gitRun(
    dir,
    ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=u', '-z', prior.sha, '--'],
    undefined,
    bytes,
  );
  if (changed.code !== 0)
    throw new Error(`git diff (plan revision) failed (exit ${changed.code}).`);
  if (!changed.stdout) return [];
  const candidates = new Set(changed.stdout.split('\0').filter(Boolean));
  const base = prior.base ?? (await legacyAnswerBase(dir, prior.head, prior.sha, null));
  const history = await gitRun(dir, [
    'rev-list',
    '--first-parent',
    '--parents',
    // A reset can put the new head behind a checkout merge. Replay only
    // answers above the original base, even after the scratch ref has moved.
    `${base}..${prior.sha}`,
  ]);
  if (history.code !== 0)
    throw new Error(`git rev-list (plan revision) failed (exit ${history.code}).`);
  const replaced = new Set<string>();
  for (const line of history.stdout.trim().split('\n')) {
    const [sha, first, second] = line.split(' ');
    if (!sha || !first || !second) break;
    const replay = await gitRun(
      dir,
      [
        'merge-tree',
        '--write-tree',
        '--allow-unrelated-histories',
        '--name-only',
        '--no-messages',
        '-z',
        first,
        second,
      ],
      undefined,
      bytes,
    );
    const [tree, ...conflicts] = replay.stdout.split('\0');
    if ((replay.code !== 0 && replay.code !== 1) || !tree || !objectId.test(tree))
      throw new Error(`git merge-tree (plan revision) failed (exit ${replay.code}).`);
    // An earlier guided revision can itself have edited a clean merge.
    const edited = await gitRun(
      dir,
      ['diff', '--no-renames', '--name-only', '-z', tree, sha, '--'],
      undefined,
      bytes,
    );
    if (edited.code !== 0)
      throw new Error(`git diff (plan revision) failed (exit ${edited.code}).`);
    for (const raw of [...conflicts, ...edited.stdout.split('\0')]) {
      if (!candidates.has(raw)) continue;
      const name = utf8Name(raw);
      if (name === null)
        throw new Error(
          'An earlier resolution changed on a path Git cannot show as UTF-8. Review it in the repository terminal before retrying.',
        );
      if (!isHaiveProjection(name)) replaced.add(name);
    }
  }
  return [...replaced];
}

/** Reopen the unlanded resolved merge `prior` at its conflicts, as git opens them, for the agent to
 *  resolve again under the new guidance. Only the scratch worktree is written. Nothing of the previous
 *  answer is copied back: its paths, modes and directory/file choices are git's to restore, not a
 *  per-file copy's. */
export async function reopenResolvedMerge(args: {
  worktreePath: string;
  branch: string;
  unrelated: boolean;
  gitEnv: Record<string, string>;
  prior: string;
  head: string;
}): Promise<PlanMergeAttempt> {
  const { worktreePath, branch, prior, head } = args;
  await moveScratch(worktreePath, prior, head, ['reset', '--hard', head]);
  return mergeOriginInto(worktreePath, branch, args.unrelated, args.gitEnv, true);
}

/** Commit a merge whose conflicts are all resolved. Separate from
 *  `completeMergeHostSide` (which verifies an AGENT's edits) because the clean and
 *  auto-resolved paths have nothing to verify. */
export async function commitMerge(
  worktreePath: string,
  message: string,
  gitEnv: Record<string, string>,
): Promise<string> {
  const open = await gitRun(worktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (open.code !== 0 && open.code !== 1) {
    throw new ToolOutputError(
      `git rev-parse MERGE_HEAD failed in ${worktreePath}: ${(open.stderr || open.stdout).trim()}`,
    );
  }
  // A branch or tag named MERGE_HEAD answers that spec with no merge open.
  if (open.code === 0 && (await mergeStateHeld(worktreePath))) {
    const commit = await gitRun(worktreePath, ['commit', '--no-edit', '-m', message], gitEnv);
    if (commit.code !== 0) {
      throw new ToolOutputError(
        `git commit (plan merge) failed: ${commit.stderr || commit.stdout}`,
      );
    }
  }
  return headCommit(worktreePath);
}

/** HEAD's commit; a failed read throws, since an empty answer reads as a HEAD that moved. */
export async function headCommit(repoPath: string): Promise<string> {
  const res = await gitRun(repoPath, ['rev-parse', 'HEAD']);
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new ToolOutputError(
      `git rev-parse HEAD failed in ${repoPath}: ${res.code === 0 ? 'empty answer' : (res.stderr || res.stdout).trim()}`,
    );
  }
  return res.stdout.trim();
}

// A failed merge may already have written files. Keep the actual pre-merge
// HEAD, which can differ from the earlier projection set-aside snapshot.
export class PlanLandingError extends Error {
  constructor(
    readonly before: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Move the real branch onto the merge result.
 *
 * The merge result has the checkout tip as its first parent. `--ff-only` refuses
 * if someone has since committed on the checkout. `--no-autostash` also makes
 * git refuse an overlapping edit before it moves the branch, even when the
 * repository asks it to stash and reapply local changes.
 *
 * Returns the HEAD it moved from; the caller hands the written files back (`handBackAfterMove`)
 * once it has let go of the task-creation lock.
 */
export async function landPlanMerge(
  repoPath: string,
  sha: string,
  branch?: string,
  requiredAncestor?: string,
): Promise<string> {
  const before = await headCommit(repoPath);
  // A reset during the projection checks can turn even an additional merge
  // into a fast-forward that would restore the discarded checkout tip.
  if (
    requiredAncestor &&
    before !== requiredAncestor &&
    !(await isAncestor(repoPath, requiredAncestor, before))
  )
    throw new PlanCheckoutMovedBackError();
  // A parked confirmation can outlive the history that was visible at detection.
  await checkPlanMergeHistory(repoPath, before, sha, branch);
  let res;
  try {
    res = await gitRun(
      repoPath,
      ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha],
      { LC_ALL: 'C' },
    );
  } catch (err) {
    throw new PlanLandingError(before, scrubSecret(safeErrorMessage(err), null), { cause: err });
  }
  if (res.code !== 0) {
    const blockers = mergeBlockers(res.stderr, {
      paths: await mergeBlockerPaths(repoPath, before, sha),
      formatPath: code,
    });
    if (blockers)
      throw new PlanLandingError(
        before,
        `The result could not be fast-forwarded in because ${blockers}.`,
      );
    const detail = scrubSecret(res.stderr || res.stdout, null);
    throw withToolOutput(
      new PlanLandingError(
        before,
        gitGaveNoAnswer(res)
          ? `Git was interrupted. Partial files may remain in the checkout. ${detail}`
          : `the checkout moved while the merge was open, so the result could not be fast-forwarded in: ${detail}`,
      ),
    );
  }
  return before;
}

/** Both mirror files, for a caller that wants to name them. */
export const PLAN_MIRROR_FILES = [HAIVE_DATA_FILES.plan, HAIVE_DATA_FILES.planMarkdown] as const;
