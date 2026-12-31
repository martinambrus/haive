import { schema } from '@haive/database';
import { and, desc, eq } from 'drizzle-orm';

import type { FormSchema } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { FS_RECOVERY_EXCLUDES } from '../../../repo/git-stage.js';
import { warnStep } from '../../../project-state/branch-revert.js';
import { codeBlock } from '../../markdown-literal.js';
import type { ExternalKbSyncApply } from './01e-external-kb-sync.js';
import {
  ReopenStepFormError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { parsePorcelainZ } from './_commit-diff.js';
import {
  KB_COMMIT_DIFF_ARTIFACT_NAME,
  buildKnowledgeDiffArtifact,
  KnowledgeStatusError,
} from './_knowledge-diff.js';
import {
  KB_PATHSPECS,
  MAX_NAMED_PATHS,
  commitKnowledgeTrees,
  KnowledgeCommitRefusedError,
  warnKnowledgeScan,
  gitRun,
  fingerprintKnowledge,
  measuredKnowledgePaths,
  listKnowledgePaths as listPaths,
  displayKnowledgePath as displayPath,
  matchesKnowledgeWrite,
  sameKnowledgeHeadBlob,
  knowledgeCommitLanded,
  type KnowledgeReview,
  type KnowledgeBaseline,
} from './_kb-commit.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';

const DEFAULT_KB_COMMIT_MESSAGE = 'docs: update knowledge base from workflow';

interface KbCommitDetect {
  hasGit: boolean;
  workspacePath: string;
  /** Repo-relative KB/learning paths with pending changes (from git status). */
  dirtyFiles: string[];
  statusSummary: string;
  /** A parked form must remember both the choices it offered and the exact versions shown. */
  snapshot?: KnowledgeBaseline;
  automatic?: string[];
  /** A refused selection stays individually editable across further reopens. */
  explicitSelection?: boolean;
  /** A reopened form inherits a tick only for the same version of the file. */
  reviewTicks?: [string, string][];
  measured?: string[];
  changedProposal?: string[];
  /** A prior answer on this same row must not count for a refreshed form. */
  priorSubmissionId?: string | null;
  /** The learning gate's viewer also lets people edit files here. A later edit
   *  needs a fresh review. The path is null if Git or the preview is unavailable. */
  knowledgeDiffArtifactPath: string | null;
}

interface KbCommitApply {
  committed: boolean;
  commitSha: string | null;
  message: string;
  summary?: string;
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
    ...FS_RECOVERY_EXCLUDES,
  ]);
  if (status.code !== 0) {
    throw new Error('git status failed while checking knowledge files.');
  }
  return parsePorcelainZ(status.stdout);
}

interface LearningCommitOutput {
  written?: string[];
  deleted?: string[];
  investigationWritten?: string | null;
  kbSync?: { changes?: unknown[] } | null;
  kbReverted?: boolean;
  kbRevertedFiles?: string[];
  kbSyncSkipped?: string | null;
  knowledgeWriteHashes?: Record<string, string | null>;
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

// The agent edits the KB in place. The worker writes approved learnings and the
// investigation separately, even when the person declined the agent's sync.
async function knowledgeChoices(ctx: StepContext, workspace: string, snapshot: KnowledgeBaseline) {
  const paths = new Set<string>();
  const changed = new Set<string>();
  const measured = new Set<string>();
  const external = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01e-external-kb-sync');
  const learning = await loadPreviousStepOutput(ctx.db, ctx.taskId, '11-phase-8-learning');
  function includeRun(detect: unknown) {
    const review = detect as (KnowledgeReview & { worktreePath: string }) | null;
    if (review?.worktreePath === workspace) {
      const proposal = measuredKnowledgePaths(review, snapshot);
      for (const path of proposal.matching) {
        paths.add(path);
        measured.add(path);
      }
      for (const path of proposal.changed) changed.add(path);
    }
  }
  const decision = external?.output as ExternalKbSyncApply | null;
  if (external?.status === 'done' && (decision?.decision === 'applied' || decision?.keptProposal))
    includeRun(external.detect);
  const out = learning?.output as LearningCommitOutput | null;
  if (learning?.status === 'done' && out) {
    // Even an empty revert receipt records an explicit decline.
    if (!out.kbReverted && !out.kbRevertedFiles && !out.kbSyncSkipped) includeRun(learning.detect);
    const deleted = new Set(out.deleted);
    // Older receipts name the learning files but cannot attest their bytes.
    const legacy = new Set<string>();
    if (!out.knowledgeWriteHashes) {
      for (const file of out.written ?? []) legacy.add(file);
      if (out.investigationWritten && !out.investigationWritten.startsWith('global-kb:'))
        legacy.add(out.investigationWritten);
    }
    for (const entry of snapshot.dirty) {
      // Both operation lists can name the same file. The last write can replace a deletion.
      const expected =
        out.knowledgeWriteHashes?.[entry.path] ?? (deleted.has(entry.path) ? null : undefined);
      if (expected !== undefined ? matchesKnowledgeWrite(entry, expected) : legacy.has(entry.path))
        paths.add(entry.path);
    }
    // Replay can prove an operation ran without attesting the current bytes.
    // Leave its deletions for review too, even if a measured run also removed them.
    // A final write with a recorded hash supersedes an earlier deletion.
    const incomplete =
      out.knowledgeWriteHashes &&
      out.written?.some((path) => out.knowledgeWriteHashes?.[path] === undefined);
    if (incomplete) {
      for (const path of deleted) {
        if (typeof out.knowledgeWriteHashes?.[path] === 'string') continue;
        paths.delete(path);
        measured.delete(path);
      }
    }
  }
  return {
    automatic: [...paths],
    measured: [...measured],
    changedProposal: [...changed].filter((path) => !paths.has(path)),
  };
}

// The API saves an event atomically with a person's answer. Auto-continue
// saves values alone, and the runner's autoSubmitted flag lasts only one pass.
async function latestSubmissionId(ctx: StepContext) {
  const events = schema.taskEvents;
  const event = await ctx.db.query.taskEvents.findFirst({
    where: and(
      eq(events.taskId, ctx.taskId),
      eq(events.taskStepId, ctx.taskStepId),
      eq(events.eventType, 'step.form_submitted'),
    ),
    columns: { id: true },
    orderBy: [desc(events.createdAt), desc(events.id)],
  });
  return event?.id ?? null;
}

function reviewedPaths(detected: KbCommitDetect) {
  const ticks = new Map(detected.reviewTicks);
  const automatic = new Set(detected.automatic);
  return (detected.snapshot?.dirty ?? [])
    .filter(({ path, identity }) => !automatic.has(path) && ticks.get(path) === identity)
    .map(({ path }) => path);
}

export const kbCommitStep: StepDefinition<KbCommitDetect, KbCommitApply> = {
  humanOnlyFormFields: ['additionalPaths'],
  metadata: {
    id: '11b-kb-commit',
    workflowType: 'workflow',
    index: 11.5,
    title: 'Commit knowledge base',
    description:
      'Commits the knowledge-base and learning files written by the learning phase onto the feature branch so they push, merge, and travel to a clone. Auto-continue pauses for edits to a measured proposal.',
    requiresCli: false,
    // Local-only / nothing-to-commit cases can be skipped without blocking the
    // task. Keep in sync with SKIPPABLE_STEP_IDS in @haive/shared.
    allowSkip: true,
    // A changed proposal reopens for confirmation before apply stages anything.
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
    const snapshot = entries.length
      ? await fingerprintKnowledge(workspacePath, KB_PATHSPECS, 'commit')
      : undefined;
    if (snapshot?.warning)
      await warnStep(ctx, [snapshot.warning + ' Nothing is included automatically.']);
    const choices =
      snapshot && !snapshot.warning
        ? await knowledgeChoices(ctx, workspacePath, snapshot)
        : { automatic: [] };
    const lines = entries
      .slice(0, MAX_NAMED_PATHS)
      .map((e) =>
        e.oldPath === undefined
          ? `${e.x}${e.y} ${e.path}`
          : `${e.x}${e.y} ${e.oldPath} -> ${e.path}`,
      );
    if (entries.length > lines.length)
      lines.push('and ' + (entries.length - lines.length) + ' more');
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
      ctx.logger.warn(
        { taskId: ctx.taskId, errorClass: safeErrorDetails(err).name },
        'failed to build kb-commit knowledge diff artifact',
      );
    }
    return {
      hasGit: true,
      workspacePath,
      dirtyFiles,
      snapshot,
      ...choices,
      priorSubmissionId: await latestSubmissionId(ctx),
      statusSummary: lines.join('\n') || 'No knowledge-base changes pending.',
      knowledgeDiffArtifactPath,
    };
  },

  async prepareForm(ctx, detected) {
    // The hold carries only the review. Rebuild the diff on both immediate and
    // restarted reopens so edits since the refused submission lose their ticks.
    if (!detected.reviewTicks) return;
    Object.assign(detected, await kbCommitStep.detect!(ctx));
    if (detected.explicitSelection) detected.automatic = [];
  },

  form(_ctx, detected): FormSchema {
    const automatic = new Set(detected.automatic);
    // Show inline corrections first so reviewers can find the files named in the notice.
    const offered = new Set(detected.changedProposal);
    for (const { path } of detected.snapshot?.dirty ?? []) {
      if (!automatic.has(path)) offered.add(path);
    }
    const options = [...offered].map((path) => ({ value: path, label: displayPath(path) }));
    return {
      title: 'Commit knowledge base',
      description: [
        detected.snapshot?.warning,

        automatic.size
          ? 'This commit includes ' + listPaths([...automatic]) + '.'
          : 'No files will be committed automatically.',
        options.length
          ? 'Select any other files you want to commit. Unchecked files stay in the working copy.'
          : '',
        detected.knowledgeDiffArtifactPath
          ? 'Review the changes below. The form will reopen if an included file changes or another knowledge file becomes dirty.'
          : '',
        codeBlock(detected.statusSummary),
      ]
        .filter(Boolean)
        .join('\n\n'),
      fields: [
        {
          type: 'checkbox',
          id: 'commit',
          label: 'Commit knowledge-base updates to the feature branch',
          // Default-true (when there is something to commit) means the existing
          // auto-continue mechanism auto-submits a commit; manual mode parks here.
          default: detected.hasGit && detected.dirtyFiles.length > 0,
        },
        ...(options.length
          ? [
              {
                type: 'multi-select' as const,
                id: 'additionalPaths',
                label: 'Also commit these files',
                options,
                defaults: reviewedPaths(detected),
              },
            ]
          : []),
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

  // The runner strips human-only answers before reusing them. Offer inline fixes
  // only on the fresh, parked review, never in the unattended answer it saves.
  async reconcileReusedFormValues(ctx, detected, prior) {
    if (detected.reviewTicks) return { ...prior, additionalPaths: reviewedPaths(detected) };
    if (!detected.changedProposal?.length) return prior;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { autoContinue: true },
    });
    return task?.autoContinue ? { ...prior, additionalPaths: detected.changedProposal } : prior;
  },

  async apply(ctx, args): Promise<KbCommitApply> {
    const values = args.formValues as {
      commit?: boolean;
      commitMessage?: string;
      additionalPaths?: string[];
    };
    const { snapshot, workspacePath, priorSubmissionId } = args.detected;
    const autoSubmitted =
      args.autoSubmitted ||
      (priorSubmissionId !== undefined && priorSubmissionId === (await latestSubmissionId(ctx)));
    const finish = async (result: KbCommitApply, left: string[]) => {
      if (!left.length) return result;
      const note = 'Left uncommitted ' + listPaths(left) + '.';
      await warnStep(ctx, [note]);
      return {
        ...result,
        summary: (result.committed ? 'Committed the selected knowledge changes. ' : '') + note,
      };
    };
    function reopen(message: string, refused?: string[]): never {
      if (snapshot && (!autoSubmitted || refused)) {
        const selected = new Set(refused ?? values.additionalPaths);
        throw new KnowledgeCommitRefusedError(message, {
          explicitSelection: !!refused || !!args.detected.explicitSelection,
          reviewTicks: snapshot.dirty
            .filter(({ path }) => selected.has(path))
            .map(({ path, identity }) => [path, identity]),
        });
      }
      throw new ReopenStepFormError(message, { notice: true, reuseFormValues: true });
    }
    function confirmEdits(files: string[]) {
      if (!files.length) return;
      throw new ReopenStepFormError(
        'Review the files edited after the agent finished. Confirm the selection for ' +
          listPaths(files) +
          '.',
        { notice: true, reuseFormValues: true },
      );
    }

    if (
      values.commit &&
      args.detected.dirtyFiles.length &&
      (!snapshot || !args.detected.automatic)
    ) {
      throw new ReopenStepFormError(
        'The saved review predates file selection. Review the refreshed knowledge changes before committing.',
        { notice: true, reuseFormValues: true },
      );
    }

    // Even an unattended skip preset owes a decision on an outstanding correction.
    const checkCorrections =
      autoSubmitted && (args.detected.changedProposal?.length || args.detected.measured?.length);
    const current =
      args.detected.hasGit && (values.commit || checkCorrections)
        ? await fingerprintKnowledge(workspacePath, KB_PATHSPECS, 'commit')
        : undefined;
    const shown = new Map(snapshot?.dirty.map((entry) => [entry.path, entry]));
    if (autoSubmitted && current) {
      const measured = new Set(args.detected.measured);
      const corrected = new Set(args.detected.changedProposal);
      const edits: string[] = [];
      for (const entry of current.dirty) {
        const previous = shown.get(entry.path);
        if (!previous || !sameKnowledgeHeadBlob(previous, entry)) continue;
        if (
          corrected.has(entry.path) ||
          (measured.has(entry.path) && previous.identity !== entry.identity)
        )
          edits.push(entry.path);
      }
      confirmEdits(edits);
    }
    if (!values.commit) {
      return finish(
        { committed: false, commitSha: null, message: 'kb commit skipped' },
        snapshot?.dirty.map((entry) => entry.path) ?? [],
      );
    }
    if (!current) {
      return { committed: false, commitSha: null, message: 'no git repo' };
    }
    if (current.warning && !snapshot?.warning) {
      if (!autoSubmitted) reopen(current.warning + ' Review these files again.');
      await warnStep(ctx, [current.warning + ' Nothing is included automatically.']);
    }
    const automatic = new Set(current.warning ? [] : args.detected.automatic);
    const selected = new Set(autoSubmitted ? [] : values.additionalPaths);
    const pending = new Set([...automatic, ...selected]);
    const added: string[] = [];
    const paths: string[] = [];
    const left: string[] = [];
    for (const { path, identity } of current.dirty) {
      if (shown.get(path)?.identity === identity && pending.delete(path)) {
        paths.push(path);
      } else {
        if (!shown.has(path)) added.push(path);
        left.push(path);
      }
    }
    const message = (values.commitMessage ?? '').trim() || DEFAULT_KB_COMMIT_MESSAGE;
    if (
      snapshot &&
      !paths.length &&
      (await knowledgeCommitLanded(workspacePath, snapshot, current, pending))
    ) {
      return finish({ committed: true, commitSha: current.head, message }, left);
    }

    // A reviewed path can disappear from status altogether. Check the whole
    // decision before any file in this submission reaches the index.
    if (!autoSubmitted && (pending.size || added.length)) {
      const changed = [...pending].filter((path) => shown.has(path));
      reopen(
        [
          'Nothing was committed. Review the refreshed selection. Unchanged choices were kept.',
          changed.length ? 'Changed or removed files include ' + listPaths(changed) + '.' : '',
          added.length ? 'New changes include ' + listPaths(added) + '.' : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    }
    const result = await commitKnowledgeTrees({
      workspace: workspacePath,
      paths,
      expected: shown,
      message,
      db: ctx.db,
      userId: ctx.userId,
      taskId: ctx.taskId,
      signal: ctx.signal,
    }).catch((error: unknown) => {
      // Even automatic paths need a checkbox so a reviewer can exclude a finding.
      if (error instanceof KnowledgeCommitRefusedError) reopen(error.message, paths);
      throw error;
    });
    await warnKnowledgeScan(ctx, result);
    if (result.committed) {
      ctx.logger.info(
        { commitSha: result.commitSha, taskId: ctx.taskId },
        'knowledge-base commit finalised',
      );
    }
    return finish(result, left);
  },
};
