import { ToolOutputError, withToolOutput } from '../../../tool-output-error.js';
import { assertWorktreeRestored, keptForSharer } from '../../../repo/worktree-restore.js';
import { stageAllArgs } from '../../../repo/git-stage.js';
import { initialGitlinkWarnings } from './_gitlink-registration.js';
import { warnStep } from '../../../project-state/branch-revert.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import type { FormField, FormSchema } from '@haive/shared';
import { safeErrorDetails, scrubErrorPaths } from '@haive/shared/logger';
import { isBranchName } from '@haive/shared/git-args';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { appendStepWarning, assertOwnsStep } from '../../step-ownership.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import {
  type FileIdentity,
  lstatNoFollow,
  relUnder,
  removeFileIfIdentityNoFollow,
  renameNoFollow,
} from '@haive/shared/fs-safe';
import { ensureSandboxWritableTree } from '../../../repo/worktree-permissions.js';
import { ensureGitExcludeEntry, initGitWorkspace } from '../../../repo/git-init.js';
import { findBranchClaimant } from '../../../repo/worktree-claims.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { carryUntrackedForTask } from '../../../repo/carry-untracked.js';
import {
  WORKTREE_SUBDIR,
  sandboxWorktreePath,
  worktreeDirName,
} from '../../../repo/worktree-paths.js';
import { readCheckoutBranch, recordedBranch } from '../../../repo/checkout-head.js';
import { gitRun } from '../../../repo/git-exec.js';
import {
  blockedWorktreePath,
  isWorktreeRegistered,
  pruneWorktreesBeforeAdd,
  rethrowWorktreePathError,
  worktreeDirectoryEmpty,
} from '../../../repo/git-workspace.js';
import { code, literal } from '../../markdown-literal.js';

const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

interface WorktreeDetect {
  hasGit: boolean;
  currentBranch: string | null;
  isClean: boolean;
  /** Pre-filled feature/fix branch name derived from the task title, bumped past any
   *  name already taken in this repo (`feature/x` -> `feature/x-2`). */
  proposedBranch: string;
  /** The un-bumped proposal when `proposedBranch` had to be suffixed, else null. Drives
   *  the form's collision note — a silently renamed default reads as a bug. */
  proposalBumpedFrom: string | null;
  /** Base branch chosen + freshened by 00a-sync-base. Null when that step skipped
   *  (no git, no origin) or for an older task created before the step existed; the
   *  apply falls back to the parent's current branch in that case. */
  syncedBase: string | null;
  /** The proposal is this task's own branch from an earlier apply, so a Retry re-enters its
   *  worktree. Absent on a detect stored before the field existed. */
  proposalIsOwnBranch?: boolean;
  /** Why the checkout's branch read failed, unless a separate HEAD probe proved the repository
   *  unborn. Absent on a detect stored before the field existed. */
  currentBranchError?: string | null;
}

interface WorktreeApply {
  mode: 'worktree';
  worktreePath: string;
  sandboxWorktreePath: string;
  branchName: string;
  /** The branch the worktree was created FROM. Recorded so 12-worktree-cleanup can
   *  merge the worktree branch back into it (and the safety check can verify the
   *  parent repo is still on it). */
  baseBranch: string;
  /** The commit of `baseBranch` the branch was forked from, which fork-point reads keep. */
  baseCommit?: string;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Slash-aware branch normalizer: slugifies each `/`-separated segment so a
 *  `feature/<title>` / `fix/<title>` name keeps its prefix slash (plain slugify
 *  flattens it). Caps total length and trims trailing separators. */
export function slugifyBranch(input: string): string {
  const segments = input
    .toLowerCase()
    .split('/')
    .map((s) => s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean);
  const joined = segments
    .join('/')
    .slice(0, 60)
    .replace(/[-/]+$/g, '');
  return joined || 'feature-task';
}

/** A bug-fix task is flagged at creation (tasks.metadata.category='bugfix') or
 *  inferred from the title/description. Mirrors detectBugFix in 11-phase-8-learning. */
export function isBugBranch(
  title: string,
  description: string | null,
  category: string | null,
): boolean {
  if (category === 'bugfix') return true;
  return /\b(bug|fix|regression|hotfix|broken|crash)\b/i.test(`${title} ${description ?? ''}`);
}

/** Pre-filled branch name from the task title: `feature/<slug>` or `fix/<slug>`,
 *  kept concise (well under Git's ref-length limit). */
export function proposeBranchName(title: string, isBug: boolean): string {
  const slug = slugify(title).slice(0, 40).replace(/-+$/g, '') || 'task';
  return `${isBug ? 'fix' : 'feature'}/${slug}`;
}

/** First free name at or after `base`: `x`, `x-2`, `x-3`, … `taken` is asked about the
 *  branch AND its worktree directory by the caller, because `worktreeDirName` flattens
 *  slashes — `feature/x` and `feature-x` are distinct refs that land in one directory.
 *  Bounded so a pathological repo cannot spin; apply's claim guard catches the rest. */
export function nextFreeBranchName(
  base: string,
  taken: (name: string) => boolean,
  limit = 50,
): string {
  if (!taken(base)) return base;
  for (let n = 2; n <= limit; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken(candidate)) return candidate;
  }
  return `${base}-${limit + 1}`;
}

function baseUnreadableText(error: string): string {
  return `${error}. The earlier sync step recorded no base branch, so this step cannot tell which branch to fork the worktree from. Retry this step to read the branch again.`;
}

/** Local branch names in the parent clone. An empty set on failure: a missing list must
 *  only weaken the uniqueness proposal, never block setup — the claim guard in apply is
 *  the check that has to be right. */
async function listLocalBranches(repoPath: string): Promise<Set<string>> {
  const res = await gitRun(repoPath, [
    'for-each-ref',
    '--format=%(refname:lstrip=2)',
    'refs/heads',
  ]);
  if (res.code !== 0) return new Set();
  return new Set(
    res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

async function initGitRepo(
  ctx: StepContext,
  initBranch: string,
  commitMessage: string,
): Promise<void> {
  const userEnv = await resolveGitEnv(ctx.db, { userId: ctx.userId, taskId: ctx.taskId });
  const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;

  // CLI preflight may previously have written internal `.haive/` data. initGitWorkspace
  // excludes it BEFORE the initial `git add -A`; doing this after the commit allowed the
  // old ownership marker to become tracked and appear in every linked worktree.
  await initGitWorkspace(ctx.repoPath, initBranch);
  await initialGitlinkWarnings(ctx);
  const add = await gitRun(ctx.repoPath, stageAllArgs());
  if (add.code !== 0) {
    throw new ToolOutputError(`git add -A failed (exit ${add.code}): ${add.stderr || add.stdout}`);
  }
  const before = await gitRun(ctx.repoPath, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (before.code !== 0 && before.code !== 1) {
    throw new ToolOutputError(
      `git HEAD read failed (exit ${before.code}): ${before.stderr || before.stdout}`,
    );
  }
  const commit = await gitRun(
    ctx.repoPath,
    ['commit', '--allow-empty', '-m', commitMessage],
    commitEnv,
  );
  if (commit.code !== 0) {
    // With malformed .gitmodules, git can fail after updating HEAD while inspecting the new gitlink.
    const after = await gitRun(ctx.repoPath, ['rev-parse', '-q', '--verify', 'HEAD']);
    if (after.code !== 0 || (before.code === 0 && after.stdout.trim() === before.stdout.trim())) {
      throw new ToolOutputError(
        `git commit failed (exit ${commit.code}): ${commit.stderr || commit.stdout}`,
      );
    }
    const exited = `The initial commit landed, but git commit exited ${commit.code}:`;
    const detail = scrubErrorPaths((commit.stderr || commit.stdout).trim());
    ctx.logger.warn(
      { taskId: ctx.taskId, code: commit.code },
      'initial commit landed with a nonzero exit',
    );
    try {
      await warnStep(ctx, [`${exited} ${literal(detail)}`]);
    } catch (err) {
      ctx.logger.warn({ err }, 'Could not save initial-commit outcome; continuing');
    }
  }
  ctx.logger.info({ initBranch }, 'initialized new git repository');
}

// Git can reuse the pruned administrative directory on the next add. A live
// gitfile in the saved folder would then point at the new branch and index.
async function retireSavedGitfile(ctx: StepContext, tx: DbTx, saved: string): Promise<void> {
  const gitfile = `${saved}/.git`;
  try {
    const entry = await lstatNoFollow(ctx.repoPath, gitfile, { strict: true, bigint: true });
    if (entry?.kind === 'file') {
      const target = `${gitfile}.set-aside`;
      // A stop between link and unlink leaves two names for the same file.
      // Finish only that unlink, preserving a replacement at either name.
      const retired = await lstatNoFollow(ctx.repoPath, target, { strict: true, bigint: true });
      if (retired?.kind === 'file' && sourceId(retired.stats) === sourceId(entry.stats)) {
        const result = await removeFileIfIdentityNoFollow(ctx.repoPath, gitfile, retired.stats);
        if (result === 'kept') throw new Error('The saved gitfile changed during recovery.');
        return;
      }
      await renameNoFollow(ctx.repoPath, gitfile, target, {
        noReplace: true,
        regularFileOnly: true,
      });
    }
  } catch (err) {
    ctx.logger.warn(
      { taskId: ctx.taskId, saved, cause: safeErrorDetails(err) },
      'Could not set the saved gitfile aside',
    );
    await appendStepWarning(
      tx,
      ctx.taskStepId,
      `Haive could not set ${code(gitfile)} aside. Git commands in that folder may act on the task branch. Haive’s secret-mask reader may also use that branch’s index and leave sensitive files in the saved folder unmasked.`,
    );
  }
}

const SET_ASIDE_EVENT = 'worktree.set_aside';
const SET_ASIDE_FAILED = 'worktree.set_aside_failed';

function sourceId({ dev, ino }: FileIdentity): string {
  return `${dev}:${ino}`;
}

// The same note on a resumed row is deduplicated by appendStepWarning. A Retry
// that cleared the warning or opened another row needs the target again.
function setAsideNote(worktreePath: string, saved: string): string {
  return `Haive chose ${code(saved)} to save what was at ${code(worktreePath)} before setup. If the move succeeds, check the copy for work you want to keep before removing it.`;
}

async function recoverSetAsides(ctx: StepContext): Promise<void> {
  const events = await ctx.db.query.taskEvents.findMany({
    where: and(
      eq(schema.taskEvents.taskId, ctx.taskId),
      inArray(schema.taskEvents.eventType, [SET_ASIDE_EVENT, SET_ASIDE_FAILED]),
    ),
    columns: { eventType: true, payload: true },
  });
  const failed = new Set(
    events.filter((e) => e.eventType === SET_ASIDE_FAILED).map((e) => e.payload?.saved),
  );
  for (const { eventType, payload } of events) {
    if (eventType !== SET_ASIDE_EVENT || failed.has(payload?.saved)) continue;
    const { worktreePath, saved } = payload ?? {};
    // Only the sibling chosen by setup can authorize a gitfile rename.
    if (
      typeof worktreePath !== 'string' ||
      typeof saved !== 'string' ||
      path.dirname(worktreePath) !== WORKTREE_SUBDIR ||
      path.dirname(saved) !== WORKTREE_SUBDIR ||
      !saved.startsWith(`${worktreePath}.set-aside-`) ||
      !saved.includes('~')
    )
      continue;
    const entry = await lstatNoFollow(ctx.repoPath, saved, { strict: true }).catch(
      rethrowWorktreePathError,
    );
    if (!entry || entry.kind === 'symlink') continue;
    // A remount can change the device number. An empty directory holds
    // nothing to protect, whether it was just reserved or already moved.
    if (entry.kind === 'directory' && (await worktreeDirectoryEmpty(ctx.repoPath, saved))) continue;
    await ctx.db.transaction(async (tx) => {
      await appendStepWarning(tx, ctx.taskStepId, setAsideNote(worktreePath, saved));
      if (entry.kind === 'directory') await retireSavedGitfile(ctx, tx, saved);
    });
  }
}

async function setAsideWorktree(
  ctx: StepContext,
  worktreePath: string,
  source: FileIdentity & { isDirectory(): boolean },
): Promise<void> {
  // A lost registration says nothing about uncommitted work. Git forbids ~ in
  // refs, so no branch can map to this sibling when its slashes are flattened.
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const saved = `${worktreePath}.set-aside-${stamp}~${randomUUID().slice(0, 8)}`;
  // Commit the intent before touching the folder. A worker can die after the
  // rename with nothing left at the source to tell the next setup what moved.
  await ctx.db.transaction(async (tx) => {
    await appendStepWarning(tx, ctx.taskStepId, setAsideNote(worktreePath, saved));
    await tx.insert(schema.taskEvents).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: SET_ASIDE_EVENT,
      payload: { worktreePath, saved, intent: true },
    });
  });

  // Retry can take the row between transactions. Hold it across both renames
  // and commit any failure warning before refusing setup.
  const refusal = await ctx.db.transaction(async (tx) => {
    await assertOwnsStep(tx, ctx.taskStepId);
    const fields = { taskId: ctx.taskId, worktreePath, saved };
    try {
      await renameNoFollow(ctx.repoPath, worktreePath, saved, { noReplace: true });
    } catch (err) {
      ctx.logger.warn(
        { ...fields, cause: safeErrorDetails(err) },
        'Could not move an unregistered worktree path aside',
      );
      const reason = `Haive could not move aside the entry at ${code(worktreePath)}.`;
      await appendStepWarning(tx, ctx.taskStepId, `${reason} Nothing was saved to ${code(saved)}.`);
      await tx.insert(schema.taskEvents).values({
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        eventType: SET_ASIDE_FAILED,
        payload: { worktreePath, saved },
      });
      return blockedWorktreePath(reason);
    }
    ctx.logger.warn(fields, 'Moved an unregistered worktree path aside');
    if (source.isDirectory()) await retireSavedGitfile(ctx, tx, saved);
    return null;
  });
  if (refusal) throw refusal;
}

export const worktreeSetupStep: StepDefinition<WorktreeDetect, WorktreeApply> = {
  metadata: {
    id: '01-worktree-setup',
    workflowType: 'workflow',
    index: 1,
    title: 'Worktree setup',
    description:
      'Creates a mandatory git worktree inside the repo at .haive/worktrees/<branch>. All subsequent work runs in the worktree, never in the main checkout.',
    requiresCli: false,
  },

  async detect(ctx: StepContext): Promise<WorktreeDetect> {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { title: true, description: true, metadata: true, worktreeBranch: true },
    });
    const title = task?.title ?? '';
    const category = (task?.metadata as { category?: string } | null)?.category ?? null;
    const baseProposal = proposeBranchName(
      title,
      isBugBranch(title, task?.description ?? null, category),
    );

    // The base branch picked + freshened by 00a-sync-base (runs before this step).
    const syncPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '00a-sync-base');
    const syncedBase = (syncPrev?.output as { base?: string | null } | null)?.base ?? null;

    // The repository's OWN `.git`, walked from the root rather than joined: a repo can ship a
    // `.git` that is a link, and a link there is not this checkout's git dir — the same verdict
    // `git-workspace`'s probe reached.
    const hasGit = await hasWorkspaceEntry(ctx.repoPath, '.git');
    if (!hasGit) {
      return {
        hasGit: false,
        currentBranch: null,
        isClean: true,
        proposedBranch: baseProposal,
        proposalBumpedFrom: null,
        syncedBase,
        proposalIsOwnBranch: false,
      };
    }
    const { branch: currentBranch, error } = await readCheckoutBranch(ctx.repoPath);
    const currentBranchError = error
      ? `could not read the checkout's current branch: ${error}`
      : null;
    const status = await gitRun(ctx.repoPath, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=all',
    ]);
    // Never PROPOSE a name that already exists here. `git worktree add <path> <branch>`
    // adopts an existing branch and its commits instead of forking the base 00a-sync-base
    // freshened, and when that branch's worktree is still registered the new task silently
    // shares the other task's directory.
    const taken = await listLocalBranches(ctx.repoPath);
    const takenDirs = new Set([...taken].map(worktreeDirName));
    // A Retry nulls this step's output but not the task's recorded branch, and bumping past it
    // would fork a fresh worktree from the base and leave the task's work in the old one.
    const own = task?.worktreeBranch ?? null;
    const isOwn = own !== null && taken.has(own);
    const proposedBranch = isOwn
      ? own
      : nextFreeBranchName(
          baseProposal,
          (name) => taken.has(name) || takenDirs.has(worktreeDirName(name)),
        );
    return {
      hasGit: true,
      currentBranch,
      isClean: status.code === 0 && status.stdout.trim().length === 0,
      proposedBranch,
      proposalBumpedFrom: isOwn || proposedBranch === baseProposal ? null : baseProposal,
      syncedBase: await recordedBranch(ctx.repoPath, syncedBase),
      proposalIsOwnBranch: isOwn,
      currentBranchError,
    };
  },

  form(_ctx, detected): FormSchema {
    if (!detected.hasGit) {
      return {
        title: 'Worktree setup',
        description:
          'No git repository detected at the repo root. Submit to initialize one — Haive will run `git init`, stage every current file, and create an initial commit. Then a worktree will be created for your feature branch. Use the repository Terminal if you need a more complex setup (existing remote, custom .gitignore, etc.) and Retry afterwards.',
        fields: [
          {
            type: 'text',
            id: 'branchName',
            label: 'Feature branch name',
            placeholder: 'feature/my-change',
            default: detected.proposedBranch,
            required: true,
          },
          {
            type: 'text',
            id: 'initBranch',
            label: 'Initial branch name',
            default: 'main',
            description: 'The branch `git init` creates. Also used as the base branch.',
          },
          {
            type: 'text',
            id: 'commitMessage',
            label: 'Initial commit message',
            default: 'Initial commit (via Haive)',
          },
        ],
        submitLabel: 'Initialize git & create worktree',
      };
    }
    // Base is chosen + freshened earlier by 00a-sync-base; show it read-only here.
    const base = detected.syncedBase ?? detected.currentBranch ?? 'main';
    const baseUnknown = Boolean(detected.currentBranchError) && !detected.syncedBase;
    const fields: FormField[] = [
      {
        type: 'text',
        id: 'branchName',
        label: 'Feature branch name',
        placeholder: 'feature/my-change',
        default: detected.proposedBranch,
        required: true,
      },
    ];
    if (detected.proposalBumpedFrom) {
      fields.push({
        type: 'note',
        id: 'branchTakenNote',
        label: 'Branch name adjusted',
        body: `**${detected.proposalBumpedFrom}** already exists in this repository, so **${detected.proposedBranch}** is proposed instead. Two tasks cannot share a branch — they would work in the same worktree directory. The original name frees up once the task holding it is completed or cancelled.`,
        variant: 'info',
      });
    }
    if (detected.currentBranchError && !detected.syncedBase) {
      fields.push({
        type: 'note',
        id: 'currentBranchUnreadable',
        label: 'Current branch not read',
        body: baseUnreadableText(detected.currentBranchError),
        variant: 'warning',
      });
    }
    return {
      title: 'Worktree setup',
      description: baseUnknown
        ? `Base branch: not known. Working tree ${detected.isClean ? 'clean' : 'dirty'}. The worktree cannot be prepared until the base branch can be read.`
        : detected.proposalIsOwnBranch
          ? `Base branch: ${base}. Working tree ${detected.isClean ? 'clean' : 'dirty'}. This task already has a worktree on ${detected.proposedBranch}: submitting re-enters it and keeps its work. A different name starts a new worktree from ${base}.`
          : `Base branch: ${base}. Working tree ${detected.isClean ? 'clean' : 'dirty'}. A new worktree will be created inside the repo at .haive/worktrees/<branch>, branched from ${base}.`,
      fields,
      submitLabel: 'Prepare workspace',
    };
  },

  async apply(ctx, args): Promise<WorktreeApply> {
    const values = args.formValues as {
      branchName?: string;
      baseBranch?: string;
      initBranch?: string;
      commitMessage?: string;
    };
    const branchName = slugifyBranch(values.branchName ?? 'feature-task');

    // Refuse a branch another live task already holds, BEFORE any git mutation (an init
    // that then failed would leave a half-set-up repo). The reuse path below is silent on
    // purpose — a Retry must re-enter this task's own worktree — so without this check a
    // second task adopts the first one's tree and branch and nothing reports it.
    const owner = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true },
    });
    if (owner?.repositoryId) {
      const claimant = await findBranchClaimant(ctx.db, {
        repositoryId: owner.repositoryId,
        branchName,
        taskId: ctx.taskId,
      });
      if (claimant) {
        const sharesDir = claimant.worktreeBranch && claimant.worktreeBranch !== branchName;
        throw new Error(
          (sharesDir
            ? `Branch "${branchName}" shares its worktree directory with branch ` +
              `"${claimant.worktreeBranch}", held by task "${claimant.title}" ` +
              `(${claimant.id}, ${claimant.status}).`
            : `Branch "${branchName}" is already held by task "${claimant.title}" ` +
              `(${claimant.id}, ${claimant.status}).`) +
            ` Two tasks cannot share a branch — both would work in the same worktree ` +
            `directory. Retry this step and pick a different name, or finish/cancel that task first.`,
        );
      }
    }

    const dirName = worktreeDirName(branchName);
    let base: string;

    if (!args.detected.hasGit) {
      const initBranch = (values.initBranch ?? 'main').trim() || 'main';
      const commitMessage = (values.commitMessage ?? 'Initial commit (via Haive)').trim();
      await initGitRepo(ctx, initBranch, commitMessage);
      base = initBranch;
    } else {
      // Prefer the base 00a-sync-base picked + freshened; fall back to a legacy form
      // value (older tasks) then the parent's current branch.
      const known = args.detected.syncedBase ?? values.baseBranch ?? args.detected.currentBranch;
      if ((known === null || known === undefined) && args.detected.currentBranchError) {
        throw new ToolOutputError(baseUnreadableText(args.detected.currentBranchError));
      }
      base = (await recordedBranch(ctx.repoPath, known ?? null)) ?? 'main';
    }
    // A base from an older task's form or 00a output was never checked; it reaches git below.
    if (!isBranchName(base)) {
      throw new Error(`${JSON.stringify(base)} is not a branch name git accepts`);
    }

    await recoverSetAsides(ctx);
    await ensureGitExcludeEntry(ctx.repoPath);

    const worktreePath = path.join(ctx.repoPath, WORKTREE_SUBDIR, dirName);
    const branchExists = await gitRun(ctx.repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branchName}`,
    ]);

    const relative = relUnder(ctx.repoPath, worktreePath);
    await pruneWorktreesBeforeAdd(ctx.repoPath);
    const isRegistered = await isWorktreeRegistered(ctx.repoPath, worktreePath);

    const branchLog = { taskId: ctx.taskId, worktreePath: relative, branchName };
    if (isRegistered) {
      ctx.logger.info(branchLog, 'reusing existing worktree');
    } else {
      const entry = await lstatNoFollow(ctx.repoPath, relative, {
        strict: true,
        bigint: true,
      }).catch(rethrowWorktreePathError);
      if (entry?.kind === 'symlink')
        throw blockedWorktreePath(`${code(relative)} is a symbolic link.`);
      if (entry) {
        const kept = await assertWorktreeRestored(ctx.db, ctx.taskId, {
          anchor: ctx.repoPath,
          rel: relative,
        }).catch(keptForSharer);
        if (kept) throw new Error(`${kept.message}. Choose another branch.`);
        await setAsideWorktree(ctx, relative, entry.stats);
      }
      // Git detaches HEAD if given the full ref of the branch to check out.
      // Only the starting revision for a new branch takes a full ref.
      let addArgs = ['worktree', 'add', worktreePath, branchName];
      if (branchExists.code !== 0) {
        // A tag named like the base would make the plain name ambiguous.
        const ref = `refs/heads/${base}`;
        const local = await gitRun(ctx.repoPath, ['show-ref', '--verify', '--quiet', ref]);
        addArgs = [
          'worktree',
          'add',
          '-b',
          branchName,
          worktreePath,
          local.code === 0 ? ref : base,
        ];
      }
      const result = await gitRun(ctx.repoPath, addArgs);
      if (result.code !== 0) {
        throw withToolOutput(
          Object.assign(
            new Error(
              `git worktree add failed (exit ${result.code}): ${result.stderr || result.stdout}`,
            ),
            { code: result.code },
          ),
        );
      }
      ctx.logger.info(
        { ...branchLog, branchExists: branchExists.code === 0 },
        'worktree branch resolved',
      );
    }

    let baseCommit: string | null;
    if (!isRegistered && branchExists.code !== 0) {
      const forked = await gitRun(worktreePath, ['rev-parse', '--verify', 'HEAD']);
      baseCommit = forked.code === 0 ? forked.stdout.trim() : null;
    } else {
      // A branch that already holds work: a Retry keeps what an earlier pass recorded for this
      // branch and base. Another existing branch picked on Retry has a base of its own.
      const recorded = await ctx.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { worktreeBranch: true, worktreeBaseBranch: true, worktreeBaseCommit: true },
      });
      const prior =
        recorded?.worktreeBranch === branchName && recorded.worktreeBaseBranch === base
          ? (recorded.worktreeBaseCommit ?? null)
          : null;
      baseCommit =
        (await resolveForkPoint(worktreePath, prior ? { branch: base, commit: prior } : base)) ??
        prior;
    }

    // Durable record for the cancel reaper and a Retry's proposal, written once the worktree exists:
    // a Retry nulls this step's `output`, and either step below can still fail the apply.
    await ctx.db
      .update(schema.tasks)
      .set({
        worktreePath,
        worktreeBranch: branchName,
        worktreeBaseBranch: base,
        worktreeBaseCommit: baseCommit,
      })
      .where(eq(schema.tasks.id, ctx.taskId));

    // `git worktree add` runs as the worker (root in compose), while cli-exec
    // runs as uid 1000. Repair both new and reused worktrees and fail before a
    // model call if the ownership cannot be made writable.
    await ensureSandboxWritableTree(ctx.repoPath, relative);

    // `git worktree add` checks out TRACKED files only, so the repo's untracked runtime
    // files (a test suite's .env, settings.local.php …) exist at the root and nowhere here.
    // Runs for reused worktrees too, so one created before this existed is healed on retry.
    await carryUntrackedForTask(ctx.db, ctx.taskId, ctx.repoPath, worktreePath);

    const sandboxWorktree = sandboxWorktreePath(ctx.sandboxWorkdir, branchName);
    ctx.logger.info({ ...branchLog, base }, 'worktree created');
    return {
      mode: 'worktree',
      worktreePath,
      sandboxWorktreePath: sandboxWorktree,
      branchName,
      baseBranch: base,
      ...(baseCommit ? { baseCommit } : {}),
    };
  },
};
