import { applyPlanPatchWithRetry as applyPlanPatch } from '../../../plan/patch-retry.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { CONFIG_KEYS, configService, type FormSchema, type FormValues } from '@haive/shared';
import { findPlanRoot, PlanPatchError } from '@haive/shared/plan';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { writePlanMirror } from '../../../plan/mirror.js';
import { PLAN_PATCH_CONTRACT } from '../plan/_plan-prompt.js';
import {
  PLAN_CHAT_TOTAL_MAX_CHARS,
  PLAN_CHAT_OUTPUT_RESERVE_CHARS,
} from '../plan/_plan-chat-context.js';
import { REPO_IS_DATA_AUTHORING_LINES } from '../_untrusted-repo.js';
import {
  MAX_PROPOSED_OPS,
  boundedPlanWriterPrompt,
  planFocusTooLarge,
  describeOversizedPlanFocus,
  filterProposalReadVersions,
  type WorkflowPlanRead,
  describeDropped,
  describePlanOp,
  describeStrippedLinks,
  proposedOps,
  readPlanSnapshot,
} from './_plan-ops.js';
import { resolveApprovedSpec, resolveTaskWorktreePath } from './_spec-artifact.js';
import { collectImplementationFiles, isListableName } from './_impl-changes.js';

/**
 * What this task changed, offered back to the plan as a patch a person approves.
 *
 * The plan is the durable statement of what a project is MEANT to be, and an
 * implementation task changes the project without telling it anything. Parts 1
 * and 2 stopped the plan lying about that and made the drift visible; this is
 * the step that can actually close it — it reads the diff and the spec, proposes
 * node status changes, code links and new nodes, and then STOPS.
 *
 * It never applies anything the developer did not tick. That is not caution for
 * its own sake: an agent inferring plan structure from a diff is exactly the
 * judgement the sequencing work already showed needs a human, and a plan that
 * silently reshapes itself after every task is worse than one that is merely
 * behind.
 */

/** Everything the agent is shown, and what the form needs to describe itself. */
export interface PlanReconcileDetect {
  repositoryId: string | null;
  planMarkdown: string;
  planRead?: WorkflowPlanRead;
  focusTooLarge?: boolean;
  spec: string;
  changedPaths: string[];
  /** Nodes 04-phase-0b said this task affects, so the agent starts where the
   *  spec already pointed rather than re-deriving it from the diff. */
  affected: { id: string; title: string; version?: number }[];
  /** Every node id to its title, so the form can NAME what each op touches.
   *  form() is synchronous and cannot read the database, so the titles have to
   *  travel in the detect payload. Optional: a payload persisted before this
   *  existed renders shortened ids instead. */
  nodeTitles?: Record<string, string>;
  nodeCount: number;
}

export interface PlanReconcileApply {
  proposed: number;
  /** Approved ops that LANDED — the ticks minus any the applier dropped. */
  applied: number;
  created: number;
  updated: number;
  codeLinked: number;
  decision: 'applied' | 'declined' | 'nothing_to_do' | 'conflict' | 'not_reviewed';
  /** Approved ops the applier dropped, in its own words. Optional: an output
   *  persisted before this existed has none. */
  dropped?: string[];
  /** Lifted verbatim into the step's summary panel by `resolveCuratedSummary`. */
  summary: string;
}

async function detectReconcile(ctx: StepContext): Promise<PlanReconcileDetect> {
  const empty: PlanReconcileDetect = {
    repositoryId: null,
    planMarkdown: '',
    spec: '',
    changedPaths: [],
    affected: [],
    nodeCount: 0,
  };
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { repositoryId: true, changedPaths: true },
  });
  if (!task?.repositoryId) return empty;
  const root = await findPlanRoot(ctx.db, task.repositoryId);
  if (!root) return empty;

  // `changedPaths` is written only on gate 3's SUCCESS branch, so an unticked
  // "commit now", a repo with no git, or an empty stage all leave it null. That
  // is not "nothing happened" — fall back to what the implementation step and
  // the DAG recorded.
  let changedPaths = task.changedPaths ?? [];
  if (changedPaths.length === 0) {
    try {
      // Durable (reads `tasks.worktree_path`), so it survives a Retry that
      // nulls 01-worktree-setup's output. Null when no worktree was made.
      const worktree = await resolveTaskWorktreePath(ctx);
      if (worktree) changedPaths = (await collectImplementationFiles(ctx, worktree)).files;
    } catch (err) {
      ctx.logger.warn({ err }, 'could not resolve changed files for plan reconcile');
    }
  }

  const [planRead, spec] = await Promise.all([
    readPlanSnapshot(ctx.db, task.repositoryId),
    resolveApprovedSpec(ctx),
  ]);

  const { nodes } = planRead;

  // 04-phase-0b resolved this already; it is best-effort because `_step-reset`
  // nulls step output on a Retry cascade.
  const affected = await ctx.db
    .select({ nodeId: schema.planNodeTasks.nodeId })
    .from(schema.planNodeTasks)
    .where(eq(schema.planNodeTasks.taskId, ctx.taskId))
    .then((rows) => {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      return rows.flatMap((r) => {
        const n = byId.get(r.nodeId);
        return n ? [{ id: n.id, title: n.title, version: n.version }] : [];
      });
    })
    .catch(() => []);

  const detected: PlanReconcileDetect = {
    repositoryId: task.repositoryId,
    planMarkdown: '',
    planRead,
    spec,
    changedPaths,
    affected,
    nodeTitles: Object.fromEntries(nodes.map((n) => [n.id, n.title])),
    nodeCount: nodes.length,
  };
  detected.focusTooLarge = planFocusTooLarge((maxChars) =>
    buildReconcilePrompt(detected, maxChars),
  );
  return detected;
}

function buildReconcilePrompt(d: PlanReconcileDetect, maxChars?: number): string {
  return boundedPlanWriterPrompt(
    d,
    (context) =>
      [
        // This step reads repository files and emits plan-patch ops, so what it writes becomes
        // a task description like any other plan node — and its proposals reach a form where
        // every one is ticked by default, which makes the human gate weak evidence. Joined
        // into one element so the block's blank lines survive.
        REPO_IS_DATA_AUTHORING_LINES.join('\n'),
        '',
        'A development task has just finished on this repository. Bring the PROJECT PLAN back in',
        'line with what now exists.',
        '',
        'The plan is a durable statement of what the project is MEANT to be. It is not a changelog',
        'and not a description of the diff — do not add a node for a bug that was fixed or for a',
        'refactor that changed no capability.',
        '',
        '## The plan as it stands',
        '',
        context,
        '',
        ...(d.affected.length > 0
          ? [
              '## Components this task was expected to affect',
              '',
              ...d.affected.map(
                (a) =>
                  `- ${a.title} (\`node:${a.id}\`` +
                  (a.version === undefined ? ')' : ` · \`version ${a.version}\`)`),
              ),
              '',
            ]
          : []),
        '## Paths this task changed',
        '',
        ...d.changedPaths
          .filter(isListableName)
          .slice(0, 200)
          .map((p) => `- ${p}`),
        ...(d.changedPaths.some((p) => !isListableName(p))
          ? [
              `(${d.changedPaths.filter((p) => !isListableName(p)).length} changed files have names that cannot be listed safely and are left out.)`,
            ]
          : []),
        'A listed path ending in / is a nested repository, not a file. Do not infer changes',
        'inside it or propose a file code link for that directory.',
        '',
        ...(d.spec ? ['## What the task set out to do', '', d.spec, ''] : []),
        '## What to propose',
        '',
        'Exactly three kinds of change, and nothing else:',
        '',
        '1. STATUS. Mark a node `done` when this task actually finished the thing it describes.',
        '   A node this task merely touched is NOT finished — most affected components are still',
        '   partly built, and marking one done when it is not is worse than leaving it alone,',
        '   because the plan is what someone reads to decide what is left.',
        '2. CODE LINKS. Add `codeLinks` for files above that belong to an existing node. Only for a',
        '   file you can see in the list, and say in `evidence` why it belongs. A guessed path makes',
        '   the impact view lie. Set `"role": "covers"` for a TEST file and leave the default',
        '   `implements` for production code — the test steps of a later task are told which tests',
        '   cover the components it touches, and they can only be told from these links.',
        '3. NEW NODES. Add a node only for a real capability this task built that the plan does not',
        '   describe anywhere. Check the plan above first — a node that duplicates an existing one',
        '   is worse than a missing one.',
        '',
        `Propose at most ${MAX_PROPOSED_OPS} operations. Propose NOTHING (an empty \`ops\` array) if`,
        'the plan already describes what happened — that is the normal outcome for a task that',
        'implemented an existing node, and an empty reply is a good answer.',
        '',
        'Every change you propose is shown to a developer who ticks the ones they want. Write each',
        'one so it can be judged on its own.',
        '',
        PLAN_PATCH_CONTRACT,
      ].join('\n'),
    maxChars,
  );
}

export const planReconcileStep: StepDefinition<PlanReconcileDetect, PlanReconcileApply> = {
  metadata: {
    id: '11f-plan-reconcile',
    workflowType: 'workflow',
    // 11.7 is the RAG re-index and 11.8 is prompt-guidance triage; this sits
    // after both and before the 11a push gate (12), while the worktree still
    // exists and the task's code is committed.
    index: 11.9,
    title: 'Plan reconcile',
    description:
      'Proposes plan updates from what this task changed — status, code links and any new ' +
      'component — for the developer to approve. Applies only what is ticked.',
    formApprovesRunOutput: true,
    requiresCli: true,
    // Nothing here blocks shipping code; a plan that stays behind one more task
    // is a smaller problem than a task that cannot finish.
    allowSkip: true,
  },

  async shouldRun(): Promise<boolean> {
    return (await configService.getBoolean(CONFIG_KEYS.PLAN_CANVAS_ENABLED, true)) !== false;
  },

  detect: detectReconcile,

  llm: {
    requiredCapabilities: ['tool_use'],
    prepare: async ({ ctx, detected }) => {
      const d = detected as PlanReconcileDetect;
      if (!d.planRead && d.repositoryId) {
        d.planRead = await readPlanSnapshot(ctx.db, d.repositoryId);
        d.planMarkdown = '';
        d.nodeCount = d.planRead.nodes.length;
        d.nodeTitles = Object.fromEntries(d.planRead.nodes.map((n) => [n.id, n.title]));
        const byId = new Map(d.planRead.nodes.map((n) => [n.id, n]));
        d.affected = d.affected.flatMap((a) => {
          const n = byId.get(a.id);
          return n ? [{ id: n.id, title: n.title, version: n.version }] : [];
        });
      }
      if (d.planRead)
        d.focusTooLarge = planFocusTooLarge((maxChars) => buildReconcilePrompt(d, maxChars));
      return d.focusTooLarge ? false : undefined;
    },
    planSnapshot: ({ detected }) => (detected as PlanReconcileDetect).planRead,
    promptBudget: {
      maxChars: PLAN_CHAT_TOTAL_MAX_CHARS,
      outputReserveChars: PLAN_CHAT_OUTPUT_RESERVE_CHARS,
      buildPrompt: ({ detected }, maxChars) =>
        buildReconcilePrompt(detected as PlanReconcileDetect, maxChars),
    },
    // It reads the plan, the spec and a file list, all of which are in the
    // prompt; it has no reason to drive a browser or a container.
    toolProfile: 'rag_only',
    timeoutMs: 10 * 60 * 1000,
    // The proposal has to exist before the form can offer it.
    preForm: true,
    // Load-bearing rather than tidy: this step sits immediately before the push
    // gate, and a plan reconcile that failed or could not be dispatched must
    // never stop a task shipping working code. The runner degrades to
    // `llmOutput = null` and the form finds nothing to offer.
    optional: true,
    skipIf: (args) => {
      const d = args.detected as PlanReconcileDetect | null;
      return (
        !d?.repositoryId ||
        d.focusTooLarge === true ||
        d.nodeCount === 0 ||
        d.changedPaths.length === 0
      );
    },
    buildPrompt: (args) => buildReconcilePrompt(args.detected as PlanReconcileDetect),
    bypassStub: () => ({ ops: [] }),
  },

  form(_ctx, detected, llmOutput): FormSchema | null {
    if (!detected.repositoryId) return null;
    const ops = proposedOps(llmOutput);
    // An empty proposal is the NORMAL outcome for a task that implemented an
    // existing node. Parking a form on it would ask the developer to confirm
    // that nothing happened.
    if (!ops?.length) return null;
    const titleById = new Map(Object.entries(detected.nodeTitles ?? {}));
    return {
      title: 'Plan updates from this task',
      description:
        `This task changed ${detected.changedPaths.length} file(s). The proposals below bring ` +
        'the plan in line with them. Everything is ticked; untick anything you disagree with, ' +
        'and clear them all to change nothing.',
      fields: [
        {
          id: 'applyOps',
          type: 'multi-select',
          label: 'Changes to apply to the plan',
          options: ops.map((op, i) => ({
            value: String(i),
            label: describePlanOp(op, titleById),
          })),
          // Ticked by default: the step exists to keep the plan current, and a
          // form that starts empty is one nobody fills in. Nothing is applied
          // until it is submitted either way.
          defaults: ops.map((_, i) => String(i)),
        },
      ],
      submitLabel: 'Apply to the plan',
    };
  },

  async apply(ctx, args): Promise<PlanReconcileApply> {
    const d = args.detected;
    const result: PlanReconcileApply = {
      proposed: 0,
      applied: 0,
      created: 0,
      updated: 0,
      codeLinked: 0,
      decision: 'nothing_to_do',
      summary: 'No plan to reconcile.',
    };
    if (!d.repositoryId) return result;

    if (d.changedPaths.length === 0) {
      result.summary = 'The plan comparison did not run because no changed files were available.';
      return result;
    }

    if (d.focusTooLarge) {
      result.summary = `Plan reconciliation was skipped. ${describeOversizedPlanFocus(d)} No proposal was requested.`;
      return result;
    }
    // A failed invocation can resume with a saved detection that predates plan snapshots.
    if (!args.llmOutput) {
      result.summary =
        'Plan reconciliation was skipped because no agent output was available ' +
        '(no provider, failed CLI, prompt did not fit, or optional dispatch refusal). No plan changes were applied.';
      return result;
    }

    const ops = proposedOps(args.llmOutput);
    if (!ops) {
      result.summary = 'The agent’s reply could not be read. No plan changes were applied.';
      return result;
    }
    result.proposed = ops.length;
    if (ops.length === 0) {
      result.summary = 'The plan already describes what this task changed.';
      return result;
    }

    const values = (args.formValues ?? {}) as FormValues;
    // Only the proposal form has applyOps. Continue on a fallback confirm has none.
    // An empty array is the person's explicit decline; absence is no review.
    if (ops.length > 0 && (args.autoSubmitted || !Array.isArray(values.applyOps))) {
      result.decision = 'not_reviewed';
      result.summary =
        'The proposed plan changes were not shown for approval. No plan changes were applied. Retry this step to offer the proposals again.';
      return result;
    }
    const ticked = new Set(
      Array.isArray(values.applyOps)
        ? values.applyOps.filter((v): v is string => typeof v === 'string')
        : [],
    );
    const chosen = ops.filter((_, i) => ticked.has(String(i)));
    if (chosen.length === 0) {
      result.decision = 'declined';
      result.summary = `Declined all ${ops.length} proposed plan change(s).`;
      return result;
    }

    // `origin: 'user'` and NOT `applyAgentPatch`: a developer read each of these
    // and ticked it, so the write is theirs. It also deliberately does NOT set
    // `marksReviewed` — an agent proposing a change is not an agent having
    // reviewed the node against the code, and claiming otherwise would clear the
    // drift warning this whole feature exists to raise.
    //
    // `onUnresolvableRef: 'drop'` because the proposal was made before the form
    // parked, and a node can be deleted by a plan chat while it sits there — one
    // stale id must lose its own op, not the developer's whole approved set.
    // `onInvalidCodeLink: 'strip'` for the same reason: the agent wrote the links,
    // and the form never showed one it could not read.
    let applied;
    try {
      const proposal = filterProposalReadVersions(chosen, d.planRead);
      applied = await applyPlanPatch(
        ctx.db,
        { ops: proposal.ops, summary: 'plan reconcile after task implementation' },
        {
          repositoryId: d.repositoryId,
          origin: 'user',
          sourceTaskId: ctx.taskId,
          onUnresolvableRef: 'drop',
          onInvalidCodeLink: 'strip',
          requireExpectedVersion: true,
        },
      );
      applied.dropped.unshift(...proposal.dropped);
    } catch (err) {
      if (!(err instanceof PlanPatchError) || err.kind !== 'conflict') throw err;
      result.decision = 'conflict';
      result.summary = 'The plan changed since this proposal; nothing applied.';
      return result;
    }
    // Counts what LANDED: a count that included a dropped op would tell the
    // developer a change they approved is in the plan when it is not.
    result.applied = chosen.length - applied.dropped.length;
    result.created = applied.created.length;
    result.updated = applied.updated.length;
    result.codeLinked = applied.codeLinked;
    result.decision = 'applied';
    if (applied.dropped.length > 0) {
      result.dropped = applied.dropped;
      ctx.logger.warn({ dropped: applied.dropped }, 'plan reconcile dropped stale ops');
    }
    if (applied.strippedCodeLinks.length > 0) {
      ctx.logger.warn(
        { strippedCodeLinks: applied.strippedCodeLinks },
        'plan reconcile stripped invalid code links',
      );
    }
    result.summary =
      `Applied ${result.applied} of ${ops.length} proposed plan change(s): ` +
      `${result.created} node(s) created, ${result.updated} updated, ` +
      `${result.codeLinked} code link(s) written.` +
      describeDropped(applied.dropped) +
      describeStrippedLinks(applied.strippedCodeLinks);

    try {
      await writePlanMirror(ctx.db, d.repositoryId, ctx.repoPath);
    } catch (err) {
      ctx.logger.warn({ err }, 'plan mirror write failed after reconcile (non-fatal)');
    }
    return result;
  },
};
