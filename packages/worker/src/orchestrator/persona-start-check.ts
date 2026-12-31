import { ToolOutputError } from '../tool-output-error.js';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { getCliProviderMetadata, logger, type CliProviderName } from '@haive/shared';
import {
  isPersonaId,
  parseDerivedRunPlan,
  parsePromptTemplate,
  type PromptStepEntry,
} from '@haive/shared/modularity';
import { gitRun } from '../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import { hasWorkspaceEntry } from '../step-engine/workspace-probe.js';
import {
  MAX_PERSONA_BODY_BYTES,
  readTemplatePersonas,
  resolvePersonaMaskPolicy,
} from './agent-isolation.js';
import {
  mergeBaseAnswered,
  readForkPointTemplatePersonas,
  resolveForkPoint,
} from './fork-point-personas.js';

/** The step after which a task's steps run in its own worktree. */
const WORKTREE_STEP_ID = '01-worktree-setup';

/** Recorded when a task starts and one of its prompt steps names a persona the repository tree
 *  cannot give it. A warning only: the dispatch reader is authoritative and fails the step. */
export const AGENT_PERSONA_UNRESOLVED_EVENT = 'agent_persona.unresolved';

export interface UnresolvedPersona {
  personaId: string;
  stepIds: string[];
  reason: string;
}

/** The `{{agent:<id>}}` ids each pinned prompt step's template names, steps with none left out. */
export function personaIdsByStep(
  customSteps: Record<string, PromptStepEntry> | undefined,
): Map<string, string[]> {
  const byStep = new Map<string, string[]>();
  for (const [stepId, entry] of Object.entries(customSteps ?? {})) {
    const parsed = parsePromptTemplate(entry.template);
    if (!parsed.ok) continue;
    const ids = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind === 'agent' && isPersonaId(token.id)) ids.add(token.id);
    }
    if (ids.size > 0) byStep.set(stepId, [...ids]);
  }
  return byStep;
}

/** The commit the task's worktree starts from, as far as the start can know it: a retried task keeps
 *  the base it recorded, a new one takes the checkout's HEAD (00a and 01 fork the current branch).
 *  `recorded` says which of the two answered. Null when there is no commit yet, 01 then committing
 *  the checkout as it stands. Throws when git cannot say. */
async function startingCommit(
  repoPath: string,
  task: {
    worktreeBranch: string | null;
    worktreeBaseBranch: string | null;
    worktreeBaseCommit: string | null;
  },
): Promise<{ commit: string; recorded: boolean } | null> {
  if (!(await hasWorkspaceEntry(repoPath, '.git'))) return null;
  const { worktreeBranch: branch, worktreeBaseBranch: base, worktreeBaseCommit: commit } = task;
  if (branch && base) {
    let answered = true;
    const forked = await resolveForkPoint(repoPath, commit ? { branch: base, commit } : base, {
      head: `refs/heads/${branch}`,
      onResult: (result) => {
        answered &&= mergeBaseAnswered(result);
      },
    });
    if (!answered) throw new Error('git could not say where the task branch forked');
    if (forked !== null) return { commit: forked, recorded: true };
  }
  const head = await gitRun(
    repoPath,
    ['--no-optional-locks', 'rev-parse', '-q', '--verify', 'HEAD^{commit}'],
    STORED_OBJECTS_GIT_ENV,
  );
  if (head.code === 0) return { commit: head.stdout.trim(), recorded: false };
  if (head.code === 1) return null;
  throw new ToolOutputError(
    `could not read the checkout's HEAD: ${(head.stderr || head.stdout).trim()}`,
  );
}

/**
 * The early warning for prompt-step personas: reads each persona of the task's pinned steps with the
 * dispatch readers and records one event per id it cannot read. A step that runs in the task
 * worktree is read at the commit the task starts from: a judging step reads that commit at dispatch,
 * and a new task's worktree is checked out from it. A retried task still has its worktree, which the
 * other steps mount, so they are read there. A step before the setup is read from the repository
 * checkout.
 *
 * Never throws and never changes task or step state. The base can still be changed or fetched after
 * the start, so this is a hint, and a lookup that errors records nothing rather than a false
 * "unresolved". A start that runs again records again.
 */
export async function checkPinnedStepPersonas(args: {
  db: Database;
  taskId: string;
  repoPath: string;
  customSteps: Record<string, PromptStepEntry> | undefined;
  /** The task's step ids in run order. */
  runList: readonly string[];
  /** A derived type lists only its common prefix at the start: its paths are in the plan. */
  derivedRunPlan?: unknown;
  /** The name of the CLI the step dispatches to, resolved as dispatch resolves it. */
  providerNameFor: (stepId: string) => Promise<CliProviderName | null>;
  record: (unresolved: UnresolvedPersona) => Promise<void>;
}): Promise<void> {
  const byStep = personaIdsByStep(args.customSteps);
  if (byStep.size === 0) return;

  const unresolved = new Map<string, UnresolvedPersona>();
  try {
    const task = await args.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, args.taskId),
      columns: {
        repositoryId: true,
        worktreeBranch: true,
        worktreeBaseBranch: true,
        worktreeBaseCommit: true,
        worktreePath: true,
      },
    });
    if (!task?.repositoryId) return;

    const mask = await resolvePersonaMaskPolicy(args.db, args.taskId, args.repoPath);
    if (mask === null) return;

    const paths =
      args.derivedRunPlan == null
        ? [args.runList]
        : parseDerivedRunPlan(args.derivedRunPlan).candidates.map((c) => c.stepIds);
    const inWorktree = (stepId: string): boolean =>
      paths.some((ids) => {
        const cut = ids.indexOf(WORKTREE_STEP_ID);
        return cut >= 0 && ids.indexOf(stepId) > cut;
      });
    const start = [...byStep.keys()].some(inWorktree)
      ? await startingCommit(args.repoPath, task)
      : null;
    const kept =
      task.worktreePath && (await hasWorkspaceEntry(task.worktreePath, '.git'))
        ? task.worktreePath
        : null;

    for (const [stepId, ids] of byStep) {
      const judges = args.customSteps?.[stepId]?.judgesChange === true;
      const mounted = inWorktree(stepId) && !judges ? kept : null;
      const from = inWorktree(stepId) && mounted === null ? start : null;
      const providerName = await args.providerNameFor(stepId);
      const metadata = providerName ? getCliProviderMetadata(providerName) : null;
      const providerAgentsDir =
        metadata?.agentFileFormat === 'markdown' ? metadata.projectAgentsDir : null;
      let remaining = MAX_PERSONA_BODY_BYTES;
      for (const id of ids) {
        const read = {
          workerTree: mounted ?? args.repoPath,
          providerAgentsDir,
          ids: [id],
          policy: mask.policy,
          loadTracked: mask.loadTracked,
          budget: remaining,
        };
        const result =
          from === null
            ? await readTemplatePersonas(read)
            : await readForkPointTemplatePersonas({
                ...read,
                commit: from.commit,
                commitName: from.recorded ? undefined : "the checkout's HEAD commit",
              });
        if (result.ok) {
          remaining -= result.used;
          continue;
        }
        if (result.unread) {
          logger.warn(
            { taskId: args.taskId, reason: result.failure },
            'start-time persona check could not read a persona',
          );
          continue;
        }
        const known = unresolved.get(id);
        if (known) known.stepIds.push(stepId);
        else unresolved.set(id, { personaId: id, stepIds: [stepId], reason: result.failure });
      }
    }
  } catch (err) {
    logger.warn({ err, taskId: args.taskId }, 'start-time persona check could not run');
    return;
  }

  for (const entry of unresolved.values()) {
    try {
      await args.record(entry);
    } catch (err) {
      logger.warn({ err, taskId: args.taskId }, 'could not record an unresolved persona event');
    }
  }
}
