import { HAIVE_DATA_FILES } from '@haive/shared';
import { markProjectStateDirty } from '@haive/shared/project-state-outbox';
import { lockProjectState } from '../../../project-state/write.js';
import { watermarkAncestor } from '../../../project-state/review-watermarks.js';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { gitExec, gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import {
  decidedWorktreePath,
  forkBaseOf,
  loadTaskWorktreeDecision,
  type ForkBase,
} from '../../../repo/task-worktree.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';

/**
 * Commits that reached this repository without Haive making them.
 *
 * A repository is not only edited by Haive. A teammate pushes, the user commits from
 * their own editor, the plan-mirror PULL job merges origin into the checkout. Two layers
 * already saw that and one of them only by accident: `00a-sync-base` fetches and
 * fast-forwards the base before the branch is cut, and `02-pre-rag-sync` re-collects
 * EVERY file and dedupes on `chunk_hash`, so it never asks what changed and therefore
 * cannot miss anything. Everything derived from the code was scoped to the current task —
 * the KB prompt to `filesTouched`, the plan reconcile to this branch's merge-base diff.
 *
 * This module answers the one question none of them asked: what landed since we last
 * looked. It is deterministic, shells out to git only, and is the whole of the
 * detection — both catch-up steps read it and neither re-derives any of it.
 */

/** Per-invocation caps. Both are REPORTED rather than applied silently: a capped list a
 *  reader believes is complete is how a reviewer once approved 100 of 150 files as though
 *  it had seen them all (`changedFilesBlock`'s coverage rule). */
export const MAX_EXTERNAL_COMMITS = 200;
export const MAX_EXTERNAL_PATHS = 200;

/** Which watermark a caller is asking about. The two advance independently because the
 *  two catch-up steps are independently skippable, declinable and failable. */
export type DriftKind = 'kb' | 'plan';

export interface ExternalCommit {
  sha: string;
  subject: string;
}

export interface ExternalDrift {
  repositoryId: string | null;
  /** The tree the range was measured in, and therefore the tree a caller must read and
   *  write. Returned rather than re-resolved by each caller: `ctx.workspacePath` is only
   *  the FALLBACK for a task with no worktree (11b and 11c both resolve it the long way),
   *  so a step that used it directly would measure drift in the worktree and then commit
   *  the parent checkout — finding nothing to commit and leaving the agent's edits for
   *  `revertKbSync` to destroy at index 11. */
  worktreePath: string;
  /** The commit this task branched from — the point drift is measured UP TO, and the
   *  value a step stamps once it has reviewed through it. Null when the range could not
   *  be resolved at all, which is the only state that means "this step cannot run". */
  branchPoint: string | null;
  /** The watermark drift was measured FROM. Null on a repository never tracked. */
  since: string | null;
  /** No watermark existed (or the stored one is no longer in this repository's history).
   *  Nothing is reviewed; the branch point is stamped so tracking starts here. */
  firstRun: boolean;
  commits: ExternalCommit[];
  /** Repo-relative paths those commits touched. Derived from the surviving commits only,
   *  so a range that also contains Haive's own commits does not over-report their files. */
  changedPaths: string[];
  /** Commits/paths dropped by the caps above (0 when nothing was dropped). */
  commitsOmitted: number;
  pathsOmitted: number;
  /** Why there is nothing to review, for the step's own output. Null when there is. */
  reason: string | null;
  /** The range was resolved AND read. False only where git could not answer at all, which
   *  is the one outcome that must not advance a watermark: "nothing changed" and "we could
   *  not tell what changed" produce the same empty commit list, and stamping the second
   *  would mark commits reviewed that nobody ever saw. */
  measured: boolean;
}

const NOTHING: Omit<ExternalDrift, 'worktreePath'> & { worktreePath: string } = {
  repositoryId: null,
  worktreePath: '',
  branchPoint: null,
  since: null,
  firstRun: false,
  commits: [],
  changedPaths: [],
  commitsOmitted: 0,
  pathsOmitted: 0,
  reason: 'no repository',
  measured: false,
};

// Stored objects, as the watermark check reads them: a range computed over a replaced parent can
// leave a landed commit out, and the watermark then passes it unreviewed.
async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await gitExec(args, {
      cwd,
      env: STORED_OBJECTS_GIT_ENV,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout.toString();
  } catch {
    return null;
  }
}

async function hasCommit(cwd: string, sha: string): Promise<boolean | null> {
  const res = await gitRun(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
  if (res.code === 0) return true;
  return gitGaveNoAnswer(res) ? null : false;
}

/**
 * The commit this task's work forks from.
 *
 * The merge-base, NOT `HEAD`, for the same reason `resolveDiffBase` picks it in
 * `_impl-changes.ts`: the two execution paths commit differently and only the fork point
 * covers both. Here it matters in the other direction too — anything this task itself
 * committed is beyond the fork point and must never be presented as somebody else's work.
 *
 * Falls back to `HEAD` when the base branch is unknown or gone. A repository whose HEAD
 * does not resolve has no range at all and the caller skips.
 */
export async function resolveBranchPoint(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
): Promise<string | null> {
  if (baseBranch) {
    const sha = await resolveForkPoint(worktreePath, baseBranch);
    if (sha) return sha;
  }
  const head = await git(worktreePath, ['rev-parse', 'HEAD']);
  return head?.trim() || null;
}

/**
 * Every commit sha Haive itself put on this repository.
 *
 * The watermark advances only as far as a step actually REVIEWED, so a task's own commits
 * land inside the NEXT task's range whenever this task's catch-up did not reach a decision
 * (it errored, the switch was off, the run was abandoned and a later one merged anyway).
 * Presenting Haive's own work back to the user as external drift would be a lie, so it is
 * subtracted.
 *
 * Two sources, because a squash changes the answer. `tasks.commit_sha` is the commit
 * 10-gate-3-commit wrote on the feature branch, which survives an ordinary merge; when
 * 12-worktree-cleanup collapses the branch instead, those commits are unreachable from the
 * base tip and a NEW sha appears there, recorded in `task_steps.merge_resolve_state`.
 * Reading only the first would leave every squashed task looking external.
 *
 * Two sources and not three because `--no-merges` on the range covers the last shape:
 * cleanup's own MERGE commit has a sha nothing here records, and dropping merges removes
 * it while leaving the feature commits beneath it — which `tasks.commit_sha` then catches.
 * So all three cleanup outcomes are covered: merge by the log flag, squash by the jsonb
 * sha, fast-forward by the task sha.
 *
 * Keyed on recorded shas and never on the committer name, which is user-configurable and
 * therefore ephemeral — matching an identity string would break the moment someone sets
 * their own `git config user.name`.
 */
async function haiveOwnShas(db: Database, repositoryId: string): Promise<Set<string>> {
  const out = new Set<string>();
  const rows = await db
    .select({ sha: schema.tasks.commitSha })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.repositoryId, repositoryId), isNotNull(schema.tasks.commitSha)));
  for (const r of rows) if (r.sha) out.add(r.sha.trim());

  const squashed = await db
    .select({
      sha: sql<string | null>`${schema.taskSteps.mergeResolveState} ->> 'squashCommitSha'`,
    })
    .from(schema.taskSteps)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        isNotNull(schema.taskSteps.mergeResolveState),
      ),
    );
  for (const r of squashed) if (r.sha) out.add(r.sha.trim());
  return out;
}

/**
 * Parse `git log --format=%x00%H%x1f%s --name-only -z`.
 *
 * One git call rather than a `log` plus a `diff`, so each commit keeps its OWN paths and
 * an excluded commit's files can be dropped precisely. A range-wide `git diff` would
 * attribute Haive's files to the external set, and over-reporting scope is not free here:
 * every path becomes something an agent is told to go and read.
 */
export function parseCommitLog(stdout: string): { commit: ExternalCommit; paths: string[] }[] {
  const out: { commit: ExternalCommit; paths: string[] }[] = [];
  let header = true;
  let paths: string[] | null = null;
  for (const field of stdout.split('\0')) {
    if (field === '') {
      header = true;
      continue;
    }
    if (header) {
      header = false;
      const sep = field.indexOf('\x1f');
      paths = sep < 0 ? null : [];
      if (paths) {
        out.push({ commit: { sha: field.slice(0, sep), subject: field.slice(sep + 1) }, paths });
      }
      continue;
    }
    // git puts one newline between a commit's header and its first path.
    paths?.push(paths.length === 0 ? field.replace(/^\n/, '') : field);
  }
  return out;
}

/** Projection-only commits need no code/KB review; mixed commits retain their project paths. */
export const isDriftProjection = (path: string): boolean =>
  path.startsWith('.haive-data/state/') ||
  path === HAIVE_DATA_FILES.plan ||
  path === HAIVE_DATA_FILES.planMarkdown;

/**
 * What landed on this repository since the given watermark was stamped.
 *
 * Never throws: every failure degrades to a drift with a `reason` and no commits, because
 * a catch-up that cannot measure must not block the task it is riding.
 */
export async function resolveExternalDrift(
  ctx: StepContext,
  kind: DriftKind,
): Promise<ExternalDrift> {
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { repositoryId: true, worktreeBranch: true, worktreePath: true },
  });
  // Resolved before the early return so every path reports the tree it looked at.
  const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  const wt = prev?.output as { worktreePath?: string; baseBranch?: string } | null;
  const decision = await loadTaskWorktreeDecision(ctx.db, {
    taskId: ctx.taskId,
    columnBranch: task?.worktreeBranch,
    columnPath: task?.worktreePath,
  });
  const worktreePath = decidedWorktreePath(decision, ctx.repoPath) ?? ctx.workspacePath;
  if (!task?.repositoryId) return { ...NOTHING, worktreePath };
  const repositoryId = task.repositoryId;

  const repo = await ctx.db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { branch: true, kbSyncedCommit: true, planSyncedCommit: true },
  });
  const empty = (reason: string): ExternalDrift => ({
    ...NOTHING,
    repositoryId,
    worktreePath,
    reason,
  });

  // 01-worktree-setup's own output carries the base branch; `tasks.worktree_path` is the
  // durable half and survives a Retry that nulls step output.
  const baseBranch = forkBaseOf(wt) ?? repo?.branch ?? null;

  const branchPoint = await resolveBranchPoint(worktreePath, baseBranch);
  if (!branchPoint) return empty('this repository has no resolvable git history');

  const since = (kind === 'kb' ? repo?.kbSyncedCommit : repo?.planSyncedCommit) ?? null;

  // Missing/foreign review proof cannot mark this checkout's commits reviewed. Refuse to
  // advance until its history is available or the watermark is deliberately repaired.
  const known = since ? await hasCommit(worktreePath, since) : false;
  if (known === null) {
    return { ...empty('git could not check the recorded watermark'), branchPoint, since };
  }
  if (since && !known)
    return {
      ...empty('the recorded watermark is unavailable; review progress was not advanced'),
      branchPoint,
      since,
    };
  if (since) {
    try {
      if (!(await watermarkAncestor(worktreePath, since, branchPoint))) {
        if (await watermarkAncestor(worktreePath, branchPoint, since))
          return {
            ...empty('already reviewed through this branch point'),
            branchPoint,
            since,
            measured: true,
          };
        return {
          ...empty('the recorded watermark belongs to another history'),
          branchPoint,
          since,
        };
      }
    } catch {
      return { ...empty('git could not compare the recorded watermark'), branchPoint, since };
    }
  }
  if (!since) {
    return {
      ...NOTHING,
      repositoryId,
      worktreePath,
      branchPoint,
      since: null,
      firstRun: true,
      reason: since ? 'the recorded watermark is no longer in this history' : null,
      measured: true,
    };
  }
  if (since === branchPoint)
    return { ...empty('no new commits'), branchPoint, since, measured: true };

  const stdout = await git(worktreePath, [
    'log',
    '--format=%x00%H%x1f%s',
    '--name-only',
    '-z',
    '--no-merges',
    `${since}..${branchPoint}`,
  ]);
  if (stdout === null) {
    return { ...empty('the commit range could not be read'), branchPoint, since };
  }

  const own = await haiveOwnShas(ctx.db, repositoryId);
  const external = parseCommitLog(stdout)
    .filter((c) => !own.has(c.commit.sha))
    .map((c) => ({
      ...c,
      projectionOnly: c.paths.length > 0 && c.paths.every(isDriftProjection),
      paths: c.paths.filter((path) => !isDriftProjection(path)),
    }))
    .filter((c) => !c.projectionOnly);
  if (external.length === 0) {
    return {
      ...empty('every commit in this range was made by Haive'),
      branchPoint,
      since,
      measured: true,
    };
  }

  const kept = external.slice(0, MAX_EXTERNAL_COMMITS);
  const paths = [...new Set(kept.flatMap((c) => c.paths))];
  return {
    repositoryId,
    worktreePath,
    branchPoint,
    since,
    firstRun: false,
    commits: kept.map((c) => c.commit),
    changedPaths: paths.slice(0, MAX_EXTERNAL_PATHS),
    commitsOmitted: external.length - kept.length,
    pathsOmitted: Math.max(0, paths.length - MAX_EXTERNAL_PATHS),
    reason: null,
    measured: true,
  };
}

/** Record that a catch-up step has reviewed this repository through `sha`. */
export async function stampExternalWatermark(
  db: Database,
  repositoryId: string,
  kind: DriftKind,
  sha: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockProjectState(tx, repositoryId);
    const [repo] = await tx
      .select({
        kbSyncedCommit: schema.repositories.kbSyncedCommit,
        planSyncedCommit: schema.repositories.planSyncedCommit,
        storagePath: schema.repositories.storagePath,
        localPath: schema.repositories.localPath,
      })
      .from(schema.repositories)
      .where(eq(schema.repositories.id, repositoryId))
      .for('no key update');
    if (!repo) throw new Error('repository disappeared before its review watermark update');
    const previous = kind === 'kb' ? repo.kbSyncedCommit : repo.planSyncedCommit;
    if (previous === sha) return;
    if (previous) {
      const repoPath = repo.storagePath ?? repo.localPath;
      if (!repoPath) throw new Error('review watermark history is unavailable');
      if (await watermarkAncestor(repoPath, sha, previous)) return;
      if (!(await watermarkAncestor(repoPath, previous, sha)))
        throw new Error('review watermark histories differ');
    }
    await tx
      .update(schema.repositories)
      .set({
        ...(kind === 'kb' ? { kbSyncedCommit: sha } : { planSyncedCommit: sha }),
        updatedAt: new Date(),
      })
      .where(eq(schema.repositories.id, repositoryId));
    await markProjectStateDirty(tx, repositoryId);
  });
}

/** The commit list as prompt lines, with the omission stated the way `changedFilesBlock`
 *  states its own — a reader who is not told about a cap will assume there was none. */
export function externalCommitBlock(drift: {
  commits: readonly ExternalCommit[];
  commitsOmitted: number;
}): string {
  const lines = drift.commits.map((c) => `- ${c.sha.slice(0, 8)} ${c.subject}`);
  if (drift.commitsOmitted > 0) {
    lines.push(
      `- (+${drift.commitsOmitted} further commit(s) not listed — say so in your report ` +
        `rather than implying you saw the whole range)`,
    );
  }
  return lines.join('\n');
}
