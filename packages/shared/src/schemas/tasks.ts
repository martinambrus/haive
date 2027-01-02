import { z } from 'zod';
import { CLI_ROLE_ID_MAX_LENGTH } from '../step-engine/types.js';
import { taskBudgetLimitsSchema } from './task-budget.js';
import { PLAN_TASK_MAX_NODES, planNodeTaskRoleSchema, type PlanNodeTaskRole } from './plan.js';
import { taskIntegrationChoicesSchema } from './task-integrations.js';

export const workflowTypeSchema = z.enum([
  'onboarding',
  'workflow',
  'onboarding_upgrade',
  'run_app',
]);

/** Execution path for a workflow task, chosen at the 00-triage step. quick_bugfix
 *  hands the CLI the problem directly; plan_tasklist drafts a spec and runs a
 *  decomposed DAG; full_workflow is the complete pipeline. Workflow tasks only. */
export const executionPathSchema = z.enum(['quick_bugfix', 'plan_tasklist', 'full_workflow']);

export type ExecutionPath = z.infer<typeof executionPathSchema>;

export const EXECUTION_PATHS = executionPathSchema.options;

export const EXECUTION_PATH_LABELS: Record<ExecutionPath, string> = {
  quick_bugfix: 'Quick bugfix',
  plan_tasklist: 'Plan + tasklist',
  full_workflow: 'Full workflow',
};

export const taskStatusSchema = z.enum([
  'created',
  'queued',
  'running',
  'waiting_user',
  'waiting_pr',
  'completed',
  'failed',
  'cancelled',
]);

export const stepStatusSchema = z.enum([
  'pending',
  'running',
  'waiting_form',
  'waiting_cli',
  'done',
  'failed',
  'skipped',
]);

export const resourceLimitsSchema = z
  .object({
    memoryLimitMb: z.number().int().min(128).max(65536).optional(),
    cpuLimitMilli: z.number().int().min(100).max(16000).optional(),
  })
  .optional();

export type ResourceLimits = z.infer<typeof resourceLimitsSchema>;

/** Per-step loop iteration overrides. Map of step id → max iterations.
 *  Currently exercised by 05-phase-0b5-spec-quality (default 10 if absent).
 *  Future loop-enabled steps register here too. Values are integers in
 *  [1, 50]; outside that range is rejected to bound LLM cost. */
export const stepLoopLimitsSchema = z
  .record(z.string().min(1), z.number().int().min(1).max(50))
  .optional();

export type StepLoopLimits = z.infer<typeof stepLoopLimitsSchema>;

export const createTaskRequestSchema = z
  .object({
    budget: taskBudgetLimitsSchema.optional(),
    type: z.string().min(1).max(128),
    title: z.string().min(1).max(512),
    description: z.string().optional(),
    /** Developer's estimated completion time in decimal hours (0.25, 0.5, 1, 1.5).
     *  Optional; stored on tasks.estimated_time_hours and compared against actual
     *  effort (work + user-active) in the task UI. All task types. */
    estimatedTimeHours: z.number().positive().max(1000).optional(),
    repositoryId: z.string().uuid().optional(),
    integrationChoices: taskIntegrationChoicesSchema.optional(),
    /** Explicit `null` means "no default CLI" and is a STATED
     *  choice; omitting the field states nothing. The create handler stores the
     *  same value either way and records the difference in tasks.cli_choice_recorded,
     *  which is what makes the New Task form's dropdown remember "(none)". */
    cliProviderId: z.string().uuid().nullable().optional(),
    /** CLI that writes the per-step "What the agent did" recap. Omitted = inherit
     *  the step's CLI, which is what every task did before this existed. Separate
     *  from cliProviderId because the recap is 1-3 sentences and does not need the
     *  coding model (see tasks.summary_cli_provider_id). Explicit `null` is inherit
     *  STATED, per cliProviderId above. */
    summaryCliProviderId: z.string().uuid().nullable().optional(),
    /** false = skip the LLM recap entirely. Steps that emit their own summary field
     *  still fill the panel, for free. */
    summaryLlmEnabled: z.boolean().optional(),
    envTemplateId: z.string().uuid().optional(),
    /** Optional DB dump (uploaded via the chunked db-dumps endpoint) to import
     *  into the task's ephemeral environment before migrations run. */
    dbUploadId: z.string().uuid().optional(),
    /** Exact saved database chosen at task creation; mutually exclusive with an upload. */
    databaseSnapshotId: z.string().uuid().optional(),
    /** Phase 3.5: run an AI code-simplification pass (plus a conditional fixup
     *  pass) over the implementation before verification. Workflow tasks only. */
    simplifyCode: z.boolean().optional(),
    /** Phase 7: adversarial QA level. Fans out 2/4/6 adversarial agents before
     *  gate 2. Workflow tasks only; omitted/'none' = off. */
    adversarialQaLevel: z.enum(['none', 'poc', 'standard', 'enterprise']).optional(),
    /** Broad audit (default true): run the report-only broad spec + code audits on
     *  top of the narrow reviewers. Creation-time toggle. Workflow tasks only. */
    broadAudit: z.boolean().optional(),
    /** Marks the task as a bug fix → the learning step also authors a durable
     *  investigation (root cause + lesson) into the knowledge base. Stored in
     *  tasks.metadata.category. Workflow tasks only. */
    isBugFix: z.boolean().optional(),
    /** Short feature/area the task targets (e.g. "checkout", "user-import").
     *  Stored in tasks.metadata.feature. Baked into the bug investigation and
     *  used to bias knowledge discovery search. Workflow tasks only. */
    feature: z.string().trim().max(120).optional(),
    /** Clients/tenants impacted by the bug being fixed. Stored in
     *  tasks.metadata.affectedClients and recorded only in the local investigation
     *  frontmatter — never promoted to the cross-repo KB. Workflow tasks only. */
    affectedClients: z.array(z.string().trim().max(120)).max(50).optional(),
    /** Optional parent task this bug fix belongs to (one level only). Must be a
     *  completed workflow task in the same repository; if the chosen parent is
     *  itself a linked bug fix, the create handler re-points to ITS parent so the
     *  link never chains past one level. Stored on tasks.parent_task_id.
     *  Workflow bug-fix tasks only. */
    parentTaskId: z.string().uuid().optional(),
    /** Auto-continue: auto-submit info-only forms and gate-1 pre-answers so the
     *  workflow runs hands-free between gates. Defaults to true. */
    autoContinue: z.boolean().optional(),
    /** Per-task override: ignore the user's saved per-step CLI prefs and default
     *  every step to this task's cliProviderId. A step changed during the task still
     *  runs on its new CLI (see tasks.ignore_saved_step_clis). */
    ignoreSavedStepClis: z.boolean().optional(),
    /** Plan-canvas node this task implements. Recorded in `plan_node_tasks`, so a
     *  node can seed several attempts and each one is traceable; when the task
     *  completes the node goes green. Set by the plan UI's "create a task from
     *  this leaf" button.
     *
     *  SUPERSEDED by `planNodeIds`, and kept because the plan panel and the
     *  "Start next" button both build bookmarkable URLs carrying this name.
     *  `resolvePlanNodeLinks` folds it into the array; never read it directly. */
    planNodeId: z.string().uuid().optional(),
    /** Plan-canvas nodes this task serves. One task routinely spans several — a
     *  change that propagates across every form, a decomposition the plan chat
     *  wrote as a prerequisite plus the things waiting on it — and the set is
     *  what later reaches the spec writer and the DAG planner as an ordering
     *  constraint. */
    planNodeIds: z.array(z.string().uuid()).max(PLAN_TASK_MAX_NODES).optional(),
    /** What the links mean. See `planNodeTaskRoleSchema`: `implements` greens
     *  every named node on completion, `touched` records the task as affecting
     *  them and greens nothing. Omitted resolves per `resolvePlanNodeLinks`. */
    planNodeRole: planNodeTaskRoleSchema.optional(),
    /** This task came from a plan chat's own proposal. Stored in
     *  tasks.metadata.fromPlanChat and read by 00-triage, which then withholds
     *  its "this looks like several pieces" note — the work was decomposed in
     *  the plan already, and sending the user back to decompose it again is a
     *  loop between two suggestions that both fire on large work. */
    fromPlanChat: z.boolean().optional(),
    /** Start work on a plan node whose prerequisites are not met yet.
     *
     *  Blocking is derived from `depends_on` edges, and a plan can contain
     *  dependencies that are unsatisfiable by construction — a cycle, or a node
     *  depending on its own ancestor. MEASURED on the dev install: one plan
     *  carries 5 cycles and 11 ancestor dependencies. Without an override a bad
     *  edge would wedge that part of the plan permanently, so the refusal is a
     *  default a person can knowingly step past, never a wall. */
    overrideBlocked: z.boolean().optional(),
    resourceLimits: resourceLimitsSchema,
    stepLoopLimits: stepLoopLimitsSchema,
    /** Created unstarted: the caller uploads its attachments, then sends the `start` action. */
    deferStart: z.boolean().optional(),
    /** Picked original uploads (0–10,000); recorded only with deferStart, otherwise ignored.
     *  Omitted leaves the count unrecorded, preserving the ordinary start behavior. */
    expectedAttachmentCount: z.number().int().min(0).max(10_000).optional(),
  })
  .refine(
    (d) =>
      d.type !== 'workflow' || (d.description !== undefined && d.description.trim().length > 0),
    { message: 'description is required for workflow tasks', path: ['description'] },
  );

export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>;

/** The plan-node links a create-task request asks for, after the alias and the
 *  role default are resolved. Null when the request names no node at all. */
export interface ResolvedPlanNodeLinks {
  nodeIds: string[];
  role: PlanNodeTaskRole;
}

/**
 * Fold `planNodeId` / `planNodeIds` / `planNodeRole` into one answer.
 *
 * A function rather than a zod `transform` because `CreateTaskRequest` is the
 * type callers BUILD the body from as well as the type the route parses into; a
 * transform would make those two different shapes and quietly delete the alias
 * from the builder's view.
 *
 * The role default is the whole safety property of multi-node linking. ONE node
 * defaults to `implements`, which is byte-identical to every task created before
 * this existed. TWO OR MORE default to `touched`, because a task spanning
 * several nodes is overwhelmingly a slice of each — adding a checkbox to five
 * forms finishes none of the five — and greening on that reading would make the
 * plan claim work nobody did. An explicit role always wins: the caller has said
 * which it is.
 */
export function resolvePlanNodeLinks(body: {
  planNodeId?: string;
  planNodeIds?: string[];
  planNodeRole?: PlanNodeTaskRole;
}): ResolvedPlanNodeLinks | null {
  // Order-preserving dedupe: the array first, then the alias when it names
  // something the array did not. A request may legitimately send both — the
  // plan panel's bookmarkable URL carries the alias, and the caller may have
  // added to it.
  const nodeIds = [
    ...new Set([...(body.planNodeIds ?? []), ...(body.planNodeId ? [body.planNodeId] : [])]),
  ];
  if (nodeIds.length === 0) return null;
  return {
    nodeIds,
    role: body.planNodeRole ?? (nodeIds.length === 1 ? 'implements' : 'touched'),
  };
}

export const submitStepRequestSchema = z.object({
  values: z.record(z.string(), z.unknown()),
  // The row and park the form was rendered for; a latched insight gate refuses an answer without them.
  stepRowId: z.string().optional(),
  waitingStartedAt: z.string().nullish(),
});

export type SubmitStepRequest = z.infer<typeof submitStepRequestSchema>;

/** Body for POST /tasks/:id/steps/:stepId/clarify — a free-text answer to a mid-step
 *  clarification question (e.g. the merge-resolver's "how should I resolve this?"). */
export const clarifyStepRequestSchema = z.object({
  answer: z.string().min(1).max(8000),
});

export type ClarifyStepRequest = z.infer<typeof clarifyStepRequestSchema>;

/** task_events event types for the merge-resolver clarification channel. Shared so
 *  the worker (which reads outstanding guidance) and the api /clarify route (which
 *  writes the answer) key on the same string. */
export const MERGE_CLARIFICATION_ASKED_EVENT = 'merge_resolution.clarification_asked';
export const MERGE_CLARIFICATION_ANSWERED_EVENT = 'merge_resolution.clarification_answered';

/** task_events type the worker's markTaskDead writes with the unresolved step ids; the api reads it. */
export const TASK_DEAD_EVENT = 'task.dead';

/** task_events type holding the LLM's own estimate in payload.aiHours; refinement never rewrites it. */
export const ESTIMATE_RECORDED_EVENT = 'estimate.recorded';

/** The worker (builds and resolves the gates) and the api (re-offers rows) key on one id: an
 *  answer carrying it as a string is a fix-loop gate decision. */
export const FIX_LOOP_ACTION_FIELD = 'fixLoopAction';

/** One turn of a plan-merge conversation. In `task_events` rather than a table of its
 *  own because the conversation belongs to ONE task and dies with it — unlike
 *  `plan_node_messages`, which exists because a node accumulates conversations across
 *  many tasks. Shared so the worker step (which writes turns) and the plan route
 *  (which reads the transcript) key on the same string. */
export const PLAN_MERGE_MESSAGE_EVENT = 'plan_merge.message';

/** `pause` holds a task so its CLI subscription budget goes to the other tasks: the run
 *  in flight finishes, then the orchestrator stops handing it work. `resume` clears it.
 *  Neither is terminal and neither touches the environment — unlike `cancel`, and unlike
 *  Stop (`/cancel-active-cli`), which fails the current step to get the task out of
 *  `running`. */
/** `start` enqueues a task that was created but deliberately never enqueued — the
 *  second half of a two-phase create, where the caller uploads attachments in
 *  between so they exist before the first step's detect reads them. Idempotent by
 *  construction (it claims the `created` status atomically), so a double-click
 *  cannot enqueue two starts. */
export const taskActionSchema = z.enum(['cancel', 'retry', 'pause', 'resume', 'start']);

export const taskActionRequestSchema = z.object({
  action: taskActionSchema,
  confirmMissingAttachments: z.boolean().optional(),
});

export type TaskAction = z.infer<typeof taskActionSchema>;

/** One click of the up/down control on a task. A delta, not an absolute score: the arrows
 *  are the only way to move it, the server clamps the result to [TASK_VOTE_MIN,
 *  TASK_VOTE_MAX], and two clients clicking at once compose instead of overwriting. */
export const taskVoteRequestSchema = z.object({
  delta: z.union([z.literal(1), z.literal(-1)]),
});

export type TaskVoteRequest = z.infer<typeof taskVoteRequestSchema>;

/** PR close-out: whether a task auto-completes when its pull request merges, or
 *  waits for a manual Finalize click. Chosen per task at PR-open; stored on
 *  tasks.pr_finalize_mode. The background poller tracks PR status either way. */
export const prFinalizeModeSchema = z.enum(['auto', 'manual']);
export type PrFinalizeMode = z.infer<typeof prFinalizeModeSchema>;

/** Lifecycle of the opened pull/merge request as tracked by the poller. Stored on
 *  tasks.pr_state. `closed` = closed without merging (declined/rejected). */
export const prRecordStateSchema = z.enum(['open', 'merged', 'closed']);
export type PrRecordState = z.infer<typeof prRecordStateSchema>;

export const stepActionSchema = z.enum(['retry', 'retry_ai', 'skip', 'resume', 'abort']);

export const stepActionRequestSchema = z.object({
  action: stepActionSchema,
  note: z.string().max(2000).optional(),
  /** Which round of the step to act on. A fix-loop step recurs once per round
   *  (round 0 = original pass), each rendered as its own row with its own
   *  buttons, so the UI must say which one was clicked. Omitted → latest round. */
  round: z.number().int().nonnegative().optional(),
  /** Only meaningful with action 'retry'. When true, the retry sets
   *  task_steps.local_model_override on the clicked step so the
   *  unsafe-for-local-models guard is bypassed on re-run (the "Override and run"
   *  button). Omitted/false → a normal retry that re-arms the guard. */
  overrideLocalModel: z.boolean().optional(),
  /** Only meaningful with action 'retry'. Sets task_steps.cli_timeout_override_ms on the
   *  clicked step so its next CLI invocations get exactly this budget instead of the
   *  escalating ladder (the "Retry with longer timeout" button). Omitted → the retry
   *  clears any previous override and the ladder applies again.
   *
   *  15 minutes is below every step's declared timeout, so it is only ever a deliberate
   *  shortening; 480 is the ceiling because a single CLI pass that cannot finish in eight
   *  hours is a wedged run, not a slow one. */
  timeoutMinutes: z.number().int().min(15).max(480).optional(),
});

export type StepAction = z.infer<typeof stepActionSchema>;

export const setCliProviderRequestSchema = z.object({
  cliProviderId: z.string().uuid().nullable(),
  /** Which CLI role this preference targets. Omitted / 'default' uses the
   *  single per-step provider (legacy path); named roles (e.g. 'reviewer',
   *  'corrector') are stored per (task, step, role) for multi-CLI steps. */
  role: z.string().max(CLI_ROLE_ID_MAX_LENGTH).optional(),
  /** Which round of the step to act on (see stepActionRequestSchema). Omitted →
   *  latest round. */
  round: z.number().int().nonnegative().optional(),
  /** Optional per-step effort/reasoning override stored beside the CLI for this
   *  (step, role). Null/omitted clears it (the step uses the provider's configured
   *  effort). Validated against the resolved provider's effortScale server-side; an
   *  out-of-scale value (e.g. claude 'max' on codex) is dropped. */
  effortLevel: z.string().max(32).nullable().optional(),
  /** The choice applies to this task alone unless set: then it is also saved as the user's
   *  (step, role) preference, which every later task of theirs starts from. */
  remember: z.boolean().optional(),
});

export type SetCliProviderRequest = z.infer<typeof setCliProviderRequestSchema>;

/** Change which CLI writes the per-step recap, at any point in a task's life.
 *
 *  Both fields are optional and at least one is required, so a caller can repoint the
 *  provider without touching the on/off switch and vice versa. `summaryCliProviderId: null`
 *  is a real value meaning INHERIT the step's chain — distinct from omitting the field,
 *  which leaves the current setting alone. */
export const setSummaryCliRequestSchema = z
  .object({
    summaryCliProviderId: z.string().uuid().nullable().optional(),
    summaryLlmEnabled: z.boolean().optional(),
  })
  .refine((d) => d.summaryCliProviderId !== undefined || d.summaryLlmEnabled !== undefined, {
    message: 'summaryCliProviderId or summaryLlmEnabled is required',
  });

export type SetSummaryCliRequest = z.infer<typeof setSummaryCliRequestSchema>;

export const renameTaskRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(512).optional(),
    autoContinue: z.boolean().optional(),
  })
  .refine((d) => d.title !== undefined || d.autoContinue !== undefined, {
    message: 'title or autoContinue is required',
  });

export type RenameTaskRequest = z.infer<typeof renameTaskRequestSchema>;

// --- Tasks listing: status filter tokens -------------------------------------
// The /tasks listing filters by a status *token* emitted by the dropdown and by
// the repositories-page badge deep-links (?status=open|active). 'open' =
// non-terminal; 'active' = open minus waiting_user; 'unfinished' = open plus
// failed (everything still needing attention). These sets are the single source
// of truth shared by the web dropdown and the server-side query, so the listing
// can paginate/filter in SQL instead of folding a full in-memory list.
//
// They deliberately do NOT list 'paused'. The task_status enum has that member but
// nothing writes it: a paused task keeps its real status (running / waiting_user / …)
// and carries `tasks.paused_at`, so it already belongs to open/active/unfinished on
// its own merit. See PAUSED_FILTER_TOKEN.
export const OPEN_TASK_STATUSES = [
  'created',
  'queued',
  'running',
  'waiting_user',
  'waiting_pr',
] as const;

export const ACTIVE_TASK_STATUSES = ['created', 'queued', 'running'] as const;

/** Task states that hold a repository's checkout: moving the tree under one is how a running step
 *  loses its work. `created` is absent: a task never enqueued holds nothing. */
export const CHECKOUT_HOLDING_TASK_STATUSES = [
  'queued',
  'running',
  'paused',
  'waiting_user',
  'waiting_pr',
] as const;

/** The task states a plan merge conversation is live in. The api's open-merge check, the Haive
 *  data status and the worker's Save hold all read this one list, so they cannot disagree. */
export const PLAN_MERGE_LIVE_STATUSES = [
  'created',
  'queued',
  'running',
  'paused',
  'waiting_user',
] as const;

/** Filter token for "running but queued behind a capacity cap" — a DERIVED state, not a
 *  task status (see deriveSlotWait), so it cannot be expanded into a status IN (...) list.
 *  expandTaskStatusFilter returns null for it and the api branches on this constant to add
 *  its EXISTS predicate instead. Shared so the web dropdown and the query agree. */
export const WAITING_SLOT_FILTER_TOKEN = 'waiting_slot';

/** Filter token for "this task is paused, by a person or by its budget" — like
 *  WAITING_SLOT_FILTER_TOKEN a DERIVED state rather than a task status: the row keeps whatever status it had and carries
 *  `tasks.paused_at`. expandTaskStatusFilter returns null for it and the api branches on
 *  this constant to add its own predicate (paused_at IS NOT NULL, minus terminal tasks, or a live
 *  task held at its budget through budget_parked_at).
 *  Shared so the web dropdown and the query agree.
 *
 *  The listing also takes a separate `?hidePaused=1` flag, which subtracts exactly this set from
 *  whatever status token is active (so "Unfinished" can mean "unfinished minus the ones I parked").
 *  It is an exclusion, not a token — a paused task still has a real status — and the api ignores
 *  it under this token, where the explicit filter wins. */
export const PAUSED_FILTER_TOKEN = 'paused';

const ALL_TASK_STATUSES = [
  'created',
  'queued',
  'running',
  'waiting_user',
  'waiting_pr',
  'completed',
  'failed',
  'cancelled',
] as const;

/** Expand a status filter token into the concrete set of statuses to filter on,
 *  or null for "no status filter" (all). Mirrors the web matchesStatus grouping
 *  exactly. An empty or unrecognized token yields null — the dropdown only emits
 *  known tokens, so a hand-typed garbage value falls back to the unfiltered (but
 *  still user-scoped) list rather than an empty-IN edge case. WAITING_SLOT_FILTER_TOKEN and
 *  PAUSED_FILTER_TOKEN also yield null by design: both are derived, so their caller must
 *  handle them BEFORE calling this. The 'running' token expands to the raw status here, but
 *  the api NARROWS it further (running minus the slot-parked, paused and dead halves, all of
 *  which are also stored as `running`; "Waiting for slot" likewise leaves out a dead parked
 *  task) so the dropdown's "Running", "Waiting for slot" and "Paused" name disjoint sets. */
export function expandTaskStatusFilter(token: string | undefined | null): string[] | null {
  if (!token) return null;
  if (token === 'open') return [...OPEN_TASK_STATUSES];
  if (token === 'active') return [...ACTIVE_TASK_STATUSES];
  if (token === 'unfinished') return [...OPEN_TASK_STATUSES, 'failed'];
  return (ALL_TASK_STATUSES as readonly string[]).includes(token) ? [token] : null;
}
