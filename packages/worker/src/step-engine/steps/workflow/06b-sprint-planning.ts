import { buildPlannerClaimContext } from '../../task-claim-planner-context.js';
import { type PlannerClaims, type SprintClaimAdmission } from '@haive/shared/task-claims';
import { loadPlannerClaims, recordSprintClaim } from '../../task-claims.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  sprintPlanSchema,
  type DagIssue,
  type FormSchema,
  type InfoSection,
  type SprintPlan,
} from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { RetryableParseError } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { briefFromTaskMeta, hydrateTaskBrief, resolveSpecView } from './_spec-artifact.js';
import { loadTaskMeta } from './_task-meta.js';
import { parseJsonLoose } from '../_fenced-json.js';
import { buildAnchors, fileOverlapTaskIds, overlapRefinedEstimate } from './_estimate.js';
import { retrievalGuidanceLines } from '../_retrieval-guidance.js';
import { REPO_IS_DATA_AUTHORING_LINES } from '../_untrusted-repo.js';
import { loadSeededPlanNodes, renderPlanOrderingConstraint } from './_plan-task-nodes.js';

// Phase 2c — Sprint planning (the DAG decision). An agent reads the spec
// approved at gate 1 and decides mode 'single' (one implementation agent, the
// fast path) or 'dag' (decompose into issues that run in parallel across
// dependency levels). DAG requires user confirmation at a gate; single is the
// no-gate fast path. On 'proceed' the plan + issue + level rows are persisted so
// the 06c-dag-execute step can drive them; on single, 07-phase-2-implement runs
// as before. Re-planning = Retry this step (re-runs the planner).

interface SprintPlanningDetect {
  taskBrief?: string;
  specSummary: string;
  spec: string;
  gateFeedback: string;
  /** Build order the PLAN already records among the nodes this task was created
   *  to serve, one line per prerequisite. Empty when the task names no node, or
   *  when the set declares no order among itself — which is the parallel case and
   *  needs no words. The planner cannot see the plan, so this is the only way that
   *  ordering reaches it. */
  planOrdering: string;
}

// Only prepare/buildPrompt share peers. A WeakMap keeps paths and titles out of
// detect_output (including the runner's checkpoint immediately after prepare),
// and separate detection objects keep concurrent task dispatches isolated.
const plannerClaims = new WeakMap<SprintPlanningDetect, PlannerClaims | undefined>();

interface SprintPlanningApply {
  mode: 'single' | 'dag';
  planId: string | null;
  issueCount: number;
  levelCount: number;
  /** 'stub' when the planner produced output that could not be turned into a usable
   *  plan, so it fell back to single-agent. Surfaces a degraded note (DEGRADED_SOURCES). */
  source?: 'stub';
  claimAdmission?: SprintClaimAdmission;
}

interface PrePlanningOutput {
  summary?: string;
  spec?: string;
}

interface Gate1Output {
  decision?: string;
  feedback?: string;
}

/** Parse the planner's fenced JSON into a SprintPlan; falls back to single-agent
 *  on any parse/validation failure so the pipeline always has a usable plan. */
/** Rationale stamped on the single-agent fallback when the planner output could not
 *  be turned into a usable plan. apply() keys on this constant (with a non-empty
 *  planner output) to surface a degraded note instead of a silent downgrade. */
const SPRINT_FALLBACK_RATIONALE = 'planner output unparseable — defaulting to single-agent';

export function parseSprintPlan(raw: unknown): SprintPlan {
  const fallback: SprintPlan = {
    mode: 'single',
    rationale: SPRINT_FALLBACK_RATIONALE,
    max_parallel: 1,
    issues: [],
    levels: [],
  };
  if (!raw) return fallback;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    // parseJsonLoose extracts the fenced/balanced JSON and runs a jsonrepair salvage
    // pass, so a truncated/malformed planner turn still yields the DAG plan.
    candidate = parseJsonLoose(raw);
    if (candidate == null) return fallback;
  }
  const result = sprintPlanSchema.safeParse(candidate);
  return result.success ? orderSprintWaves(result.data) : fallback;
}

/** The executor walks the waves, so every issue must sit in exactly one, after the issues it
 *  depends on: a level with no wave is never dispatched. An issue keeps its planned wave (its own
 *  `level` when no wave lists it) unless a dependency pushes it later. Unknown ids are ignored, and
 *  the edges of a cycle keep the planned order. */
function orderSprintWaves(plan: SprintPlan): SprintPlan {
  if (plan.mode !== 'dag' || plan.issues.length === 0) return plan;
  const issues = new Map(plan.issues.map((issue) => [issue.id, issue]));
  const planned = new Map<string, number>();
  plan.levels.forEach((wave, i) => wave.forEach((id) => planned.set(id, i)));
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const queue = [from];
    while (queue.length > 0) {
      for (const dep of issues.get(queue.pop()!)?.depends_on ?? []) {
        if (dep === to) return true;
        if (!seen.has(dep)) queue.push(dep);
        seen.add(dep);
      }
    }
    return false;
  };
  const placed = new Map<string, number>();
  const place = (issue: DagIssue): number => {
    let level = placed.get(issue.id);
    if (level !== undefined) return level;
    level = planned.get(issue.id) ?? issue.level;
    for (const id of issue.depends_on) {
      const dep = issues.get(id);
      if (dep && !reaches(id, issue.id)) level = Math.max(level, place(dep) + 1);
    }
    placed.set(issue.id, level);
    return level;
  };
  plan.issues.forEach(place);
  const waves = new Map<number, string[]>();
  for (const id of new Set([...plan.levels.flat(), ...issues.keys()])) {
    const level = placed.get(id);
    if (level !== undefined) waves.set(level, [...(waves.get(level) ?? []), id]);
  }
  const levels = [...waves.keys()].sort((a, b) => a - b).map((level) => waves.get(level)!);
  return {
    ...plan,
    levels,
    issues: plan.issues.map((issue) => ({
      ...issue,
      level: levels.findIndex((wave) => wave.includes(issue.id)),
    })),
  };
}

function planSummaryBody(plan: SprintPlan): string {
  const lines: string[] = [`**Mode:** ${plan.mode}`];
  if (plan.rationale) {
    lines.push('', plan.rationale);
  }
  lines.push('', `**Max parallel:** ${plan.max_parallel}`);
  lines.push(`**Issues:** ${plan.issues.length} across ${plan.levels.length} level(s)`);
  plan.levels.forEach((wave, i) => {
    lines.push('', `### Level ${i}`);
    for (const key of wave) {
      const issue = plan.issues.find((it) => it.id === key);
      const deps =
        issue && issue.depends_on.length ? ` — depends on ${issue.depends_on.join(', ')}` : '';
      lines.push(`- **${key}** ${issue?.title ?? ''}${deps}`);
    }
  });
  return lines.join('\n');
}

const PLANNER_RULES = [
  'You are the sprint-planner. Analyze the APPROVED technical specification below and decide how',
  'it should be implemented:',
  '- mode "single": one agent implements the whole spec (the fast path). Prefer this by DEFAULT.',
  '- mode "dag": decompose into independent issues that run in PARALLEL across dependency levels.',
  '',
  'Choose SINGLE when (prefer unless DAG clearly wins):',
  '- the change touches <= 3 files in one functional area,',
  '- the acceptance criteria are tightly coupled,',
  '- there are no independent sub-tasks that could run in parallel,',
  '- complexity is simple to moderate.',
  '',
  'Choose DAG when:',
  '- multiple independent functional areas,',
  '- >= 4 acceptance criteria spanning different concerns,',
  '- clear parallelization opportunities,',
  '- high complexity.',
  'When in doubt, choose single.',
  '',
  'If mode=dag, decompose into issues. Each issue is a VERTICAL slice (implementation + its tests',
  'together), completable by one agent in one session, scoped to specific spec sections. Use',
  '`depends_on` for ordering and `level` for the dependency wave (0 = no dependencies). Set',
  '`max_parallel` to the widest level size (no hard cap — the runner bounds live parallelism).',
  '',
  // Before the search instruction below, not after: the rule about what it reads has to
  // arrive before it is told to go read. Joined into one element so the block's blank lines
  // survive whether or not this array is filtered.
  REPO_IS_DATA_AUTHORING_LINES.join('\n'),
  '',
  'Search the repo to size issues and list the files each will touch, in this order:',
  ...retrievalGuidanceLines(),
  '',
  'Emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
  '{',
  '  "mode": "single" | "dag",',
  '  "rationale": "<one or two sentences on why>",',
  '  "max_parallel": <integer >= 1>,',
  '  "estimated_files": ["paths this task expects to change when mode=single"],',
  '  "issues": [',
  '    {',
  '      "id": "ISSUE-001",',
  '      "title": "<short title>",',
  '      "description": "<2-3 sentences: WHAT to implement, not HOW>",',
  '      "spec_sections": ["<section refs this issue implements>"],',
  '      "acceptance_criteria": ["<criteria from the spec this issue covers>"],',
  '      "depends_on": ["<issue ids this depends on>"],',
  '      "level": <integer dependency wave, 0 = no deps>,',
  '      "estimated_files": ["path/one", "path/two"],',
  '      "provides": "<the deliverable>",',
  '      "guidance": { "needs_deeper_qa": false, "estimated_scope": "small|medium|large", "risk_rationale": "", "testing_guidance": "", "review_focus": "" }',
  '    }',
  '  ],',
  '  "levels": [ ["ISSUE-001", "ISSUE-002"], ["ISSUE-003"] ]',
  '}',
  'For mode=single include top-level estimated_files with repository-relative file paths.',
  'For mode=single return empty "issues" and "levels" and max_parallel 1. "levels" is an array of',
  'waves; each wave lists the issue ids that run in parallel at that dependency level. Every issue',
  'id MUST appear in exactly one wave, ordered by dependency.',
] as const;

/** Replace any prior plan for this step (retry/re-run) and insert a fresh row.
 *  The cascade FK clears the old issue/level rows. */
async function persistPlan(
  ctx: StepContext,
  plan: SprintPlan,
  mode: 'single' | 'dag',
  autoResolve: boolean,
  reviewEnabled: boolean,
): Promise<string> {
  await ctx.db
    .delete(schema.taskDagPlans)
    .where(eq(schema.taskDagPlans.taskStepId, ctx.taskStepId));
  const inserted = await ctx.db
    .insert(schema.taskDagPlans)
    .values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      mode,
      rationale: plan.rationale,
      maxParallel: plan.max_parallel,
      levels: plan.levels,
      planJson: plan,
      autoResolveConflicts: autoResolve,
      reviewEnabled,
    })
    .returning({ id: schema.taskDagPlans.id });
  const row = inserted[0];
  if (!row) throw new Error('06b-sprint-planning: failed to insert task_dag_plans row');
  return row.id;
}

/** Fan out one task_dag_levels row per wave + one task_dag_issues row per issue. The parse
 *  already gave each issue the index of its one wave (orderSprintWaves). */
async function fanOutDag(
  ctx: StepContext,
  planId: string,
  plan: SprintPlan,
): Promise<{ issueCount: number; levelCount: number }> {
  for (let i = 0; i < plan.levels.length; i += 1) {
    await ctx.db.insert(schema.taskDagLevels).values({
      dagPlanId: planId,
      level: i,
      issueKeys: plan.levels[i] ?? [],
      phase: 'pending',
    });
  }

  for (const issue of plan.issues) {
    await ctx.db.insert(schema.taskDagIssues).values({
      dagPlanId: planId,
      taskId: ctx.taskId,
      issueKey: issue.id,
      level: issue.level,
      title: issue.title,
      description: issue.description,
      specSections: issue.spec_sections,
      acceptanceCriteria: issue.acceptance_criteria,
      dependsOn: issue.depends_on,
      estimatedFiles: issue.estimated_files,
      provides: issue.provides,
      guidance: issue.guidance ?? null,
      outcome: 'pending',
    });
  }

  return { issueCount: plan.issues.length, levelCount: plan.levels.length };
}

/** Post-planning refinement of the pre-flight effort estimate (00b-estimate). Once the
 *  planner names the files the task will touch (each issue's estimated_files), re-anchor
 *  on the prior tasks that ACTUALLY changed those files — a hard file-overlap signal the
 *  00b estimate could only predict. Overwrites the current estimate on the task row
 *  (tasks.ai_estimated_time_hours) and records the delta; leaves the user's CONFIRMED
 *  estimated_time_hours untouched. Best-effort and no-op unless the planner supplied
 *  file hints AND enough prior tasks overlap — a metadata
 *  refinement must never fail the planning step. */
async function refineEstimateFromPlan(ctx: StepContext, plan: SprintPlan): Promise<void> {
  try {
    const predictedFiles = Array.from(
      new Set(
        (plan.mode === 'single'
          ? (plan.estimated_files ?? [])
          : plan.issues.flatMap((i) => i.estimated_files ?? [])
        ).filter((p) => p.length > 0),
      ),
    );
    if (predictedFiles.length === 0) return;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true, aiEstimatedTimeHours: true, executionPath: true },
    });
    if (!task?.repositoryId) return;
    // Pick the candidates by the files themselves. Without this the pool is the newest
    // MAX_ANCHORS tasks, and overlapRefinedEstimate — which scores by exactly this overlap
    // and needs MIN_OVERLAP_ANCHORS of them — never sees the tasks that touched these files
    // unless they happen to also be the most recent.
    const overlapping = await fileOverlapTaskIds(
      ctx.db,
      ctx.taskId,
      task.repositoryId,
      predictedFiles,
      task.executionPath,
    );
    const anchors = await buildAnchors(ctx.db, ctx.taskId, task.repositoryId, overlapping);
    const refined = overlapRefinedEstimate(anchors, predictedFiles, task.executionPath);
    if (!refined) return;
    const previous = task.aiEstimatedTimeHours ?? null;
    await ctx.db
      .update(schema.tasks)
      .set({ aiEstimatedTimeHours: refined.hours, updatedAt: new Date() })
      .where(eq(schema.tasks.id, ctx.taskId));
    await ctx.db.insert(schema.taskEvents).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: 'estimate.refined',
      payload: {
        previous,
        refined: refined.hours,
        overlapAnchors: refined.overlapAnchors,
        matchedFiles: refined.matchedFiles,
        predictedFileCount: predictedFiles.length,
      },
    });
    ctx.logger.info(
      { previous, refined: refined.hours, overlapAnchors: refined.overlapAnchors },
      'post-planning estimate refined from file overlap',
    );
  } catch (err) {
    ctx.logger.warn({ err }, 'post-planning estimate refinement failed (skipped)');
  }
}

/**
 * The plan's own build order among this task's nodes, for the planner prompt.
 *
 * Best-effort and silent: the DAG decision must not depend on the plan canvas
 * being present, readable, or even enabled. A repo without one is the normal case
 * and gets exactly the prompt it always got.
 */
async function loadPlanOrdering(ctx: StepContext): Promise<string> {
  try {
    const [task] = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    if (!task?.repositoryId) return '';
    const seeded = await loadSeededPlanNodes(ctx, task.repositoryId);
    return seeded ? renderPlanOrderingConstraint(seeded) : '';
  } catch (err) {
    ctx.logger.warn({ err }, 'plan build order unavailable for the sprint planner');
    return '';
  }
}

export const sprintPlanningStep: StepDefinition<SprintPlanningDetect, SprintPlanningApply> = {
  metadata: {
    id: '06b-sprint-planning',
    workflowType: 'workflow',
    index: 6.2,
    title: 'Phase 2c: Sprint planning',
    description:
      'An agent decides whether to implement with one agent or decompose the spec into a parallel DAG of issues; you confirm a DAG decomposition before it runs.',
    formApprovesRunOutput: true,
    requiresCli: false,
  },

  async detect(ctx: StepContext): Promise<SprintPlanningDetect> {
    const plan = await loadPreviousStepOutput(ctx.db, ctx.taskId, '04-phase-0b-pre-planning');
    const gate = await loadPreviousStepOutput(ctx.db, ctx.taskId, '06-gate-1-spec-approval');
    const planOutput = (plan?.output as PrePlanningOutput | null) ?? {};
    const gateOutput = (gate?.output as Gate1Output | null) ?? {};
    const meta = await loadTaskMeta(ctx.db, ctx.taskId);
    return {
      taskBrief: briefFromTaskMeta(meta.title, meta.description),
      specSummary: planOutput.summary ?? '',
      // The planner reads the WHOLE spec — it is what carves the document into the issue
      // sections every coder is then pointed at, so an index would plan against headings.
      spec: (await resolveSpecView(ctx, { full: true })).text,
      gateFeedback: gateOutput.feedback ?? '',
      planOrdering: await loadPlanOrdering(ctx),
    };
  },

  llm: {
    prepare: async ({ ctx, detected }) => {
      const d = detected as SprintPlanningDetect;
      // Drop legacy persisted peers before the runner checkpoints this detection.
      delete (d as SprintPlanningDetect & { claimContext?: unknown }).claimContext;
      plannerClaims.delete(d);
      await hydrateTaskBrief(ctx, d);
      // Replays/retries always prepare before dispatch; a completed invocation's
      // form/apply needs only the task's own detection and the saved planner output.
      plannerClaims.set(d, await loadPlannerClaims(ctx));
    },
    requiredCapabilities: ['tool_use'],
    preForm: true,
    timeoutMs: 30 * 60 * 1000,
    buildPrompt: (args) => {
      const d = args.detected as SprintPlanningDetect;
      const claims = buildPlannerClaimContext(plannerClaims.get(d));
      return [
        ...PLANNER_RULES,
        ...(claims ? ['', claims] : []),
        '',
        ...(d.planOrdering
          ? [
              '=== Build order the project plan already records ===',
              'Someone chose the plan nodes this task delivers, and the plan says which of them',
              'have to land before which. Your levels MUST respect it — an issue implementing the',
              'far side of one of these lines cannot sit at the same level as one implementing the',
              'near side. This is exactly the shape a DAG is for: build the prerequisite, then run',
              'what was waiting on it in parallel.',
              '',
              d.planOrdering,
              '',
            ]
          : []),
        `Gate 1 feedback: ${d.gateFeedback || '(none)'}`,
        '=== Original user request (scope constraints) ===',
        d.taskBrief ?? '(not recorded — do not expand scope)',
        '',
        '=== Approved spec ===',
        d.spec || '(empty spec — default to single-agent)',
      ].join('\n');
    },
    parseOutput: (raw) => parseSprintPlan(raw),
    // Form-aware: re-roll before the plan-confirmation form when the planner output
    // could not be turned into a usable plan (would fall back to single-agent).
    shouldRetryPreForm: (raw) => {
      const plannerRan = typeof raw === 'string' && raw.trim() !== '';
      return plannerRan && parseSprintPlan(raw).rationale === SPRINT_FALLBACK_RATIONALE;
    },
    bypassStub: () => ({
      mode: 'single',
      rationale: 'bypass stub',
      max_parallel: 1,
      issues: [],
      levels: [],
    }),
    retry: { maxAttempts: 3, retryOn: (e) => e instanceof RetryableParseError },
  },

  form(_ctx, detected, llmOutput): FormSchema | null {
    const plan = parseSprintPlan(llmOutput);
    // Shown, never enforced. The planner's issues are not one-to-one with plan
    // nodes, so a machine check would either reject good decompositions or wave
    // bad ones through; putting the recorded order in front of the person who is
    // already confirming the DAG is the honest version of the same check.
    const orderingSection: InfoSection[] = detected?.planOrdering
      ? [
          {
            title: 'Build order the plan records',
            preview: 'from the nodes this task delivers',
            body: `The project plan says the work has to land in this order:\n\n${detected.planOrdering}\n\nCheck the levels below put it that way round.`,
            defaultOpen: true,
          },
        ]
      : [];
    // Single-agent: the fast path — there's no decomposition to confirm. But still
    // SHOW the agent's decision + rationale (rather than letting the runner fall back
    // to a bare "Continue" confirm with the generic step description) so the user can
    // see WHAT was decided and WHY. Zero fields → auto-passes under auto-continue;
    // parks for review otherwise. Retry this step to re-plan.
    if (plan.mode !== 'dag' || plan.issues.length === 0) {
      return {
        title: 'Phase 2c: Sprint planning',
        description:
          'The planning agent chose a single implementation agent — no parallel decomposition is needed for this spec. Implementation runs next; Retry this step to re-plan.',
        infoSections: [
          ...(plan.rationale
            ? [
                {
                  title: 'Planner decision: single agent',
                  preview: 'rationale',
                  body: plan.rationale,
                  defaultOpen: true,
                },
              ]
            : []),
          // Single-agent honours any order by construction, but the person is
          // being asked to accept that choice and this is part of what they are
          // accepting.
          ...orderingSection,
        ],
        fields: [],
        submitLabel: 'Continue',
        // Nothing to decide — the agent chose single-agent. Flow through without
        // pausing even in manual mode; the rationale stays on the done card.
        autoSubmit: true,
      };
    }
    const infoSections: InfoSection[] = [
      {
        title: 'Sprint plan',
        preview: `${plan.issues.length} issue(s) • ${plan.levels.length} level(s)`,
        body: planSummaryBody(plan),
        defaultOpen: true,
      },
      ...orderingSection,
    ];
    return {
      title: 'Phase 2c: Sprint planning',
      description:
        'An agent decomposed the spec into a parallel DAG of issues. Proceed to run them in parallel, or override to a single implementation agent. To change the decomposition, Retry this step.',
      infoSections,
      fields: [
        {
          type: 'radio',
          id: 'decision',
          label: 'How should implementation run?',
          options: [
            { value: 'proceed', label: `Proceed — parallel DAG (${plan.issues.length} issues)` },
            { value: 'use_single_agent', label: 'Use a single implementation agent instead' },
          ],
          default: 'proceed',
          required: true,
        },
        {
          type: 'checkbox',
          id: 'autoResolveConflicts',
          label:
            'Auto-resolve merge conflicts with AI — run uninterrupted, do not pause for manual resolution',
          default: true,
        },
        {
          type: 'checkbox',
          id: 'reviewEnabled',
          label: 'Review each issue with an AI reviewer before merge (coder ↔ reviewer loop)',
          default: true,
        },
      ],
      submitLabel: 'Confirm plan',
    };
  },

  async apply(ctx, args): Promise<SprintPlanningApply> {
    const plan = parseSprintPlan(args.llmOutput ?? null);
    // A planner that emitted output we couldn't turn into a usable plan fell back to
    // single-agent. The preForm gate (shouldRetryPreForm) already re-rolled it; if it
    // still didn't parse, keep the (safe) single-agent fallback and flag it degraded.
    const plannerRan = typeof args.llmOutput === 'string' && args.llmOutput.trim().length > 0;
    const degraded = plannerRan && plan.rationale === SPRINT_FALLBACK_RATIONALE;
    const values = (args.formValues ?? {}) as {
      decision?: string;
      autoResolveConflicts?: boolean;
      reviewEnabled?: boolean;
    };
    const overrideSingle = values.decision === 'use_single_agent';
    const autoResolve = values.autoResolveConflicts === true;
    const reviewEnabled = values.reviewEnabled !== false; // default on for dag
    const mode: 'single' | 'dag' =
      plan.mode === 'dag' && !overrideSingle && plan.issues.length > 0 ? 'dag' : 'single';

    // Single mode writes no task_dag_* rows — routing reads mode from this step's
    // output and 07-phase-2-implement runs. Only dag mode persists the plan.
    let planId: string | null = null;
    let issueCount = 0;
    let levelCount = 0;
    const claimAdmission = await recordSprintClaim(
      ctx,
      plan,
      async (db) => {
        const planningCtx = { ...ctx, db };
        if (mode === 'dag') {
          planId = await persistPlan(planningCtx, plan, mode, autoResolve, reviewEnabled);
          const counts = await fanOutDag(planningCtx, planId, plan);
          issueCount = counts.issueCount;
          levelCount = counts.levelCount;
        }
      },
      mode,
    );

    if (degraded) {
      ctx.logger.warn('sprint planner output unparseable — single-agent fallback (degraded)');
    }
    ctx.logger.info({ mode, planId, issueCount, levelCount, degraded }, 'sprint plan recorded');
    // Sharpen the pre-flight effort estimate now that the plan names the files the task
    // will touch: anchor on prior tasks that actually changed those files. Best-effort,
    // Includes single-mode hints. Never fails the step.
    await refineEstimateFromPlan(ctx, plan);
    return {
      mode,
      planId,
      issueCount,
      levelCount,
      ...(claimAdmission ? { claimAdmission } : {}),
      ...(degraded ? { source: 'stub' as const } : {}),
    };
  },
};
