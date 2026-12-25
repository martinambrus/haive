import { stageAllArgs } from '../../../repo/git-stage.js';
import { initialGitlinkWarnings } from '../workflow/_gitlink-registration.js';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import type { FormField, FormSchema } from '@haive/shared';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { safeErrorMessage } from '@haive/shared/logger';
import type { StepContext } from '../../step-definition.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import { initGitWorkspace } from '../../../repo/git-init.js';
import { gitWorkspaceStatus, requireUsableGit } from '../../../repo/git-workspace.js';
import { commitRecorded, stageNamed, stagedChanges } from '../onboarding/_stage-paths.js';
import { dropIgnoredRulesFiles } from '../onboarding/_rules-files.js';
import { safeDiskRel } from './02-upgrade-apply.js';
import { detectOrigin, GIT_MAX_BUFFER } from '../../../repo/git-push.js';
import { gitExec } from '../../../repo/git-exec.js';

/** Used only when neither the repo's bound credential nor the user carries an identity,
 *  preserving the bot attribution these commits have always had. */
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive Worker',
  GIT_AUTHOR_EMAIL: 'haive@local',
  GIT_COMMITTER_NAME: 'Haive Worker',
  GIT_COMMITTER_EMAIL: 'haive@local',
};

export interface UpgradeCommitDetect {
  /** False when the repo carries no git history — an uploaded / in-place repo whose
   *  onboarding never committed. The commit path then runs `git init` first; without
   *  it `git add` dies with "fatal: not a git repository". */
  hasGit: boolean;
  hasOrigin?: boolean;
  originError?: string;
}

export interface UpgradeCommitOutput {
  commitPerformed: boolean;
  commitSha: string | null;
  stagedPaths: string[];
  warnings: string[];
}

/** The words a commit step's form and commit differ in. */
export interface CommitTexts {
  title: string;
  description: string;
  submitLabel: string;
  commitLabel: string;
  /** How the no-git note names the files the step is about. */
  initNoteFiles: string;
  defaultMessage: string;
  /** Default for the no-git case, where the commit is also the repository's first and
   *  therefore holds the pre-existing project files as well. */
  initMessage: string;
}

export function repoPathsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is string => typeof p === 'string')
    .map((p) => safeDiskRel(p))
    .filter((p): p is string => p !== null);
}

export async function detectCommitRepo(ctx: StepContext): Promise<UpgradeCommitDetect> {
  // Classify rather than requireUsableGit: a corrupt `.git` must not fail this step
  // for a user who only wants to skip the commit and finish the upgrade. The commit
  // path re-checks and throws there.
  const hasGit = (await gitWorkspaceStatus(ctx.repoPath)) === 'ok';
  try {
    return { hasGit, hasOrigin: hasGit && (await detectOrigin(ctx.repoPath)) };
  } catch (err) {
    return { hasGit, hasOrigin: false, originError: safeErrorMessage(err) };
  }
}

export function commitForm(detected: UpgradeCommitDetect, texts: CommitTexts): FormSchema {
  const fields: FormField[] = [];
  if (detected.originError)
    fields.push({
      type: 'note',
      id: 'originError',
      label: 'Origin unavailable',
      body: detected.originError,
      variant: 'warning',
    });

  // No git history (onboarding never committed): committing has to create the
  // repository first. The initial commit deliberately holds the WHOLE working tree,
  // not only the upgraded files — `git worktree add` checks out tracked files only,
  // so a first commit carrying just `.claude/` would hand every later workflow task
  // an empty project.
  if (!detected.hasGit) {
    fields.push(
      {
        type: 'note',
        id: 'noGitNote',
        label: 'No git repository',
        body:
          'This repository has no git history. Committing will run `git init` in the ' +
          'repository root and create an initial commit containing every current file ' +
          `(honouring .gitignore), not only the ${texts.initNoteFiles} ones. Use the repository Terminal ` +
          'if you need a different setup (existing remote, custom .gitignore) and Retry afterwards.',
        variant: 'warning',
      },
      {
        type: 'checkbox',
        id: 'commit',
        label: 'Initialize git, then stage and commit',
        default: detected.hasOrigin === true,
      },
      {
        type: 'text',
        id: 'initBranch',
        label: 'Initial branch name',
        default: 'main',
        description: 'The branch `git init` creates.',
        visibleWhen: { field: 'commit', equals: true },
      },
    );
  } else {
    fields.push({
      type: 'checkbox',
      id: 'commit',
      label: texts.commitLabel,
      default: detected.hasOrigin === true,
    });
  }

  fields.push({
    type: 'textarea',
    id: 'commitMessage',
    label: 'Commit message',
    default: detected.hasGit ? texts.defaultMessage : texts.initMessage,
    rows: 6,
  });

  return {
    title: texts.title,
    description: texts.description,
    fields,
    submitLabel: texts.submitLabel,
  };
}

/** The `rels` that stand on disk, links refused. */
export async function presentPaths(repoPath: string, rels: readonly string[]): Promise<string[]> {
  const present: string[] = [];
  for (const rel of rels) {
    if (await hasWorkspaceEntry(repoPath, rel)) present.push(rel);
  }
  return present;
}

/** A removal has nothing on disk to name; `git rm --cached` records it, and skips what git never
 *  tracked. Only while the path is proven absent: one that cannot be read is not a removal. */
export async function provenGone(
  repoPath: string,
  rels: readonly string[],
  warnings: string[],
): Promise<string[]> {
  const removed: string[] = [];
  for (const rel of rels) {
    const gone = await lstatNoFollow(repoPath, rel, { strict: true }).then(
      (entry) => entry === null,
      (err: unknown) => {
        const cause = err instanceof Error ? err.message : String(err);
        warnings.push(`${rel} was not staged as removed: it could not be checked: ${cause}`);
        return false;
      },
    );
    if (gone) removed.push(rel);
  }
  return removed;
}

/** Init the repository where there is none, drop the ignored rules files, then commit exactly the
 *  named paths. A git failure throws: the person asked for the commit. */
export async function commitPaths(
  ctx: StepContext,
  args: {
    values: Record<string, unknown>;
    add: string[];
    remove: string[];
    /** The rules and settings files left out when git ignores them. */
    checked: ReadonlySet<string>;
    texts: CommitTexts;
    warnings: string[];
    logTag: string;
    errorPrefix: string;
    expectedHead?: string;
    /** Run once git holds the paths, whether this commit put them there or an earlier one. */
    onSettled?: () => Promise<void>;
  },
): Promise<UpgradeCommitOutput> {
  const { values, texts, warnings } = args;
  let commitPerformed = false;
  let commitSha: string | null = null;
  const stagedPaths: string[] = [];

  try {
    // A repo whose onboarding never committed carries no git history, so `git add`
    // dies with "fatal: not a git repository". Create the repo first, then stage the
    // WHOLE working tree: `git worktree add` checks out tracked files only, so a first
    // commit holding just the upgraded files would hand every later workflow task an
    // empty project. A .gitignore already on disk is honoured by `add -A`.
    // requireUsableGit rather than detect.hasGit: it throws on a `.git` git refuses
    // (corruption gets reported, never initialized over) and it re-reads state detect
    // may have missed, e.g. a Terminal-tab `git init`.
    let didInit = false;
    if (!(await requireUsableGit(ctx.repoPath))) {
      const initBranch =
        (typeof values.initBranch === 'string' ? values.initBranch : '').trim() || 'main';
      await initGitWorkspace(ctx.repoPath, initBranch);
      didInit = true;
      warnings.push(...(await initialGitlinkWarnings(ctx)));
      await gitExec(stageAllArgs(), { cwd: ctx.repoPath, maxBuffer: GIT_MAX_BUFFER });
      ctx.logger.info({ initBranch }, `${args.logTag}: initialized git repository`);
    }
    // After any init, so a repository that had no git yet is checked against its .gitignore too.
    const { keep: toStage, warnings: ignored } = await dropIgnoredRulesFiles(
      ctx.repoPath,
      args.add,
      args.checked,
    );
    warnings.push(...ignored);
    const message =
      typeof values.commitMessage === 'string' && values.commitMessage.trim().length > 0
        ? values.commitMessage
        : didInit
          ? texts.initMessage
          : texts.defaultMessage;
    const resolved = await resolveGitEnv(ctx.db, { userId: ctx.userId, taskId: ctx.taskId });
    const identity = Object.keys(resolved).length > 0 ? resolved : FALLBACK_GIT_IDENTITY;
    const commitEnv = { ...process.env, ...identity };
    let staged: string[];
    if (didInit) {
      // The first commit of a new repository holds the whole index on purpose.
      await stageNamed(ctx.repoPath, toStage, args.remove);
      staged = await stagedChanges(ctx.repoPath);
      if (staged.length > 0) {
        await gitExec(['commit', '-m', message], {
          cwd: ctx.repoPath,
          env: commitEnv,
          maxBuffer: GIT_MAX_BUFFER,
        });
      }
    } else {
      // Any other commit is built in a private index, so what the person staged stays theirs.
      const plan = { add: toStage, remove: args.remove };
      staged = await commitRecorded(ctx.repoPath, plan, message, commitEnv, warnings, undefined, {
        expectedHead: args.expectedHead,
      });
    }
    stagedPaths.push(...staged);

    if (staged.length === 0) {
      warnings.push('no changes to commit (files already committed or identical)');
      await args.onSettled?.();
      return { commitPerformed, commitSha, stagedPaths, warnings };
    }

    const { stdout } = await gitExec(['rev-parse', 'HEAD'], { cwd: ctx.repoPath });
    commitSha = stdout.trim();
    commitPerformed = true;
    await args.onSettled?.();
  } catch (err) {
    const message = safeErrorMessage(err);
    ctx.logger.warn({ err }, `${args.logTag} failed`);
    // The user explicitly asked to commit; a git failure must be loud, not a silent
    // `done` with a buried warning. The step before already wrote the files and the
    // artifact rows, so a Retry re-attempts the stage + commit safely. The two no-op
    // paths (nothing to stage, nothing staged) stay warnings — they are
    // legitimate outcomes, not failures.
    // Keep the cause so the runner and queue boundary still recognize bound queries.
    throw new Error(`${args.errorPrefix}${message}`, {
      cause: err,
    });
  }

  return { commitPerformed, commitSha, stagedPaths, warnings };
}
