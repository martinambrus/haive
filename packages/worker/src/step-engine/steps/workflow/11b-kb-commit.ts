import { ToolOutputError } from '../../../tool-output-error.js';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { parsePorcelainZ } from './_commit-diff.js';
import {
  KB_COMMIT_DIFF_ARTIFACT_NAME,
  buildKnowledgeDiffArtifact,
  KnowledgeStatusError,
} from './_knowledge-diff.js';
import { KB_PATHSPECS, commitKnowledgeTrees, gitRun } from './_kb-commit.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';

const DEFAULT_KB_COMMIT_MESSAGE = 'docs: update knowledge base from workflow';

interface KbCommitDetect {
  hasGit: boolean;
  workspacePath: string;
  /** Repo-relative KB/learning paths with pending changes (from git status). */
  dirtyFiles: string[];
  statusSummary: string;
  /** Stable `.haive/` path the form's diff viewer fetches — the same viewer the
   *  learning gate uses, so the files can be read AND edited here before they are
   *  committed. null when there is no usable git repo or the build failed. */
  knowledgeDiffArtifactPath: string | null;
}

interface KbCommitApply {
  committed: boolean;
  commitSha: string | null;
  message: string;
}

/** The worktree 01-worktree-setup made for this task, or undefined when it has none. */
async function loadWorktreePath(ctx: StepContext): Promise<string | undefined> {
  const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  return (prev?.output as { worktreePath?: string } | null)?.worktreePath;
}

/** Resolve the worktree the learning phase wrote into (mirrors 10-gate-3-commit /
 *  11-phase-8-learning): the worktree path from 01-worktree-setup, falling back to
 *  the repo workspace when there is no worktree row. */
async function resolveWorkspace(ctx: StepContext): Promise<string> {
  return (await loadWorktreePath(ctx)) ?? ctx.workspacePath;
}

/** `git status` over the knowledge trees: modified and untracked files alike. */
async function knowledgeStatus(workspace: string) {
  const status = await gitRun(workspace, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    '--',
    ...KB_PATHSPECS,
  ]);
  if (status.code !== 0) {
    throw new ToolOutputError(
      `git status failed in ${workspace}: ${status.stderr || status.stdout}`,
    );
  }
  return parsePorcelainZ(status.stdout);
}

interface LearningCommitOutput {
  written?: string[];
  deleted?: string[];
  investigationWritten?: string | null;
  kbSync?: { changes?: unknown[] } | null;
  kbReverted?: boolean;
}

/** True when the learning phase left local learning writes/deletions, investigation
 *  or accepted KB-sync files to commit. A global promotion alone writes no local file. */
export function hasKbToCommit(out: LearningCommitOutput | null): boolean {
  if (!out) return false;
  const wroteLearnings = Array.isArray(out.written) && out.written.length > 0;
  const deletedLearnings = Array.isArray(out.deleted) && out.deleted.length > 0;
  const inv = out.investigationWritten;
  const wroteLocalInvestigation = typeof inv === 'string' && !inv.startsWith('global-kb:');
  const keptKbSync =
    out.kbReverted !== true && Array.isArray(out.kbSync?.changes) && out.kbSync.changes.length > 0;
  return wroteLearnings || deletedLearnings || wroteLocalInvestigation || keptKbSync;
}

export const kbCommitStep: StepDefinition<KbCommitDetect, KbCommitApply> = {
  metadata: {
    id: '11b-kb-commit',
    workflowType: 'workflow',
    index: 11.5,
    title: 'Commit knowledge base',
    description:
      'Commits the knowledge-base and learning files written by the learning phase onto the feature branch so they push, merge, and travel to a clone. Under auto-continue it commits automatically; otherwise it parks for confirmation.',
    requiresCli: false,
    // Local-only / nothing-to-commit cases can be skipped without blocking the
    // task. Keep in sync with SKIPPABLE_STEP_IDS in @haive/shared.
    allowSkip: true,
    // Honor the description's "commits automatically under auto-continue": submit the
    // form's defaults (commit ticked + default message) instead of parking. Manual gates.
    autoSubmitDefaults: true,
  },

  // Accepted KB sync edits need a commit even when the learning list is empty. A Retry of the
  // learning step can report no change while an earlier run's edits are still uncommitted, so a
  // dirty knowledge tree in the worktree runs this too. Global-only promotions and captures that
  // leave the trees clean skip it, and a task with no worktree never looks at the repository root.
  async shouldRun(ctx: StepContext): Promise<boolean> {
    const learning = await loadPreviousStepOutput(ctx.db, ctx.taskId, '11-phase-8-learning');
    if (hasKbToCommit((learning?.output as LearningCommitOutput | null) ?? null)) return true;
    const worktree = await loadWorktreePath(ctx);
    if (worktree === undefined || !(await requireUsableGit(worktree))) return false;
    return (await knowledgeStatus(worktree)).length > 0;
  },

  async detect(ctx: StepContext): Promise<KbCommitDetect> {
    const workspacePath = await resolveWorkspace(ctx);
    // Throws on a corrupt repo rather than reporting "(no git)" and skipping the
    // KB commit — a broken gitfile is not an absent one.
    if (!(await requireUsableGit(workspacePath))) {
      return {
        hasGit: false,
        workspacePath,
        dirtyFiles: [],
        statusSummary: '(no git)',
        knowledgeDiffArtifactPath: null,
      };
    }
    // Porcelain over the KB pathspecs surfaces both modified (` M`) and untracked
    // (`??`) files — a first-time investigation file is untracked, so `git diff`
    // would miss it. The 3-char status prefix is stripped for the display path.
    const entries = await knowledgeStatus(workspacePath);
    const lines = entries.map((e) =>
      e.oldPath === undefined ? `${e.x}${e.y} ${e.path}` : `${e.x}${e.y} ${e.oldPath} -> ${e.path}`,
    );
    const dirtyFiles = entries.map((e) => e.path);
    // Over BOTH knowledge trees: unlike the learning gate, by this step the
    // learnings are ordinary written files. Best-effort — losing the diff costs
    // the gate its review surface, not its commit.
    let knowledgeDiffArtifactPath: string | null = null;
    try {
      knowledgeDiffArtifactPath = await buildKnowledgeDiffArtifact(workspacePath, gitRun, [], {
        pathspecs: KB_PATHSPECS,
        artifactName: KB_COMMIT_DIFF_ARTIFACT_NAME,
      });
    } catch (err) {
      if (err instanceof KnowledgeStatusError) throw err;
      ctx.logger.warn({ err }, 'failed to build kb-commit knowledge diff artifact');
    }
    return {
      hasGit: true,
      workspacePath,
      dirtyFiles,
      statusSummary: lines.join('\n') || 'No knowledge-base changes pending.',
      knowledgeDiffArtifactPath,
    };
  },

  form(_ctx, detected): FormSchema {
    return {
      title: 'Commit knowledge base',
      description: [
        `Workspace: ${detected.workspacePath}`,
        `Knowledge-base / learning files changed: ${detected.dirtyFiles.length}`,
        detected.knowledgeDiffArtifactPath
          ? 'Review the changes below — they can be edited inline before they are committed.'
          : '',
        '',
        detected.statusSummary,
      ]
        .filter(Boolean)
        .join('\n'),
      fields: [
        {
          type: 'checkbox',
          id: 'commit',
          label: 'Commit knowledge-base updates to the feature branch',
          // Default-true (when there is something to commit) means the existing
          // auto-continue mechanism auto-submits a commit; manual mode parks here.
          default: detected.hasGit && detected.dirtyFiles.length > 0,
        },
        {
          type: 'textarea',
          id: 'commitMessage',
          label: 'Commit message',
          rows: 3,
          default: DEFAULT_KB_COMMIT_MESSAGE,
        },
      ],
      submitLabel: 'Commit',
    };
  },

  async apply(ctx, args): Promise<KbCommitApply> {
    const values = args.formValues as { commit?: boolean; commitMessage?: string };
    if (!values.commit) {
      return { committed: false, commitSha: null, message: 'kb commit skipped' };
    }
    if (!args.detected.hasGit) {
      return { committed: false, commitSha: null, message: 'no git repo' };
    }
    const result = await commitKnowledgeTrees({
      workspace: args.detected.workspacePath,
      message: (values.commitMessage ?? '').trim() || DEFAULT_KB_COMMIT_MESSAGE,
      db: ctx.db,
      userId: ctx.userId,
      taskId: ctx.taskId,
    });
    if (result.committed) {
      ctx.logger.info(
        { commitSha: result.commitSha, message: result.message },
        'knowledge-base commit finalised',
      );
    }
    return result;
  },
};
