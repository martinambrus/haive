import {
  bigint,
  numeric,
  pgTable,
  uuid,
  text,
  varchar,
  integer,
  doublePrecision,
  boolean,
  jsonb,
  timestamp,
  uniqueIndex,
  index,
  pgEnum,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { users } from './auth.js';
import { repositories } from './repos.js';
import { dbUploads } from './db-dumps.js';
import { cliProviders } from './cli-providers.js';
import { envTemplates } from './env.js';
import { containers } from './containers.js';

/**
 * Structured hint payload stored in `task_steps.error_hint`. Mirror of the
 * `StepErrorHint` union in `@haive/shared`; duplicated here to keep
 * `@haive/database` free of a reverse dependency on shared (shared already
 * depends on database via the secrets services).
 */
type TaskStepErrorHint =
  | { type: 'knowledge_overlap' }
  | { type: 'cli_login_required'; providerId: string; providerName: string }
  | { type: 'local_model_destructive'; stepId: string; providerName: string }
  | {
      type: 'provider_unavailable';
      reason: 'rate_limit' | 'auth' | 'server_error' | 'content_filter';
      providerName?: string;
    }
  | { type: 'cli_timeout'; stepId: string; lastBudgetMinutes: number; attempts: number };

/** Durable dispatch wait, never a second owner of connection auth status. */
export interface IntegrationWaitCause {
  requirementId: string;
  categoryId: string | null;
  providerId: string | null;
  connectionId: string | null;
  reason:
    | 'connection-unavailable'
    | 'provider-deactivated'
    | 'module-draining'
    | 'module-busy'
    | 'provider-disabled'
    | 'provider-missing'
    | 'no-connection'
    | 'needs-choice'
    | 'no-provider';
}
export interface IntegrationWait {
  /** The active integration cause; empty when runtime/schema setup owns the wait now. */
  causes: IntegrationWaitCause[];
  /** This interrupted dispatch already passed its entry precondition. Kept across other holds. */
  continuation?: true;
}

export const cliInvocationModeEnum = pgEnum('cli_invocation_mode', [
  'cli',
  'subagent_emulated',
  'agent_mining',
  'dag_parallel',
]);

// 'env_replicate' kept in pgEnum for backward compat with existing DB rows.
// It is no longer a user-facing type — env-replicate steps run as a mandatory
// prelude for workflow tasks. The TS WorkflowType union enforces 'onboarding' | 'workflow'.
export const workflowTypeEnum = pgEnum('workflow_type', [
  'onboarding',
  'workflow',
  'env_replicate',
  'onboarding_upgrade',
  // Repo-anchored global-KB enrichment: expands a user skeleton into a
  // version-scoped global KB draft by reading the chosen repo (plan §5.1/§5.3).
  'kb_author',
  // Deterministic-first "run this repository": brings the per-task runtime up
  // (DDEV or app-runner) so the user can browse/test/edit the live app, then a
  // Finish button tears it all down. No implementation pipeline / triage.
  'run_app',
  // Plan canvas (schema/plan.ts). Three types, all spawned from the plan UI with
  // context the generic create-task form cannot supply, so — like kb_author —
  // they are deliberately absent from `workflowTypeSchema` in @haive/shared.
  //   plan_build: decompose a repo (from its KB) or an uploaded markdown doc into
  //     plan nodes, level by level.
  //   plan_chat:  a per-node conversation that returns node patches. Self-targeting
  //     reviseLoop, so it re-parks on one card until the user submits blank.
  //   advisory:   research a `research`/`external` node (hosting, trademark, domain)
  //     and park on a decision form the USER resolves.
  //   plan_sequence: put an EXISTING plan into build order, so its post-order
  //     numbering means something. Its own type rather than a step of plan_build
  //     alone because plan_build runs its steps once: a plan built before the
  //     step existed, or one edited by hand since, can be reached no other way.
  //   plan_merge: resolve a conflicted pull of the plan snapshot, as a conversation
  //     on the plan page. Its own type for the same reason plan_chat is one — the
  //     merge worktree and the conflicting paths are context the generic create-task
  //     form cannot supply — and a task at all because the LLM conflict loop needs a
  //     task row: cli_invocations.task_id is NOT NULL and nothing resumes a step that
  //     has none.
  'plan_build',
  'plan_chat',
  'advisory',
  'plan_sequence',
  'plan_merge',
  // Creator mode: an admin describes a task type in chat and gets a draft back, as a hidden built-in.
  'type_draft',
]);
export const taskStatusEnum = pgEnum('task_status', [
  'created',
  'queued',
  'running',
  'paused',
  'waiting_user',
  'waiting_pr',
  'completed',
  'failed',
  'cancelled',
]);
export const stepStatusEnum = pgEnum('step_status', [
  'pending',
  'running',
  'waiting_form',
  'waiting_cli',
  'done',
  'failed',
  'skipped',
]);

export const agentMiningStatusEnum = pgEnum('agent_mining_status', [
  'pending',
  'running',
  'done',
  'failed',
]);

// --- Tasks ---------------------------------------------------------------

/** At most one live `onboarding_upgrade` task per repository (migration 0168). */
export const ONE_LIVE_UPGRADE_INDEX = 'tasks_one_live_upgrade_per_repo_idx';

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    cliProviderId: uuid('cli_provider_id').references(() => cliProviders.id, {
      onDelete: 'set null',
    }),
    /** CLI that writes the per-step recap. NULL = inherit (step pref, then cli_provider_id). */
    summaryCliProviderId: uuid('summary_cli_provider_id').references(() => cliProviders.id, {
      onDelete: 'set null',
    }),
    envTemplateId: uuid('env_template_id').references(() => envTemplates.id, {
      onDelete: 'set null',
    }),
    dbUploadId: uuid('db_upload_id').references(() => dbUploads.id, {
      onDelete: 'set null',
    }),
    /** Parent task this bug fix belongs to (one level only; the create handler
     *  flattens so this never points at another linked bug fix). Self-FK; set
     *  null on parent delete so deleting a feature un-links its bug fixes rather
     *  than cascading. Written only by the create path for workflow bug fixes. */
    parentTaskId: uuid('parent_task_id').references((): AnyPgColumn => tasks.id, {
      onDelete: 'set null',
    }),
    type: text('type').notNull(),
    title: varchar('title', { length: 512 }).notNull(),
    description: text('description'),
    status: taskStatusEnum('status').notNull().default('created'),
    currentStepId: varchar('current_step_id', { length: 128 }),
    currentStepIndex: doublePrecision('current_step_index').notNull().default(0),
    containerId: varchar('container_id', { length: 255 }),
    /** Durable record of the feature worktree 01-worktree-setup created, written by
     *  that step's apply. The cancel reaper (removeTaskWorktree) used to read this
     *  from the step's `output`, which a Retry cascade nulls (_step-reset) while
     *  leaving the worktree on disk — so the worktree and its branch leaked. Task
     *  rows survive a step reset; step outputs do not. Left set on terminal tasks as
     *  an audit record. */
    worktreePath: text('worktree_path'),
    worktreeBranch: text('worktree_branch'),
    /** Which model actually ran this task, captured from the 00-model-health canary's
     *  own CLI stream (requested vs served — see `ModelIdentity` in @haive/shared,
     *  kept in sync by hand because this package cannot import shared: circular).
     *  On the task row rather than the step's `output` because step output is not
     *  durable — _step-reset nulls it on a Retry cascade, and "which model ran this
     *  task" must survive that. Per-invocation truth lives on
     *  cli_invocations.model_identity; this is the task-default provider's identity.
     *  NULL on legacy rows, when the canary is disabled, and under
     *  HAIVE_TEST_BYPASS_LLM (no invocation to read). */
    modelIdentity: jsonb('model_identity').$type<{
      requested: string | null;
      served: string | null;
      billed: string[];
      rawLabels?: string[];
      source:
        | 'stream-json'
        | 'gemini-stats'
        | 'antigravity-log'
        | 'codex-app-server'
        | 'provider-config'
        | null;
      match: 'exact' | 'differs' | 'unknown';
    }>(),
    /** Durable record of the final workflow commit and the repo-relative paths it
     *  changed, written by 10-gate-3-commit apply. Both are computed today but only
     *  survive in step output (nulled by _step-reset) or a worktree artifact (deleted on
     *  cleanup); persisted on the task row so a completed task's touched-file set stays
     *  queryable after teardown — the anchor 00b-estimate uses to rank prior tasks by
     *  file overlap ("this feature touches files earlier tasks touched"). changed_paths
     *  is capped (MAX_PERSISTED_CHANGED_PATHS). Both NULL until the commit step runs, on
     *  legacy rows, and on a task that committed nothing. */
    commitSha: text('commit_sha'),
    changedPaths: jsonb('changed_paths').$type<string[]>(),
    /** Pull-request close-out (workflow tasks, opt-in via the 12-worktree-cleanup
     *  create_pr action; gated by CONFIG_KEYS.PR_WORKFLOW_ENABLED + the repo's
     *  pr_workflow_enabled). Durable on the task row — step output is nulled by
     *  _step-reset — so the 13-pr-wait park and the PR-status poller can read them.
     *  All NULL when no PR was opened; 13-pr-wait is then a no-op and the task
     *  completes normally. */
    prProvider: varchar('pr_provider', { length: 32 }),
    prUrl: text('pr_url'),
    /** The forge's PR identifier (GitHub/Gitea number, GitLab iid, Bitbucket id);
     *  text to cover every forge's id shape. */
    prNumber: text('pr_number'),
    /** 'open' | 'merged' | 'closed' (closed = declined without merging), tracked by
     *  the PR-status poller. */
    prState: text('pr_state'),
    prMergedAt: timestamp('pr_merged_at'),
    /** 'auto' | 'manual': auto-complete the task when the PR merges, or wait for a
     *  manual Finalize click. Chosen at PR-open on the 12-worktree-cleanup form. */
    prFinalizeMode: text('pr_finalize_mode'),
    /** Last PR-poll error (e.g. token lacks PR scope, host unreachable), surfaced in
     *  the 13-pr-wait UI; cleared on a successful poll. */
    prPollError: text('pr_poll_error'),
    /** The forge credential used to open the PR — the PR-status poller decrypts its
     *  token to read the PR state. Plain uuid (no FK) to avoid a tasks<->repos schema
     *  cycle; a deleted credential simply surfaces a poll error. */
    prCredentialId: uuid('pr_credential_id'),
    memoryLimitMb: integer('memory_limit_mb'),
    cpuLimitMilli: integer('cpu_limit_milli'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    /** Phase 3.5: run the AI code-simplification pass (07a-code-simplify) after
     *  implementation. Chosen on the new-task form; default off so existing
     *  tasks and direct-insert fixtures skip the step. */
    simplifyCode: boolean('simplify_code').notNull().default(false),
    /** Phase 7: adversarial QA level (08d-adversarial-qa). null/'none' = off;
     *  'poc'|'standard'|'enterprise' fan out 2/4/6 adversarial agents. Chosen on
     *  the new-task form; default off so existing tasks + fixtures skip the step. */
    adversarialQaLevel: text('adversarial_qa_level'),
    /** Broad audit (default ON): run the report-only broad spec audit (04a-spec-audit)
     *  and code audit (08c2-code-audit) on top of the narrow reviewers. Chosen on the
     *  00-triage form per the selected execution path (hidden + forced off for
     *  quick_bugfix, whose step set has neither audit) — read by 04a / 08c2 in their
     *  shouldRun gate. Per-task switch-off; default true so it runs unless opted out. */
    broadAudit: boolean('broad_audit').notNull().default(true),
    /** Per-task override of the repository's review-dimension policy (ids from
     *  REVIEW_DIMENSIONS in @haive/shared/review). NULL = not chosen for this
     *  task, so repositories.review_dimensions applies (and NULL there means
     *  every dimension). Set on the 06-run-config form, which runs at index
     *  6.05 — after discovery and the spec writer — so this narrows the REVIEW
     *  steps (07b, 08c) only; the upstream steps follow the repo value. */
    reviewDimensions: text('review_dimensions').array(),
    /** On-demand step-debugging: when true the per-task runtime is brought up with
     *  step-debugging wired (PHP/Xdebug under DDEV, JS via the VNC browser CDP, Node
     *  --inspect), so the Editor tab can attach. Chosen on the 01-debug-mode step
     *  (asked once before any runtime starts); default off so existing tasks and
     *  fixtures run with no debug overhead. Re-read at every runner start (survives
     *  warm-recover). Gated behind the global CONFIG_KEYS.DEBUG_MODE_ENABLED switch. */
    debugMode: boolean('debug_mode').notNull().default(false),
    /** Direct database access: when true the per-task DDEV runtime exposes the
     *  project's database on the loopback host port the runner reserved at start
     *  (a socat hop to the nested db container), so a local DB client can connect to
     *  127.0.0.1:<port>. Chosen on 06-run-config (workflow) / 98-choose-view (run_app);
     *  default off so a DB is never exposed without an explicit opt-in. Re-read at
     *  every runner bring-up. Gated behind the global CONFIG_KEYS.DB_DIRECT_ACCESS switch. */
    exposeDbPort: boolean('expose_db_port').notNull().default(false),
    /** Per-task direct browser access: when true the per-task runtime publishes its
     *  app to a loopback host port (DDEV also reconfigures its router to those custom
     *  ports), so the user opens the app in their OWN browser via the URLs the task
     *  surfaces. Chosen on 01d-browser-access (workflow) / 98-choose-view (run_app),
     *  BEFORE the runner boots; default false => DDEV stays on portless 80/443 and
     *  nothing is published (VNC-only), the robust default for apps that hard-code
     *  their own host. Re-read at every runner start (survives warm-recover). Gated
     *  behind the global CONFIG_KEYS.BROWSER_DIRECT_ACCESS kill-switch. */
    directAccess: boolean('direct_access').notNull().default(false),
    /** Provider-outage watch: set when a task FAILS on a provider rate-limit/quota
     *  (ProviderFatalClass.rate_limit, usage-readable CLIs only) or on a provider 5xx
     *  (ProviderFatalClass.server_error, any CLI). Points at the affected cli_provider so
     *  the usage poller knows which snapshot to watch, and so the "provider is back"
     *  notification can name it. NULL = no watch. Kept set through replenishment (the
     *  allowance_replenished_at stamp is what excludes the row from the armed query);
     *  cleared on retry/resume/cancel and on auto-resume. */
    awaitingAllowanceProviderId: uuid('awaiting_allowance_provider_id').references(
      () => cliProviders.id,
      { onDelete: 'set null' },
    ),
    /** Which fatal class armed the watch: 'rate_limit' (recovery = the allowance window
     *  reset or the consumed % fell back) or 'server_error' (recovery = a cool-off plus,
     *  for usage-readable CLIs, a fresh OK usage snapshot proving the vendor answers again).
     *  NULL on rows armed before this column existed — read as 'rate_limit'. */
    awaitingProviderReason: varchar('awaiting_provider_reason', { length: 16 }),
    /** When the watch was armed. The server-error path needs it to require a usage snapshot
     *  fetched AFTER the failure (a stale OK snapshot proves nothing), to hold a minimum
     *  cool-off before declaring recovery, and to give up on a provider that never returns. */
    awaitingProviderSince: timestamp('awaiting_provider_since'),
    /** The "blocked until" moment captured at arm time: for a rate-limit watch the LATEST
     *  *_reset_at among the provider's windows that were >= EXHAUSTED_PCT in its usage
     *  snapshot; for a server-error watch the end of the recovery cool-off. NULL when
     *  unknown (no snapshot yet, or a provider that exposes no reset, e.g. zai). */
    allowanceResetAt: timestamp('allowance_reset_at'),
    /** Stamped by the usage poller when the provider is back (rate limit: the captured reset
     *  passed or the snapshot's max consumed % fell below RECOVERED_PCT; server error: the
     *  cool-off elapsed and, where readable, a fresh OK usage snapshot). Null -> set flip is
     *  the signal the web notifier diffs to fire the "provider is back" browser notification.
     *  Cleared on retry/resume/cancel so a re-failure re-arms. */
    allowanceReplenishedAt: timestamp('allowance_replenished_at'),
    /** Consecutive auto-resumes the allowance poller has performed on this task (only in
     *  CONFIG_KEYS.ALLOWANCE_WATCH_MODE 'auto'). Anti-thrash cap: at ALLOWANCE_AUTO_RESUME_CAP
     *  the poller falls back to notify-only. Reset to 0 on any manual action and on the next
     *  successful step progress, so only a run of back-to-back auto-resumes counts. */
    allowanceAutoResumeCount: integer('allowance_auto_resume_count').notNull().default(0),
    /** Stamped by the poller when it AUTO-resumes a task whose allowance came back (distinct
     *  from allowanceReplenishedAt, which is the notify-only "ready to retry" signal). Null ->
     *  set flip is what the web diffs to fire the "auto-resumed" notification. */
    allowanceAutoResumedAt: timestamp('allowance_auto_resumed_at'),
    /** Developer's estimated time to complete the task, in decimal hours
     *  (e.g. 0.25, 0.5, 1, 1.5). Optional, set on the new-task form; compared
     *  against the actual effort (agent work + user-active time) in the task
     *  header and a footer verdict card. NULL = no estimate; the comparison
     *  surfaces stay hidden. doublePrecision so it round-trips as a JS number. */
    estimatedTimeHours: doublePrecision('estimated_time_hours'),
    /** The AI's current effort estimate (decimal hours), written by 00b-estimate from
     *  the repository's prior completed tasks and their MEASURED effort, and overwritten
     *  by 06b's file-overlap refinement. Kept SEPARATE from the human/confirmed
     *  estimatedTimeHours (the 00b form defaults to this value and the user may accept or
     *  override it). Calibration reads the LLM's own number from the latest
     *  estimate.recorded event, not this column. NULL until 00b runs, and on legacy rows. */
    aiEstimatedTimeHours: doublePrecision('ai_estimated_time_hours'),
    /** Low/high effort band (decimal hours) around the AI estimate, from the spread of
     *  the anchor tasks' actual effort (p20/p80). Both NULL until 00b-estimate runs with
     *  enough anchors, and on legacy rows. Shown as a confidence range on the verdict
     *  card; the point estimate stays ai_estimated_time_hours. */
    aiEstimateLowHours: doublePrecision('ai_estimate_low_hours'),
    aiEstimateHighHours: doublePrecision('ai_estimate_high_hours'),
    /** Execution path chosen by the 00-triage step: 'quick_bugfix' | 'plan_tasklist'
     *  | 'full_workflow'. NULL until triage records it (and on legacy rows); buildRunList
     *  runs the full workflow when unset, and trims the workflow step list to the chosen
     *  path once set. Workflow tasks only — onboarding never reaches triage. */
    executionPath: varchar('execution_path', { length: 32 }),
    /** Per-task overrides for the maximum loop iterations a step can run.
     *  Map of stepId → maxIterations. The runner reads this when a step
     *  declares a loop hook and falls back to the loopSpec default when
     *  the step id is absent. Lets the new-task form pick a budget per
     *  loop step (e.g. spec-quality 5 instead of the default 10). */
    stepLoopLimits: jsonb('step_loop_limits')
      .$type<Record<string, number>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Auto-continue: when true (default) the runner auto-submits info-only
     *  forms and the run-config pre-answers so the workflow runs hands-free
     *  between gates; when false EVERY step pauses for a Continue confirmation. */
    autoContinue: boolean('auto_continue').notNull().default(true),
    /** Per-task "use my chosen CLI for all steps" toggle (New Task form). When
     *  true, the step-CLI resolver + UI ignore the user's pre-existing saved
     *  per-step CLI prefs and default every step to this task's cli_provider_id;
     *  a step the user changes during the task is honored through its
     *  task_step_cli_choices row. Default false = today's behavior. */
    ignoreSavedStepClis: boolean('ignore_saved_step_clis').notNull().default(false),
    /** False skips the LLM recap pass entirely. Separate from summary_cli_provider_id
     *  because an FK cannot carry an off value. */
    summaryLlmEnabled: boolean('summary_llm_enabled').notNull().default(true),
    /** The New Task form STATED this choice rather than leaving the default. The FK
     *  columns keep carrying the value; a NULL there cannot say whether the user
     *  picked "none"/"inherit" or never picked at all, which is why neither stuck as
     *  the repo's remembered choice. Set only where a create request names the field,
     *  so the plan / kb_author / upgrade-rollback spawners record nothing. */
    cliChoiceRecorded: boolean('cli_choice_recorded').notNull().default(false),
    summaryCliChoiceRecorded: boolean('summary_cli_choice_recorded').notNull().default(false),
    /** "Run configuration" answers applied to later steps' forms.
     *  Record<stepId, Record<fieldId, value>>. Written by 06-run-config apply() (a module
     *  step may merge its own keys, see docs/architecture/modules.md);
     *  null until a task's run-config step records them. */
    preAnswers: jsonb('pre_answers').$type<Record<string, Record<string, unknown>>>(),
    /** Fix-loop: the round new step rows are materialized at (0 = original pass);
     *  bumped each time a blocking defect re-enters at 07-implement. */
    currentRound: integer('current_round').notNull().default(0),
    /** Per-task cap on automatic fix rounds before escalating to the user. Set on
     *  the Gate-1 run-config form; default 5. */
    maxFixRounds: integer('max_fix_rounds').notNull().default(5),
    /** Orchestration generation. Bumped by every retry/reset re-drive so any
     *  advance-step job enqueued under an older epoch is skipped as stale — closing
     *  the same-step concurrency race a retry-while-active otherwise triggers. */
    orchestrationEpoch: integer('orchestration_epoch').notNull().default(0),
    errorMessage: text('error_message'),
    /** User paused this task: the CLI run in flight finishes, then the orchestrator
     *  stops handing it work (no next step, no new CLI invocation) until it is cleared.
     *
     *  A COLUMN, not the `paused` value of task_status — that enum member exists but
     *  nothing has ever written it. Every reaper, orchestration guard, boot backstop and
     *  blocker query keys on the concrete status (running / queued / waiting_*), so a
     *  ninth status would silently drop a paused task out of all of them. The task keeps
     *  its real status and "paused" is derived for display and filtering, the same way
     *  the runtime-slot wait is (see deriveSlotWait in @haive/shared). */
    pausedAt: timestamp('paused_at'),
    /** Up/down vote score: how far ahead of the pack the owner wants this task's CLI
     *  agents to run. Shifts the fair-scheduling band at enqueue
     *  (`fairPriority` in @haive/shared/fair-priority), it does NOT create a priority
     *  class — `rank` still climbs with each in-flight agent, so a boosted task takes
     *  `vote_score` extra turns per cycle and then yields like everything else. 0 (the
     *  default) reproduces the pre-feature ordering exactly.
     *
     *  Range is [-5, +5], enforced at the one write site (POST /tasks/:id/vote) and
     *  clamped again inside fairPriority, so an out-of-range value can never push the
     *  BullMQ priority past its 2^21 ceiling. No CHECK constraint: this schema uses none,
     *  and the scheduler is defensive either way.
     *
     *  Single-owner by construction — every task query is scoped by user_id, so there is
     *  no second voter and no ballot table. To neutralize the feature without a deploy:
     *  UPDATE tasks SET vote_score = 0; */
    voteScore: integer('vote_score').notNull().default(0),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    /** Per-provider verdict on codex's experimental app-server transport for THIS task, keyed
     *  by cli_providers.id. Written by the zero-token protocol probe on a provider's first
     *  steerable dispatch and downgraded by a run that finds the transport broken; every later
     *  dispatch moves a codex run onto app-server only while its entry is `supported` and still
     *  current (`providerCliVersion` equals the provider's cli_version). On the task row because
     *  a verdict must survive step resets, the same reason as modelIdentity. NULL = never
     *  probed, which runs `codex exec`. Declared after the older columns so drizzle-kit push and the
     *  migration agree on column order. Keep in sync with `CodexAppServerVerdict` in the worker's
     *  cli-adapters/codex-app-server-verdict.ts — this package cannot import the worker.
     *  Migration 0157. */
    codexAppServer: jsonb('codex_app_server').$type<
      Record<
        string,
        {
          status: 'supported' | 'unsupported';
          providerCliVersion: string | null;
          binaryVersion: string | null;
          stage: string | null;
          detail: string | null;
          source: 'probe' | 'runtime';
          at: string;
        }
      >
    >(),
    /** When the summary-CLI choice on this row was last STATED, by the create form or by a
     *  later edit on the task's CLIs tab. `/tasks/last-cli` orders remembered choices by this,
     *  falling back to created_at where it is null — which is every row written before this
     *  column existed, so no backfill is needed and they answer exactly as they did.
     *
     *  It exists because created_at is the wrong clock for an EDIT: repointing an older task's
     *  recap marked that row as a recorded choice, while any newer recorded task still won the
     *  ordering, so the New Task form restored a stale value instead of what the user had just
     *  picked. Declared last so drizzle-kit push and the migration agree on column order.
     *  Migration 0158. */
    summaryCliChoiceAt: timestamp('summary_cli_choice_at'),
    runListSnapshot: jsonb('run_list_snapshot').$type<string[]>(),
    /** Set when the task's run list names a step this install no longer registers. The structural
     *  marker every reader keys on; the status stays whatever it was. */
    deadAt: timestamp('dead_at'),
    /** Display copy for deadAt, never state. */
    deadReason: text('dead_reason'),
    /** Step id to the prompt step entry this task was created with: a copy, so a later edit of
     *  the type never reaches a task already created. Null when the type has none. Migration 0200. */
    customSteps: jsonb('custom_steps').$type<Record<string, unknown>>(),
    /** Original uploads picked for a deferred start; NULL means the count was not recorded.
     *  Migration 0211. */
    expectedAttachmentCount: integer('expected_attachment_count'),
    /** Origin used to open this task's PR. Independent of a local_path repo's nullable
     *  remote_url and of later relinks; survives step resets. Migration 0212. */
    prRemoteUrl: text('pr_remote_url'),
    /** Storage only. Shared's DerivedRunPlanV1 cannot be imported: shared depends on database. */
    derivedRunPlan: jsonb('derived_run_plan').$type<unknown>(),
    /** Owner-authorized insight switch. Survives step output resets. Migration 0243. */
    autoActOnInsights: boolean('auto_act_on_insights').notNull().default(false),
    /** Immutable v3 consumer/input edges. Null keeps canonical legacy reads; never backfilled. */
    dataEdgePlan: jsonb('data_edge_plan').$type<unknown>(),
    /** INSERT-only execution declaration. NULL retains legacy execution. */
    executionContract: jsonb('execution_contract').$type<unknown>(),
    budgetTokenLimit: bigint('budget_token_limit', { mode: 'number' }),
    budgetCostLimitUsd: numeric('budget_cost_limit_usd', { precision: 12, scale: 4 }),
    /** Reserved for P2.1b enforcement; no writer in P2.1a. */
    budgetParkedAt: timestamp('budget_parked_at'),
    /** What the checks found when gate 3 committed. Survives step output resets. */
    verificationStamp: jsonb('verification_stamp').$type<{
      version: 1;
      round: number;
      build: string | null;
      checks: Record<
        | 'tests'
        | 'lint'
        | 'typecheck'
        | 'test_management'
        | 'validation'
        | 'browser'
        | 'review'
        | 'qa'
        | 'smoke',
        'passed' | 'failed' | 'not_run' | 'accepted_risk' | 'stale' | 'none'
      >;
      /** Gate signals approved over, with the person's reason. */
      acceptedBlocks?: { signal: string; reason: string }[];
    }>(),
    /** The base branch and commit the task's branch was forked from, recorded by 01-worktree-setup
     *  for fork-point reads. LAST for parity. */
    worktreeBaseBranch: text('worktree_base_branch'),
    worktreeBaseCommit: text('worktree_base_commit'),
  },
  (table) => [
    index('tasks_user_id_idx').on(table.userId),
    index('tasks_status_idx').on(table.status),
    index('tasks_repository_id_idx').on(table.repositoryId),
    index('tasks_env_template_id_idx').on(table.envTemplateId),
    index('tasks_parent_task_id_idx').on(table.parentTaskId),
    index('tasks_db_upload_id_idx').on(table.dbUploadId),
    // Every statistics query is "this user's tasks that finished inside a window", and
    // every one of them was a full scan filtered by tasks_user_id_idx alone.
    index('tasks_user_completed_at_idx').on(table.userId, table.completedAt),
    // The CLI retention sweep's task subquery (terminal status + completed_at < cutoff),
    // which had no index at all and ran hourly.
    index('tasks_status_completed_at_idx').on(table.status, table.completedAt),
    // An upgrade and a rollback side by side apply and revert the same files, so a Retry must not
    // revive one beside another either. The statuses are LIVE_TASK_STATUSES (repository-task-lock).
    uniqueIndex(ONE_LIVE_UPGRADE_INDEX)
      .on(table.repositoryId)
      .where(
        sql`${table.type} = 'onboarding_upgrade' and ${table.status} in ('created', 'queued', 'running', 'paused', 'waiting_user', 'waiting_pr')`,
      ),
  ],
);

export const taskSteps = pgTable(
  'task_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    stepId: varchar('step_id', { length: 128 }).notNull(),
    stepIndex: doublePrecision('step_index').notNull(),
    /** Display-only ordering key: the step's position in the task's run list
     *  (buildRunList) at the time it was advanced. Unlike step_index (a global
     *  offset+metadata.index that is NOT monotonic with run order for steps reused
     *  across task types — the env_replicate prelude in a workflow, run_app's
     *  choose-view/env steps), run_seq always matches true run order, so the step
     *  list sorts by (round, run_seq). Nullable: stamped by the worker on advance
     *  and backfilled on boot; legacy rows fall back to created_at ordering. */
    runSeq: integer('run_seq'),
    /** Fix-loop round (0 = original pass). A blocking downstream defect re-enters
     *  at 07-implement and re-runs the chain as round+1; each round materializes
     *  its own rows. Unique per (task_id, step_id, round). */
    round: integer('round').notNull().default(0),
    title: varchar('title', { length: 512 }).notNull(),
    status: stepStatusEnum('status').notNull().default('pending'),
    detectOutput: jsonb('detect_output').$type<unknown>(),
    formSchema: jsonb('form_schema').$type<unknown>(),
    formValues: jsonb('form_values').$type<Record<string, unknown>>(),
    output: jsonb('output').$type<unknown>(),
    /** Append-only history of every loop pass this step ran. Each entry
     *  records the LLM output (if any), the apply output, and whether the
     *  loop should still continue after that pass. Empty array on steps
     *  that don't declare a loop hook. */
    iterations: jsonb('iterations')
      .$type<StepIterationEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Mirror of jsonb_array_length(iterations) so the runner can branch
     *  on iteration count without parsing the JSONB blob. */
    iterationCount: integer('iteration_count').notNull().default(0),
    statusMessage: text('status_message'),
    /** Non-fatal advisory shown as a standalone amber banner on the step (during
     *  and after the run), separate from the last-writer-wins status_message so a
     *  per-file progress line can't bury it. Set e.g. when RAG embeddings fall back
     *  to CPU because the GPU is unavailable. Null = no warning. */
    warningMessage: text('warning_message'),
    /** Human-readable recap of what this step's LLM agent did, shown as the
     *  collapsible "What the agent did" panel on the done card. Populated from
     *  the apply output's curated summary (findingsSummary/summary/notes) when
     *  present, else by a best-effort async LLM summarizer. Null on steps that
     *  ran no agent (deterministic-only) or before the summary lands. */
    summary: text('summary'),
    errorMessage: text('error_message'),
    errorHint: jsonb('error_hint').$type<TaskStepErrorHint>(),
    /** Non-fatal advisory: set when a step's LLM output could not be parsed and the
     *  step silently fell back to a deterministic stub (source stub/salvage/fallback).
     *  The step status still finalizes as 'done'; the UI shows this as an amber banner
     *  so a weak-but-alive model's degraded output is visible instead of hidden. */
    degradedNote: text('degraded_note'),
    /** Set by the retry_ai action: the prior failure context for the
     *  diagnose-and-fix agent. The step-runner dispatches a fix agent when this
     *  is present, then clears it and re-runs apply against the fixed workspace. */
    aiFixContext: jsonb('ai_fix_context').$type<{
      priorError: string;
      priorOutput: string;
      /** The runner records the repair reservation before enqueue so a generator cannot answer it. */
      invocationId?: string;
    }>(),
    /** Persisted state machine for the merge-resolution phase (resolveMergePhase),
     *  the 12-worktree-cleanup analogue of task_dag_levels.merge_state. Null until
     *  the merge phase first runs; left 'done' (or cleared) once the merge commits.
     *  Every ADVANCE_STEP re-entry is a pure function of this + on-disk git state so
     *  a crash + redelivery resumes correctly. jsonb, so the shape can evolve without
     *  a migration. */
    mergeResolveState: jsonb('merge_resolve_state').$type<MergeResolveState>(),
    /** Set true by the "Override and run" UI action (retry + overrideLocalModel):
     *  lets enforceLocalModelGuard bypass the unsafe-for-local-models block for
     *  THIS step, so a user without server shell access can run a destructive step
     *  on a local Ollama model without the ALLOW_LOCAL_MODEL_DESTRUCTIVE_STEPS env
     *  flag. Per-step; a plain Retry resets it to false (re-arms the guard). */
    localModelOverride: boolean('local_model_override').notNull().default(false),
    /** One-shot marker set by a plain Retry (never "Override and run"): make this
     *  step STOP at its form on the retry even under auto-continue, so the user can
     *  inspect and edit a form that would otherwise auto-submit (autoSubmitDefaults /
     *  form autoSubmit / gate pre-answer / reuse-last-values / zero-field info form).
     *  step-runner suppresses auto-submit while this is set and clears it the moment
     *  the step parks at waiting_form, so the pause is strictly one-shot and never
     *  leaks into an automatic re-run (fix-loop / revise / gate loop-back). Scoped to
     *  the clicked step only; the downstream cascade keeps auto-continuing. */
    pauseFormOnRetry: boolean('pause_form_on_retry').notNull().default(false),
    /** Hard-timeout budget (ms) the user picked via "Retry with longer timeout", for a
     *  step whose CLI burned every rung of the escalating ladder without finishing.
     *  When set it REPLACES the ladder outright for this step's invocations — the user
     *  named a number, so the worker does not second-guess it by escalating on top.
     *  Per-step and set by the same retry endpoint update as localModelOverride, so a
     *  plain Retry clears it back to null (no worker-side lifecycle). */
    cliTimeoutOverrideMs: integer('cli_timeout_override_ms'),
    /** Largest hard-timeout budget (ms) any invocation of THIS row was dispatched with —
     *  history, not a user pin. A round fork does not reuse rows (upsertRow INSERTs a fresh
     *  (task_id, step_id, round) row), so both the pin above and the ladder's attempt count
     *  reset every round and the step re-paid for the same discovery. Later rounds read the
     *  maximum of this and cli_timeout_override_ms across their SIBLING rows (same task_id +
     *  step_id, excluding themselves — folding a row's own value back in would compound
     *  within one round) and use it as the floor their ladder escalates from.
     *
     *  Deliberately NOT cleared by a plain Retry, unlike the override: clearing a pin does not
     *  un-learn what the CLI actually did. NULL it directly to forget. */
    cliTimeoutLearnedMs: integer('cli_timeout_learned_ms'),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    /** Accumulated time (ms) the step spent idle waiting for user input
     *  (waiting_form). Subtracted from wall-clock to report active work time. */
    idleMs: integer('idle_ms').notNull().default(0),
    /** Timestamp the current idle period began; set while the step is in
     *  waiting_form, cleared and folded into idle_ms on resume. */
    waitingStartedAt: timestamp('waiting_started_at'),
    /** Focused-and-visible time (ms) the user actively spent on this step while
     *  it waited for input (waiting_form). The active-viewing subset of idle_ms,
     *  measured client-side and posted in increments; pauses while the agent
     *  works. Lets the UI report effort = active work + user active time. */
    userActiveMs: integer('user_active_ms').notNull().default(0),
    /** Timing carried over from PRIOR runs of this step (ms). A retry/revise/reset
     *  zeroes the live started_at/ended_at/idle_ms/user_active_ms so the current run
     *  measures cleanly; before zeroing it folds the finished run's work/idle/user
     *  contribution into these accumulators. Timing readers add carried_* on top of
     *  the current run, so work/idle/effort reflect the FULL step across all restarts
     *  instead of only the latest attempt. Default 0; legacy rows carry nothing. */
    carriedWorkMs: integer('carried_work_ms').notNull().default(0),
    carriedIdleMs: integer('carried_idle_ms').notNull().default(0),
    carriedUserActiveMs: integer('carried_user_active_ms').notNull().default(0),
    /** Surface B audit trail: context-window usage frozen at step completion.
     *  context_tokens = the largest single request's prompt
     *  (token_usage.peakPromptTokens) of this step's heaviest non-superseded CLI
     *  invocation; context_window_size = the OpenRouter catalog's context_length,
     *  else the window the CLI reported for that invocation
     *  (token_usage.contextWindow), else a static-table fallback;
     *  context_left_percent = 100 - round(tokens / window * 100). All null on
     *  deterministic (no-CLI) steps, on steps whose CLI reported no per-request
     *  figure, and on rows finalized before this feature.
     *  A finish other than a stamped done (failed, skipped, a gate close, or a
     *  routing-verdict finish without usable usage) leaves all six columns null.
     *  The web shows these columns only on a done row. */
    contextLeftPercent: integer('context_left_percent'),
    contextTokens: integer('context_tokens'),
    contextWindowSize: integer('context_window_size'),
    /** Surface B audit trail: the provider's subscription-allowance USED% (0-100),
     *  frozen at step completion from the usage_window_snapshots row of the step's
     *  CLI provider, so the finished step shows allowance-at-finish (the UI renders
     *  remaining = 100 - used). All null on deterministic steps, when usage tracking
     *  is not connected for the provider, and on rows finalized before this feature. */
    usageFiveHourPct: integer('usage_five_hour_pct'),
    usageSevenDayPct: integer('usage_seven_day_pct'),
    usageDailyPct: integer('usage_daily_pct'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    integrationWait: jsonb('integration_wait').$type<IntegrationWait>(),
    /** The provider id the stored detect output was computed for; null means unknown (rows older than this column). */
    detectCliProviderId: uuid('detect_cli_provider_id'),
    /** Durable deterministic effect receipt; recovery keeps it, an explicit rerun clears it. */
    applyReceipt: jsonb('apply_receipt').$type<{
      id: string;
      kind: string;
      input: string;
      result?: Record<string, unknown>;
    }>(),
    /** Logical rerun generation: recovery epoch bumps leave it unchanged. */
    rerunGeneration: integer('rerun_generation').notNull().default(0),
    /** Disabled explicit CLI responsible for the current pending park; display copy is not state. */
    providerWaitProviderId: uuid('provider_wait_provider_id'),
    /** Storage only until guarded execution ships; P6 never writes decisions. */
    guardState: jsonb('guard_state').$type<unknown>(),
    /** The claim park's structural pointer; validate with the park's generation and live wait stamp.
     * Plain id avoids a circular schema FK; NULL leaves existing execution unchanged. */
    claimWaitId: uuid('claim_wait_id'),
  },
  (table) => [
    index('task_steps_task_id_idx').on(table.taskId),
    uniqueIndex('task_steps_task_step_round_idx').on(table.taskId, table.stepId, table.round),
  ],
);

export interface StepIterationEntry {
  iteration: number;
  llmOutput: unknown;
  applyOutput: unknown;
  /** True when the loop's shouldContinue predicate was still true after
   *  this pass — meaning another pass would have run if budget remained.
   *  False on the final pass (either shouldContinue returned false or the
   *  iteration budget was exhausted). */
  continueRequested: boolean;
  /** Set on the LAST iteration when shouldContinue was still true but no
   *  more passes were attempted because the iteration budget was hit. The
   *  user-facing gate uses this to flag "loop budget exhausted, spec may
   *  still have findings". */
  exhaustedBudget?: boolean;
  recordedAt: string;
}

export interface MergeResolveState {
  /** same-branch: feature -> base merged in the parent checkout (parent IS on base).
   *  cross-branch: parent moved off base, so the merge runs in a transient worktree
   *  checked out on base (under .haive/worktrees) and is persisted/pushed from there.
   *  integration: a pinned release base enters the task's own worktree, without push or teardown. */
  mode: 'same-branch' | 'cross-branch' | 'integration';
  phase: 'pending' | 'resolving' | 'awaiting-guidance' | 'squashing' | 'pushing' | 'done';
  /** The branch the merge lands on (= recorded base, or parent HEAD fallback). */
  baseBranch: string;
  /** The branch being merged in (the worktree's feature branch). */
  featureBranch: string;
  /** The origin commit opened by 00a, 13 or a step 12 base sync survives both fixer ingestion and later fetches. */
  incomingSha?: string;
  /** Worker-absolute dir the merge runs in: ctx.repoPath (same-branch) or the
   *  base worktree path (cross-branch). */
  mergeDir: string;
  /** The gitfile identity at creation distinguishes a temporary base from another checkout at the same path. */
  baseWorktreeId?: string;
  /** mergeDir as the cli-exec sandbox sees it — the conflict fix agent's cwd. */
  sandboxMergeDir: string;
  /** cli_invocations.id of the in-flight conflict fix agent (null = none). */
  fixInvocationId: string | null;
  /** Count of automatic (unguided) fix-agent attempts so far; bounds auto-retry. */
  conflictRetries: number;
  /** Set while phase==='awaiting-guidance': the agent's stated uncertainty + when it
   *  was asked, so the clarification form can be rebuilt deterministically. */
  pendingQuestion: { uncertainty: string; askedAt: string } | null;
  /** A rerun upstream of cleanup can add feature commits after an earlier landing. */
  recheckFeature?: boolean;
  /** Whether the cleanup form requested a push of the base branch after merging. */
  pushAfterMerge: boolean;
  /** The checkout switched before the project state commit and push. */
  pushSkippedOffBase?: boolean;
  /** A push was requested for this landing, even if a later Retry withdrew it. */
  pushRequested?: boolean;
  /** Whether the merge should be collapsed into ONE commit on the base branch (the
   *  cleanup form's squash checkbox, which is ticked by default). The last submit
   *  before landing decides unless the squash was already skipped.
   *  Absent on rows written before this existed → treated as false, since those merges
   *  already landed as a merge commit. */
  squashAfterMerge?: boolean;
  /** The base branch's tip BEFORE any merge round, captured at init. The reset target
   *  for the squash, and the documented undo point (`git reset --hard <sha>`). */
  baseShaBefore?: string;
  /** The base tip, committed ahead of any git write of the feature merge (step 12 only). A stop after
   *  git landed a clean merge and before its state was saved leaves it behind, so the replay measures
   *  the tip from before that merge, not the merge itself. Read only while `baseShaBefore` is unset,
   *  and only while the tip is it or this merge landed on it; otherwise the tip is measured afresh.
   *  A halt that merged nothing, with the base still at it, drops it. */
  preMergeBaseSha?: string;
  /** Sha of the squash commit once it landed. Doubles as the idempotence guard (a set
   *  value means the collapse is done) and as the PROOF, for 12-worktree-cleanup's
   *  branch deletion, that the feature branch's work is contained in the base branch —
   *  `git branch -d` cannot see that, because the original commits are no longer
   *  reachable from the base tip. */
  squashCommitSha?: string | null;
  squashMergeSha?: string;
  /** A rerun needs the previous squash and its original merge across retries of the new merge. */
  priorSquash?: { commit: string; merge: string };
  /** Why the merge history was kept instead of squashed. */
  squashSkipReason?: string;
  /** Terminal outcome (set when phase==='done'): whether a merge commit landed. */
  merged: boolean;
  /** ISO time the merge COMMIT landed, stamped where `merged` first becomes true.
   *  The step's own `ended_at` is not this: a cleanup that failed after merging can be
   *  RETRIED, and `resetRowsForRerun` leaves this state intact while giving the step a fresh
   *  completion time — which would date an old merge after a later reset. Optional: states
   *  persisted before this existed fall back to the step clock. */
  mergedAt?: string;
  /** When merged is false: why the merge did not run (e.g. cross-branch skip in the
   *  same-branch-only path, or no base/branch). Null when merged. */
  skipReason: string | null;
  /** Whether the base branch was pushed to origin (the pushing phase). */
  pushed: boolean;
  /** Which merge round this state is in. 'feature' = the worktree branch -> base merge;
   *  'base-sync' = the pre-push round that integrates origin/<base> into base so the
   *  push fast-forwards. Absent on rows written before this existed → treated as
   *  'feature'. */
  mergeStage?: 'feature' | 'base-sync';
  /** Count of pre-push base-sync rounds run; bounds repeated re-sync when origin keeps
   *  advancing. Absent → 0. */
  baseSyncRounds?: number;
  /** The tree and index the in-flight fixer was sent into, what git ignored there, and the paths
   *  it was sent to resolve, so what it changes outside them is moved aside once it ends;
   *  `unavailable` when git could not record them. Absent or null: nothing recorded. */
  fixBaseline?:
    | {
        tree: string;
        index: string;
        ignored: string;
        resolving: string[];
        head: string;
        mergeHead: string;
      }
    | { unavailable: string }
    | null;
  /** The last fixer was cut at the output limit: the next one, automatic or a person's retry,
   *  carries the shrink notice. Cleared when that fixer is dispatched. */
  lastFixerCut?: boolean;
  /** Owner and mode of the untracked projections a set-aside removed, by path; the merge's end gives them back. */
  /** The outbox already owns this map; its absence there means it was consumed. */
  keptMetadataStored?: boolean;
  keptMetadata?: Record<
    string,
    {
      owner?: { uid: number; gid: number };
      mode?: number;
      parents?: { path: string; owner: { uid: number; gid: number }; mode: number }[];
    }
  >;
}

export const taskEvents = pgTable(
  'task_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    taskStepId: uuid('task_step_id').references(() => taskSteps.id, { onDelete: 'set null' }),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('task_events_task_id_idx').on(table.taskId),
    index('task_events_event_type_idx').on(table.eventType),
  ],
);

export const taskUserInputs = pgTable(
  'task_user_inputs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskStepId: uuid('task_step_id')
      .notNull()
      .references(() => taskSteps.id, { onDelete: 'cascade' }),
    questionId: varchar('question_id', { length: 128 }).notNull(),
    answerType: varchar('answer_type', { length: 32 }).notNull(),
    answerValue: jsonb('answer_value').$type<unknown>(),
    answeredAt: timestamp('answered_at').notNull().defaultNow(),
  },
  (table) => [index('task_user_inputs_task_step_id_idx').on(table.taskStepId)],
);

export const taskStepAgentMinings = pgTable(
  'task_step_agent_minings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskStepId: uuid('task_step_id')
      .notNull()
      .references(() => taskSteps.id, { onDelete: 'cascade' }),
    agentId: varchar('agent_id', { length: 128 }).notNull(),
    agentTitle: varchar('agent_title', { length: 256 }),
    cliProviderId: uuid('cli_provider_id').references(() => cliProviders.id, {
      onDelete: 'set null',
    }),
    status: agentMiningStatusEnum('status').notNull().default('pending'),
    cliInvocationId: uuid('cli_invocation_id'),
    output: jsonb('output').$type<unknown>(),
    rawOutput: text('raw_output'),
    errorMessage: text('error_message'),
    /** CLI invocations dispatched for this agent, including re-rolls. The llm-retry
     *  path counts attempts by counting cli_invocations rows, which does not work
     *  here: a mining row is UPDATEd in place on retry (the (task_step_id, agent_id)
     *  unique index forbids a second row), so the count has to live on the row. */
    attempts: integer('attempts').notNull().default(1),
    /** CONSECUTIVE budget timeouts for this agent — the rung its next dispatch runs at.
     *  Deliberately not `attempts`: that counts every re-roll, including a re-roll for
     *  unparseable output, and handing more time to a model that answered promptly in
     *  prose fixes nothing. Reset to 0 by any non-timeout failure, so a preemption or a
     *  worker-restart orphan between two timeouts cannot climb the ladder either. */
    timeoutAttempts: integer('timeout_attempts').notNull().default(0),
    /** Set by the runner on every row apply() has already folded, right before a
     *  MiningWaveError fan-out dispatches the next wave. Wave-aware steps ask for
     *  only the unconsumed rows (`StepApplyArgs.newAgentMiningResults`) so a re-run
     *  of apply does not re-fold a wave — temp-ref creation is not idempotent.
     *  Cleared by a re-roll so the fresh output re-applies. NULL on every row of a
     *  step that never throws MiningWaveError; such steps (08c) fold the cumulative
     *  set and ignore the column. */
    consumedAt: timestamp('consumed_at'),
    /** Set when a HUMAN asked for this one agent to be re-run, keeping its siblings' output.
     *  The fan-out barrier re-dispatches marked rows through retryMiningAgents and clears the
     *  mark, so it fires exactly once.
     *
     *  A marker rather than a restored `attempts` budget, and it BYPASSES that budget: the
     *  budget bounds automatic thrash, and a person asking is not thrash. A budget-based
     *  trigger would also never reach `09_5-skill-generation`, the one fan-out step of ten that
     *  declares no retry spec, where both automatic re-roll paths are dead code. */
    userRetryRequestedAt: timestamp('user_retry_requested_at'),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    /** What the agent's last dispatch asked for beyond the step's spec — its seat
     *  (`AgentMiningDispatch.roleKey`), its capability override and `preferVision` — so a
     *  retry that cannot rebuild the dispatch, a wave agent recovered from its stored
     *  prompt, runs in the same seat under the same requirements. NULL: the dispatch set
     *  none, which resolves exactly as it did (the `default` seat, the spec's capabilities). */
    roleKey: text('role_key'),
    capabilities: text('capabilities').array(),
    preferVision: boolean('prefer_vision'),
    /** The prompt the step wrote for this agent's last dispatch, before any augmentation or
     *  provider adaptation, so a retry that cannot rebuild the dispatch re-runs it the way a
     *  fresh one runs: augmented and adapted anew. NULL: not recorded (rows before migration
     *  0167, and a legacy verbatim replay), which recovers from `cli_invocations.prompt` as
     *  before. Prompt-sized, so the hot reads leave it out (`MINING_ROW_COLUMNS`). */
    dispatchPrompt: text('dispatch_prompt'),
    /** Untrusted stored JSON until parsed by shared's strict committed snapshot parser. */
    snapshotRef: jsonb('snapshot_ref').$type<unknown>(),
    baseSnapshotRef: jsonb('base_snapshot_ref').$type<unknown>(),
  },
  (table) => [
    index('task_step_agent_minings_task_step_id_idx').on(table.taskStepId),
    uniqueIndex('task_step_agent_minings_step_agent_idx').on(table.taskStepId, table.agentId),
  ],
);

// --- Per-task step CLI choices -------------------------------------------
// The CLI (and effort) a person picked for one (step, role) WITHIN one task. Every
// resolver reads it before the user's saved preference, which a pick rewrites only when
// the person asks for it to apply to later tasks too. A NULL provider is a choice as
// well: this task cleared the slot, so the saved preference stays out of it, and deleting
// the chosen provider leaves it that way.
export const taskStepCliChoices = pgTable(
  'task_step_cli_choices',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    stepId: varchar('step_id', { length: 128 }).notNull(),
    role: varchar('role', { length: 32 }).notNull().default('default'),
    cliProviderId: uuid('cli_provider_id').references(() => cliProviders.id, {
      onDelete: 'set null',
    }),
    effortLevel: text('effort_level'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('task_step_cli_choices_pk').on(table.taskId, table.stepId, table.role)],
);

// --- CLI Invocations -----------------------------------------------------

export const cliInvocations = pgTable(
  'cli_invocations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    taskStepId: uuid('task_step_id').references(() => taskSteps.id, { onDelete: 'set null' }),
    /** Step whose recap this invocation wrote. Separate from task_step_id, which stays NULL:
     *  that column drives the step terminal, retry blocker, park folding and invocation
     *  count, and only the SPEND belongs to the step here. */
    summaryForStepId: uuid('summary_for_step_id').references(() => taskSteps.id, {
      onDelete: 'set null',
    }),
    cliProviderId: uuid('cli_provider_id').references(() => cliProviders.id, {
      onDelete: 'set null',
    }),
    mode: cliInvocationModeEnum('mode').notNull(),
    prompt: text('prompt').notNull(),
    envVars: jsonb('env_vars').$type<Record<string, string>>(),
    exitCode: integer('exit_code'),
    rawOutput: text('raw_output'),
    /** Full live-stream transcript: command header + every stdout/stderr
     *  chunk + the final exit annotation, exactly as the cli-stream WS
     *  delivered them. Used by the inline per-step terminal viewer for
     *  historical replay. Null on rows written before this column was
     *  added; consumers should fall back to rawOutput in that case. */
    streamLog: text('stream_log'),
    /** Latest live-activity line parsed from THIS invocation's stream (throttled,
     *  truncated), so each terminal shows what its own agent is doing — distinct
     *  from the step's shared status_message (which is last-writer-wins). Null
     *  until the first status line. */
    statusMessage: varchar('status_message', { length: 256 }),
    /** Per-invocation title for multi-CLI loop steps — the role of this pass
     *  (Validator / Fixer, Reviewer / Corrector). The api COALESCEs it with the
     *  mining agent title so the terminal header shows which agent ran. */
    agentTitle: varchar('agent_title', { length: 256 }),
    /** True when this invocation was dispatched in steering mode (Claude-family,
     *  stream-json input). The api/web read it to show the steer box, and the
     *  steer endpoint 409s when false. Set by the step-runner from the dispatch
     *  plan's spec.steerable. */
    steerable: boolean('steerable').notNull().default(false),
    /** Set when the step-runner has incorporated this invocation's output
     *  into an apply pass. resolveLlmPhase ignores consumed rows so the
     *  next pass enqueues a fresh invocation. Null = pending or in-flight. */
    consumedAt: timestamp('consumed_at'),
    parsedOutput: jsonb('parsed_output').$type<unknown>(),
    /** Keep in sync with `CliTokenUsage` in @haive/shared — this package
     *  cannot import shared (circular; see the StepErrorHint note above). */
    tokenUsage: jsonb('token_usage').$type<{
      inputTokens: number;
      outputTokens: number | null;
      totalTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      costUsd?: number;
      peakPromptTokens?: number;
      contextWindow?: number;
      /** Explicit per-run compaction window, after raw env/argument overrides. */
      autoCompactWindow?: number;
      /** Explicit per-run compaction percentage (1..100), after raw env overrides. */
      autoCompactPercent?: number;
    }>(),
    /** What this invocation COST, decided at completion and then immutable.
     *
     *  Separate from `token_usage.costUsd`, which stays exactly what it always was:
     *  the number the CLI itself reported. That number is real only where the CLI
     *  prices its own backend — the claude binary applies ANTHROPIC's table to every
     *  backend, so for zai/muse/openrouter/ollama it is fiction, and codex/gemini
     *  report nothing at all. This column holds the number the product may show,
     *  together with WHERE it came from.
     *
     *  A SNAPSHOT, deliberately: `rates` and `priceRowId` record the price that was
     *  in force when the invocation ran, so a later vendor price change never
     *  rewrites what a finished task cost. Recomputing from the live price table
     *  would silently restate history.
     *
     *  `billable` is decided here, at write time, where provider, auth mode, model
     *  and price source are all in hand — rather than re-derived by each read query,
     *  which is how three separate SQL filters ended up duplicating the rule.
     *  False for a subscription plan (flat fee: per-token dollars are notional) and
     *  for `source: 'none'`.
     *
     *  Keep in sync with `InvocationCost` in @haive/shared (this package cannot
     *  import shared — circular; same note as tokenUsage above). NULL on rows
     *  written before this column existed and whenever the cost pass could not run;
     *  reads fall back to the legacy token_usage filter for those. */
    cost: jsonb('cost').$type<{
      tier?: {
        state: 'exact' | 'unknown';
        split: {
          aboveTokens: number | null;
          requests: number;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheCreationTokens: number;
          costUsd: number;
        }[];
        lowUsd?: number;
        highUsd?: number;
      };
      costUsd: number;
      currency: string;
      source: 'manual' | 'reported' | 'computed' | 'none';
      billable: boolean;
      modelKey: string | null;
      priceRowId: string | null;
      rates: {
        inputRate: number | null;
        outputRate: number | null;
        cacheReadRate: number | null;
        cacheWriteRate: number | null;
        cacheWrite1hRate: number | null;
        tiers?:
          | {
              aboveTokens: number;
              inclusive: boolean;
              inputRate: number | null;
              outputRate: number | null;
              cacheReadRate: number | null;
              cacheWriteRate: number | null;
              cacheWrite1hRate: number | null;
            }[]
          | null;
        pricingState?: 'unsupported';
        pricingReason?:
          | 'unsupported-tier'
          | 'invalid-tier'
          | 'unsupported-condition'
          | 'time-window'
          | 'variable-price';
      } | null;
      cacheTtl: '5m' | '1h';
      /** Buckets that had tokens but no rate. Non-empty means the total is partial,
       *  which is why such a row is reported unpriced rather than summed. */
      unpricedBuckets: string[];
    }>(),
    /** Which model actually answered THIS invocation, parsed from the CLI's own
     *  output by the same pass that extracts tokenUsage. Per-invocation rather than
     *  per-task because per-step CLI preferences mean two steps of one task can run
     *  different models. Keep in sync with `ModelIdentity` in @haive/shared (this
     *  package cannot import shared — circular; same note as tokenUsage above).
     *  NULL on legacy rows and whenever the CLI reports no model (codex, amp). */
    modelIdentity: jsonb('model_identity').$type<{
      requested: string | null;
      served: string | null;
      billed: string[];
      rawLabels?: string[];
      source:
        | 'stream-json'
        | 'gemini-stats'
        | 'antigravity-log'
        | 'codex-app-server'
        | 'provider-config'
        | null;
      match: 'exact' | 'differs' | 'unknown';
    }>(),
    /** The reasoning-effort level that actually reached the CLI, and where it came from.
     *  Resolved by the adapter (opts.effortLevel -> provider.effortLevel -> scale.max, with an
     *  out-of-scale value dropped) and otherwise discarded, so nothing recorded what a run was
     *  actually configured at — a per-step preference row holds only its CURRENT value and its
     *  next write erases the history.
     *
     *  `source` is not decoration: an adapter whose scale.max IS 'high' produces the same level
     *  whether a human chose it or nobody did, and telling those apart is the whole point.
     *  A null level is one of two different facts: 'none' means the CLI has no effort knob at
     *  all (gemini, amp, antigravity); 'dropped' means a level was configured that this adapter
     *  does not have, so the CLI used its own default and nobody was told. Both stay
     *  distinguishable from a NULL column, which means "not recorded at all".
     *  Keep in sync with `EffortDecision` in the worker's cli-adapters/types.ts (this package
     *  cannot import worker or shared — same note as tokenUsage above).
     *  NULL on legacy rows. */
    effort: jsonb('effort').$type<{
      level: string | null;
      source: 'step' | 'provider' | 'scale_max' | 'dropped' | 'none';
    }>(),
    /** Why a FAILED run failed, as a structural verdict rather than the prose in errorMessage.
     *  exec-core classifies a failed invocation (auth | rate_limit | server_error |
     *  content_filter) and builds a headline from it; this persists the class itself so the UI
     *  can key on the state instead of the copy (the step-banners.ts rule). NULL for a success,
     *  a still-running row, or a failure that was not one of those classes (a genuine code
     *  error). text, not a pg enum, because the union changes in code and nothing joins on it.
     *  Migration 0129; NULL on legacy rows. */
    providerFatalClass: text('provider_fatal_class'),
    /** Actual hard process budget for this invocation, resolved by the worker when the
     *  queued job starts. This is per invocation (rather than read from the step) because
     *  retries can escalate their timeout and provider floors can raise it further. NULL on
     *  legacy rows and while a job is still queued. */
    timeoutMs: integer('timeout_ms'),
    durationMs: integer('duration_ms'),
    containerId: varchar('container_id', { length: 255 }),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    supersededAt: timestamp('superseded_at'),
    /** What the CLI's own context compaction did to this run: one entry per
     *  `system`/`compact_boundary` event on the stream, parsed by the same pass that
     *  extracts tokenUsage and modelIdentity, so it costs no extra call or tokens.
     *
     *  NULL means "nothing recorded" — a legacy row, a CLI that emits no such event
     *  (codex, gemini, amp, antigravity), or a run that did not compact. Deliberately NOT
     *  defaulted to an empty object: "did not compact" and "was never measured" must stay
     *  distinguishable, the same stance modelIdentity takes for the CLIs that name no
     *  model. `trigger` is stored verbatim rather than as a checked union so a value the
     *  binary adds later is recorded instead of dropped.
     *  Keep in sync with `InvocationCompaction` in @haive/shared — this package cannot
     *  import shared (circular; same note as tokenUsage above). Migration 0155. */
    compaction: jsonb('compaction').$type<{
      events: Array<{
        trigger: string | null;
        preTokens: number | null;
        postTokens: number | null;
        cumulativeDroppedTokens: number | null;
        durationMs: number | null;
      }>;
    }>(),
    /** The Clean tab's ordered transcript: the model's prose turns with each mid-run steer
     *  at the position it was injected. Accumulated during the run from the same two
     *  callbacks that publish the `text` and `steer` stream frames, so what a viewer watched
     *  live and what it replays afterwards are the same events written twice and cannot
     *  drift.
     *
     *  A SECOND column rather than folding the steer into rawOutput, because rawOutput is
     *  not a display field: step-runner feeds it to the step's parser (`parsedOutput ??
     *  rawOutput`), merge-resolver reads a fix verdict out of it and dag-executor a coder
     *  result. A human sentence in there is handed to a JSON parser as the agent's answer.
     *
     *  BOUNDED like streamLog (see clean-transcript-buffer.ts): whole SEGMENTS are dropped
     *  from the middle and the loss is stated in `elided`, never truncated mid-turn — which
     *  is why this is an object and not a bare array, matching every other jsonb artifact
     *  column on this table.
     *
     *  NULL means "nothing recorded": every row written before this column existed (no
     *  backfill — a finished run's turn ORDER cannot be reconstructed from rawOutput plus
     *  the steering.nudge events, and inventing one is worse than admitting there is none),
     *  and any run that produced neither model prose nor a steer, where rawOutput already is
     *  the whole answer.
     *  Keep in sync with `CleanTranscript` in @haive/shared — this package cannot import
     *  shared (circular; same note as tokenUsage above). Migration 0156. */
    cleanTranscript: jsonb('clean_transcript').$type<{
      segments: Array<{
        kind: 'model' | 'user';
        text: string;
        at: number;
        proseChunks?: Array<{ at: number; start: number; end: number }>;
        steerId?: string;
        consumed?: boolean;
      }>;
      elided?: { segments: number; chars: number; afterIndex: number };
    }>(),
    /** What this invocation USED — native tool calls, MCP tool calls, native sub-agent
     *  spawns, `Skill` calls, and the agent-definition / skill files the agent opened on its
     *  own — tallied by the same pass that extracts tokenUsage and modelIdentity, and
     *  backfilled from stored `stream_log` transcripts (source 'backfill').
     *
     *  NULL means "not yet examined": a running invocation, a failure-path row until the next
     *  boot's backfill reaches it, a legacy row the backfill has not reached. A written
     *  `coverage: 'none'` means "examined, not observable on this path" (gemini,
     *  plain output, the sequential sub-agent script, amp, or a row with no transcript) — the
     *  one deliberate departure from compaction's "never write an empty object", because it is
     *  what lets the backfill's `tool_usage IS NULL` predicate converge. An OBJECT with every
     *  key present and every array sorted, for the same `->>` reason as its siblings.
     *  `agents.assigned` is always `[]` until the dispatch-side stamping ships; present from
     *  day one so that follow-up needs no migration.
     *  Keep in sync with `InvocationToolUsage` in @haive/shared — this package cannot import
     *  shared (circular; same note as tokenUsage above). Migration 0159.
     *
     *  Declared after the older columns because ALTER TABLE ADD COLUMN appends while drizzle-kit
     *  push builds the table in declaration order; anywhere else and schema-parity goes red. */
    toolUsage: jsonb('tool_usage').$type<{
      reads?: {
        version: number;
        coverage: 'full' | 'partial' | 'none';
        turns: number | null;
        compactions: number;
        resultSeen: boolean;
        results: { reads: number; chars: number; weightedChars: number | null };
        fileReads: { reads: number; chars: number; weightedChars: number | null };
        files: Array<{ path: string; reads: number; chars: number; weightedChars: number | null }>;
        outside: { reads: number; chars: number; weightedChars: number | null };
        multiFile: { reads: number; chars: number; weightedChars: number | null };
        unattributed: { reads: number; chars: number; weightedChars: number | null };
        overflow: { omitted: number; reads: number; chars: number; weightedChars: number | null };
        byTool: Record<string, { reads: number; chars: number; weightedChars: number | null }>;
      };
      source: 'stream' | 'backfill';
      coverage: 'full' | 'partial' | 'none';
      tools: Record<string, number>;
      mcp: Array<{ server: string; tool: string; calls: number }>;
      subagents: Array<{ type: string | null; calls: number }>;
      skills: {
        invoked: Array<{ id: string | null; calls: number }>;
        read: Array<{ id: string; reads: number }>;
      };
      agents: { assigned: string[]; read: Array<{ id: string; reads: number }> };
      loaded: {
        agents: string[];
        skills: string[];
        mcpServers: string[];
        toolCount: number;
      } | null;
    }>(),
    /** Which agent rules the run was given: the hash of its provider's effective rules, whether
     *  they were injected at the top of the prompt, and why not when they were not. Written at exec
     *  start from the spec, so a run that never started stays NULL. Migration 0166. */
    agentRules: jsonb('agent_rules').$type<{
      hash: string | null;
      injected: boolean;
      reason?: 'disabled' | 'opt-out' | 'prompt-too-large';
    }>(),
    haiveBuild: text('haive_build'),
    /** Persona assignments captured at dispatch, so queued/running terminals can name
     *  their agent before toolUsage is written at completion. NULL means unrecorded;
     *  an empty array means no persona assigned. Migration 0173. */
    assignedAgentIds: text('assigned_agent_ids').array(),
    /** Mirrors `HouseRulesStamp` in @haive/shared (circular import); NULL when not recorded. */
    houseRules: jsonb('house_rules').$type<{
      mode: 'write' | 'review';
      entries: Array<{
        id: string;
        hash: string;
        title: string;
        why: { scope: 'always' } | { scope: 'files'; glob: string | null; via?: 'named' };
      }>;
      omitted: Array<{ id: string; hash: string; title: string; why: 'budget' | 'refused' }>;
      reason?: 'switched_off' | 'unavailable' | 'too_large';
      errorClass?: 'timeout' | 'refused' | 'auth' | 'other';
      filesRulesUnmatched?: number;
      similarity?: {
        status: 'pending' | 'ok' | 'failed';
        errorClass?: 'timeout' | 'refused' | 'auth' | 'other' | 'unknown_provenance' | 'abandoned';
        model?: string;
        queryHash?: string;
        ms?: number;
        scores?: Array<{
          id: string;
          hash: string;
          title: string;
          score: number | null;
          stale?: boolean;
        }>;
      };
    }>(),
    /** The capability remedies the request was built with (nulls when the provider had no limits);
     *  NULL on rows written before the column. Migration 0177. */
    limitsSnapshot: jsonb('limits_snapshot').$type<{
      vision: boolean | null;
      maxOutputTokens: number | null;
      maxOutputTokensExhausted: boolean;
    }>(),
    /** Model time the CLI reported (claude family `duration_api_ms`, gemini `totalLatencyMs`); NULL when it reports
     *  none. Migration 0181. */
    apiDurationMs: integer('api_duration_ms'),
    /** The prompt carries the output-truncation shrink notice, so a run cut off again is not retried
     *  a second time. Migration 0184. */
    truncationRetry: boolean('truncation_retry').notNull().default(false),
    /** Mirrors `IntegrationBinding` in @haive/shared (circular import); NULL when not recorded. */
    integrations: jsonb('integrations').$type<
      Array<{
        requirementId: string;
        categoryId: string | null;
        providerId: string;
        connectionId: string;
        access: 'read' | 'write';
      }>
    >(),
    /** Only the host can grant claim messaging to a run. Older rows grant nothing. */
    claimContext: jsonb('claim_context').$type<{
      version: 1;
      seat: string;
      canSend: boolean;
      canReceive: boolean;
      epoch: number;
      stepGeneration: number;
      claimedAt: string;
      inboundExposed: boolean;
    }>(),
  },
  (table) => [
    index('cli_invocations_task_id_idx').on(table.taskId),
    index('cli_invocations_task_step_id_idx').on(table.taskStepId),
    // Statistics range scans: every window ("what did I spend / run between X and Y") and
    // the busy-span interval fetch order by this column and were seq scans without it.
    index('cli_invocations_started_at_idx').on(table.startedAt),
    // Both retention sweeps age off ended_at. Plain rather than partial on
    // `stream_log IS NOT NULL`: one index serves the prompt sweep too, and with the default
    // window off there is nothing swept for a partial index to exclude anyway.
    index('cli_invocations_ended_at_idx').on(table.endedAt),
    // At most one LIVE singleton invocation per step. Closes the TOCTOU race in
    // resolveLlmPhase's dispatch guard (see migration 0096): a second concurrent
    // live insert fails with 23505 and the dispatch path re-parks the loser.
    // 'agent_mining' (review fan-out) and 'dag_parallel' (DAG coder/reviewer
    // fan-out) are excluded because both run N concurrent invocations per step by
    // design — their concurrency is bounded by task_step_agent_minings /
    // task_dag_issues barrier rows, not by this singleton index.
    uniqueIndex('cli_invocations_one_live_per_step_idx')
      .on(table.taskStepId)
      .where(
        sql`${table.endedAt} is null and ${table.supersededAt} is null and ${table.mode} <> 'agent_mining' and ${table.mode} <> 'dag_parallel'`,
      ),
  ],
);

export const tasksRelations = relations(tasks, ({ one, many }) => ({
  user: one(users, { fields: [tasks.userId], references: [users.id] }),
  repository: one(repositories, {
    fields: [tasks.repositoryId],
    references: [repositories.id],
  }),
  cliProvider: one(cliProviders, {
    fields: [tasks.cliProviderId],
    references: [cliProviders.id],
  }),
  envTemplate: one(envTemplates, {
    fields: [tasks.envTemplateId],
    references: [envTemplates.id],
  }),
  steps: many(taskSteps),
  events: many(taskEvents),
  invocations: many(cliInvocations),
  containers: many(containers),
}));

export const taskStepsRelations = relations(taskSteps, ({ one, many }) => ({
  task: one(tasks, { fields: [taskSteps.taskId], references: [tasks.id] }),
  events: many(taskEvents),
  userInputs: many(taskUserInputs),
  invocations: many(cliInvocations),
}));

export const taskEventsRelations = relations(taskEvents, ({ one }) => ({
  task: one(tasks, { fields: [taskEvents.taskId], references: [tasks.id] }),
  step: one(taskSteps, { fields: [taskEvents.taskStepId], references: [taskSteps.id] }),
}));

export const taskUserInputsRelations = relations(taskUserInputs, ({ one }) => ({
  step: one(taskSteps, { fields: [taskUserInputs.taskStepId], references: [taskSteps.id] }),
}));

export const cliInvocationsRelations = relations(cliInvocations, ({ one }) => ({
  task: one(tasks, { fields: [cliInvocations.taskId], references: [tasks.id] }),
  step: one(taskSteps, { fields: [cliInvocations.taskStepId], references: [taskSteps.id] }),
  cliProvider: one(cliProviders, {
    fields: [cliInvocations.cliProviderId],
    references: [cliProviders.id],
  }),
}));
