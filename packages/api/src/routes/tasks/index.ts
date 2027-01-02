import {
  canKeepLive,
  isRenameBackup,
  latestRestoreRefusal,
  pendingDatabaseRestore,
  discardOnly,
  restoreTarget,
} from '@haive/shared/database-restore';
import {
  assertClaimRevivalPrepared,
  withClaimRevival,
  withClaimParkStates,
} from '@haive/shared/task-claims';
import { safeErrorMessage } from '@haive/shared/logger';
import { parseExecutionContract } from '@haive/shared/modularity';
import { markdownReportPage } from './_markdown-report.js';
import { z } from 'zod';
import { insightEventPage } from './_insight-event-page.js';
import { parseEventPageQuery, type EventPageQuery } from './_event-page.js';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';
import { assertExecutionContractUsable } from '../../lib/execution-contract-admission.js';
import { projectTaskPorts } from '../../lib/step-port-projection.js';
import { projectTaskStepOutputRoles } from '../../lib/step-output-roles.js';
import { derivedTaskWarnings } from '@haive/shared/modularity';
import { assertTaskRootMergeIdle } from '../../lib/root-merge-busy.js';
import { recordTaskModuleAdmissions } from '@haive/shared/modularity-server';
import { normalizeStepFormValues } from '@haive/shared/schemas';
import { Hono } from 'hono';
import { taskIntegrationChoicesSchema, taskIntegrationPreviewQuerySchema } from '@haive/shared';
import {
  admitTaskIntegrations,
  taskIntegrationPreview,
} from '../../lib/task-integration-admission.js';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lt,
  isNotNull,
  isNull,
  not,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  TASK_START_LOCK_TIMEOUT_MS,
  schema,
  type DbTx,
  initializeTaskDatabaseState,
  DatabaseSnapshotUnavailableError,
  lockRepositoryTasksKey,
  isLockNotAvailable,
} from '@haive/database';
import {
  isTaskClass,
  knownTaskTypes,
  typesForClass,
  summarizeTestChecks,
} from '@haive/shared/stats';
import {
  buildEstimationAccuracy,
  ESTIMATE_RECORDED_EVENT,
  recordedEstimateHours,
  computeTaskTiming,
  configService,
  CONFIG_KEYS,
  isDisplayCurrency,
  createTaskRequestSchema,
  deriveSlotWait,
  PLAN_TASK_MAX_NODES,
  resolvePlanNodeLinks,
  expandTaskStatusFilter,
  logger,
  PAUSED_FILTER_TOKEN,
  renameTaskRequestSchema,
  resolveTaskCliProviderId,
  setSummaryCliRequestSchema,
  STEER_IN_CHANNEL_PREFIX,
  taskActionRequestSchema,
  taskVoteRequestSchema,
  TASK_JOB_NAMES,
  WAITING_SLOT_FILTER_TOKEN,
  isReadOnlyLocalRepo,
  type TaskJobPayload,
} from '@haive/shared';
import { clampVoteScore } from '@haive/shared/fair-priority';
import {
  composedLspAllowedSet,
  resolvePreferredProvider,
} from '@haive/shared/cli-preferred-provider';
import {
  blockersOutsideSet,
  computePlanSequence,
  loadPlanEdges,
  loadPlanSkeletons,
} from '@haive/shared/plan';
import {
  assertCustomToolsSigningKey,
  assertCustomToolsUsable,
} from '../../lib/custom-tools-start-check.js';
import { requireJsonObject } from '../../lib/json-object.js';
import { addOrRefuse } from '../../lib/queue-bounded.js';
import { markPlanNodesTaskable } from '../../lib/mark-plan-node-taskable.js';
import { loadStepFlags, loadTaskStepFlags } from '../../lib/step-flags.js';
import {
  liveOnboardingMessage,
  liveOnboardingTaskId,
  upgradeAdmission,
  upgradeRefusalMessage,
} from '../../lib/onboarding-state.js';
import { enqueuePlanMirrorRefresh } from '../../lib/plan-mirror.js';
import { loadLoggedCallCount } from './_call-log.js';
import { currentStepLabel } from './_step-label.js';
import { getDb } from '../../db.js';
import { getRedis } from '../../redis.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  admitNewWork,
  assertNewWorkAllowed,
  requireNewWorkAllowed,
} from '../../middleware/maintenance.js';
import {
  assertComposedLspWriteProviderAvailable,
  composedLspProviderRestrictions,
  lockTaskForComposedLsp,
  withComposedLspTransaction,
} from '@haive/shared/composed-lsp-provider-lock';
import { assertComposedLspProviderAllowed, loadUsableProvider } from '../../lib/step-cli-choice.js';
import { HttpError, type AppEnv } from '../../context.js';
import {
  cancelTaskIfOpen,
  enqueueCancelJob,
  enqueueStopSettle,
  CLEAR_ALLOWANCE_WATCH,
} from '../../lib/cancel-task.js';
import {
  clearTaskPause,
  settleActiveSteps,
  settleActiveStepsIn,
  stopActiveCliInvocations,
  supersedeLiveRuns,
} from '../../lib/task-control.js';
import { repriceTaskCliJobs } from '../../lib/reprice-cli-jobs.js';
import {
  enqueueStart,
  markQueuedForStart,
  MissingTaskAttachmentsError,
} from '../../lib/task-start.js';
import { isTaskDead, loadTaskDead, refuseDeadTask } from '../../lib/task-dead.js';
import { loadTaskStop, loadTaskStops } from '../../lib/task-stop.js';
import { acceptsSavedDatabase, definitionForCreate } from '../../lib/task-type-definition.js';
import { isUuid } from '../../lib/uuid.js';
import { REPOSITORY_BUSY, boundedLockWait } from '../../lib/repository-busy.js';
import { logAuditEvent } from '../../lib/audit.js';
import { getTaskQueue } from '../../queues.js';
import {
  adminPauseLocks,
  appendPauseEvent,
  appendTaskEvent,
  buildUpcomingCliSteps,
  currentStepParkedSql,
  enrichStepsWithActiveRole,
  enrichStepsWithAgentCounts,
  enrichStepsWithCliStats,
  enrichStepsWithCliPreferences,
  enrichStepsWithCliUsage,
  enrichStepsWithSkipFlag,
  findActiveCliInvocation,
  findAdminPausedTaskIds,
  findQueuedInvocationStepIds,
  loadFinishedRunsRevision,
  loadComposedProviderSets,
  auditCancelledTaskPause,
  liftReadPause,
  loadTaskTypeLabels,
  recordAdminResume,
  resolveCurrentStepCliProviderIds,
  sumTaskTokens,
  sumTaskProviderBreakdown,
  TASK_REPOSITORY_COLUMNS,
  taskWorkspaceGone,
} from './_helpers.js';
import {
  resolveCostDisplay,
  loadTaskBudgetUsage,
  taskBudgetIsLive,
  TASK_BUDGET_TERMINAL_STATUSES,
} from '@haive/shared/stats-server';
import { evaluateTaskBudget, taskBudgetPatchSchema } from '@haive/shared';
import { taskBudgetSnapshot } from '../../lib/task-budget.js';
import { TaskBudgetExceededError } from '../../lib/task-budget-exceeded.js';
import { fileRoutes } from './files.js';
import { resetRowsForRerun, retryTaskAtStep, stepRoutes } from './steps.js';
import {
  insertUpgradeTask,
  refuseBesideLiveUpgrade,
  refuseReviveBesideLive,
  withRepositoryTaskLock,
} from '../upgrades.js';
import { browserAccessRoutes } from './browser-access.js';
import { attachmentRoutes } from './attachments.js';
import { mergeRoutes } from './merges.js';
import { taskClaimRoutes } from './claims.js';
import { taskIntegrationRoutes } from './integrations.js';
import { museCodeGateOpen } from '../../lib/muse-code-gate.js';

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.use('*', requireAuth);

function repositoryIdQuery(raw: string | undefined): string | undefined {
  const repositoryId = raw?.trim() || undefined;
  if (repositoryId && !isUuid(repositoryId)) {
    throw new HttpError(400, 'repositoryId must be a UUID');
  }
  return repositoryId;
}

taskRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const db = getDb();

  // Server-side pagination + filtering so large projects ship only one slice to
  // the client (the web listing scrolls more pages in on demand). Mirrors the
  // global-kb /entries pattern: page/pageSize + count(*) + a filter facet.
  const repositoryId = repositoryIdQuery(c.req.query('repositoryId'));
  const statusToken = c.req.query('status')?.trim();
  const q = c.req.query('q')?.trim();
  // `sort=updated` orders by last change instead of creation. The human listing wants
  // creation order (a stable shelf you can scroll), but a CHANGE DETECTOR must page by
  // change: the notifier polls one page and diffs it, so ordering by createdAt made every
  // task outside the newest page permanently unnotifiable — a gate reached on the 22nd-
  // newest task of 291 never reached the poll, and the silence looked like a broken
  // notifier rather than a paging artifact. A transition always bumps updated_at, so this
  // ordering keeps whatever just changed at the top regardless of task count.
  const sortByUpdated = c.req.query('sort')?.trim() === 'updated';
  // "Hide paused" is an EXCLUSION layered on top of whatever status token is active, not a token
  // of its own. A paused task keeps its real status, so it legitimately belongs to
  // open/active/unfinished (see PAUSED_FILTER_TOKEN) — but a user holding a handful of tasks
  // wants those lists minus the ones they deliberately parked. Ignored under ?status=paused,
  // where the explicit filter wins over the generic exclusion.
  const hidePaused = ['1', 'true'].includes(c.req.query('hidePaused')?.trim() ?? '');
  // Plan chats are conversations, not work items. They live in the plan canvas
  // and are answered there, so listing them here buries real tasks among a
  // conversation's turns — and because the notifier polls THIS endpoint, it also
  // stops them raising toasts and OS notifications that would open the task page
  // instead of the plan. An exclusion layered on the status token, like
  // hidePaused above, rather than a status of its own.
  const includeChats = ['1', 'true'].includes(c.req.query('includeChats')?.trim() ?? '');
  // Ignored when unparseable rather than rejected: this is the human listing, and a stale
  // bookmark with a mangled date should show the list, not an error page.
  const parseBound = (raw: string | undefined): Date | undefined => {
    if (!raw) return undefined;
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? d : undefined;
  };
  const createdFrom = parseBound(c.req.query('from')?.trim());
  const createdTo = parseBound(c.req.query('to')?.trim());
  const taskClassRaw = c.req.query('taskClass')?.trim();
  const taskClassFilter = isTaskClass(taskClassRaw) ? taskClassRaw : undefined;
  const page = Math.max(1, Math.floor(Number(c.req.query('page') ?? '1')) || 1);
  const pageSize = Math.min(
    100,
    Math.max(1, Math.floor(Number(c.req.query('pageSize') ?? '20')) || 20),
  );

  // Global pause suppresses every slot-wait reading below: a held task parks exactly the way a
  // capacity-starved one does, and calling that "waiting for a slot" would be wrong in both the
  // badge and the filter. Read once per request (~30s config cache).
  const globalPause = await configService.getBoolean(CONFIG_KEYS.GLOBAL_PAUSE, false);

  // Cross-user reads ride the SAME convention as the statistics routes: a flag on the query that
  // each route re-checks against the caller's role, because the parser has no access to it. An
  // admin needs this to see whose work is holding a maintenance drain open.
  const allUsers = c.req.query('allUsers') === '1' || c.req.query('allUsers') === 'true';
  if (allUsers && c.get('userRole') !== 'admin') {
    throw new HttpError(403, "Admin access required to list other users' tasks");
  }
  const conds = allUsers ? [] : [eq(schema.tasks.userId, userId)];
  if (repositoryId) conds.push(eq(schema.tasks.repositoryId, repositoryId));
  // Creation-date range + task class, so a statistics chart can drill through to exactly the
  // rows it counted. Without them a click on one day's bar landed on an unfiltered list, which
  // makes the drill-through a lie rather than a shortcut. Bucketed on created_at because that
  // is the clock the stats page's task counts use.
  if (createdFrom) conds.push(gte(schema.tasks.createdAt, createdFrom));
  if (createdTo) conds.push(lt(schema.tasks.createdAt, createdTo));
  if (taskClassFilter) {
    const types = typesForClass(taskClassFilter);
    // `other` is defined negatively — whatever the type table does not name — so it cannot be
    // an IN list. See typesForClass in @haive/shared/stats.
    conds.push(
      types
        ? inArray(schema.tasks.type, types as never[])
        : notInArray(schema.tasks.type, knownTaskTypes() as never[]),
    );
  }
  // The two holds the listing badges `paused`. A budget hold counts only while the task is live,
  // as isBudgetHeld in the web reads it: the latch outlives a task that failed or died under it.
  const pausedSql = sql`(${schema.tasks.pausedAt} is not null and ${schema.tasks.status} not in ('completed', 'cancelled'))`;
  const budgetHeldSql = sql`(${schema.tasks.budgetParkedAt} is not null and ${schema.tasks.deadAt} is null and ${schema.tasks.status} not in ('completed', 'cancelled', 'failed'))`;
  if (statusToken === PAUSED_FILTER_TOKEN) {
    // Derived state, not a task status: a paused task keeps whatever status it had (usually
    // `running`) and carries `paused_at` or `budget_parked_at`, so expandTaskStatusFilter returns
    // null for this token by design and the predicate lives here. Deliberately task-scoped — the GLOBAL pause is not
    // folded in, or flipping the admin switch would swell this filter from a handful of
    // deliberately-held tasks to every open task at once. The app-wide banner says that instead.
    conds.push(sql`(${pausedSql} or ${budgetHeldSql})`);
  } else if (statusToken === WAITING_SLOT_FILTER_TOKEN) {
    // Derived state, not a task status: a task queued behind a capacity cap stays `running`
    // (see deriveSlotWait), so this token cannot be expanded into a status IN (...) list —
    // expandTaskStatusFilter returns null for it by design.
    conds.push(
      inArray(schema.tasks.status, ['running', 'waiting_user', 'waiting_pr']),
      currentStepParkedSql(),
    );
    // A paused task's park is indistinguishable from a capacity park in SQL, so subtract it
    // here exactly as deriveSlotWait does in the badge — otherwise "Waiting for slot" and
    // "Paused" would both claim the same rows. With the global switch on, nothing is waiting
    // for capacity at all.
    conds.push(isNull(schema.tasks.pausedAt), isNull(schema.tasks.budgetParkedAt));
    // A dead task keeps its park marker, but nothing drives the park, so it waits for no slot.
    conds.push(isNull(schema.tasks.deadAt));
    if (globalPause) conds.push(sql`false`);
  } else {
    const statuses = expandTaskStatusFilter(statusToken);
    if (statuses) {
      conds.push(
        inArray(schema.tasks.status, statuses as (typeof schema.tasks.$inferSelect)['status'][]),
      );
    }
    if (statusToken === 'running') {
      // A task queued behind a capacity cap ALSO stays `running` (same reason as above), so a
      // plain status match hands back the whole waiting queue next to the tasks that are
      // genuinely working. The dropdown's "Running" means working, so subtract the parked half
      // — exactly the set the WAITING_SLOT_FILTER_TOKEN branch selects. The compound tokens
      // ('open'/'active'/'unfinished') deliberately keep both: they answer "still in flight".
      conds.push(not(currentStepParkedSql()));
      // …and the paused half, which is also stored as `running`, so the three tokens name
      // disjoint sets.
      conds.push(isNull(schema.tasks.pausedAt), isNull(schema.tasks.budgetParkedAt));
      // …and the dead half, which keeps the status it died in but has nothing working on it.
      conds.push(isNull(schema.tasks.deadAt));
    }
    if (hidePaused) {
      // Exact negation of the PAUSED_FILTER_TOKEN predicate above, so "Paused" and "Hide paused"
      // name complementary sets rather than two sets that happen to disagree at the edges: cancel
      // and retry clear paused_at, but nothing clears it on a task that FAILED while held, and the
      // listing badges that row `paused` — so it must disappear here too. The WAITING_SLOT branch
      // needs no copy of this: it already subtracts paused. Task-scoped only; folding in the GLOBAL
      // pause would empty the whole listing the moment the admin switch flips.
      conds.push(sql`not (${pausedSql} or ${budgetHeldSql})`);
    }
  }
  // plan_merge joins plan_chat for the same reason: it is a conversation answered on
  // the plan page, and its attention signal is the banner there, not a toast that
  // would open the task page instead.
  if (!includeChats) conds.push(notInArray(schema.tasks.type, ['plan_chat', 'plan_merge']));
  if (q) conds.push(sql`${schema.tasks.title} ilike ${`%${q}%`}`);
  const where = and(...conds);

  const totalRows = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tasks)
    .where(where);
  const total = totalRows[0]?.n ?? 0;

  // Vote score as the listing's primary sort, so an upvoted task visibly rises. Terminal
  // tasks read as 0 regardless of what they were voted: a finished task has no queue
  // position left to boost, and without this a completed +5 would pin itself to the top of
  // "All statuses" forever. With every score at 0 this collapses to the previous
  // created_at ordering exactly, so the feature ships as a no-op until someone votes.
  const effectiveVoteScore = sql`case when ${schema.tasks.status} in ('completed', 'cancelled', 'failed') then 0 else ${schema.tasks.voteScore} end`;
  const rows = await db.query.tasks.findMany({
    where,
    // A task's pinned prompt steps can run to many KiB; no list reader needs them.
    columns: {
      customSteps: false,
      prRemoteUrl: false,
      derivedRunPlan: false,
      dataEdgePlan: false,
      executionContract: false,
    },
    orderBy: sortByUpdated
      ? [desc(schema.tasks.updatedAt), desc(schema.tasks.createdAt)]
      : [desc(effectiveVoteScore), desc(schema.tasks.createdAt)],
    with: { repository: { columns: TASK_REPOSITORY_COLUMNS } },
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });

  // Distinct repos that own at least one of the user's tasks, for the listing's
  // repository dropdown. Computed independent of the active filters/page so the
  // options stay stable as the user filters (the loaded page alone no longer
  // contains every repo once the list is paginated).
  const repositories = await db
    .selectDistinct({ id: schema.repositories.id, name: schema.repositories.name })
    .from(schema.tasks)
    .innerJoin(schema.repositories, eq(schema.tasks.repositoryId, schema.repositories.id))
    .where(eq(schema.tasks.userId, userId))
    .orderBy(asc(schema.repositories.name));

  // Per-task time breakdown for the listing (wall/work/idle/user). The task rows
  // carry no steps, so pull every step of THIS PAGE's tasks in one query and fold
  // them with the same computeTaskTiming the detail page uses. Snapshot at `now`;
  // the listing's 3s poll keeps running tasks current.
  const now = Date.now();
  const taskIds = rows.map((r) => r.id);
  const rawStepRows = taskIds.length
    ? await db
        .select({
          taskId: schema.taskSteps.taskId,
          startedAt: schema.taskSteps.startedAt,
          endedAt: schema.taskSteps.endedAt,
          idleMs: schema.taskSteps.idleMs,
          userActiveMs: schema.taskSteps.userActiveMs,
          waitingStartedAt: schema.taskSteps.waitingStartedAt,
          status: schema.taskSteps.status,
          carriedWorkMs: schema.taskSteps.carriedWorkMs,
          carriedIdleMs: schema.taskSteps.carriedIdleMs,
          carriedUserActiveMs: schema.taskSteps.carriedUserActiveMs,
          // Slot-wait derivation (below) rides the same rows: identity of the current step
          // plus the park's own copy and its heartbeat.
          id: schema.taskSteps.id,
          stepId: schema.taskSteps.stepId,
          round: schema.taskSteps.round,
          statusMessage: schema.taskSteps.statusMessage,
          integrationWait: schema.taskSteps.integrationWait,
          providerWaitProviderId: schema.taskSteps.providerWaitProviderId,
          claimWaitId: schema.taskSteps.claimWaitId,
          updatedAt: schema.taskSteps.updatedAt,
          // currentStepLabel (below) rides the same rows: the human title plus the
          // in-place pass count, and run_seq/step_index to order the round scan.
          title: schema.taskSteps.title,
          iterationCount: schema.taskSteps.iterationCount,
          runSeq: schema.taskSteps.runSeq,
          stepIndex: schema.taskSteps.stepIndex,
          createdAt: schema.taskSteps.createdAt,
        })
        .from(schema.taskSteps)
        .where(inArray(schema.taskSteps.taskId, taskIds))
        // Run-list order, matching the detail endpoint exactly — deriveRoundSuffixes names a
        // round group by the step that OPENS it, so a different order renames the groups.
        .orderBy(
          asc(schema.taskSteps.round),
          asc(schema.taskSteps.runSeq),
          asc(schema.taskSteps.createdAt),
          asc(schema.taskSteps.stepIndex),
        )
    : [];
  const stepRows = await withClaimParkStates(db, rawStepRows);
  // Steps whose CLI job is enqueued but not yet picked up — the agent-slot half of the wait.
  const queuedInvocationStepIds = await findQueuedInvocationStepIds(db, taskIds);
  const adminPausedIds = await findAdminPausedTaskIds(
    db,
    rows.filter((r) => r.pausedAt).map((r) => r.id),
  );
  const stepsByTask = new Map<string, (typeof stepRows)[number][]>();
  for (const s of stepRows) {
    const list = stepsByTask.get(s.taskId);
    if (list) list.push(s);
    else stepsByTask.set(s.taskId, [s]);
  }
  // Per-task CLI token totals for the listing, summed across the page's tasks in
  // one query. Like timing, it's a snapshot at `now`; the listing's 3s poll keeps
  // running tasks current as the worker flushes live usage snapshots.
  const tokensByTask = await sumTaskTokens(db, taskIds);
  // Names of the providers this page's tasks are waiting on, so the "provider is back"
  // notification can say WHICH CLI recovered instead of a generic line. A side-query rather
  // than a drizzle relation: `tasks` already relates to `cli_providers` via cliProviderId, and
  // a second relation between the same pair needs relationName on both sides.
  const watchedProviderIds = [
    ...new Set(rows.map((t) => t.awaitingAllowanceProviderId).filter((id): id is string => !!id)),
  ];
  const providerNameById = new Map(
    watchedProviderIds.length
      ? (
          await db
            .select({ id: schema.cliProviders.id, name: schema.cliProviders.name })
            .from(schema.cliProviders)
            .where(inArray(schema.cliProviders.id, watchedProviderIds))
        ).map((p) => [p.id, p.name])
      : [],
  );
  // Which subscription each row actually spends, for the listing's usage strip: the current
  // step's explicit CLI preference wins over the task column, which is only the fallback (see
  // resolveCurrentStepCliProviderIds). Batched across the page — three queries, not per row.
  const flags = await loadStepFlags(db);
  const stepCliProviderIds = await resolveCurrentStepCliProviderIds(db, flags, userId, rows);
  const typeLabels = await loadTaskTypeLabels(
    db,
    rows.map((r) => r.type),
  );
  const stops = await loadTaskStops(db, rows);
  const tasks = rows.map((t) => {
    const steps = stepsByTask.get(t.id) ?? [];
    const startMs = t.startedAt ? t.startedAt.getTime() : null;
    // The task's EFFECTIVE now, not the wall clock: a step left open when the task reached a
    // terminal state (legacy rows predating c8542c0) otherwise bills start->now as work
    // forever and grows every time the list is polled — one such row read 670h against a 1.78h
    // wall. The web detail page already caps this way (tasks/[id]/page.tsx endMs, and
    // StepDuration's `endedAt ?? taskCompletedAt`); this endpoint was the divergence.
    // A dead task stops where it died, as a finished one stops where it completed.
    const stoppedAt = t.completedAt ?? t.deadAt;
    const endMs = stoppedAt ? stoppedAt.getTime() : now;
    const { workMs, idleMs, userActiveMs } = computeTaskTiming(steps, endMs);
    const wallMs = startMs === null ? 0 : Math.max(0, endMs - startMs);
    // At most one step is in waiting_form at a time, so its waitingStartedAt tags THIS wait
    // occurrence — a fresh value each time the task (re)enters a gate. Lets the notifier
    // re-fire on a restart that returns to the same step, without re-firing on unrelated task
    // edits. Scoped to waiting_form on purpose: the same marker column also records the
    // agent-slot and runtime-slot parks, so an unscoped find could tag a gate wait with an
    // unrelated park's timestamp.
    const waitStart =
      steps.find((s) => s.status === 'waiting_form' && s.waitingStartedAt)?.waitingStartedAt ??
      null;
    return {
      ...t,
      typeLabel: typeLabels.get(t.type) ?? null,
      pausedByAdmin: adminPausedIds.has(t.id),
      stop: stops.get(t.id) ?? null,
      timing: { wallMs, workMs, idleMs, userActiveMs },
      tokenUsage: tokensByTask.get(t.id) ?? null,
      currentWaitStartedAt: waitStart ? waitStart.toISOString() : null,
      // Human name of the step the task sits on, so the list badge reads the same as the
      // task header instead of printing the raw step slug. Same helper, same rows, on both
      // endpoints — the two cannot drift.
      currentStepLabel: currentStepLabel(steps, t.currentStepId, t.currentRound, flags),
      // Every CLI the current step will spend (step/seat prefs resolved, task provider as the
      // fallback), so the usage strip meters what these rows actually run on rather than what
      // the task row happens to name.
      currentStepCliProviderIds: stepCliProviderIds.get(t.id) ?? [],
      // Running-but-queued: which capacity cap this task is parked behind, or null when it is
      // genuinely working. Derived per poll rather than stored, so it cannot go stale.
      // A dead task waits for no slot, whatever park it died in.
      slotWait: isTaskDead(t)
        ? null
        : deriveSlotWait({
            taskStatus: t.status,
            currentStepId: t.currentStepId,
            currentRound: t.currentRound,
            steps,
            queuedInvocationStepRowIds: queuedInvocationStepIds,
            paused: t.pausedAt !== null || !!t.budgetParkedAt || globalPause,
            nowMs: now,
          }),
      allowanceReplenishedAt: t.allowanceReplenishedAt
        ? t.allowanceReplenishedAt.toISOString()
        : null,
      allowanceAutoResumedAt: t.allowanceAutoResumedAt
        ? t.allowanceAutoResumedAt.toISOString()
        : null,
      allowanceProviderName: t.awaitingAllowanceProviderId
        ? (providerNameById.get(t.awaitingAllowanceProviderId) ?? null)
        : null,
      allowanceWatchReason: t.awaitingProviderReason ?? null,
    };
  });
  return c.json({ tasks, total, page, pageSize, repositories, globalPause });
});

taskRoutes.post('/', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const body = createTaskRequestSchema.parse(await c.req.json());
  const db = getDb();

  if (body.deferStart && !body.repositoryId) {
    throw new HttpError(409, 'Task has no repository; cannot attach files');
  }

  if (body.repositoryId) {
    const repo = await db.query.repositories.findFirst({
      where: and(
        eq(schema.repositories.id, body.repositoryId),
        eq(schema.repositories.userId, userId),
      ),
      columns: { id: true, source: true, writable: true, storagePath: true },
    });
    if (!repo) throw new HttpError(404, 'Repository not found');
    if (body.deferStart && isReadOnlyLocalRepo(repo)) {
      throw new HttpError(409, 'Attachments are not supported for read-only local repositories');
    }
    if (body.deferStart && !repo.storagePath) {
      throw new HttpError(409, 'This repository is not ready for uploads yet');
    }
  }

  if (body.type === 'onboarding_upgrade') {
    if (!body.repositoryId) {
      throw new HttpError(400, 'onboarding_upgrade tasks require a repositoryId');
    }
    const repo = await db.query.repositories.findFirst({
      where: and(
        eq(schema.repositories.id, body.repositoryId),
        eq(schema.repositories.userId, userId),
      ),
      columns: {
        id: true,
        renderContext: true,
        source: true,
        status: true,
        storagePath: true,
        localPath: true,
        onboardedAt: true,
        onboardingResetAt: true,
      },
    });
    if (!repo) throw new HttpError(404, 'Repository not found');
    const admission = await upgradeAdmission(db, userId, repo);
    if (!admission.admitted) {
      throw new HttpError(409, upgradeRefusalMessage(admission, 'upgraded'));
    }
  }

  if (body.cliProviderId) {
    await loadUsableProvider(db, userId, body.cliProviderId, 'cliProviderId');
  }
  if (body.summaryCliProviderId) {
    await loadUsableProvider(db, userId, body.summaryCliProviderId, 'summaryCliProviderId');
  }

  const definition = await definitionForCreate(db, body.type, { locked: false, generic: true });
  if (definition.requiresRepository && !body.repositoryId) {
    throw new HttpError(400, `${body.type} tasks require a repositoryId`);
  }

  if (body.databaseSnapshotId && body.dbUploadId) {
    throw new HttpError(400, 'Select either a saved database or an uploaded dump');
  }

  if (
    body.databaseSnapshotId &&
    (!body.repositoryId || !acceptsSavedDatabase(body.type, definition.restoresDatabase))
  ) {
    throw new HttpError(
      400,
      'Saved databases require a workflow or Run app task with a repository',
    );
  }

  // Parent-task link (bug fixes only, one level). The chosen parent must be a
  // completed workflow task the user owns in the SAME repo. Flatten: if the pick
  // is itself a linked bug fix, link to ITS parent so the tree never exceeds one
  // level (see the tasks.parent_task_id schema note).
  let parentTaskId: string | null = null;
  if (body.parentTaskId) {
    if (body.type !== 'workflow' || !body.isBugFix) {
      throw new HttpError(400, 'parentTaskId is only allowed on bug-fix tasks');
    }
    if (!body.repositoryId) {
      throw new HttpError(400, 'parentTaskId requires a repositoryId');
    }
    const parent = await db.query.tasks.findFirst({
      where: and(
        eq(schema.tasks.id, body.parentTaskId),
        eq(schema.tasks.userId, userId),
        eq(schema.tasks.repositoryId, body.repositoryId),
        eq(schema.tasks.type, 'workflow'),
        eq(schema.tasks.status, 'completed'),
      ),
      columns: { id: true, parentTaskId: true },
    });
    if (!parent) {
      throw new HttpError(
        404,
        'Parent task not found (must be a completed task in this repository)',
      );
    }
    parentTaskId = parent.parentTaskId ?? parent.id;
  }

  // A plan node can only seed a task in ITS OWN repository — the link is what
  // later flips a node green, and a cross-repo link would green the wrong plan.
  // taskable/version ride the same read: creating a task from a node is the
  // definitional "this is a unit of work" signal, and the flag write below
  // needs the version for the optimistic-concurrency check.
  const planLinks = resolvePlanNodeLinks(body);
  let planNodes: { id: string; taskable: boolean; version: number }[] = [];
  if (planLinks) {
    if (!body.repositoryId) {
      throw new HttpError(400, 'planNodeId / planNodeIds requires a repositoryId');
    }
    if (planLinks.nodeIds.length > PLAN_TASK_MAX_NODES) {
      throw new HttpError(
        400,
        `A task can serve at most ${PLAN_TASK_MAX_NODES} plan nodes; this names ${planLinks.nodeIds.length}.`,
      );
    }
    planNodes = await db.query.planNodes.findMany({
      where: and(
        inArray(schema.planNodes.id, planLinks.nodeIds),
        eq(schema.planNodes.repositoryId, body.repositoryId),
      ),
      columns: { id: true, taskable: true, version: true },
    });
    if (planNodes.length !== planLinks.nodeIds.length) {
      const found = new Set(planNodes.map((n) => n.id));
      const missing = planLinks.nodeIds.filter((id) => !found.has(id));
      throw new HttpError(
        404,
        `Plan node${missing.length === 1 ? '' : 's'} not found in this repository: ${missing.join(', ')}`,
      );
    }

    // Enforced HERE, not only in the plan UI: the canvas is one caller of this
    // endpoint and a link can be typed by hand. The whole repository's nodes and
    // edges are loaded because blocking is a function of the roll-up as well as
    // the edges — a prerequisite whose own row says `done` is not settled while
    // a child of it is outstanding — and this runs only when a plan node was
    // named.
    //
    // `implements` ONLY. A `touched` link says this task delivers a SLICE of the
    // node, which is not the same claim as starting it, and refusing on that
    // reading would turn one wrong-direction edge into a subtree nobody can work
    // near. The blockers are still reported to the caller, which is the same
    // bargain the node panel's `ancestorBlockers` banner strikes: say what is in
    // the way, do not stand in it.
    if (planLinks.role === 'implements' && !body.overrideBlocked) {
      const [skeletons, edges] = await Promise.all([
        loadPlanSkeletons(db, body.repositoryId),
        loadPlanEdges(db, body.repositoryId),
      ]);
      // A prerequisite this same task also delivers is not something it waits
      // for — it is the first thing it builds, and the DAG planner puts it in an
      // earlier level for exactly that reason.
      const blocked = blockersOutsideSet(computePlanSequence(skeletons, edges), planLinks.nodeIds);
      if (blocked.length > 0) {
        const titleById = new Map(skeletons.map((s) => [s.id, s.title]));
        const detail = blocked
          .map(
            (b) =>
              `"${titleById.get(b.nodeId) ?? b.nodeId}" is waiting on ${b.blockers
                .map((x) => `#${x.sequence} "${x.title}"`)
                .join(', ')}`,
          )
          .join('; ');
        throw new HttpError(
          409,
          `${detail}. Finish those first, drop the dependency, or start it anyway.`,
          'plan_node_blocked',
        );
      }
    }
  }

  const metadata: Record<string, unknown> = {};
  if (body.isBugFix) metadata.category = 'bugfix';
  if (body.fromPlanChat) metadata.fromPlanChat = true;
  if (body.feature) metadata.feature = body.feature;
  if (body.affectedClients?.length) metadata.affectedClients = body.affectedClients;
  if (definition.repoOptional) metadata.anchorRepositoryId = body.repositoryId ?? null;

  const insertTask = async (handle: typeof db | DbTx) => {
    if (body.dbUploadId) {
      // FOR SHARE: the upload reaper's claim of this dump waits for this transaction, or has already
      // committed and is what this read returns.
      const [dump] = await handle
        .select({ status: schema.dbUploads.status })
        .from(schema.dbUploads)
        .where(and(eq(schema.dbUploads.id, body.dbUploadId), eq(schema.dbUploads.userId, userId)))
        .for('share');
      if (!dump) throw new HttpError(404, 'DB dump upload not found');
      if (dump.status !== 'complete') {
        throw new HttpError(409, `DB dump upload is ${dump.status}, not complete`);
      }
    }
    const locked = await definitionForCreate(handle, body.type, { generic: true, locked: true });
    // The lock and database decisions above came from the preflight read; refuse if an edit changed them since.
    if (
      locked.takesRootLock !== definition.takesRootLock ||
      locked.pinsDatabase !== definition.pinsDatabase ||
      locked.restoresDatabase !== definition.restoresDatabase ||
      locked.requiresRepository !== definition.requiresRepository ||
      locked.repoOptional !== definition.repoOptional
    ) {
      throw new HttpError(
        409,
        'The task type changed while this task was being created; try again',
      );
    }
    const { runListSnapshot, customSteps, preAnswers, stepLoopLimits, simplifyCode } = locked;
    // The locked definition is configuration; this is its copy into new task state.
    const normalizedPreAnswers = preAnswers ? { ...preAnswers } : preAnswers;
    for (const [stepId, values] of Object.entries(preAnswers ?? {})) {
      const normalized = normalizeStepFormValues(stepId, values);
      if (!normalized.success) throw new HttpError(400, normalized.issues.join('; '));
      normalizedPreAnswers![stepId] = normalized.data;
    }
    const integrationAdmission = await admitTaskIntegrations(handle, {
      userId,
      repositoryId: body.repositoryId ?? null,
      definition: locked,
      choices: body.integrationChoices ?? [],
    });
    if (
      body.cliProviderId &&
      body.summaryCliProviderId &&
      body.cliProviderId !== body.summaryCliProviderId
    ) {
      // The insert's two foreign-key checks take these row locks in constraint order. Taking them here
      // in id order matches the id-order lockers of provider rows, and the checks then find them held.
      // A missing row is not refused here: the insert's own foreign-key check reports it.
      await handle
        .select({ id: schema.cliProviders.id })
        .from(schema.cliProviders)
        .where(inArray(schema.cliProviders.id, [body.cliProviderId, body.summaryCliProviderId]))
        .orderBy(schema.cliProviders.id)
        .for('key share');
    }
    const rows = await handle
      .insert(schema.tasks)
      .values({
        userId,
        type: body.type,
        ...taskBudgetSnapshot(userId, body.budget),
        title: body.title,
        description: body.description ?? null,
        repositoryId: body.repositoryId ?? null,
        parentTaskId,
        cliProviderId: body.cliProviderId ?? null,
        summaryCliProviderId: body.summaryCliProviderId ?? null,
        summaryLlmEnabled: body.summaryLlmEnabled ?? true,
        summaryCliChoiceAt:
          body.summaryCliProviderId !== undefined || body.summaryLlmEnabled !== undefined
            ? new Date()
            : null,
        // Presence, not value: naming the field states a choice, and an explicit null
        // ("none" / "inherit") is exactly the choice the FK column cannot express. The
        // New Task form always names all three; every other task spawner names none.
        cliChoiceRecorded: body.cliProviderId !== undefined,
        summaryCliChoiceRecorded:
          body.summaryCliProviderId !== undefined || body.summaryLlmEnabled !== undefined,
        dbUploadId: body.dbUploadId ?? null,
        simplifyCode: simplifyCode || (body.simplifyCode ?? false),
        adversarialQaLevel:
          body.adversarialQaLevel && body.adversarialQaLevel !== 'none'
            ? body.adversarialQaLevel
            : null,
        broadAudit: body.broadAudit ?? true,
        memoryLimitMb: body.resourceLimits?.memoryLimitMb ?? null,
        cpuLimitMilli: body.resourceLimits?.cpuLimitMilli ?? null,
        stepLoopLimits: { ...stepLoopLimits, ...body.stepLoopLimits },
        preAnswers: normalizedPreAnswers,
        autoContinue: body.autoContinue ?? true,
        ignoreSavedStepClis: body.ignoreSavedStepClis ?? false,
        metadata: Object.keys(metadata).length > 0 ? metadata : null,
        estimatedTimeHours: body.estimatedTimeHours ?? null,
        runListSnapshot,
        dataEdgePlan: locked.dataEdgePlan ?? null,
        executionContract: locked.executionContract ?? null,
        derivedRunPlan: locked.derivedRunPlan
          ? {
              ...locked.derivedRunPlan,
              integrationAdmissions: integrationAdmission.categoryModules,
            }
          : null,
        customSteps,
        status: 'created',
        expectedAttachmentCount: body.deferStart ? (body.expectedAttachmentCount ?? null) : null,
      })
      .returning();
    const created = rows[0];
    if (created)
      await recordTaskModuleAdmissions(handle, created.id, integrationAdmission.moduleIds);
    const integrationPicks = integrationAdmission.picks;
    if (created && integrationPicks.length > 0) {
      await handle
        .insert(schema.taskIntegrationChoices)
        .values(integrationPicks.map((pick) => ({ taskId: created.id, ...pick })));
      for (const pick of integrationPicks)
        await appendTaskEvent(handle, created.id, null, 'task.integration_choice_changed', {
          ...pick,
          remembered: false,
          by: userId,
        });
    }
    return rows;
  };
  const firstRow = (rows: (typeof schema.tasks.$inferSelect)[]) => {
    const [row] = rows;
    if (!row) throw new HttpError(500, 'Failed to create task');
    return row;
  };
  // Every write after the insert that can fail, before the task is `queued`. An upgrade takes them
  // inside its insert's transaction: a `created` one left behind would block the repository's next
  // upgrade and rollback, and nothing starts or ends a `created` task.
  const pinDatabase = async (
    handle: typeof db | DbTx,
    created: typeof schema.tasks.$inferSelect,
  ) => {
    if (created.type === 'workflow' || created.type === 'run_app' || definition.pinsDatabase) {
      try {
        await initializeTaskDatabaseState(handle, created, {
          sourceSnapshotId: body.databaseSnapshotId,
        });
      } catch (err) {
        if (err instanceof DatabaseSnapshotUnavailableError) throw new HttpError(409, err.message);
        if (isLockNotAvailable(err)) throw new HttpError(409, REPOSITORY_BUSY);
        throw err;
      }
    }
  };
  const settle = async (handle: typeof db | DbTx, created: typeof schema.tasks.$inferSelect) => {
    if (planLinks && planNodes.length > 0) {
      await handle
        .insert(schema.planNodeTasks)
        .values(planNodes.map((n) => ({ nodeId: n.id, taskId: created.id, role: planLinks.role })))
        .onConflictDoNothing();
    }
    await appendTaskEvent(handle, created.id, null, 'task.created', { userId });
    return body.deferStart ? undefined : markQueuedForStart(handle, created.id);
  };
  let task: typeof schema.tasks.$inferSelect;
  let queued: typeof schema.tasks.$inferSelect | undefined;
  if (body.type === 'onboarding_upgrade') {
    ({ task, queued } = await insertUpgradeTask(
      db,
      userId,
      body.repositoryId!,
      'upgraded',
      async (tx) => {
        const row = firstRow(await insertTask(tx));
        return { task: row, queued: await settle(tx, row) };
      },
    ));
  } else if (body.type === 'onboarding' && body.repositoryId) {
    // Two onboarding runs on one repository write the same `.claude/` files, the same KB and
    // the same scope list, and an upgrade beside one rewrites them, so the check shares the
    // upgrade's lock. A workflow or run_app task on a repo mid-onboarding stays the caller's call.
    const repositoryId = body.repositoryId;
    ({ task, queued } = await withRepositoryTaskLock(db, repositoryId, async (tx) => {
      const liveId = await liveOnboardingTaskId(tx, userId, repositoryId);
      if (liveId) {
        throw new HttpError(409, liveOnboardingMessage(liveId));
      }
      await refuseBesideLiveUpgrade(tx, repositoryId);
      const row = firstRow(await insertTask(tx));
      return { task: row, queued: await settle(tx, row) };
    }));
  } else {
    const create = async (tx: DbTx) => {
      const row = firstRow(await insertTask(tx));
      await pinDatabase(tx, row);
      return { task: row, queued: await settle(tx, row) };
    };
    // A task that sets up a worktree writes into the repository root, so it is created under the
    // same lock a reset claims the root with: a live claim refuses it, and a later claim finds it
    // among the writers.
    ({ task, queued } =
      definition.takesRootLock && body.repositoryId
        ? await withRepositoryTaskLock(db, body.repositoryId, create)
        : await db.transaction(async (tx) => {
            await admitNewWork(tx);
            // Queuing takes this lock, and taken before the insert, as every holder does, it inverts no other.
            const lockedRepositoryId = body.repositoryId;
            if (lockedRepositoryId) {
              await boundedLockWait(
                tx,
                () => lockRepositoryTasksKey(tx, lockedRepositoryId),
                TASK_START_LOCK_TIMEOUT_MS,
              );
            }
            return create(tx);
          }));
  }

  // `implements` ONLY. Taskable means "one task could implement this", which is
  // the opposite of what a slice-link says — marking a 5,000-line container
  // taskable because something touched part of it would offer it as a unit of
  // work forever after. One patch rather than one per node: each is its own
  // transaction and its own mirror bump.
  if (planLinks?.role === 'implements' && planNodes.length > 0) {
    if (await markPlanNodesTaskable(db, planNodes, body.repositoryId!)) {
      await enqueuePlanMirrorRefresh(body.repositoryId!, userId);
    }
  }

  if (queued) await enqueueStart(task.id, userId);

  const {
    prRemoteUrl: _prRemoteUrl,
    dataEdgePlan: _dataEdgePlan,
    executionContract: _executionContract,
    ...responseTask
  } = queued ?? task;
  return c.json(
    {
      task: responseTask,
      ...(task.derivedRunPlan != null
        ? { warnings: derivedTaskWarnings(task.derivedRunPlan) }
        : {}),
    },
    201,
  );
});

// Read-only draft account resolution, registered before /:id.
taskRoutes.get('/integration-preview', async (c) => {
  const query = taskIntegrationPreviewQuerySchema.parse(c.req.query());
  let rawChoices: unknown = [];
  if (query.choices !== undefined) {
    try {
      rawChoices = JSON.parse(query.choices);
    } catch {
      throw new HttpError(400, 'Invalid integration choices');
    }
  }
  const choices = taskIntegrationChoicesSchema.parse(rawChoices);
  const userId = c.get('userId');
  const db = getDb();
  if (query.repositoryId) {
    const repo = await db.query.repositories.findFirst({
      where: and(
        eq(schema.repositories.id, query.repositoryId),
        eq(schema.repositories.userId, userId),
      ),
      columns: { id: true },
    });
    if (!repo) throw new HttpError(404, 'Repository not found');
  }
  const definition = await definitionForCreate(db, query.type, { locked: false, generic: true });
  return c.json(
    await taskIntegrationPreview(db, {
      userId,
      repositoryId: query.repositoryId ?? null,
      definition,
      choices,
    }),
  );
});

// Feature/area autocomplete: distinct `metadata.feature` values previously used
// on THIS repo, substring-matched (ilike) on the typed query. Scoped to the
// requesting user so it never leaks another owner's feature tags — repos are
// single-owner and the new-task form only lists the caller's repos, so this is
// also the only set that can actually "pair" in per-repo knowledge discovery.
// Min 2 chars (mirrors the client) so a 1-char query can't scan every task.
// Most-used first, then alphabetical. Registered before `/:id` so the literal
// path isn't captured as a task id.
taskRoutes.get('/feature-suggestions', async (c) => {
  const userId = c.get('userId');
  const repositoryId = repositoryIdQuery(c.req.query('repositoryId'));
  const q = c.req.query('q')?.trim();
  if (!repositoryId || !q || q.length < 2) return c.json({ suggestions: [] });
  const db = getDb();
  // NULL/missing feature → `NULL ilike ...` is NULL → row dropped; '' can't
  // contain a >=2-char substring → dropped. So the ilike alone excludes blanks.
  const featureExpr = sql<string>`${schema.tasks.metadata} ->> 'feature'`;
  const rows = await db
    .select({ feature: featureExpr })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.userId, userId),
        eq(schema.tasks.repositoryId, repositoryId),
        sql`${featureExpr} ilike ${`%${q}%`}`,
      ),
    )
    .groupBy(featureExpr)
    .orderBy(desc(sql`count(*)`), asc(featureExpr))
    .limit(10);
  return c.json({ suggestions: rows.map((r) => r.feature) });
});

// Preselect the New Task form's CLI dropdowns from this repo's history. Two
// different questions, so three answers:
//
//   cliProviderId — the provider this repo last actually RAN on (most recent
//     non-null cli_provider_id). The plan chat and the merge-conflict picker
//     render it as "the CLI that will run", so it must keep matching
//     resolveProvider's own fallback in routes/plan.ts. Unchanged.
//   cliChoice / summaryChoice — what the user last CHOSE in each dropdown.
//     Not the same thing: "(none)" and the summary dropdown's "(inherit)" are
//     choices a NULL FK cannot express, which is why neither used to survive to
//     the next task. cli_choice_recorded / summary_cli_choice_recorded carry that
//     bit. Ordering flag-first while the legacy predicate stays in the WHERE is
//     what lets rows written before those columns existed answer exactly as they
//     do today, so the columns need no backfill.
//
// User-scoped like its siblings. Static path — must stay ABOVE '/:id' so it is
// not captured as a task id. With no repositoryId it reads all of the user's tasks.
taskRoutes.get('/last-cli', async (c) => {
  const userId = c.get('userId');
  const repositoryId = repositoryIdQuery(c.req.query('repositoryId'));
  const db = getDb();
  const scope = repositoryId
    ? and(eq(schema.tasks.userId, userId), eq(schema.tasks.repositoryId, repositoryId))
    : eq(schema.tasks.userId, userId);
  const [lastRun, cliChoice, summaryChoice] = await Promise.all([
    db.query.tasks.findFirst({
      where: and(scope, isNotNull(schema.tasks.cliProviderId)),
      orderBy: [desc(schema.tasks.createdAt)],
      columns: { cliProviderId: true },
    }),
    db.query.tasks.findFirst({
      where: and(
        scope,
        or(eq(schema.tasks.cliChoiceRecorded, true), isNotNull(schema.tasks.cliProviderId)),
      ),
      orderBy: [desc(schema.tasks.cliChoiceRecorded), desc(schema.tasks.createdAt)],
      columns: { cliProviderId: true },
    }),
    db.query.tasks.findFirst({
      where: and(
        scope,
        or(
          eq(schema.tasks.summaryCliChoiceRecorded, true),
          isNotNull(schema.tasks.summaryCliProviderId),
          eq(schema.tasks.summaryLlmEnabled, false),
        ),
      ),
      // Ordered by when the choice was STATED, not when the task was created, so repointing
      // an older task's recap becomes this repo's latest choice. `coalesce` is what makes it
      // deploy without a backfill: every row written before the column answers on created_at
      // exactly as it did.
      orderBy: [
        desc(schema.tasks.summaryCliChoiceRecorded),
        desc(sql`coalesce(${schema.tasks.summaryCliChoiceAt}, ${schema.tasks.createdAt})`),
      ],
      columns: { summaryCliProviderId: true, summaryLlmEnabled: true },
    }),
  ]);
  const rememberedIds = [
    ...new Set(
      [
        lastRun?.cliProviderId,
        cliChoice?.cliProviderId,
        summaryChoice?.summaryCliProviderId,
      ].filter((id): id is string => !!id),
    ),
  ];
  const nativeIds = new Set<string>();
  for (const id of rememberedIds) {
    const provider = await db.query.cliProviders.findFirst({
      where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
      columns: { name: true },
    });
    if (provider?.name === 'muse-code') nativeIds.add(id);
  }
  const museAllowed = nativeIds.size === 0 || (await museCodeGateOpen(userId));
  const remembered = (id: string | null | undefined) =>
    id && (museAllowed || !nativeIds.has(id)) ? id : null;
  return c.json({
    cliProviderId: remembered(lastRun?.cliProviderId),
    cliChoice: cliChoice ? { providerId: remembered(cliChoice.cliProviderId) } : null,
    summaryChoice: summaryChoice
      ? {
          providerId: remembered(summaryChoice.summaryCliProviderId),
          llmEnabled: summaryChoice.summaryLlmEnabled,
        }
      : null,
  });
});

// Per-repo estimation-accuracy dashboard (task-time estimation v2.4). Completed workflow
// tasks that carry an AI estimate are paired with their MEASURED actual effort
// (computeTaskTiming), and the shared aggregator derives per-task error + the repo-level
// Median error / median bias / over-under split. Empty until tasks complete through 00b-estimate.
// Static path — must stay ABOVE '/:id' so it is not captured as an id.
taskRoutes.get('/estimation-accuracy', async (c) => {
  const userId = c.get('userId');
  const repositoryId = repositoryIdQuery(c.req.query('repositoryId'));
  if (!repositoryId) throw new HttpError(400, 'repositoryId is required');
  const db = getDb();

  const rows = await db.query.tasks.findMany({
    where: and(
      eq(schema.tasks.userId, userId),
      eq(schema.tasks.repositoryId, repositoryId),
      eq(schema.tasks.type, 'workflow'),
      eq(schema.tasks.status, 'completed'),
      isNotNull(schema.tasks.aiEstimatedTimeHours),
    ),
    orderBy: [desc(schema.tasks.completedAt)],
    columns: {
      id: true,
      title: true,
      completedAt: true,
      aiEstimatedTimeHours: true,
      estimatedTimeHours: true,
    },
  });

  const taskIds = rows.map((r) => r.id);
  const recorded = recordedEstimateHours(
    taskIds.length
      ? await db.query.taskEvents.findMany({
          where: and(
            inArray(schema.taskEvents.taskId, taskIds),
            eq(schema.taskEvents.eventType, ESTIMATE_RECORDED_EVENT),
          ),
          columns: { taskId: true, payload: true, createdAt: true },
        })
      : [],
  );
  const stepRows = taskIds.length
    ? await db
        .select({
          taskId: schema.taskSteps.taskId,
          startedAt: schema.taskSteps.startedAt,
          endedAt: schema.taskSteps.endedAt,
          idleMs: schema.taskSteps.idleMs,
          userActiveMs: schema.taskSteps.userActiveMs,
          waitingStartedAt: schema.taskSteps.waitingStartedAt,
          status: schema.taskSteps.status,
          carriedWorkMs: schema.taskSteps.carriedWorkMs,
          carriedIdleMs: schema.taskSteps.carriedIdleMs,
          carriedUserActiveMs: schema.taskSteps.carriedUserActiveMs,
        })
        .from(schema.taskSteps)
        .where(inArray(schema.taskSteps.taskId, taskIds))
    : [];
  const stepsByTask = new Map<string, (typeof stepRows)[number][]>();
  for (const s of stepRows) {
    const list = stepsByTask.get(s.taskId);
    if (list) list.push(s);
    else stepsByTask.set(s.taskId, [s]);
  }

  const now = Date.now();
  const data = rows.map((t) => {
    // Cap at the task's completion instant — same reason as the listing above. This feeds the
    // estimation-accuracy report, so an uncapped open step inflates "actual" hours and biases
    // the effort learner against its own past estimates.
    const endMs = t.completedAt ? t.completedAt.getTime() : now;
    const { workMs, userActiveMs } = computeTaskTiming(stepsByTask.get(t.id) ?? [], endMs);
    return {
      taskId: t.id,
      title: t.title,
      completedAt: t.completedAt ? t.completedAt.toISOString() : null,
      aiEstimatedHours: recorded.get(t.id) ?? t.aiEstimatedTimeHours ?? 0,
      confirmedHours: t.estimatedTimeHours ?? null,
      actualHours: Math.round(((workMs + userActiveMs) / 3_600_000) * 100) / 100,
    };
  });
  return c.json(buildEstimationAccuracy(data));
});

taskRoutes.get('/:id/ports', async (c) => {
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, c.req.param('id')), eq(schema.tasks.userId, c.get('userId'))),
    columns: {
      id: true,
      type: true,
      runListSnapshot: true,
      derivedRunPlan: true,
      dataEdgePlan: true,
      executionPath: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  let runListStrategy: string | undefined;
  if (
    task.derivedRunPlan == null &&
    !new Set<string>(schema.workflowTypeEnum.enumValues).has(task.type)
  ) {
    const definition = await db.query.taskTypeDefinitions.findFirst({
      where: eq(schema.taskTypeDefinitions.slug, task.type),
      columns: { runListStrategy: true },
    });
    runListStrategy = definition?.runListStrategy;
  }
  const steps = await db
    .select({ stepId: schema.taskSteps.stepId, title: schema.taskSteps.title })
    .from(schema.taskSteps)
    .where(eq(schema.taskSteps.taskId, task.id))
    .orderBy(
      asc(schema.taskSteps.round),
      asc(schema.taskSteps.runSeq),
      asc(schema.taskSteps.createdAt),
      asc(schema.taskSteps.stepIndex),
    );
  return c.json(projectTaskPorts({ ...task, runListStrategy }, steps));
});

taskRoutes.get('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    with: { repository: { columns: TASK_REPOSITORY_COLUMNS } },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const rawStepRows = await db
    .select()
    .from(schema.taskSteps)
    .where(eq(schema.taskSteps.taskId, id))
    // Run-list order: sort by run_seq (the step's position in buildRunList, stamped by
    // the worker), monotonic with true run order even for steps reused across task types
    // (the env_replicate prelude in a workflow, run_app's choose-view/env steps) or
    // inserted mid-pipeline on a resumed task — cases where createdAt (created out of run
    // order) and stepIndex alone (global offset, not run-monotonic for reused steps) both
    // misorder. round is primary so a fix loop's round-N rows (same step, higher round)
    // stay grouped after round 0. Legacy rows with null run_seq fall back to createdAt
    // (Postgres sorts NULLs last on ASC); stepIndex is the final tiebreak.
    .orderBy(
      asc(schema.taskSteps.round),
      asc(schema.taskSteps.runSeq),
      asc(schema.taskSteps.createdAt),
      asc(schema.taskSteps.stepIndex),
    );
  const stepRows = await withClaimParkStates(db, rawStepRows);
  const flags = await loadTaskStepFlags(db, task);
  const enriched = await enrichStepsWithCliPreferences(
    db,
    flags,
    userId,
    stepRows,
    id,
    task.ignoreSavedStepClis,
  );
  const pending = await pendingDatabaseRestore(db, task.id);
  const workspaceGone = !!pending && (await taskWorkspaceGone(db, task.id, userId));
  const target = restoreTarget(
    task,
    stepRows.find((row) => row.stepId === task.currentStepId && row.round === task.currentRound),
  );
  const withSkip = await enrichStepsWithSkipFlag(db, flags, id, enriched, pending ?? null);
  const withStats = await enrichStepsWithCliStats(db, id, withSkip);
  const withActiveRole = await enrichStepsWithActiveRole(db, flags, id, withStats);
  const withAgentCounts = await enrichStepsWithAgentCounts(db, id, withActiveRole);
  const steps = await projectTaskStepOutputRoles(
    db,
    task,
    enrichStepsWithCliUsage(flags, withAgentCounts),
  );
  const active = await findActiveCliInvocation(db, id);
  const providerBreakdown = await sumTaskProviderBreakdown(db, id);
  const budgetLimits = {
    tokenLimit: task.budgetTokenLimit ?? null,
    costLimitUsd: task.budgetCostLimitUsd ?? null,
  };
  let budget = null;
  try {
    const budgetUsage = await loadTaskBudgetUsage(db, id);
    budget = {
      ...budgetLimits,
      ...budgetUsage,
      totalTokens: Number.isFinite(budgetUsage.totalTokens) ? budgetUsage.totalTokens : null,
      ...evaluateTaskBudget(budgetLimits, budgetUsage),
      parkedAt: ['completed', 'cancelled', 'failed'].includes(task.status)
        ? null
        : (task.budgetParkedAt ?? null),
    };
  } catch (err) {
    logger.warn(
      { err, taskId: id, error: safeErrorMessage(err) },
      'task budget unavailable (non-fatal)',
    );
  }
  // Costs are stored in USD (what every vendor bills); this is the rate the UI formats
  // them at, dated on the task so a finished task keeps reporting the same figure.
  const displayCurrencyRaw = await configService.get(CONFIG_KEYS.COST_DISPLAY_CURRENCY);
  const costDisplay = await resolveCostDisplay(
    db,
    isDisplayCurrency(displayCurrencyRaw) ? displayCurrencyRaw : 'USD',
    task.completedAt ?? task.createdAt ?? null,
  );
  // Parent + linked bug fixes (one level; see tasks.parent_task_id). Both scoped
  // to the owner. parentTask is null unless this task is itself a linked bug fix.
  const parentTask = task.parentTaskId
    ? ((await db.query.tasks.findFirst({
        where: and(eq(schema.tasks.id, task.parentTaskId), eq(schema.tasks.userId, userId)),
        columns: { id: true, title: true, status: true },
      })) ?? null)
    : null;
  const childTasks = await db.query.tasks.findMany({
    where: and(eq(schema.tasks.parentTaskId, id), eq(schema.tasks.userId, userId)),
    columns: { id: true, title: true, status: true, createdAt: true },
    orderBy: [desc(schema.tasks.createdAt)],
  });
  const globalPause = await configService.getBoolean(CONFIG_KEYS.GLOBAL_PAUSE, false);
  const typeLabels = await loadTaskTypeLabels(db, [task.type]);
  const adminPausedIds = await findAdminPausedTaskIds(db, task.pausedAt ? [id] : []);
  // Pins feed flags and warnings, but the page never reads their full bodies.
  const warnings = task.derivedRunPlan != null ? derivedTaskWarnings(task.derivedRunPlan) : null;
  const {
    prRemoteUrl: _prRemoteUrl,
    customSteps: _pinned,
    derivedRunPlan: _plan,
    dataEdgePlan: _edges,
    executionContract: _execution,
    ...taskFields
  } = task;
  let malformedComposedPin = false;
  const composedIds = task.envTemplateId
    ? (
        await loadComposedProviderSets(db, [id], () => {
          malformedComposedPin = true;
        })
      ).get(id)
    : undefined;
  // Read-only CLI views retain their raw fallback, while known contract-2 pickers must
  // still carry the writer's conservative restrictions when image metadata is unreadable.
  const pickerComposedIds = malformedComposedPin ? [] : composedIds;
  const providerRows =
    task.cliProviderId === null || pickerComposedIds !== undefined
      ? await db
          .select({
            id: schema.cliProviders.id,
            name: schema.cliProviders.name,
            label: schema.cliProviders.label,
            enabled: schema.cliProviders.enabled,
            createdAt: schema.cliProviders.createdAt,
          })
          .from(schema.cliProviders)
          .where(eq(schema.cliProviders.userId, userId))
      : [];
  const preferred = resolvePreferredProvider({
    providers: providerRows,
    preferredProviderId: task.cliProviderId,
    composedLspProviderIds: composedIds,
  });
  const allowed = composedLspAllowedSet(providerRows, composedIds);
  const effectiveCliProviderId =
    preferred.kind === 'locked'
      ? null
      : preferred.kind === 'disabled'
        ? preferred.provider.id
        : resolveTaskCliProviderId(
            preferred.providerId,
            allowed ? providerRows.filter((p) => allowed.has(p.id)) : providerRows,
            await museCodeGateOpen(userId),
          );
  const cliProviderRestrictions = composedLspProviderRestrictions({
    taskCliProviderId: task.cliProviderId,
    providers: providerRows,
    composedProviderIds: pickerComposedIds,
  });
  const taskWithActive = {
    ...taskFields,
    effectiveCliProviderId,
    ...(cliProviderRestrictions === undefined ? {} : { cliProviderRestrictions }),
    typeLabel: typeLabels.get(task.type) ?? null,
    pausedByAdmin: adminPausedIds.has(id),
    pauseLocked: adminPauseLocks(adminPausedIds.has(id), c.get('userRole')),
    activeCliInvocationId: active?.id ?? null,
    activeCliStepId: active?.taskStepId ?? null,
    // Same derivation as the listing, over the rows already fetched above, so the header badge
    // and the list badge can never disagree.
    slotWait: isTaskDead(task)
      ? null
      : deriveSlotWait({
          taskStatus: task.status,
          currentStepId: task.currentStepId,
          currentRound: task.currentRound,
          steps: stepRows,
          queuedInvocationStepRowIds: await findQueuedInvocationStepIds(db, [id]),
          paused: task.pausedAt !== null || !!task.budgetParkedAt || globalPause,
          nowMs: Date.now(),
        }),
    // Same helper the listing uses, over the already-ordered rows above, so the header
    // badge and the list badge render one identical string.
    currentStepLabel: currentStepLabel(stepRows, task.currentStepId, task.currentRound, flags),
  };
  // CLI steps the run has not reached yet. They have no task_steps row, so no card and no
  // CLI picker — and a step that never pauses before dispatching had no window at all in
  // which to choose one. The CLIs tab renders these; the preference lands on this task
  // because the worker resolves it at dispatch.
  const upcomingCliSteps = await buildUpcomingCliSteps(
    db,
    flags,
    userId,
    id,
    task.type,
    stepRows.map((s) => s.stepId),
    task.ignoreSavedStepClis,
    task.runListSnapshot,
    task.currentRound,
  );
  const callCounts = await loadLoggedCallCount(db, id);
  let testChecks = summarizeTestChecks([]);
  try {
    testChecks = summarizeTestChecks(
      await db
        .select({
          taskId: schema.taskCheckRuns.taskId,
          slot: schema.taskCheckRuns.slot,
          outcome: schema.taskCheckRuns.outcome,
          startedAt: schema.taskCheckRuns.startedAt,
          endedAt: schema.taskCheckRuns.endedAt,
        })
        .from(schema.taskCheckRuns)
        .where(and(eq(schema.taskCheckRuns.taskId, id), eq(schema.taskCheckRuns.slot, 'test'))),
    );
  } catch (err) {
    logger.warn({ err, taskId: id }, 'task check summary unavailable (non-fatal)');
  }

  return c.json({
    task: taskWithActive,
    pendingRestore: pending
      ? {
          ...pending,
          refusal: await latestRestoreRefusal(db, task.id, pending.obligationId),
          snapshot: pending.probeOnly ? null : pending.snapshot,
          rename: isRenameBackup(task.id, pending.snapshot),
          discardOnly: discardOnly(task.status) || workspaceGone,
          workspaceGone,
          canKeepLive:
            !!target &&
            !workspaceGone &&
            !discardOnly(task.status) &&
            canKeepLive(task.id, pending),
          failed: task.status === 'failed',
          canResolve:
            !!target &&
            ((!workspaceGone && !discardOnly(task.status)) ||
              isRenameBackup(task.id, pending.snapshot)),
          stepRowId: target?.stepRowId ?? null,
        }
      : null,
    ...(warnings !== null ? { warnings } : {}),
    testChecks,
    dead: await loadTaskDead(db, task),
    stop: await loadTaskStop(db, task),
    steps,
    upcomingCliSteps,
    providerBreakdown,
    budget,
    loggedCallCount: callCounts.logged,
    runningCallCount: callCounts.running,
    finishedRunsRevision: await loadFinishedRunsRevision(db, id),
    costDisplay,
    parentTask,
    childTasks,
    globalPause,
  });
});

taskRoutes.patch('/:id/budget', async (c) => {
  const patch = taskBudgetPatchSchema.parse(await c.req.json());
  const db = getDb();
  const where = and(
    eq(schema.tasks.id, c.req.param('id')),
    eq(schema.tasks.userId, c.get('userId')),
  );
  const current = await db.query.tasks.findFirst({
    where,
    columns: { budgetTokenLimit: true, budgetCostLimitUsd: true },
  });
  if (!current) throw new HttpError(404, 'Task not found');
  // A literal set (no spreads) so the revive-write ratchet can see that no status is written; an
  // omitted dimension keeps its current value. Two concurrent edits by the owner may race (last
  // write wins per row), which a single-owner settings edit tolerates.
  const rows = await db
    .update(schema.tasks)
    .set({
      budgetTokenLimit:
        patch.tokenLimit === undefined ? current.budgetTokenLimit : patch.tokenLimit,
      budgetCostLimitUsd:
        patch.costLimitUsd === undefined ? current.budgetCostLimitUsd : patch.costLimitUsd,
      updatedAt: new Date(),
    })
    .where(where)
    .returning({
      tokenLimit: schema.tasks.budgetTokenLimit,
      costLimitUsd: schema.tasks.budgetCostLimitUsd,
    });
  if (!rows[0]) throw new HttpError(404, 'Task not found');
  return c.json(rows[0]);
});

taskRoutes.patch('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = renameTaskRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: {
      id: true,
      status: true,
      currentStepId: true,
      currentRound: true,
      deadAt: true,
      executionContract: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  const patch: Partial<typeof schema.tasks.$inferInsert> = {};
  if (body.title !== undefined) patch.title = body.title;
  if (body.autoContinue !== undefined) patch.autoContinue = body.autoContinue;

  const updated = await db.transaction(async (tx) => {
    // RETURNING reads the pointer and epoch under the toggle's own row lock. A Retry
    // before this write is observed; one after commit makes the queued wakeup stale.
    const rows = await tx
      .update(schema.tasks)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.tasks.id, id))
      .returning();
    const toggled = rows[0];
    if (
      body.autoContinue === true &&
      toggled?.status === 'waiting_user' &&
      toggled.currentStepId &&
      !isTaskDead(toggled)
    )
      assertExecutionContractUsable(toggled.executionContract);
    return rows;
  });
  const toggled = updated[0];

  if (body.title !== undefined) {
    await appendTaskEvent(db, id, null, 'task.renamed', { title: body.title, by: userId });
  }
  if (body.autoContinue !== undefined) {
    await appendTaskEvent(db, id, null, 'task.auto_continue_changed', {
      autoContinue: body.autoContinue,
      by: userId,
    });
    // Flipping auto-continue ON while the task waits on a form gives the
    // runner a chance to auto-pass it (pre-answered or zero-field steps);
    // a step that still needs input just re-enters waiting_form.
    if (
      body.autoContinue === true &&
      toggled?.status === 'waiting_user' &&
      toggled.currentStepId &&
      !isTaskDead(toggled)
    ) {
      await addOrRefuse(
        () =>
          getTaskQueue().add(
            TASK_JOB_NAMES.ADVANCE_STEP,
            {
              taskId: id,
              userId,
              stepId: toggled.currentStepId,
              round: toggled.currentRound,
              epoch: toggled.orchestrationEpoch,
            } as TaskJobPayload,
            {
              attempts: 3,
              backoff: { type: 'exponential', delay: 5000 },
              removeOnComplete: 100,
              removeOnFail: 100,
            },
          ),
        'auto-continue advance',
        { taskId: id },
      );
    }
  }

  const responseTask =
    updated[0] &&
    (({
      prRemoteUrl: _prRemoteUrl,
      dataEdgePlan: _dataEdgePlan,
      executionContract: _executionContract,
      ...row
    }) => row)(updated[0]);
  return c.json({ task: responseTask });
});

taskRoutes.post('/:id/action', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = taskActionRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
  });
  if (!task) throw new HttpError(404, 'Task not found');

  switch (body.action) {
    case 'start': {
      await assertNewWorkAllowed();
      refuseDeadTask(task);
      // The second half of a two-phase create (POST /plan/build or POST /tasks with
      // `deferStart`): the row was made unstarted so the caller could upload
      // attachments, and this enqueues it once they landed.
      //
      // Idempotent by construction. With a recorded count, the repository key
      // and task row FOR UPDATE serialize the status re-read, original-upload
      // count and claim in one transaction. A repeat returns before counting,
      // with or without confirmation. The UPDATE claims `created` atomically
      // for unrecorded counts too, so only one click enqueues START.
      const started = await db
        .transaction(async (tx) => {
          await admitNewWork(tx);
          return markQueuedForStart(tx, id, body.confirmMissingAttachments);
        })
        .catch((err: unknown) => {
          if (err instanceof MissingTaskAttachmentsError) return err;
          throw err;
        });
      if (started instanceof MissingTaskAttachmentsError) {
        return c.json(
          {
            error: started.message,
            code: 'task_attachments_missing',
            landed: started.landed,
            expected: started.expected,
          },
          409,
        );
      }
      if (!started) {
        const current = await db.query.tasks.findFirst({
          where: eq(schema.tasks.id, id),
          columns: { status: true },
        });
        if (!current) throw new HttpError(404, 'Task not found');
        return c.json({ ok: true, started: false, status: current.status });
      }
      await appendTaskEvent(db, id, null, 'task.started', { by: userId });
      await enqueueStart(id, userId);
      return c.json({ ok: true, started: true, status: 'queued' });
    }
    case 'cancel': {
      if (task.status === 'completed' || task.status === 'cancelled') {
        return c.json({ ok: true, status: task.status });
      }
      // Stop any still-running CLI first (supersede its invocation) so the dying
      // cli-exec job's resume is a no-op and can't clobber `cancelled` back to
      // `failed` — otherwise Cancel needs two clicks. Then cancel + enqueue the
      // full teardown job (tears down the DDEV/app runtime too).
      await stopActiveCliInvocations(db, id, { failTask: false });
      // The status read above is stale by now: the stop waited on the task's rows, and a completion
      // or another cancel may have ended the task meanwhile, so it is decided again under the locks.
      const result = await db.transaction((tx) => cancelTaskIfOpen(tx, id, { by: userId }));
      if (!result.cancelled) return c.json({ ok: true, status: result.status });
      // The cancel transaction ended the pause; retain the administrator-resume audit.
      if (result.clearedPause) await auditCancelledTaskPause(db, id, userId, task.userId);
      await enqueueCancelJob(id, userId);
      return c.json({ ok: true, status: 'cancelled' });
    }
    case 'retry': {
      await assertNewWorkAllowed();
      refuseDeadTask(task);
      if (task.status !== 'failed') {
        throw new HttpError(409, `Cannot retry task in status ${task.status}`);
      }
      assertExecutionContractUsable(task.executionContract);
      // Retry lifts only the hold it read, and never an administrator's; it still revives the task,
      // since a refusal would leave its owner nothing to do until an administrator acts.
      const liftPause = task.pausedAt
        ? { read: task.pausedAt, role: c.get('userRole'), actorUserId: userId }
        : undefined;
      // A task that stopped on a step re-runs that step. START replays the task from its first
      // step, which only a task that never reached one still needs.
      const [target] = task.currentStepId
        ? await db
            .select()
            .from(schema.taskSteps)
            .where(
              and(
                eq(schema.taskSteps.taskId, id),
                eq(schema.taskSteps.stepId, task.currentStepId),
                eq(schema.taskSteps.round, task.currentRound),
              ),
            )
            .limit(1)
        : [];
      if (target) {
        const result = await retryTaskAtStep(db, id, userId, target, { liftPause });
        return c.json({
          ok: true,
          status: 'running',
          killed: result.killed,
          killConfirmed: result.killConfirmed,
          killError: result.killError,
        });
      }
      // A full restart from step 0 refuses pinned custom tools that would fail at their step.
      await assertCustomToolsUsable(db, task);
      // Clear in-flight work FIRST. A retry restarts the task from step 0, and the
      // orchestrator refuses to advance any step while another one is still
      // running/waiting_cli (the other-step guard in task-queue.ts). A task that failed
      // with a step left parked — a worker killed mid-run leaves exactly that — would
      // otherwise restart into a permanent deadlock: every advance skipped, current_step_id
      // drifting backwards, and Retry the only enabled button. One transaction supersedes live
      // invocations, ends the parked step and requeues, so a refusal or a Cancel landing first
      // changes nothing; the haive-cli-* sandboxes are killed after it commits, the DDEV/app
      // runtime left up.
      const clearMessages = async (h: typeof db | DbTx) => {
        // Wipe the transient wait notes ("Waiting for a free runtime slot…", "Queued — machine at
        // capacity…") off every pending row. A retry replays from step 0 and the fix loop restarts
        // at round 1, so rows materialized by a previous, longer run (rounds 2+) are orphaned at
        // `pending` and never run again — yet they keep the message they were parked with. The step
        // list sorts by round, so that frozen line lands at the BOTTOM of the task page and reads as
        // the task's current state while the real work runs mid-page. Rows that DO run re-derive
        // their own message (the park poll rewrites it; step-runner clears it on pending->running).
        await h
          .update(schema.taskSteps)
          .set({ statusMessage: null, updatedAt: new Date() })
          .where(
            and(
              eq(schema.taskSteps.taskId, id),
              // pending = queued or parked; skipped = never ran. Neither can be "waiting" for
              // anything, so any message on them is stale. done/failed rows keep theirs — there
              // it is a run artifact ("Waiting for AI analysis…" on a killed step) worth reading.
              inArray(schema.taskSteps.status, ['pending', 'skipped']),
              isNotNull(schema.taskSteps.statusMessage),
            ),
          );
      };
      const requeue = (tx: typeof db | DbTx) =>
        tx
          .update(schema.tasks)
          .set({
            status: 'queued',
            errorMessage: null,
            // full task restart → fresh auto-resume budget
            allowanceAutoResumeCount: 0,
            ...CLEAR_ALLOWANCE_WATCH,
            orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
            updatedAt: new Date(),
          })
          .where(and(eq(schema.tasks.id, id), eq(schema.tasks.status, 'failed')))
          .returning({ id: schema.tasks.id });
      // Bump the orchestration epoch so advance-step jobs enqueued before this retry are
      // dropped by the worker's epoch guard instead of running against the restarted task.
      const resumeAudit = await withClaimRevival(db, id, async (tx) => {
        await admitNewWork(tx);
        await refuseReviveBesideLive(tx, id);
        await supersedeLiveRuns(tx, id, { failTask: false });
        const held = await settleActiveStepsIn(tx, id, task.executionContract);
        // A full START retry invalidates every recorded guard branch, including
        // still-pending decisions and skips in rounds the restart may revisit.
        const guards =
          task.executionContract != null &&
          parseExecutionContract(task.executionContract).guardedSpans.length > 0 &&
          held.length
            ? await tx
                .select()
                .from(schema.taskSteps)
                .where(
                  and(
                    inArray(
                      schema.taskSteps.id,
                      held.map((r) => r.id),
                    ),
                    isNotNull(schema.taskSteps.guardState),
                  ),
                )
            : [];
        await resetRowsForRerun(tx, id, guards, new Date(), {
          rowsHeld: true,
          executionContract: task.executionContract,
        });
        await clearMessages(tx);
        const [moved] = await requeue(tx);
        if (!moved) throw new HttpError(409, 'The task is no longer failed; reload it');
        // The guarded UPDATE itself observed failed; throwing here rolls that move back too.
        assertClaimRevivalPrepared(id);
        // Retrying a paused task means "run it". Leaving the hold set would restart the task
        // straight into the pause park, with Retry apparently doing nothing; an administrator's stays.
        return liftPause ? liftReadPause(tx, id, liftPause.read, liftPause.role, userId) : null;
      });
      if (resumeAudit) logAuditEvent(resumeAudit);
      // Answering a parked form revives the task, so its pass can open a row between the settle
      // above and the bump. None can at the old epoch after it, so settle once more.
      const killResult = await stopActiveCliInvocations(db, id, { failTask: false });
      await settleActiveSteps(db, id, task.executionContract);
      await appendTaskEvent(db, id, null, 'task.retried', { by: userId });
      await enqueueStart(id, userId);
      return c.json({
        ok: true,
        status: 'queued',
        killed: killResult.killed,
        killConfirmed: killResult.killConfirmed,
        killError: killResult.killError,
      });
    }
    case 'pause': {
      // Terminal tasks have nothing left to hold.
      if (task.status === 'completed' || task.status === 'cancelled') {
        throw new HttpError(409, `Cannot pause a ${task.status} task`);
      }
      // Idempotent: re-pausing keeps the ORIGINAL timestamp. It anchors the reaper's
      // paused-grace, so re-stamping it on every click would push the runner's reclaim
      // deadline out indefinitely.
      if (task.pausedAt) return c.json({ ok: true, pausedAt: task.pausedAt.toISOString() });
      const pausedAt = new Date();
      const paused = await db.transaction(async (tx) => {
        // Only the pause that changes the row is recorded.
        const rows = await tx
          .update(schema.tasks)
          .set({ pausedAt, updatedAt: pausedAt })
          .where(and(eq(schema.tasks.id, id), isNull(schema.tasks.pausedAt)))
          .returning({ id: schema.tasks.id });
        if (rows.length === 0) return false;
        await appendPauseEvent(tx, id, { by: userId });
        return true;
      });
      if (!paused) {
        const standing = await db.query.tasks.findFirst({
          where: eq(schema.tasks.id, id),
          columns: { pausedAt: true },
        });
        return c.json({ ok: true, pausedAt: standing?.pausedAt?.toISOString() ?? null });
      }
      // Nothing is killed and nothing is superseded: the CLI in flight runs to completion
      // and the worker's gates hold the task at the NEXT step / the next queued invocation.
      logger.info({ taskId: id }, 'task paused');
      return c.json({ ok: true, pausedAt: pausedAt.toISOString() });
    }
    case 'resume': {
      if (!task.pausedAt && (!task.budgetParkedAt || !taskBudgetIsLive(task)))
        return c.json({ ok: true, pausedAt: null });
      assertExecutionContractUsable(task.executionContract);
      assertCustomToolsSigningKey(task.customSteps);
      const resumed = await db.transaction(async (tx) => {
        await assertTaskRootMergeIdle(tx, id);
        // An UPDATE takes the same row ownership as manual Resume, without taking
        // any invocation/step locks. Recompute from the returned current limits;
        // a refusal rolls the clear and its event back with the manual pause.
        const [budgetTask] = taskBudgetIsLive(task)
          ? await tx
              .update(schema.tasks)
              .set({ budgetParkedAt: null, updatedAt: new Date() })
              .where(
                and(
                  eq(schema.tasks.id, id),
                  isNotNull(schema.tasks.budgetParkedAt),
                  notInArray(schema.tasks.status, [...TASK_BUDGET_TERMINAL_STATUSES]),
                ),
              )
              .returning()
          : [];
        if (budgetTask && taskBudgetIsLive(budgetTask)) {
          const limits = {
            tokenLimit: budgetTask.budgetTokenLimit,
            costLimitUsd: budgetTask.budgetCostLimitUsd,
          };
          const usage = await loadTaskBudgetUsage(tx, id);
          const evaluated = evaluateTaskBudget(limits, usage);
          if (evaluated.exceeded)
            throw new TaskBudgetExceededError({ ...limits, ...usage, ...evaluated });
          await appendTaskEvent(tx, id, null, 'task.budget_resumed', { version: 1, by: userId });
        }
        // Only the resume that changes the row is recorded.
        if (!(await clearTaskPause(tx, id))) return budgetTask ? { audit: null } : null;
        // Judged after the clear so a pause placed since the route's read is the one refused.
        const pausedByAdmin = (await findAdminPausedTaskIds(tx, [id])).has(id);
        if (adminPauseLocks(pausedByAdmin, c.get('userRole'))) {
          throw new HttpError(409, 'Paused by an administrator', 'paused_by_admin');
        }
        if (pausedByAdmin) return { audit: await recordAdminResume(tx, id, userId, userId) };
        await appendTaskEvent(tx, id, null, 'task.resumed', { by: userId });
        return { audit: null };
      });
      if (!resumed) return c.json({ ok: true, pausedAt: null });
      if (resumed.audit) logAuditEvent(resumed.audit);
      // No re-drive needed: the pause park re-enqueues its own delayed advance every
      // PAUSE_POLL_MS and the deferred cli-exec jobs re-deliver on their own, so both pick
      // the task back up within ~30s. Enqueuing an extra advance here would race the park
      // loop and risk two loops on one task.
      logger.info({ taskId: id }, 'task resumed');
      return c.json({ ok: true, pausedAt: null });
    }
    default:
      throw new HttpError(400, 'Unknown action');
  }
});

/** One click of the task's up/down control. Shifts the task's fair-scheduling band so its CLI
 *  agents are picked up sooner (or later) when slots are scarce — it is not a priority class,
 *  and `rank` still climbs with each in-flight agent, so an unvoted task keeps making progress.
 *
 *  A delta rather than an absolute, so two clients clicking at once compose instead of
 *  overwriting, and the clamp lives server-side. Kept off /:id/action: that route's schema
 *  carries no payload and every branch answers `{ ok, status }`.
 *
 *  No status guard. Voting on a finished task is harmless (nothing is queued, and the listing
 *  reads its score as 0), and refusing it would only make the arrows fail confusingly on a task
 *  that completed between render and click. */
taskRoutes.post('/:id/vote', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = taskVoteRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true, voteScore: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  const previous = clampVoteScore(task.voteScore);
  const next = clampVoteScore(previous + body.delta);
  // Already at the arrow's limit: nothing to write, and nothing to reprice.
  if (next === previous) return c.json({ voteScore: previous });

  await db
    .update(schema.tasks)
    .set({ voteScore: next, updatedAt: new Date() })
    .where(eq(schema.tasks.id, id));
  await appendTaskEvent(db, id, null, 'task.voted', { by: userId, from: previous, to: next });

  // Re-price what this task has ALREADY queued. Without it a vote would only affect
  // invocations enqueued after the click — the wrong half, since the reason to boost a task is
  // the work it is currently waiting to run. Shifted by the APPLIED delta, not the requested
  // one, so a click that clamped cannot move the queue. Best-effort; never throws.
  const repriced = await repriceTaskCliJobs(id, next - previous);
  logger.info({ taskId: id, from: previous, to: next, repriced }, 'task vote');

  return c.json({ voteScore: next });
});

taskRoutes.post('/:id/cancel-active-cli', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  // Stop the running CLI (supersede its invocation, fail the step + task) and
  // force-remove only the cli sandboxes — the DDEV/app runtime is left running.
  const result = await stopActiveCliInvocations(db, id, {
    failTask: true,
  });
  const { failedAt, ...activity } = result;
  await enqueueStopSettle(id, userId, failedAt);
  logger.info({ taskId: id, ...activity }, 'cancel-active-cli');
  return c.json({ ok: true, ...activity });
});

/** Max steer message length. Bounds the NDJSON line written to the CLI's stdin
 *  and the task_events payload. */
const STEER_TEXT_MAX = 8192;

/** A run superseded before pickup can stay without an end time indefinitely. */
function isActiveInvocation(inv: { endedAt: Date | null; supersededAt: Date | null }): boolean {
  return inv.endedAt === null && inv.supersededAt === null;
}

/** Mid-run steering: deliver a user nudge to the active steerable CLI invocation
 *  (published to its steer channel; the worker writes it to the CLI's stdin as
 *  an NDJSON user-message, applied at the next tool-call boundary) AND persist it
 *  as a `steering.nudge` task_event so KB mining learns from the course-correction. */
taskRoutes.post('/:id/steer-active-cli', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = requireJsonObject<{
    text?: unknown;
    invocationId?: unknown;
    steerId?: unknown;
  }>(await c.req.json().catch(() => ({})));
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  // Client-generated id, echoed back on the consumed frame so the viewer ticks
  // the exact list row (correlates by id, not text — so duplicate-text steers
  // tick the right rows).
  const steerId = typeof body.steerId === 'string' ? body.steerId : '';
  if (!text) throw new HttpError(400, 'steer text required');
  if (text.length > STEER_TEXT_MAX) {
    throw new HttpError(400, `steer text too long (max ${STEER_TEXT_MAX} chars)`);
  }
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  // Target the specific invocation the viewer is showing — a multi-agent step has
  // many live invocations, so "the active one" is ambiguous. Fall back to the
  // most-recent active invocation when the caller doesn't pass an id.
  const invocationId = typeof body.invocationId === 'string' ? body.invocationId : null;
  let active: { id: string; taskStepId: string | null; steerable: boolean } | null;
  if (invocationId) {
    const inv = await db.query.cliInvocations.findFirst({
      where: and(eq(schema.cliInvocations.id, invocationId), eq(schema.cliInvocations.taskId, id)),
      columns: {
        id: true,
        taskStepId: true,
        steerable: true,
        startedAt: true,
        endedAt: true,
        supersededAt: true,
      },
    });
    if (!inv) throw new HttpError(404, 'CLI invocation not found');
    if (!isActiveInvocation(inv)) throw new HttpError(409, 'This CLI run already finished');
    if (inv.startedAt === null) throw new HttpError(409, 'This CLI run has not started yet');
    active = { id: inv.id, taskStepId: inv.taskStepId, steerable: inv.steerable };
  } else {
    active = await findActiveCliInvocation(db, id, { startedOnly: true });
  }
  if (!active) throw new HttpError(409, 'No running CLI invocation to steer');
  if (!active.steerable) throw new HttpError(409, 'This CLI run is not steerable');

  // Round correlates the steer to the fix/revision round in the mining digest.
  let round = 0;
  if (active.taskStepId) {
    const step = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, active.taskStepId),
      columns: { round: true },
    });
    round = step?.round ?? 0;
  }

  // Deliver to the worker forwarder (it writes the NDJSON user-message to stdin).
  // The channel payload is JSON {id,text}; the forwarder writes only the text and
  // uses the id to report consumption back to the viewer.
  const subscribers = await getRedis().publish(
    `${STEER_IN_CHANNEL_PREFIX}${active.id}`,
    JSON.stringify({ id: steerId, text }),
  );
  if (subscribers === 0) {
    throw new HttpError(409, 'This CLI run is not accepting steers');
  }
  // Persist as a mineable friction signal (the learning step grounds in these).
  await appendTaskEvent(db, id, active.taskStepId, 'steering.nudge', {
    text,
    targetStepId: active.taskStepId,
    // WHICH run was steered, not just which step. A step can hold many invocations (a
    // retry, a multi-agent fan-out), and without this the terminal can only filter by step
    // — so every panel replayed every panel's steers and misattributed what each agent was
    // actually told.
    invocationId: active.id,
    round,
    source: 'ui',
  });
  logger.info({ taskId: id, invocationId: active.id }, 'steer-active-cli');
  return c.json({ ok: true, invocationId: active.id });
});

/** Static replay endpoint for an ended CLI invocation. Live invocations should
 *  use the WS stream at /cli-stream/:invocationId — this returns the persisted
 *  rawOutput once endedAt is set. Returns the raw column even for active rows
 *  so the caller can render whatever has flushed to the DB so far without
 *  having to upgrade to WS. */
taskRoutes.get('/:id/cli-invocations/:invocationId/output', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const invocationId = c.req.param('invocationId');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const inv = await db.query.cliInvocations.findFirst({
    where: and(eq(schema.cliInvocations.id, invocationId), eq(schema.cliInvocations.taskId, id)),
    columns: {
      id: true,
      rawOutput: true,
      streamLog: true,
      cleanTranscript: true,
      exitCode: true,
      errorMessage: true,
      endedAt: true,
      supersededAt: true,
      durationMs: true,
    },
  });
  if (!inv) throw new HttpError(404, 'CLI invocation not found');
  // Prefer the full live-stream transcript when present; fall back to the
  // parsed result text on rows written before stream_log existed so the
  // historical replay still shows something meaningful.
  return c.json({
    id: inv.id,
    // Raw tab: the full live-stream transcript (header + NDJSON + stderr); fall
    // back to the parsed result on legacy rows written before stream_log existed.
    streamLog: inv.streamLog ?? inv.rawOutput ?? '',
    // Clean tab: the model's parsed prose (assistant text / agent_message).
    cleanOutput: inv.rawOutput ?? '',
    // Clean tab, structured: the same prose split into turns, with each mid-run steer at the
    // position it was injected. NULL on every row written before the column existed and on a
    // run that produced no prose — the viewer falls back to `cleanOutput` there, which is
    // exactly today's rendering. Never a REPLACEMENT for it: that string is still what the
    // step parsers consumed, so the two are served together on purpose.
    cleanTranscript: inv.cleanTranscript ?? null,
    exitCode: inv.exitCode,
    errorMessage: inv.errorMessage,
    durationMs: inv.durationMs,
    isActive: isActiveInvocation(inv),
  });
});

/** The prompt this invocation was dispatched with, for the Clean tab's collapsed "initial
 *  prompt" turn.
 *
 *  Its own route rather than a field on /output, for two reasons. /output is called only on
 *  the REPLAY path, so a live run would have no prompt to show. And prompts are large —
 *  MEASURED across every row on the dev install: median 95 KB, mean 119 KB, largest 1.19 MB —
 *  so shipping one on every terminal open, or on the 2s invocation poll, would cost far more
 *  than the disclosure is worth. Fetched once, only when a reader actually expands the turn. */
taskRoutes.get('/:id/cli-invocations/:invocationId/prompt', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const invocationId = c.req.param('invocationId');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const inv = await db.query.cliInvocations.findFirst({
    where: and(eq(schema.cliInvocations.id, invocationId), eq(schema.cliInvocations.taskId, id)),
    columns: { id: true, prompt: true },
  });
  if (!inv) throw new HttpError(404, 'CLI invocation not found');
  // Blanked rather than nulled by the prompt retention sweep, which is why '' is a normal
  // answer here and not a missing row.
  return c.json({ id: inv.id, prompt: inv.prompt });
});

/** Repoint the per-step recap, or switch it off, on a task that is already running.
 *
 *  Until this existed the summary CLI could be chosen ONLY on the New Task form, so a task
 *  whose recap provider turned out to be wrong — expired credentials, a bad recap, spend the
 *  user wanted to stop — had no way back. MEASURED on 2026-09-13: a task's recap ran on amp,
 *  amp's session expired mid-run, and nothing in the product could repoint it.
 *
 *  Deliberately NOT gated on task status, unlike the sibling route above. That one refuses on
 *  a completed or cancelled task because changing the run's CLI invalidates cached detect
 *  output and disturbs work in flight; this one writes a single column that only future recap
 *  dispatches read, and a finished task's step can still be retried.
 */
taskRoutes.patch('/:id/summary-cli', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = setSummaryCliRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  if (body.summaryCliProviderId) {
    await loadUsableProvider(db, userId, body.summaryCliProviderId);
  }

  const patch: Partial<typeof schema.tasks.$inferInsert> = { updatedAt: new Date() };
  if (body.summaryCliProviderId !== undefined)
    patch.summaryCliProviderId = body.summaryCliProviderId;
  if (body.summaryLlmEnabled !== undefined) patch.summaryLlmEnabled = body.summaryLlmEnabled;
  // The CHOICE bit follows EITHER field, exactly as the create path sets it. A NULL provider
  // cannot say whether the user picked "inherit" or never picked, and neither can an ON
  // switch — so recording only the provider left a checkbox-only edit unrecorded, and
  // /tasks/last-cli then preferred an older New Task choice over this explicit one.
  patch.summaryCliChoiceRecorded = true;
  // WHEN it was stated. created_at is the wrong clock for an edit: this row may be older than
  // another recorded task, and ordering on creation would restore that one's stale value
  // instead of what was just picked here.
  patch.summaryCliChoiceAt = new Date();

  await withComposedLspTransaction(db, async (tx) => {
    if (body.summaryCliProviderId) {
      // Lock the task row, then decide: see lockTaskForComposedLsp for the lock order.
      await lockTaskForComposedLsp(tx, { userId, taskId: id });
      await assertComposedLspWriteProviderAvailable(tx, userId, body.summaryCliProviderId);
      await assertComposedLspProviderAllowed(tx, userId, id, body.summaryCliProviderId);
    }
    await tx.update(schema.tasks).set(patch).where(eq(schema.tasks.id, id));
  });

  await appendTaskEvent(db, id, null, 'task.summary_cli_changed', {
    summaryCliProviderId: patch.summaryCliProviderId ?? null,
    summaryLlmEnabled: patch.summaryLlmEnabled ?? null,
    by: userId,
  });

  return c.json({ ok: true });
});

// Durable, read-only Markdown report pages remain available after a form completes.
taskRoutes.get('/:id/reports/:reportId', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'));
  const reportId = z.string().uuid().parse(c.req.param('reportId'));
  const offset = z.coerce
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .parse(c.req.query('offset') ?? 0);
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, c.get('userId'))),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const report = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.id, reportId),
      eq(schema.taskEvents.taskId, id),
      eq(schema.taskEvents.eventType, 'task.markdown_report'),
    ),
  });
  if (!report) throw new HttpError(404, 'Report not found');
  return c.json(markdownReportPage(report.payload, offset));
});

async function selectEventPage(
  db: ReturnType<typeof getDb>,
  taskId: string,
  { limit, before, after }: EventPageQuery,
) {
  const { createdAt, id, eventType } = schema.taskEvents;
  const bound = (at: string) => sql`${at}::timestamp`;
  const tuple = (at: string, rowId: string) => sql`(${bound(at)}, ${rowId}::uuid)`;
  const rows = await db
    .select({
      ...getTableColumns(schema.taskEvents),
      orderKey: sql<string>`to_char(${createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
    })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        notInArray(eventType, [...HIDDEN_ACTIVITY_EVENT_TYPES]),
        before ? sql`(${createdAt}, ${id}) < ${tuple(before.at, before.id)}` : undefined,
        after?.id ? sql`(${createdAt}, ${id}) >= ${tuple(after.at, after.id)}` : undefined,
        after && !after.id ? sql`${createdAt} >= ${bound(after.at)}` : undefined,
        after?.have.length ? notInArray(id, after.have) : undefined,
      ),
    )
    .orderBy(after ? asc(createdAt) : desc(createdAt), after ? asc(id) : desc(id))
    .limit(limit + 1);
  const events = rows.slice(0, limit);
  if (!after) events.reverse();
  return { events, hasMore: rows.length > limit };
}

taskRoutes.get('/:id/events', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  // `?type=` returns every event of those types, hidden ones included; without it the
  // Activity tab gets one page of visible events.
  // Several types may be asked for at once, comma-separated. Insight journal arrays
  // are bounded display copies; ?insightOffset=30 reads their next page.
  const types = c.req.query('type')?.split(',').filter(Boolean);
  const insightOffset = z.coerce
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .parse(c.req.query('insightOffset') ?? 0);
  const shown = <T extends { eventType: string; payload: Record<string, unknown> | null }>(
    event: T,
  ) => ({ ...event, payload: insightEventPage(event.eventType, event.payload, insightOffset) });
  if (types?.length) {
    const events = await db
      .select()
      .from(schema.taskEvents)
      .where(and(eq(schema.taskEvents.taskId, id), inArray(schema.taskEvents.eventType, types)))
      .orderBy(asc(schema.taskEvents.createdAt));
    return c.json({ events: events.map(shown) });
  }
  const page = await selectEventPage(db, id, parseEventPageQuery(c.req.query()));
  return c.json({ events: page.events.map(shown), hasMore: page.hasMore });
});

// Step submit/action/skip + per-step CLI routes. Mounted at '/' so the
// sub-router registers the same full `/:id/steps/...` paths as before.
taskRoutes.route('/', stepRoutes);

// Workspace browse/read/download routes. Mounted at '/' so the sub-router
// registers the same full `/:id/files...` paths as before.
taskRoutes.route('/', fileRoutes);

// Direct browser-access routes (/:id/access-urls, /:id/ddev-ca): open the task's
// running app in your own browser as a fast alternative to the VNC pixel stream.
taskRoutes.route('/', browserAccessRoutes);

// Merges a cancelled task left open (/:id/merges/abort).
taskRoutes.route('/', mergeRoutes);

// Task file attachments (/:id/attachments...): user-uploaded reference files the
// AI CLI agent reads from the task workspace.
taskRoutes.route('/', attachmentRoutes);

// Integration choices (/:id/integrations...): which connection serves each category for this task.
taskRoutes.route('/', taskIntegrationRoutes);

taskRoutes.route('/', taskClaimRoutes);
