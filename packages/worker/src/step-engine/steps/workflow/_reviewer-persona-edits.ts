/**
 * Did the change under review touch the persona of a seat that judges it?
 *
 * Those seats, a prompt step marked as judging the change included, read their persona from the
 * commit the task branched from (`readForkPointPersonas`, `readForkPointTemplatePersonas`),
 * so an edit to one never applied to this review. The gate says so: which files differ from the fork
 * point, and which copy a persona-bearing judging dispatch may receive. The edit itself is part of the change
 * and is reviewed as such; this only keeps a person from assuming the reviewers followed it.
 */
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StatusSummaryItem } from '@haive/shared';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import { parsePinnedCustomSteps } from '@haive/shared/modularity';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { listForkPointFiles, resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { readGitBlobs } from '../../../repo/git-blobs.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import {
  MARKDOWN_AGENT_DIRS,
  templatePersonaCandidates,
} from '../../../orchestrator/agent-isolation.js';
import { personaIdsByStep } from '../../../orchestrator/persona-start-check.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { forkBaseOf, type ForkBase } from '../../../repo/task-worktree.js';
import { FORK_POINT_PERSONA_IDS } from '../_retrieval-guidance.js';

/** A persona larger than this is never used by any seat (the paste budget is far smaller), so it is
 *  not compared. */
export const COMPARE_MAX_BYTES = 1024 * 1024;

export interface ReviewerPersonaEdit {
  id: string;
  rel: string;
  /** `added` has no fork-point copy; a removed file can still supply a fork-point persona. */
  change: 'edited' | 'added' | 'removed';
}

/** `unknown`: the fork point could not be established or its persona tree could not be read. */
export type ReviewerPersonaCheck =
  | { state: 'unchanged' }
  | { state: 'unknown'; reason?: 'root-mode' }
  | { state: 'edited'; edits: ReviewerPersonaEdit[] };

const lf = (bytes: Buffer): string => bytes.toString('utf8').replaceAll('\r\n', '\n');

/** The working copy: its text, `absent`, or `refused` for anything that is not a regular file
 *  (a link, a directory) or that is too large to compare. */
async function workingCopy(
  workspace: string,
  rel: string,
  maxBytes: number,
): Promise<{ kind: 'file'; text: string } | { kind: 'absent' } | { kind: 'refused' }> {
  const { anchor, prefix } = workspaceAnchor(workspace);
  try {
    const read = await readFileNoFollow(anchor, `${prefix}${rel}`, {
      maxBytes,
      strict: true,
    });
    if (read === null) return { kind: 'absent' };
    return read.truncated ? { kind: 'refused' } : { kind: 'file', text: lf(read.data) };
  } catch {
    return { kind: 'refused' };
  }
}

/** Compare every judging seat's persona file, in every markdown agents directory, between the fork
 *  point and the working tree. `promptJudgeIds` are the personas of prompt steps that judge the
 *  change, which may be held in any directory a template persona is read from, TOML included. Line
 *  endings alone are not an edit. */
export async function checkReviewerPersonas(
  workspace: string,
  baseBranch: string | ForkBase | null,
  {
    maxBytes = COMPARE_MAX_BYTES,
    promptJudgeIds = [],
  }: { maxBytes?: number; promptJudgeIds?: readonly string[] } = {},
): Promise<ReviewerPersonaCheck> {
  const commit = baseBranch === null ? null : await resolveForkPoint(workspace, baseBranch);
  if (commit === null) return { state: 'unknown' };
  const builtIn = FORK_POINT_PERSONA_IDS.flatMap((id) =>
    MARKDOWN_AGENT_DIRS.map((dir) => ({ id, rel: `${dir}/${id}.md` })),
  );
  const prompted = promptJudgeIds.flatMap((id) =>
    templatePersonaCandidates(null, id).map(({ rel }) => ({ id, rel })),
  );
  const candidates = [...new Map([...builtIn, ...prompted].map((c) => [c.rel, c])).values()];
  const atFork = await listForkPointFiles(
    workspace,
    commit,
    candidates.map((c) => c.rel),
  );
  if (atFork === null) return { state: 'unknown' };
  const edits: ReviewerPersonaEdit[] = [];
  for (const { id, rel } of candidates) {
    const forkEntry = atFork.get(rel);
    const fork =
      forkEntry === undefined || forkEntry.size > maxBytes
        ? null
        : ((
            await readGitBlobs(workspace, [forkEntry], forkEntry.size, {
              env: STORED_OBJECTS_GIT_ENV,
            })
          ).get(forkEntry.oid) ?? null);
    const working = await workingCopy(workspace, rel, maxBytes);
    if (forkEntry === undefined) {
      // A link or an oversize file is an addition too: listed, never followed or read.
      if (working.kind !== 'absent') edits.push({ id, rel, change: 'added' });
    } else if (fork === null) {
      // The fork-point copy exists but cannot be compared (oversize or unreadable): name the file
      // rather than call it unchanged.
      edits.push({ id, rel, change: working.kind === 'absent' ? 'removed' : 'edited' });
    } else if (working.kind === 'absent') {
      edits.push({ id, rel, change: 'removed' });
    } else if (working.kind === 'refused' || working.text !== lf(fork)) {
      edits.push({ id, rel, change: 'edited' });
    }
  }
  return edits.length > 0 ? { state: 'edited', edits } : { state: 'unchanged' };
}

/** The check for a task's own worktree, from what `01-worktree-setup` recorded (the same two fields
 *  `taskChangeFingerprint` reads). Root mode has no fork point and gets an explicit not-checked row.
 *  Informational: a comparison that fails is reported as `unknown`, never thrown into the gate. The
 *  read of the recorded output is not guarded: the gate's own reads of the database fail the same way. */
export async function loadTaskReviewerPersonaCheck(
  ctx: Pick<StepContext, 'db' | 'taskId' | 'logger'>,
): Promise<ReviewerPersonaCheck | undefined> {
  const setup = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  const made = (setup?.output ?? {}) as { worktreePath?: unknown; baseBranch?: unknown };
  if (typeof made.worktreePath !== 'string' || made.worktreePath === '')
    return { state: 'unknown', reason: 'root-mode' };
  try {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { customSteps: true },
    });
    const judging = Object.entries(parsePinnedCustomSteps(task?.customSteps)).filter(
      ([, entry]) => entry.judgesChange,
    );
    const promptJudgeIds = [
      ...new Set([...personaIdsByStep(Object.fromEntries(judging)).values()].flat()),
    ];
    return await checkReviewerPersonas(made.worktreePath, forkBaseOf(made), { promptJudgeIds });
  } catch (err) {
    ctx.logger.warn({ err }, 'could not compare the reviewer personas with the fork point');
    return { state: 'unknown' };
  }
}

const WHAT_HAPPENED: Record<ReviewerPersonaEdit['change'], string> = {
  edited:
    'edited. Judging seats receive the fork-point copy when they receive a persona at all; the edited copy is not used.',
  added:
    'added. No copy exists at the fork point, so no persona was used for it, and this file did not judge this change.',
  removed: 'removed. Judging seats receive the fork-point copy when they receive a persona at all.',
};

/** The gate row, or null when there is nothing to say: no persona differs, or nothing was checked. */
export function reviewerPersonasRow(
  check: ReviewerPersonaCheck | undefined,
): StatusSummaryItem | null {
  if (check === undefined || check.state === 'unchanged') return null;
  if (check.state === 'unknown') {
    return {
      label: 'Reviewer personas',
      status: 'info',
      statusLabel: 'NOT CHECKED',
      detail:
        check.reason === 'root-mode'
          ? 'not checked: no fork point in root mode'
          : 'the fork point or its persona files could not be read',
      body:
        check.reason === 'root-mode'
          ? 'This task runs at the repository root and has no task fork point. Judging seats use their built-in protocol; reviewer persona edits were not compared.'
          : 'Reviewers receive a persona only from the commit this task branched from. That fork point, or the persona files it holds, cannot be read now, so edits to a reviewer persona file could not be compared. This row does not say which persona earlier reviews received.',
      defaultOpen: false,
    };
  }
  const count = check.edits.length;
  return {
    label: 'Reviewer personas',
    status: 'warn',
    statusLabel: 'EDITED',
    detail: `${count} reviewer persona ${count === 1 ? 'file differs' : 'files differ'} from the fork point`,
    body: [
      'Judging seats, when they receive a persona at all, receive a copy from the commit this task branched from. This comparison shows which files differ; it does not establish that a persona was used. Read these edits as part of the change.',
      '',
      ...check.edits.map((e) => `- \`${e.rel}\`: ${WHAT_HAPPENED[e.change]}`),
    ].join('\n'),
    defaultOpen: true,
  };
}
