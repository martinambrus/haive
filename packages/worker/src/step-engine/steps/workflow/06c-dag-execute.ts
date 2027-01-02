import { dagBlockerReason } from '@haive/shared/step';
import {
  IMPLEMENTATION_SUMMARY_ROLE,
  IMPLEMENTATION_SUMMARY_OUTPUT_CONTRACT,
} from '@haive/shared/step-outputs';
import { eq } from 'drizzle-orm';
import { readSuppliedClaimDrops, type ClaimDropEvidence } from '../../claim-drop-evidence.js';
import { schema } from '@haive/database';
import type { DagCoderContext, StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { codeLine } from '../../markdown-literal.js';
import {
  fencedDebtBlock,
  REPO_IS_DATA_ACTING_LINES,
  safeKey,
  safeTitle,
} from '../_untrusted-repo.js';
import {
  commentPolicyLines,
  ddevConfigGuidanceLines,
  retrievalGuidanceLines,
} from '../_retrieval-guidance.js';

// Phase 3 — DAG execution. Runs only when 2c sprint planning chose 'dag'. The
// heavy lifting (per-level worktrees, parallel coders, barrier, merge,
// checkpoint) lives in the runner's resolveDagPhase (see dag-executor.ts), which
// the dagExecute hook activates; this step just supplies the coder prompt and
// reports completion. apply is reached only once every level has checkpointed.

interface DagExecuteDetect {
  mode: string;
  issueCount: number;
  levelCount: number;
}

interface DagExecuteApply {
  /** Host reporting adapter: learning historically read a skipped/absent 07. */
  summary: string;
  filesTouched: string[];
  ran: boolean;
  issues: number;
  levels: number;
  /** Issues whose code was never merged: the replanner skipped them, or they ended
   *  unrecoverable. Optional — apply outputs are persisted, so a task that finished before
   *  this existed must still render. */
  dropped?: DroppedIssue[];
  /** Set when a dropped issue was not supplied by its holder. Lifted verbatim by computeDegradedNote, which
   *  honours an explicit note BEFORE its llm/agentMining guard — so a dagExecute step can
   *  set one with no change to the runner. */
  degradedNote?: string;
}

interface DroppedIssue {
  issueKey: string;
  resolution: string;
  reason: string | null;
  disposition?: 'supplied_by_holder';
  evidence?: ClaimDropEvidence;
}

function buildCoderPrompt(issue: DagCoderContext, upstreamDebt: string): string {
  return [
    // Header line, ABOVE the guard below — so these are reduced, not merely fenced. Both are
    // planner-authored and `dagIssueSchema` permits a multiline title, which would otherwise
    // put its own instruction line in the trusted preamble.
    `You are implementing ${safeKey(issue.issueKey)}: ${safeTitle(issue.title)}`,
    '',
    'Your working directory is already set to your isolated git worktree:',
    `  ${issue.sandboxWorktreePath}`,
    'Implement ONLY this issue (a vertical slice: implementation + its tests together).',
    'Match the existing code style and conventions. Do not invent requirements.',
    '',
    // Stated before the retrieval guidance below, which is what sends this agent into the
    // tree in the first place: the rule about what it reads has to arrive before the
    // instruction to go read it.
    //
    // Joined into ONE element, not spread: this array is `.filter(Boolean)`-ed, which would
    // strip the block's deliberate blank lines and run three paragraphs together.
    REPO_IS_DATA_ACTING_LINES.join('\n'),
    ...commentPolicyLines(),
    '',
    'Before implementing, search for the existing patterns this issue touches, in this order:',
    ...retrievalGuidanceLines(),
    'Follow the patterns you find; avoid documented anti-patterns. Your issue names the spec',
    'sections it implements, but the standards it must meet are usually written down elsewhere —',
    'look them up rather than assuming the spec repeated them.',
    '',
    issue.description ? `Description: ${issue.description}` : '',
    '=== Original user request (scope constraints) ===',
    issue.taskBrief ?? '(not recorded — do not expand scope)',
    issue.provides ? `Deliverable: ${issue.provides}` : '',
    issue.specSections.length > 0
      ? `Spec sections to implement:\n- ${issue.specSections.join('\n- ')}`
      : '',
    issue.spec ? `\n=== Spec (the sections above live in this document) ===\n${issue.spec}` : '',
    // Names the file indirectly: the pointer sentence inside a condensed view already
    // carries the path, and repeating that construction here would be two copies to sync.
    issue.specCondensed && issue.specSections.length > 0
      ? 'Your sections are listed above. Read them IN FULL from the spec file named above before implementing — the embedded text is only the section index.'
      : '',
    issue.acceptanceCriteria.length > 0
      ? `Acceptance criteria (for this issue only):\n- ${issue.acceptanceCriteria.join('\n- ')}`
      : '',
    issue.planImpact ? `\n${issue.planImpact}` : '',
    issue.claimChanges ? `\n${issue.claimChanges}` : '',
    // The upstream block is built from the same `debtItems` the four review prompts carry —
    // the DAG reviewer's own `issues`, which REPO_IS_DATA_LINES asks it to fill with quoted
    // tree text whenever that text tried to steer it. This consumer is the most privileged
    // of the five: the coder WRITES the implementation, where the reviewers only report or
    // fix what a reviewer named. Its heading ("account for it, do not re-fix it here") is
    // suppression framing an injected line would inherit just as readily.
    upstreamDebt ? `\n${fencedDebtBlock(upstreamDebt)}` : '',
    ...ddevConfigGuidanceLines(
      [issue.title, issue.description, issue.provides, ...issue.specSections].join(' '),
    ),
    '',
    'Do NOT run git — it is unavailable in this environment; the orchestrator commits your work after you finish.',
    'If you come across the same code or the same defect in a place this issue does not ask you to change,',
    'leave it unchanged and list it under "similar_sites" instead, so the person reviewing the change can decide.',
    'When finished, emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
    `{ "issue_id": "${safeKey(issue.issueKey)}", "outcome": "completed|completed_with_debt|failed_unrecoverable", "files_modified": ["path/one"], "debt_items": [], "concerns": "<notes or empty>", "similar_sites": [{ "path": "<workspace-relative path>", "lines": "<e.g. 12-18, optional>", "reason": "<one line: what is similar>" }] }`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Named individually in the note; the rest are counted. Same shape as the fan-out loss
 *  note — this is banner copy, not a log. */
const DROPPED_ISSUES_NAMED = 8;
const DROPPED_REASON_CHARS = 160;

/** Resolutions that mean "this issue's code is not in the branch". `skipped` is the
 *  replanner's CONTINUE/REDUCE_SCOPE/MODIFY_DAG path; `failed_unrecoverable` is an issue
 *  that reached the end still failed. Both are excluded from acceptedForMerge. */
const DROPPED_RESOLUTIONS = [
  'skipped',
  'failed_unrecoverable',
  'supplied_by_holder',
  'claim_undelivered',
];

async function loadDroppedIssues(ctx: StepContext): Promise<DroppedIssue[]> {
  const plan = await ctx.db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, ctx.taskId),
    columns: { id: true, taskStepId: true },
  });
  if (!plan) return [];
  const issues = await ctx.db
    .select({
      issueKey: schema.taskDagIssues.issueKey,
      resolution: schema.taskDagIssues.resolution,
      errorMessage: schema.taskDagIssues.errorMessage,
      concerns: schema.taskDagIssues.concerns,
    })
    .from(schema.taskDagIssues)
    .where(eq(schema.taskDagIssues.dagPlanId, plan.id));
  const dropped: DroppedIssue[] = issues
    .filter((i) => i.resolution !== null && DROPPED_RESOLUTIONS.includes(i.resolution))
    .map((i) => ({
      issueKey: i.issueKey,
      resolution: i.resolution!,
      // errorMessage first: `concerns` is what the coder chose to say, which on a failure is
      // often advice rather than the cause.
      reason:
        (i.errorMessage ?? (i.concerns && dagBlockerReason(i.concerns)))
          ?.trim()
          .replace(/\s+/g, ' ')
          .slice(0, DROPPED_REASON_CHARS) ?? null,
    }));
  if (dropped.some((issue) => issue.resolution === 'supplied_by_holder')) {
    const proofs = await readSuppliedClaimDrops(ctx.db, ctx.taskId, plan.taskStepId);
    for (const issue of dropped.filter((issue) => issue.resolution === 'supplied_by_holder')) {
      const proof = proofs.get(issue.issueKey);
      if (!proof) throw new Error('Supplied-by-holder drop has no incorporated release evidence');
      issue.disposition = 'supplied_by_holder';
      issue.evidence = proof;
    }
  }
  return dropped;
}

export const dagExecuteStep: StepDefinition<DagExecuteDetect, DagExecuteApply> = {
  providesRoles: [
    { role: IMPLEMENTATION_SUMMARY_ROLE, contract: IMPLEMENTATION_SUMMARY_OUTPUT_CONTRACT },
  ],
  metadata: {
    id: '06c-dag-execute',
    workflowType: 'workflow',
    index: 6.5,
    title: 'Phase 3: DAG implementation',
    description:
      'Implements the spec in parallel — one agent per issue across dependency levels, each in its own worktree, merged into the feature branch level by level.',
    requiresCli: true,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const sprint = await loadPreviousStepOutput(ctx.db, ctx.taskId, '06b-sprint-planning');
    return (sprint?.output as { mode?: string } | null)?.mode === 'dag';
  },

  async detect(ctx: StepContext): Promise<DagExecuteDetect> {
    const plan = await ctx.db.query.taskDagPlans.findFirst({
      where: eq(schema.taskDagPlans.taskId, ctx.taskId),
      columns: { id: true, mode: true },
    });
    if (!plan) {
      throw new Error('06c-dag-execute: no DAG plan found (06b-sprint-planning must run first)');
    }
    const issues = await ctx.db
      .select({ id: schema.taskDagIssues.id })
      .from(schema.taskDagIssues)
      .where(eq(schema.taskDagIssues.dagPlanId, plan.id));
    const levels = await ctx.db
      .select({ id: schema.taskDagLevels.id })
      .from(schema.taskDagLevels)
      .where(eq(schema.taskDagLevels.dagPlanId, plan.id));
    return { mode: plan.mode, issueCount: issues.length, levelCount: levels.length };
  },

  dagExecute: {
    requiredCapabilities: ['tool_use', 'file_write'],
    timeoutMs: 60 * 60 * 1000,
    buildCoderPrompt,
  },

  async apply(ctx: StepContext, args): Promise<DagExecuteApply> {
    // Reached only after resolveDagPhase resolved (all levels checkpointed).
    const detected = args.detected;
    // Read the issues' REAL end state rather than echoing detect's counts. With review on,
    // a coder failure the replanner does not ABORT on is skipIssue'd — `resolution:
    // 'skipped'`, a value nothing in the repo reads back — then dropped from
    // acceptedForMerge and checkpointed. So an issue whose code was never written finished
    // as a clean green step, which is the same silence the mining fan-outs had.
    const dropped = await loadDroppedIssues(ctx);
    ctx.logger.info(
      { issues: detected.issueCount, levels: detected.levelCount, dropped: dropped.length },
      'dag execution complete',
    );
    if (dropped.length === 0) {
      return {
        summary: '',
        filesTouched: [],
        ran: true,
        issues: detected.issueCount,
        levels: detected.levelCount,
      };
    }
    const undelivered = dropped.filter((issue) => issue.disposition !== 'supplied_by_holder');
    const named = undelivered
      .slice(0, DROPPED_ISSUES_NAMED)
      .map((d) =>
        d.reason ? `${codeLine(d.issueKey)} (${codeLine(d.reason)})` : codeLine(d.issueKey),
      );
    const elided = undelivered.length - named.length;
    return {
      summary: '',
      filesTouched: [],
      ran: true,
      issues: detected.issueCount,
      levels: detected.levelCount,
      dropped,
      ...(undelivered.length
        ? {
            degradedNote:
              `${undelivered.length} of ${detected.issueCount} issue(s) were not implemented and their ` +
              `work is not in the branch: ${named.join('; ')}` +
              `${elided > 0 ? `, and ${elided} more` : ''}. The rest of the DAG was merged, so the ` +
              `spec is only partly delivered.`,
          }
        : {}),
    };
  },
};
