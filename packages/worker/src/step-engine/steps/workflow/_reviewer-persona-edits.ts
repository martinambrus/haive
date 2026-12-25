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
import { lstatNoFollow, readFileNoFollow, readLinkNoFollow } from '@haive/shared/fs-safe';
import { parsePinnedCustomSteps } from '@haive/shared/modularity';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  isRegularFile,
  listForkPointEntries,
  pathsTo,
  resolveForkPoint,
  type ForkPointEntry,
} from '../../../orchestrator/fork-point-personas.js';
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

/** The git mode of a symbolic link. */
const LINK_MODE = '120000';

export interface ReviewerPersonaEdit {
  /** Absent on a linked directory, which stands for more than one persona. */
  id?: string;
  rel: string;
  /** `added` has no fork-point copy; a removed file can still supply a fork-point persona. */
  change: 'edited' | 'added' | 'removed';
  /** `rel` is a link, on the fork point's side or the worktree's: a persona file, or a directory
   *  where persona files go. */
  link?: true;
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

/** The first link on the way to `rel` in the working tree, `rel` included, read and not followed. */
async function workingLink(
  workspace: string,
  rel: string,
): Promise<{ at: string; target: string | null } | null> {
  const { anchor, prefix } = workspaceAnchor(workspace);
  for (const at of pathsTo(rel)) {
    const entry = await lstatNoFollow(anchor, `${prefix}${at}`);
    if (entry === null) return null;
    if (entry.kind === 'symlink') {
      return { at, target: await readLinkNoFollow(anchor, `${prefix}${at}`) };
    }
  }
  return null;
}

/** Whether `at` holds the file git writes for a link with `core.symlinks` off: its target and
 *  nothing else. */
async function isLinkFile(workspace: string, at: string, target: string | null): Promise<boolean> {
  if (target === null) return false;
  const { anchor, prefix } = workspaceAnchor(workspace);
  const read = await readFileNoFollow(anchor, `${prefix}${at}`, {
    maxBytes: Buffer.byteLength(target),
  });
  return read !== null && !read.truncated && read.data.toString('utf8') === target;
}

/** The target each link records at the fork point, read once per path. */
function forkLinkTargets(workspace: string, atFork: ReadonlyMap<string, ForkPointEntry>) {
  const targets = new Map<string, Promise<string | null>>();
  return (at: string): Promise<string | null> => {
    let target = targets.get(at);
    if (!target) {
      const link = atFork.get(at)!;
      target = readGitBlobs(workspace, [link], link.size, { env: STORED_OBJECTS_GIT_ENV }).then(
        (blobs) => blobs.get(link.oid)?.toString('utf8') ?? null,
      );
      targets.set(at, target);
    }
    return target;
  };
}

/** Compare every judging seat's persona file, in every markdown agents directory, between the fork
 *  point and the working tree. `promptJudgeIds` are the personas of prompt steps that judge the
 *  change, which may be held in any directory a template persona is read from, TOML included. Line
 *  endings alone are not an edit. A link is compared as a link and never followed: the same one on
 *  both sides is no change, and one that differs is named itself. */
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
  const atFork = await listForkPointEntries(
    workspace,
    commit,
    candidates.flatMap((c) => pathsTo(c.rel)),
  );
  if (atFork === null) return { state: 'unknown' };
  const forkTarget = forkLinkTargets(workspace, atFork);
  const { anchor, prefix } = workspaceAnchor(workspace);
  const edits: ReviewerPersonaEdit[] = [];
  const links: ReviewerPersonaEdit[] = [];
  for (const { id, rel } of candidates) {
    const forkLink = pathsTo(rel).find((at) => atFork.get(at)?.mode === LINK_MODE);
    const workLink = await workingLink(workspace, rel);
    // Judging seats follow neither side of the same link, so nothing behind it is a change. A link
    // checked out as a plain file is the same link.
    if (forkLink !== undefined && (workLink === null || workLink.at === forkLink)) {
      const target = await forkTarget(forkLink);
      const same =
        workLink === null
          ? await isLinkFile(workspace, forkLink, target)
          : workLink.target === target;
      if (same) continue;
    }
    const linkEdit = (at: string, change: ReviewerPersonaEdit['change']): ReviewerPersonaEdit =>
      at === rel ? { id, rel, change, link: true } : { rel: at, change, link: true };
    if (workLink !== null) {
      links.push(linkEdit(workLink.at, atFork.has(workLink.at) ? 'edited' : 'added'));
    }
    if (forkLink !== undefined && forkLink !== workLink?.at) {
      const still = await lstatNoFollow(anchor, `${prefix}${forkLink}`);
      links.push(linkEdit(forkLink, still === null ? 'removed' : 'edited'));
    }
    const found = atFork.get(rel);
    const forkEntry = found && isRegularFile(found) ? found : undefined;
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
      // An oversize file is an addition too: listed, never read. A link is named below.
      if (workLink === null && working.kind !== 'absent') edits.push({ id, rel, change: 'added' });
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
  for (const link of links) if (!edits.some((e) => e.rel === link.rel)) edits.push(link);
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

/** A link has no copy to give: judging seats follow none, on either side. */
const LINK_HAPPENED: Record<ReviewerPersonaEdit['change'], string> = {
  edited: 'changed',
  added: 'added',
  removed: 'removed',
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
  const noun = check.edits.some((e) => e.link) ? 'path' : 'file';
  return {
    label: 'Reviewer personas',
    status: 'warn',
    statusLabel: 'EDITED',
    detail: `${count} reviewer persona ${count === 1 ? `${noun} differs` : `${noun}s differ`} from the fork point`,
    body: [
      'Judging seats, when they receive a persona at all, receive a copy from the commit this task branched from. This comparison shows which files differ; it does not establish that a persona was used. Read these edits as part of the change.',
      '',
      ...check.edits.map((e) =>
        e.link
          ? `- \`${e.rel}\` (a link): ${LINK_HAPPENED[e.change]}. Judging seats follow no link, so nothing behind it judged this change.`
          : `- \`${e.rel}\`: ${WHAT_HAPPENED[e.change]}`,
      ),
    ].join('\n'),
    defaultOpen: true,
  };
}
