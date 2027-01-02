import { Hono } from 'hono';
import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService, isDisplayCurrency, logger } from '@haive/shared';
import { NO_PROVIDER_LABEL } from '@haive/shared/constants';
import { computeTaskTiming } from '@haive/shared/timing';
import {
  buildEstimationAccuracy,
  ESTIMATE_RECORDED_EVENT,
  GATE_OBSERVED_EVENT,
  recordedEstimateHours,
} from '@haive/shared';
import {
  buildDeliveredChangeSizes,
  buildTaskTimeBreakdown,
  buildFilesRead,
  buildUnusedReport,
  computeBusySpan,
  computeDelta,
  dayKey,
  dayKeysBetween,
  FILES_READ_ROW_LIMIT,
  hasEnoughSamples,
  isHaiveMcpServer,
  knownTaskTypes,
  previousWindow,
  resolveTaskClass,
  sampledRatio,
  normalizeTokens,
  sumNormalizedTokens,
  summarizeGateObserved,
  summarizeThroughput,
  summarizeVerificationStamps,
  TASK_CLASSES,
  type ThroughputRun,
  type UnusedToolingRow,
  typesForClass,
  type Delta,
  type TaskClass,
} from '@haive/shared/stats';
import {
  HttpError,
  moduleSettingKey,
  type AppEnv,
  type ModuleRouteContext,
} from '@haive/shared/module-host';
import {
  outputTokensSumSql,
  outputUnknownRowSql,
  outputUnknownRunsSql,
  tokenSumSql,
  realCostRowSql,
  realCostUsdSql,
  notionalCostRowSql,
  notionalCostUsdSql,
  resolveCostDisplay,
  sumProviderBreakdownWhere,
  type CostDisplay,
  type TaskProviderUsage,
  rollupFilesRead,
  rollupToolUsage,
  toolUsageLastSeen,
  toolUsageLoadedIds,
  toolUsageObservableSpan,
  type ToolUsageRollup,
  InventoryAnchorError,
  scanInstalledTooling,
} from '@haive/shared/stats-server';
import { DEFAULT_RANGE_DAYS, MAX_RANGE_DAYS, parseStatsQuery, type StatsQuery } from './query.js';
import { timeCostOver } from './time-cost.js';

// The deep-analysis module's reviewer-id prefix (contract: docs/plans/kind-riding-dream.md).
export const DEEP_SCAN_REVIEWER_PREFIX = 'deep-scan:';

/** Task statuses that mean "this task produced nothing".
 *
 *  Surfaced as its own figure because it is otherwise invisible and it is large: MEASURED on
 *  the dev install, 14 of 25 tasks (56%) ended this way, consuming 13% of notional spend and
 *  29% of all agent-hours. */
const ABANDONED_STATUSES = ['failed', 'cancelled'] as const;

/** The reconciliation filter every invocation rollup in this codebase carries. Without it a
 *  window's totals stop matching the per-task figures the task pages already show:
 *  superseded rows are re-rolled work, and a row attributed to no step at all predates the
 *  summary-attribution column and must stay out of both sides. */
function invocationAttributionFilter(): SQL {
  return and(
    isNull(schema.cliInvocations.supersededAt),
    or(
      isNotNull(schema.cliInvocations.taskStepId),
      isNotNull(schema.cliInvocations.summaryForStepId),
    ),
  )!;
}

/** Scope predicate shared by every query: ownership plus the facets.
 *
 *  `cli_invocations`, `task_steps` and `review_findings` carry no `user_id`, so ownership is
 *  always reached through `tasks` — the caller is responsible for having joined it. */
function taskScopeFilter(q: StatsQuery, userId: string): SQL[] {
  const terms: SQL[] = [];
  if (!q.allUsers) terms.push(eq(schema.tasks.userId, userId));
  if (q.repositoryId) terms.push(eq(schema.tasks.repositoryId, q.repositoryId));
  if (q.taskClass) {
    const types = typesForClass(q.taskClass);
    // `other` is defined negatively — whatever the type table does not name — so it cannot be
    // expressed as an IN list. See typesForClass.
    terms.push(
      types
        ? inArray(schema.tasks.type, types as never[])
        : notInArray(schema.tasks.type, knownTaskTypes() as never[]),
    );
  }
  return terms;
}

/** The attribution-filtered invocation predicate for the half-open window [lo, hi). */
function invocationWindowFilter(q: StatsQuery, userId: string, lo: Date, hi: Date): SQL {
  const providerTerm = q.cliProviderId
    ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
    : [];
  return and(
    ...taskScopeFilter(q, userId),
    ...providerTerm,
    invocationAttributionFilter(),
    gte(schema.cliInvocations.startedAt, lo),
    lt(schema.cliInvocations.startedAt, hi),
  )!;
}

/** Tasks COMPLETED in [from, to) — the population effort and estimates are measured over. */
async function completedTasksOver(db: Database, scope: SQL[], from: Date, to: Date) {
  return db
    .select({
      id: schema.tasks.id,
      completedAt: schema.tasks.completedAt,
      estimatedTimeHours: schema.tasks.estimatedTimeHours,
      aiEstimatedTimeHours: schema.tasks.aiEstimatedTimeHours,
    })
    .from(schema.tasks)
    .where(
      and(
        ...scope,
        eq(schema.tasks.status, 'completed'),
        isNotNull(schema.tasks.completedAt),
        gte(schema.tasks.completedAt, from),
        lt(schema.tasks.completedAt, to),
      ),
    );
}

const DEFAULT_WINDOW_KEY = moduleSettingKey('statistics', 'global', 'defaultWindow');
const WINDOW_DAYS = new Map([
  ['7d', 7],
  ['30d', 30],
  ['90d', 90],
  ['1y', 365],
  ['all', MAX_RANGE_DAYS],
]);

/** The overview page's query: the caller's own rows over the module's `defaultWindow`, in UTC. */
async function overviewQuery(): Promise<StatsQuery> {
  const raw = await configService.getFresh(DEFAULT_WINDOW_KEY);
  let setting: unknown = null;
  try {
    setting = raw === null ? null : JSON.parse(raw);
  } catch {
    // A non-JSON value is treated as absent, as the settings route does.
  }
  const days = (typeof setting === 'string' && WINDOW_DAYS.get(setting)) || DEFAULT_RANGE_DAYS;
  const now = Date.now();
  return parseStatsQuery(
    { from: new Date(now - days * 86_400_000).toISOString(), to: new Date(now).toISOString() },
    now,
  );
}

interface TaskClassCount {
  taskClass: TaskClass;
  started: number;
  completed: number;
  abandoned: number;
}

interface SpendTotals {
  realUsd: number;
  notionalUsd: number;
  unpricedInvocations: number;
  invocations: number;
}

/** Real + notional spend over an arbitrary invocation predicate.
 *
 *  Both halves are reported. On a subscription plan the real number is 0.00 and the whole
 *  value of the product is in the counterfactual — MEASURED on the dev install, $0.00 real
 *  against $717.16 notional across five days — so showing only "spend" would report this
 *  install as costing nothing and saving nothing. */
async function spendOver(db: Database, where: SQL | undefined): Promise<SpendTotals> {
  const [row] = await db
    .select({
      realUsd: realCostUsdSql(),
      notionalUsd: notionalCostUsdSql(),
      invocations: sql<number>`count(*)::int`,
      unpricedInvocations: sql<number>`count(*) filter (where ${schema.cliInvocations.cost} ->> 'source' = 'none')::int`,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
    .leftJoin(schema.cliProviders, eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId))
    .where(where);
  return {
    realUsd: Number(row?.realUsd) || 0,
    notionalUsd: Number(row?.notionalUsd) || 0,
    invocations: Number(row?.invocations) || 0,
    unpricedInvocations: Number(row?.unpricedInvocations) || 0,
  };
}

/** Agent-hours and the busy-span union over an arbitrary invocation predicate.
 *
 *  Fetches one narrow row per invocation because the union cannot be computed from an
 *  aggregate — see the module comment on computeBusySpan for why this is JS and not SQL. */
async function timeOver(
  db: Database,
  where: SQL | undefined,
  timeZone: string,
): Promise<ReturnType<typeof computeBusySpan>> {
  const rows = await db
    .select({
      start: schema.cliInvocations.startedAt,
      end: schema.cliInvocations.endedAt,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
    .where(
      and(
        where,
        isNotNull(schema.cliInvocations.startedAt),
        isNotNull(schema.cliInvocations.endedAt),
      ),
    );
  return computeBusySpan(rows, { timeZone });
}

/** Plan-page attention has repository/user/hour attribution, never task attribution.
 * Count a whole receipt-hour row iff its UTC hour start is in [from, to). A row
 * straddling the lower edge is excluded; one straddling the upper edge is included
 * in full. There is no event-time detail with which to prorate either row. */
async function planActiveOver(db: Database, q: StatsQuery, userId: string): Promise<number | null> {
  if (q.taskClass && q.taskClass !== 'plan') return null;
  const [row] = await db
    .select({ activeMs: sql<string | null>`sum(${schema.planActiveTime.activeMs})` })
    .from(schema.planActiveTime)
    .where(
      and(
        ...(q.allUsers ? [] : [eq(schema.planActiveTime.userId, userId)]),
        ...(q.repositoryId ? [eq(schema.planActiveTime.repositoryId, q.repositoryId)] : []),
        gte(schema.planActiveTime.hourStart, new Date(q.fromMs)),
        lt(schema.planActiveTime.hourStart, new Date(q.toMs)),
      ),
    );
  // SUM is null over no rows: periods before measurement must not read as zero activity.
  return row?.activeMs == null ? null : Number(row.activeMs);
}

/** Effort (agent work + the user's own focused time) for the tasks that COMPLETED in a window.
 *
 *  Effort has no timestamps — `idle_ms` and `user_active_ms` are client-posted durations with
 *  no location in time — so it can only be attributed to a task and then bucketed by that
 *  task's completion. It can never be unioned or charted "per day of expenditure". */
async function effortOver(
  db: Database,
  taskRows: Array<{ id: string; completedAt: Date | null }>,
): Promise<{ workMs: number; idleMs: number; userActiveMs: number; effortMs: number }> {
  if (taskRows.length === 0) return { workMs: 0, idleMs: 0, userActiveMs: 0, effortMs: 0 };
  const stepRows = await db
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
    .where(
      inArray(
        schema.taskSteps.taskId,
        taskRows.map((t) => t.id),
      ),
    );

  const byTask = new Map<string, (typeof stepRows)[number][]>();
  for (const s of stepRows) {
    const list = byTask.get(s.taskId);
    if (list) list.push(s);
    else byTask.set(s.taskId, [s]);
  }

  const now = Date.now();
  let workMs = 0;
  let idleMs = 0;
  let userActiveMs = 0;
  for (const t of taskRows) {
    // Capped at the task's own completion instant, never the live clock: a step whose
    // ended_at was never stamped otherwise bills start -> now as work and grows on every
    // request. One such row read 670 h against a 1.78 h wall before this cap existed.
    const endMs = t.completedAt ? t.completedAt.getTime() : now;
    const timing = computeTaskTiming(byTask.get(t.id) ?? [], endMs);
    workMs += timing.workMs;
    idleMs += timing.idleMs;
    userActiveMs += timing.userActiveMs;
  }
  return { workMs, idleMs, userActiveMs, effortMs: workMs + userActiveMs };
}

/** Per-provider token totals, normalised for the cache-inclusive reporters before summing.
 *
 *  The order matters: codex and gemini report `input` INCLUSIVE of the cached prefix, so
 *  adding raw fields across providers and normalising once at the end mixes two different
 *  definitions of the same column. See `sumNormalizedTokens`. */
function toRawTotals(
  p: Pick<
    TaskProviderUsage,
    'provider' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'
  > & { outputUnknownRuns?: number },
) {
  return {
    provider: p.provider,
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    outputUnknownRuns: p.outputUnknownRuns,
    cacheReadTokens: p.cacheReadTokens,
    cacheCreationTokens: p.cacheCreationTokens,
  };
}

function normalizeBreakdown(breakdown: TaskProviderUsage[]) {
  return sumNormalizedTokens(breakdown.map(toRawTotals));
}

/** The same normalisation, kept per provider.
 *
 *  Attached to the response rather than folded into `TaskProviderUsage` itself: that interface
 *  is mirrored by the task detail page, and this is a statistics concern. Sharing `toRawTotals`
 *  with the total above is what makes Σ these rows equal `tokens` STRUCTURALLY rather than by
 *  two call sites happening to agree — the parts and the whole cannot drift.
 *
 *  Per provider is where the normalisation actually shows: MEASURED, the naive ratio reports
 *  codex at 45.8% cached where it is really 84.6%, because codex counts the cached prefix
 *  inside `input` and the rest of the providers do not. */
function providerTokens(breakdown: TaskProviderUsage[]) {
  return breakdown.map((p) => ({ ...p, tokens: normalizeTokens(toRawTotals(p)) }));
}

interface DayAccumulator {
  realUsd: number;
  notionalUsd: number;
  invocations: number;
  agentMs: number;
  /** Per provider, because the cache-inclusive reporters must be normalised BEFORE the
   *  providers are added together. */
  tokensByProvider: Map<
    string,
    {
      inputTokens: number;
      outputTokens: number | null;
      outputUnknownRuns: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    }
  >;
  tasksStarted: number;
  tasksCompleted: number;
  throughputRuns: ThroughputRun[];
}

function emptyDay(): DayAccumulator {
  return {
    realUsd: 0,
    notionalUsd: 0,
    invocations: 0,
    agentMs: 0,
    tokensByProvider: new Map(),
    tasksStarted: 0,
    tasksCompleted: 0,
    throughputRuns: [],
  };
}

/** How many step rows a single response ranks. Mirrors TASK_TIME_ROW_LIMIT's reasoning: the cap
 *  is applied AFTER the sort so it drops the smallest consumers, and the caller is told it
 *  happened — a partial sum presented as a total is worse than no table. There are ~60 step ids
 *  in the engine, so this only binds if a future one fans out. */
const STEP_ROW_LIMIT = 60;

const TOOL_ROW_LIMIT = 40;

interface Capped<T> {
  rows: T[];
  count: number;
  truncated: boolean;
}

/** Rank by value, tie-broken on a stable key so the cap always cuts the same rows, then cap
 *  and REPORT the cap — the STEP_ROW_LIMIT shape. */
function capRanked<T>(rows: T[], value: (row: T) => number, key: (row: T) => string): Capped<T> {
  const ranked = [...rows].sort((a, b) => value(b) - value(a) || key(a).localeCompare(key(b)));
  return {
    rows: ranked.slice(0, TOOL_ROW_LIMIT),
    count: ranked.length,
    truncated: ranked.length > TOOL_ROW_LIMIT,
  };
}

type UnusedTooling =
  | { available: false; reason: 'no-repository' | 'no-path' | 'unreadable' }
  | {
      available: true;
      repositoryId: string;
      scannedAt: string;
      dirsScanned: string[];
      inventoryTruncated: boolean;
      skippedLinks: number;
      installedCount: number;
      window: { observableRuns: number };
      history: { observableRuns: number; observableSince: string | null };
      rows: UnusedToolingRow[];
    };

/**
 * The unused report: what the repository has installed or offered against what its runs used.
 *
 * Installed comes from DISK, read by name through `@haive/shared/fs-safe` from the repository
 * root (`storagePath ?? localPath`, as `resolveRepoRoot` picks it; never a task worktree). The
 * three failures are answers, never a 404, because the rest of the tab must still render: a
 * repository outside the caller's scope, one with no path, and one whose path this container
 * cannot read (an anchor that is not a directory is `unreadable`, never "nothing installed").
 *
 * Two facts per item come from the database. A live `onboarding_artifacts` row on one of its
 * paths or an `agent.<id>` template in `template_manifest_cache` makes it Haive's — an upgrade
 * would write it back, so it is never a purge candidate. The MCP inventory is database-only on
 * purpose: `loaded.mcpServers` is what was wired into observed runs, while
 * `.claude/mcp_settings.json` is user-owned and never read here.
 *
 * "Used" is judged over the WINDOW; "last seen" over the caller's whole history, because "not
 * seen in this window" and "never seen since install" are different claims and only the second
 * supports deleting a file.
 */
async function resolveUnusedTooling(
  db: Database,
  opts: {
    repositoryId: string;
    /** Null = admin install-wide view: no owner filter on the repository. */
    userId: string | null;
    window: SQL;
    history: SQL;
    rollup: ToolUsageRollup;
    observableInWindow: number;
  },
): Promise<UnusedTooling> {
  const repo = await db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, opts.repositoryId),
      ...(opts.userId === null ? [] : [eq(schema.repositories.userId, opts.userId)]),
    ),
    columns: { storagePath: true, localPath: true },
  });
  if (!repo) return { available: false, reason: 'no-repository' };
  const root = repo.storagePath ?? repo.localPath;
  if (!root) return { available: false, reason: 'no-path' };

  let inventory;
  try {
    inventory = await scanInstalledTooling(root);
  } catch (err) {
    if (!(err instanceof InventoryAnchorError)) {
      logger.warn({ err, repositoryId: opts.repositoryId }, 'installed-tooling scan failed');
    }
    return { available: false, reason: 'unreadable' };
  }

  const [templates, artifacts, lastSeen, loaded, span] = await Promise.all([
    db
      .select({ id: schema.templateManifestCache.templateId })
      .from(schema.templateManifestCache)
      .where(eq(schema.templateManifestCache.templateKind, 'agent')),
    db
      .select({ diskPath: schema.onboardingArtifacts.diskPath })
      .from(schema.onboardingArtifacts)
      .where(
        and(
          eq(schema.onboardingArtifacts.repositoryId, opts.repositoryId),
          isNull(schema.onboardingArtifacts.supersededAt),
        ),
      ),
    toolUsageLastSeen(db, opts.history),
    toolUsageLoadedIds(db, opts.window),
    toolUsageObservableSpan(db, opts.history),
  ]);

  const AGENT_TEMPLATE_PREFIX = 'agent.';
  const knownTemplateAgents = new Set(
    templates
      .map((t) => t.id)
      .filter((id) => id.startsWith(AGENT_TEMPLATE_PREFIX))
      .map((id) => id.slice(AGENT_TEMPLATE_PREFIX.length)),
  );
  const livePaths = new Set(artifacts.map((a) => a.diskPath));
  const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

  const rows = buildUnusedReport({
    installed: inventory.items.map((item) => ({
      ...item,
      liveArtifact: item.paths.some((p) => livePaths.has(p)),
      knownTemplate: item.kind === 'agent' && knownTemplateAgents.has(item.id),
    })),
    loaded: {
      agents: ids(loaded.filter((r) => r.kind === 'agent')),
      skills: ids(loaded.filter((r) => r.kind === 'skill')),
      mcpServers: opts.rollup.mcpOffered.map((r) => r.name),
    },
    seen: {
      agents: ids([...opts.rollup.personasAssigned, ...opts.rollup.personasRead]),
      skills: ids([...opts.rollup.skillsInvoked, ...opts.rollup.skillsRead]),
      mcpServers: opts.rollup.mcpServers.map((r) => r.server),
    },
    knownTemplateAgents,
    lastSeenAt: new Map(lastSeen.map((r) => [`${r.kind}:${r.id}`, r.lastSeenAt])),
    observableRuns: opts.observableInWindow,
  });

  return {
    available: true,
    repositoryId: opts.repositoryId,
    scannedAt: new Date().toISOString(),
    dirsScanned: inventory.dirsScanned,
    inventoryTruncated: inventory.truncated,
    skippedLinks: inventory.skippedLinks,
    installedCount: inventory.items.length,
    window: { observableRuns: opts.observableInWindow },
    history: { observableRuns: span.runs, observableSince: span.since },
    rows,
  };
}
export default function createStatsRoutes(ctx: ModuleRouteContext): Hono<AppEnv> {
  const statsRoutes = new Hono<AppEnv>();

  statsRoutes.get('/time-cost', async (c) => {
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const tasks = await completedTasksOver(ctx.db, taskScopeFilter(q, c.get('userId')), from, to);
    const [report, currency] = await Promise.all([
      timeCostOver(ctx.db, tasks, invocationAttributionFilter()),
      configService.get(CONFIG_KEYS.COST_DISPLAY_CURRENCY),
    ]);
    const costDisplay = await resolveCostDisplay(
      ctx.db,
      isDisplayCurrency(currency) ? currency : 'USD',
      to,
    );
    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      scope: {
        allUsers: q.allUsers,
        repositoryId: q.repositoryId,
        taskClass: q.taskClass,
        cliProviderId: q.cliProviderId,
        providerIgnored: q.cliProviderId !== null,
      },
      costDisplay,
      ...report,
    });
  });

  /**
   * Range summary: what this window cost, saved, ran and produced.
   *
   * FOUR CLOCKS, each labelled, because one window cannot mean the same thing for all of them:
   *  - spend / tokens / agent-hours / busy span are scoped by `cli_invocations.started_at` —
   *    money is spent when the agent ran, whatever the task's own dates are;
   *  - `tasks.started` is scoped by `tasks.created_at` — what you set off in this window;
   *  - `tasks.completed` and all effort are scoped by `tasks.completed_at` — what finished.
   *  - plan-page attention is scoped by its UTC receipt-hour start, independently of tasks.
   * A task started before the window and finished inside it therefore counts in `completed` but
   * not in `started`, which is the honest reading of both questions rather than a compromise
   * that answers neither.
   */
  statsRoutes.get('/summary', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const prev = previousWindow({ fromMs: q.fromMs, toMs: q.toMs });
    const prevFrom = new Date(prev.fromMs);
    const prevTo = new Date(prev.toMs);

    const scope = taskScopeFilter(q, userId);

    // Half-open [from, to): a row exactly on the boundary belongs to one window only, so the
    // current and previous windows can never double-count it.
    const invocationWindow = (lo: Date, hi: Date): SQL => invocationWindowFilter(q, userId, lo, hi);

    const [spend, prevSpend, breakdown, busy, prevBusy, planActiveMs] = await Promise.all([
      spendOver(db, invocationWindow(from, to)),
      spendOver(db, invocationWindow(prevFrom, prevTo)),
      sumProviderBreakdownWhere(db, invocationWindow(from, to)),
      timeOver(db, invocationWindow(from, to), q.timeZone),
      timeOver(db, invocationWindow(prevFrom, prevTo), q.timeZone),
      planActiveOver(db, q, userId),
    ]);

    // What the abandoned half of the window consumed. Same window, restricted to tasks that
    // ended with nothing to show for it.
    const abandonedSpend = await spendOver(
      db,
      and(invocationWindow(from, to), inArray(schema.tasks.status, [...ABANDONED_STATUSES]))!,
    );
    const abandonedTime = await timeOver(
      db,
      and(invocationWindow(from, to), inArray(schema.tasks.status, [...ABANDONED_STATUSES]))!,
      q.timeZone,
    );

    // Tasks STARTED in the window, by class and outcome.
    const startedRows = await db
      .select({
        type: schema.tasks.type,
        status: schema.tasks.status,
        metadata: schema.tasks.metadata,
        executionPath: schema.tasks.executionPath,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.tasks)
      .where(and(...scope, gte(schema.tasks.createdAt, from), lt(schema.tasks.createdAt, to)))
      .groupBy(
        schema.tasks.type,
        schema.tasks.status,
        schema.tasks.metadata,
        schema.tasks.executionPath,
      );

    const byClass = new Map<TaskClass, TaskClassCount>();
    for (const cls of TASK_CLASSES) {
      byClass.set(cls, { taskClass: cls, started: 0, completed: 0, abandoned: 0 });
    }
    let started = 0;
    let startedAbandoned = 0;
    for (const row of startedRows) {
      const n = Number(row.n) || 0;
      const { taskClass } = resolveTaskClass({
        type: row.type,
        metadata: row.metadata,
        executionPath: row.executionPath,
      });
      const entry = byClass.get(taskClass)!;
      entry.started += n;
      if (row.status === 'completed') entry.completed += n;
      if ((ABANDONED_STATUSES as readonly string[]).includes(row.status)) {
        entry.abandoned += n;
        startedAbandoned += n;
      }
      started += n;
    }

    const [prevStartedRow] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.tasks)
      .where(
        and(...scope, gte(schema.tasks.createdAt, prevFrom), lt(schema.tasks.createdAt, prevTo)),
      );

    // Tasks COMPLETED in the window — the population effort and estimates are measured over.
    const completedRows = await completedTasksOver(db, scope, from, to);

    const prevCompletedRows = await db
      .select({ id: schema.tasks.id, completedAt: schema.tasks.completedAt })
      .from(schema.tasks)
      .where(
        and(
          ...scope,
          eq(schema.tasks.status, 'completed'),
          isNotNull(schema.tasks.completedAt),
          gte(schema.tasks.completedAt, prevFrom),
          lt(schema.tasks.completedAt, prevTo),
        ),
      );

    const [effort, prevEffort] = await Promise.all([
      effortOver(db, completedRows),
      effortOver(db, prevCompletedRows),
    ]);

    const displayCurrencyRaw = await configService.get(CONFIG_KEYS.COST_DISPLAY_CURRENCY);
    // Dated on the window's END rather than today, so re-opening a past range reports the same
    // figure — the same reasoning as dating a task's conversion on the task.
    const costDisplay: CostDisplay = await resolveCostDisplay(
      db,
      isDisplayCurrency(displayCurrencyRaw) ? displayCurrencyRaw : 'USD',
      to,
    );

    const tokens = normalizeBreakdown(breakdown);

    const delta = (cur: number, before: number): Delta => computeDelta(cur, before);

    return c.json({
      range: {
        from: from.toISOString(),
        to: to.toISOString(),
        timeZone: q.timeZone,
        previousFrom: prevFrom.toISOString(),
        previousTo: prevTo.toISOString(),
      },
      scope: {
        allUsers: q.allUsers,
        repositoryId: q.repositoryId,
        cliProviderId: q.cliProviderId,
        taskClass: q.taskClass,
        planActiveTime: { cliProviderId: null, windowAttribution: 'utc-hour-start' as const },
      },
      costDisplay,
      spend: {
        realUsd: spend.realUsd,
        notionalUsd: spend.notionalUsd,
        invocations: spend.invocations,
        unpricedInvocations: spend.unpricedInvocations,
        abandonedRealUsd: abandonedSpend.realUsd,
        abandonedNotionalUsd: abandonedSpend.notionalUsd,
        byProvider: providerTokens(breakdown),
        realDelta: delta(spend.realUsd, prevSpend.realUsd),
        notionalDelta: delta(spend.notionalUsd, prevSpend.notionalUsd),
      },
      tokens,
      time: {
        agentMs: busy.agentMs,
        busyMs: busy.busyMs,
        calendarMs: busy.calendarMs,
        islands: busy.islands,
        concurrency: busy.concurrency,
        dutyCycle: busy.dutyCycle,
        abandonedAgentMs: abandonedTime.agentMs,
        workMs: effort.workMs,
        idleMs: effort.idleMs,
        userActiveMs: effort.userActiveMs,
        planActiveMs,
        effortMs: effort.effortMs,
        agentDelta: delta(busy.agentMs, prevBusy.agentMs),
        effortDelta: delta(effort.effortMs, prevEffort.effortMs),
      },
      tasks: {
        started,
        startedAbandoned,
        completed: completedRows.length,
        // Sample-gated: on a young install this is a ratio over a handful of rows, and a
        // percentage from three tasks reads exactly like one from three hundred.
        abandonedRatio: sampledRatio(startedAbandoned, started),
        byClass: [...byClass.values()],
        startedDelta: delta(started, Number(prevStartedRow?.n) || 0),
        completedDelta: delta(completedRows.length, prevCompletedRows.length),
        withHumanEstimate: completedRows.filter((t) => t.estimatedTimeHours != null).length,
        withAiEstimate: completedRows.filter((t) => t.aiEstimatedTimeHours != null).length,
      },
    });
  });

  /**
   * Daily series for the dashboard charts and the stats page's time tab.
   *
   * ONE COST RULE, ONE BUCKETER. The cost decision is selected PER ROW in SQL
   * (`realCostRowSql` / `notionalCostRowSql`) and the day buckets are cut here in JS with
   * `Intl`. The alternative — grouping by `date_trunc` in SQL — would put a second bucketing
   * implementation alongside the one the busy-span union already needs in JS, and two
   * bucketers that must agree eventually will not. The correct SQL form is recorded here for
   * the day that changes:
   *   date_trunc('day', (started_at AT TIME ZONE 'UTC') AT TIME ZONE $tz)
   * A single `AT TIME ZONE $tz` is WRONG — the column is `timestamp without time zone` holding
   * UTC wall clock, so one conversion reads it as already-local and shifts every row by the
   * offset. MEASURED: that moves 5-10% of rows into the wrong day on this install.
   *
   * TWO ATTRIBUTION RULES, deliberately. `busyMs` SPLITS an invocation that crosses local
   * midnight across both days — it measures clock time, and part of it really did happen on
   * each. `agentMs` attributes the whole invocation to the day it STARTED, because it measures
   * work done and splitting it would imply a precision the duration does not have. Both sum to
   * their correct totals; only the within-day split differs, which is why no per-day
   * concurrency ratio is exposed.
   */
  const timelineFor = async (q: StatsQuery, userId: string) => {
    const db = ctx.db;

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const providerTerm = q.cliProviderId
      ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
      : [];

    const tu = schema.cliInvocations.tokenUsage;
    const rows = await db
      .select({
        startedAt: schema.cliInvocations.startedAt,
        endedAt: schema.cliInvocations.endedAt,
        provider: schema.cliProviders.name,
        realUsd: realCostRowSql(),
        notionalUsd: notionalCostRowSql(),
        inputTokens: sql<number>`coalesce((${tu} ->> 'inputTokens')::numeric, 0)::bigint`,
        cacheReadTokens: sql<number>`coalesce((${tu} ->> 'cacheReadTokens')::numeric, 0)::bigint`,
        cacheCreationTokens: sql<number>`coalesce((${tu} ->> 'cacheCreationTokens')::numeric, 0)::bigint`,
        reportedOutputTokens: sql<number | null>`(${tu} ->> 'outputTokens')::double precision`,
        outputUnknown: outputUnknownRowSql(tu),
        apiMs: schema.cliInvocations.apiDurationMs,
      })
      .from(schema.cliInvocations)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
      .leftJoin(
        schema.cliProviders,
        eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
      )
      .where(
        and(
          ...scope,
          ...providerTerm,
          invocationAttributionFilter(),
          isNotNull(schema.cliInvocations.startedAt),
          gte(schema.cliInvocations.startedAt, from),
          lt(schema.cliInvocations.startedAt, to),
        ),
      );

    const days = new Map<string, DayAccumulator>();
    const dayOf = (key: string): DayAccumulator => {
      let d = days.get(key);
      if (!d) {
        d = emptyDay();
        days.set(key, d);
      }
      return d;
    };

    for (const row of rows) {
      if (!row.startedAt) continue;
      const d = dayOf(dayKey(row.startedAt.getTime(), q.timeZone));
      d.realUsd += Number(row.realUsd) || 0;
      d.notionalUsd += Number(row.notionalUsd) || 0;
      d.invocations += 1;
      if (row.endedAt) d.agentMs += Math.max(0, row.endedAt.getTime() - row.startedAt.getTime());
      d.throughputRuns.push({
        outputTokens: row.reportedOutputTokens === null ? null : Number(row.reportedOutputTokens),
        wallMs: row.endedAt ? row.endedAt.getTime() - row.startedAt.getTime() : null,
        apiMs: row.apiMs,
      });
      const provider = row.provider ?? NO_PROVIDER_LABEL;
      const t = d.tokensByProvider.get(provider) ?? {
        inputTokens: 0,
        outputTokens: null as number | null,
        outputUnknownRuns: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      };
      t.inputTokens += Number(row.inputTokens) || 0;
      if (row.reportedOutputTokens !== null)
        t.outputTokens = (t.outputTokens ?? 0) + Number(row.reportedOutputTokens);
      if (row.outputUnknown) t.outputUnknownRuns += 1;
      t.cacheReadTokens += Number(row.cacheReadTokens) || 0;
      t.cacheCreationTokens += Number(row.cacheCreationTokens) || 0;
      d.tokensByProvider.set(provider, t);
    }

    // The union, split across local days by the one bucketer.
    const busy = computeBusySpan(
      rows.map((r) => ({ start: r.startedAt, end: r.endedAt })),
      { timeZone: q.timeZone },
    );
    const busyByDay = new Map(busy.buckets.map((b) => [b.bucket, b.busyMs]));

    const [startedRows, completedRows] = await Promise.all([
      db
        .select({ at: schema.tasks.createdAt })
        .from(schema.tasks)
        .where(and(...scope, gte(schema.tasks.createdAt, from), lt(schema.tasks.createdAt, to))),
      db
        .select({ at: schema.tasks.completedAt })
        .from(schema.tasks)
        .where(
          and(
            ...scope,
            eq(schema.tasks.status, 'completed'),
            isNotNull(schema.tasks.completedAt),
            gte(schema.tasks.completedAt, from),
            lt(schema.tasks.completedAt, to),
          ),
        ),
    ]);
    for (const r of startedRows)
      if (r.at) dayOf(dayKey(r.at.getTime(), q.timeZone)).tasksStarted += 1;
    for (const r of completedRows) {
      if (r.at) dayOf(dayKey(r.at.getTime(), q.timeZone)).tasksCompleted += 1;
    }

    // Every day in the range, so a chart draws an explicit zero for a quiet day instead of
    // joining a line straight across it.
    for (const key of dayKeysBetween(q.fromMs, q.toMs, q.timeZone)) dayOf(key);

    const series = [...days.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([bucket, d]) => {
        const tokens = sumNormalizedTokens(
          [...d.tokensByProvider.entries()].map(([provider, t]) => ({ provider, ...t })),
        );
        return {
          bucket,
          realUsd: d.realUsd,
          notionalUsd: d.notionalUsd,
          invocations: d.invocations,
          agentMs: d.agentMs,
          busyMs: busyByDay.get(bucket) ?? 0,
          tasksStarted: d.tasksStarted,
          tasksCompleted: d.tasksCompleted,
          freshInputTokens: tokens.freshInputTokens,
          outputTokens: tokens.outputTokens,
          outputUnknownRuns: tokens.outputUnknownRuns,
          cacheReadTokens: tokens.cacheReadTokens,
          cacheCreationTokens: tokens.cacheCreationTokens,
          totalTokens: tokens.totalTokens,
          throughput: summarizeThroughput(d.throughputRuns),
        };
      });

    return {
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      totals: {
        realUsd: series.reduce((n, d) => n + d.realUsd, 0),
        notionalUsd: series.reduce((n, d) => n + d.notionalUsd, 0),
        invocations: rows.length,
        agentMs: busy.agentMs,
        busyMs: busy.busyMs,
        islands: busy.islands,
        concurrency: busy.concurrency,
        dutyCycle: busy.dutyCycle,
      },
      days: series,
    };
  };

  statsRoutes.get('/timeline', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    return c.json(await timelineFor(q, userId));
  });

  statsRoutes.get('/overview/kpi/tasks-completed', async (c) => {
    const q = await overviewQuery();
    const rows = await completedTasksOver(
      ctx.db,
      taskScopeFilter(q, c.get('userId')),
      new Date(q.fromMs),
      new Date(q.toMs),
    );
    return c.json({ value: rows.length });
  });

  statsRoutes.get('/overview/kpi/spend', async (c) => {
    const q = await overviewQuery();
    const spend = await spendOver(
      ctx.db,
      invocationWindowFilter(q, c.get('userId'), new Date(q.fromMs), new Date(q.toMs)),
    );
    return c.json({ value: spend.notionalUsd, unit: 'USD' });
  });

  statsRoutes.get('/overview/kpi/tokens', async (c) => {
    const q = await overviewQuery();
    const breakdown = await sumProviderBreakdownWhere(
      ctx.db,
      invocationWindowFilter(q, c.get('userId'), new Date(q.fromMs), new Date(q.toMs)),
    );
    const tokens = normalizeBreakdown(breakdown);
    return c.json(
      tokens.outputUnknownRuns > 0
        ? { value: tokens.totalTokens, unit: 'at least' }
        : { value: tokens.totalTokens },
    );
  });

  statsRoutes.get('/overview/activity', async (c) => {
    const timeline = await timelineFor(await overviewQuery(), c.get('userId'));
    return c.json({
      data: timeline.days.map((d) => ({
        day: d.bucket,
        tasksStarted: d.tasksStarted,
        tasksCompleted: d.tasksCompleted,
      })),
    });
  });

  /**
   * Per-task breakdown of the window's agent time — the rows behind the Time tab's tiles.
   *
   * The interval set is identical to the one `/summary` builds its agent-hours and busy-span tiles
   * from (`invocationWindow` + `timeOver`), so Σ row `agentMs` equals that tile exactly. Busy span
   * deliberately does NOT add up across rows: two tasks running the same minute each own that
   * minute, while the window owns it once. See `buildTaskTimeBreakdown`.
   *
   * Intervals are not clamped at `to` for the same reason the tiles do not clamp them — an
   * invocation counts where it STARTED, whole. Clamping here alone would break the reconciliation
   * that is the point of the table.
   *
   * Its own endpoint rather than extra fields on `/timeline`, which the page fetches eagerly for
   * every tab: rows bolted there would ride along on five tabs that never render them.
   */
  statsRoutes.get('/tasks', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const providerTerm = q.cliProviderId
      ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
      : [];

    const intervals = await db
      .select({
        taskId: schema.cliInvocations.taskId,
        start: schema.cliInvocations.startedAt,
        end: schema.cliInvocations.endedAt,
      })
      .from(schema.cliInvocations)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
      .where(
        and(
          ...scope,
          ...providerTerm,
          invocationAttributionFilter(),
          isNotNull(schema.cliInvocations.startedAt),
          isNotNull(schema.cliInvocations.endedAt),
          gte(schema.cliInvocations.startedAt, from),
          lt(schema.cliInvocations.startedAt, to),
        ),
      );

    const breakdown = buildTaskTimeBreakdown(intervals, { timeZone: q.timeZone });

    // Metadata for the rows that survived the cap only: a two-year window can rank thousands of
    // tasks and still needs titles for two hundred.
    const ids = breakdown.rows.map((r) => r.taskId);
    const meta = ids.length
      ? await db
          .select({
            id: schema.tasks.id,
            title: schema.tasks.title,
            type: schema.tasks.type,
            status: schema.tasks.status,
            metadata: schema.tasks.metadata,
            executionPath: schema.tasks.executionPath,
            repositoryId: schema.tasks.repositoryId,
            repositoryName: schema.repositories.name,
          })
          .from(schema.tasks)
          .leftJoin(schema.repositories, eq(schema.repositories.id, schema.tasks.repositoryId))
          .where(inArray(schema.tasks.id, ids))
      : [];
    const byId = new Map(meta.map((m) => [m.id, m]));

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      rows: breakdown.rows.map((r) => {
        // Present unless the task was deleted between the two queries — the innerJoin above
        // proves it existed a moment ago.
        const m = byId.get(r.taskId);
        return {
          ...r,
          title: m?.title ?? null,
          taskClass: m
            ? resolveTaskClass({
                type: m.type,
                metadata: m.metadata,
                executionPath: m.executionPath,
              }).taskClass
            : null,
          status: m?.status ?? null,
          repositoryId: m?.repositoryId ?? null,
          repositoryName: m?.repositoryName ?? null,
        };
      }),
      taskCount: breakdown.taskCount,
      truncated: breakdown.truncated,
    });
  });

  /**
   * Per-step-id breakdown of the window's agent time and spend.
   *
   * The fact nobody could read before: which STEP the money and the hours go to. MEASURED on the
   * dev install, four steps hold ~85% of all agent-hours.
   *
   * Attribution is `coalesce(task_step_id, summary_for_step_id)`, the same fold
   * `enrichStepsWithCliStats` applies per task, so a window total equals the sum of the per-step
   * badges the task pages already show. That expression yields the step's UUID, hence the extra
   * join to reach the human `step_id` this groups by.
   *
   * `invocationAttributionFilter` APPLIES here, unlike on /reliability. That endpoint deliberately
   * counts superseded and unattributed rows because those rows ARE the waste it measures; a spend
   * rollup is the opposite case and has to reconcile.
   *
   * `tokens` answers the question `CONFIG_KEYS.PROMPT_CACHING_1H` asks an admin and nothing could
   * previously show them: whether a step REUSES its cached prefix or re-writes it. Read
   * `tokens.cacheWriteShare`, not `cacheHitRatio` — cache creation is absent from the latter's
   * denominator, so MEASURED it calls 00-plan-sequence a 99.99% cache hit while that step writes
   * 84k cache tokens per fan-out agent. A write bills at 1.25x input against a read's 0.1x.
   *
   * agentMs is summed from the timestamps rather than from `duration_ms`, matching how every other
   * agent-hours figure in this file is defined — and MEASURED, 17 rows on this install carry both
   * timestamps and a null `duration_ms`, which the column form would silently drop. It is summed
   * and never unioned: the busy-span union is per task and does not decompose by step (agent-hours
   * is partition-invariant, busy span is not — see task-time.ts).
   *
   * Step FAILURE counts stay out of this response. `task_steps` is windowed on its own created_at
   * because a step has no started_at until it runs, while this rollup is windowed on the invocation
   * clock; one row carrying both would report a "runs" and a "failed" that describe different sets.
   * /reliability already ranks failing steps on the correct clock.
   */
  statsRoutes.get('/steps', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const providerTerm = q.cliProviderId
      ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
      : [];
    const window = and(
      ...scope,
      ...providerTerm,
      invocationAttributionFilter(),
      gte(schema.cliInvocations.startedAt, from),
      lt(schema.cliInvocations.startedAt, to),
    );

    // Double precision rather than bigint: a millisecond sum is exact well past any window this
    // API will serve, and it comes back as a number instead of a driver string.
    const agentMsSql = sql<number>`coalesce(sum(
      greatest(0, extract(epoch from (${schema.cliInvocations.endedAt} - ${schema.cliInvocations.startedAt})) * 1000)
    ), 0)::double precision`;

    const servedSql = sql<string | null>`${schema.cliInvocations.modelIdentity} ->> 'served'`;
    const tu = schema.cliInvocations.tokenUsage;

    const [stepRows, modelRows, tokenRows, throughputRows] = await Promise.all([
      db
        .select({
          stepId: schema.taskSteps.stepId,
          invocations: sql<number>`count(*)::int`,
          agentMs: agentMsSql,
          realUsd: realCostUsdSql(),
          notionalUsd: notionalCostUsdSql(),
          unpricedInvocations: sql<number>`count(*) filter (where ${schema.cliInvocations.cost} ->> 'source' = 'none')::int`,
          taskCount: sql<number>`count(distinct ${schema.cliInvocations.taskId})::int`,
        })
        .from(schema.cliInvocations)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
        .innerJoin(
          schema.taskSteps,
          sql`${schema.taskSteps.id} = coalesce(${schema.cliInvocations.taskStepId}, ${schema.cliInvocations.summaryForStepId})`,
        )
        .leftJoin(
          schema.cliProviders,
          eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
        )
        .where(window)
        .groupBy(schema.taskSteps.stepId),
      db
        .select({
          served: servedSql,
          invocations: sql<number>`count(*)::int`,
          agentMs: agentMsSql,
          differs: sql<number>`count(*) filter (where ${schema.cliInvocations.modelIdentity} ->> 'match' = 'differs')::int`,
        })
        .from(schema.cliInvocations)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
        .where(window)
        .groupBy(servedSql),
      // Token buckets keep the PROVIDER dimension the rollup above does not need, because the
      // cache-inclusive reporters have to be normalised before they are added — see toRawTotals.
      // Same window, same attribution join, so these rows partition exactly the set above.
      db
        .select({
          stepId: schema.taskSteps.stepId,
          provider: schema.cliProviders.name,
          inputTokens: tokenSumSql(tu, 'inputTokens'),
          outputTokens: outputTokensSumSql(tu),
          outputUnknownRuns: outputUnknownRunsSql(tu),
          cacheReadTokens: tokenSumSql(tu, 'cacheReadTokens'),
          cacheCreationTokens: tokenSumSql(tu, 'cacheCreationTokens'),
        })
        .from(schema.cliInvocations)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
        .innerJoin(
          schema.taskSteps,
          sql`${schema.taskSteps.id} = coalesce(${schema.cliInvocations.taskStepId}, ${schema.cliInvocations.summaryForStepId})`,
        )
        .leftJoin(
          schema.cliProviders,
          eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
        )
        .where(window)
        .groupBy(schema.taskSteps.stepId, schema.cliProviders.name),
      db
        .select({
          provider: schema.cliProviders.name,
          served: servedSql,
          outputTokens: sql<number | null>`(${tu} ->> 'outputTokens')::double precision`,
          wallMs: sql<
            number | null
          >`greatest(0, extract(epoch from (${schema.cliInvocations.endedAt} - ${schema.cliInvocations.startedAt})) * 1000)::double precision`,
          apiMs: schema.cliInvocations.apiDurationMs,
        })
        .from(schema.cliInvocations)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
        .leftJoin(
          schema.cliProviders,
          eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
        )
        .where(window),
    ]);

    const runsByModel = new Map<
      string,
      { provider: string | null; served: string | null; runs: ThroughputRun[] }
    >();
    for (const r of throughputRows) {
      const key = JSON.stringify([r.provider, r.served]);
      let group = runsByModel.get(key);
      if (!group) {
        group = { provider: r.provider, served: r.served, runs: [] };
        runsByModel.set(key, group);
      }
      group.runs.push({
        outputTokens: r.outputTokens === null ? null : Number(r.outputTokens),
        wallMs: r.wallMs === null ? null : Number(r.wallMs),
        apiMs: r.apiMs,
      });
    }

    // Normalise before summing because raw input has two definitions. Deleted providers
    // use the same unknown-provider convention as /summary and /timeline.
    const rawByStep = new Map<string, ReturnType<typeof toRawTotals>[]>();
    for (const r of tokenRows) {
      const list = rawByStep.get(r.stepId);
      const raw = toRawTotals({
        provider: r.provider ?? NO_PROVIDER_LABEL,
        inputTokens: Number(r.inputTokens) || 0,
        outputTokens: r.outputTokens === null ? null : Number(r.outputTokens),
        outputUnknownRuns: Number(r.outputUnknownRuns) || 0,
        cacheReadTokens: Number(r.cacheReadTokens) || 0,
        cacheCreationTokens: Number(r.cacheCreationTokens) || 0,
      });
      if (list) list.push(raw);
      else rawByStep.set(r.stepId, [raw]);
    }

    const ranked = stepRows
      .map((r) => {
        const invocations = Number(r.invocations) || 0;
        const tokens = sumNormalizedTokens(rawByStep.get(r.stepId) ?? []);
        return {
          stepId: r.stepId,
          invocations,
          agentMs: Number(r.agentMs) || 0,
          realUsd: Number(r.realUsd) || 0,
          notionalUsd: Number(r.notionalUsd) || 0,
          unpricedInvocations: Number(r.unpricedInvocations) || 0,
          taskCount: Number(r.taskCount) || 0,
          tokens,
          // The same share, carrying the count a reader should judge it by. `n` is INVOCATIONS,
          // not the token denominator sampledRatio() would have used: a 100% write share off two
          // runs is uninformative however many tokens those two runs moved.
          cacheWriteShareSampled: {
            ratio: tokens.cacheWriteShare,
            n: invocations,
            sufficient: hasEnoughSamples(invocations),
          },
        };
      })
      // Tie-broken on the step id so the cap always cuts the same rows — the same reason
      // buildTaskTimeBreakdown breaks its own ties rather than leaving the order to the planner.
      .sort(
        (a, b) =>
          b.agentMs - a.agentMs ||
          b.invocations - a.invocations ||
          a.stepId.localeCompare(b.stepId),
      );

    const currency = await configService.get(CONFIG_KEYS.COST_DISPLAY_CURRENCY);
    const costDisplay = await resolveCostDisplay(
      db,
      isDisplayCurrency(currency) ? currency : 'USD',
      to,
    );

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      costDisplay,
      rows: ranked.slice(0, STEP_ROW_LIMIT),
      stepCount: ranked.length,
      truncated: ranked.length > STEP_ROW_LIMIT,
      // `served` null covers two cases that are one fact for a reader: no identity was recorded at
      // all, and an identity that names no model. codex and amp report NOTHING by design and are
      // permanently match:'unknown', so this bucket is expected rather than a gap to chase — the
      // client labels it, and nothing here folds it into a model or into a zero.
      models: modelRows
        .map((r) => ({
          served: r.served,
          invocations: Number(r.invocations) || 0,
          agentMs: Number(r.agentMs) || 0,
          differs: Number(r.differs) || 0,
        }))
        .sort((a, b) => b.invocations - a.invocations),
      // Per provider AND model: one model served through two providers runs at two speeds.
      throughput: [...runsByModel.values()]
        .map((g) => ({
          provider: g.provider,
          served: g.served,
          invocations: g.runs.length,
          ...summarizeThroughput(g.runs),
        }))
        .sort((a, b) => b.invocations - a.invocations),
    });
  });

  /**
   * What the agents USED across the window: personas, skills, MCP tools, sub-agents and native
   * tools, read from `cli_invocations.tool_usage` — the column nothing could answer before it
   * existed (MEASURED before it did: the `Skill` tool was offered in 2,465 of 2,477 claude-code
   * runs and called 0 times; agents `cat` their skills instead).
   *
   * `invocationAttributionFilter` APPLIES, for the reason it does on /steps: this is a reconciling
   * rollup whose `total` must equal the runs the steps tab and the task page count, or the
   * coverage line cites an M no other tab recognises.
   *
   * The denominators are stated, never implied. `total` is the reconciliation figure; `unrecorded`
   * (ended with a NULL column; runs not yet ended are `inFlight`) and `unobservable` (`coverage:
   * 'none'` — amp, gemini, the sequential sub-agent script, plain output) enter no "not used" sentence; `observable` (full + partial, the partial
   * ones being floors) is the ONLY denominator such a sentence may cite, and `share` is
   * `sampledRatio(runs, observable)`, so a three-run window renders `n=3` and never a percentage.
   *
   * Assigned personas are counted on any RECORDED row — an assignment is a dispatch fact, valid on
   * a `none` row — and `assignedRecordedSince` says from when they exist at all, so a client can
   * say "not yet recorded" rather than render an empty list as "unused".
   */
  statsRoutes.get('/tool-usage', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const providerTerm = q.cliProviderId
      ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
      : [];
    const window = and(
      ...scope,
      ...providerTerm,
      invocationAttributionFilter(),
      gte(schema.cliInvocations.startedAt, from),
      lt(schema.cliInvocations.startedAt, to),
    )!;

    const tu = schema.cliInvocations.toolUsage;
    const [rollup, [sinceRow]] = await Promise.all([
      rollupToolUsage(db, { where: window, perStep: false }),
      // Whole history of the caller's scope, not the window: the question is whether the
      // dispatch-side stamping has EVER written an assignment here.
      db
        .select({ since: sql<Date | string | null>`min(${schema.cliInvocations.startedAt})` })
        .from(schema.cliInvocations)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
        .where(
          and(
            ...scope,
            invocationAttributionFilter(),
            sql`(case when jsonb_typeof(${tu} -> 'agents' -> 'assigned') = 'array' then jsonb_array_length(${tu} -> 'agents' -> 'assigned') else 0 end) > 0`,
          ),
        ),
    ]);

    const emptyCoverage = () => ({
      total: 0,
      recorded: 0,
      observable: 0,
      partial: 0,
      unobservable: 0,
      unrecorded: 0,
      inFlight: 0,
      withLoaded: 0,
    });
    const coverage = emptyCoverage();
    // Each provider's bucket starts from ZEROS, never from a copy of the running totals: seeding
    // it from `coverage` handed every provider the sum of the rows folded before it — MEASURED on
    // the dev install, amp (39 runs, none observable) rendered 2,215 runs and 2,176 observable.
    const byProvider = new Map<string | null, ReturnType<typeof emptyCoverage>>();
    for (const r of rollup.coverage) {
      const bucket = byProvider.get(r.provider) ?? emptyCoverage();
      for (const target of [coverage, bucket]) {
        target.total += r.total;
        target.recorded += r.recorded;
        target.observable += r.observable;
        target.partial += r.partial;
        target.unobservable += r.unobservable;
        target.inFlight += r.inFlight;
        target.unrecorded += r.total - r.recorded - r.inFlight;
        target.withLoaded += r.withLoaded;
      }
      byProvider.set(r.provider, bucket);
    }
    const share = (runs: number) => sampledRatio(runs, coverage.observable);

    // Offered ∪ called, per server: a server can be wired and never called (the unused signal)
    // or called by a run whose CLI reports no inventory (codex names no `loaded`).
    const servers = new Map<
      string,
      {
        server: string;
        haive: boolean;
        offeredRuns: number;
        calledRuns: number;
        calls: number;
        tasks: number;
      }
    >();
    const serverRow = (name: string) => {
      const known = servers.get(name);
      if (known) return known;
      const created = {
        server: name,
        haive: isHaiveMcpServer(name),
        offeredRuns: 0,
        calledRuns: 0,
        calls: 0,
        tasks: 0,
      };
      servers.set(name, created);
      return created;
    };
    for (const r of rollup.mcpOffered) serverRow(r.name).offeredRuns += r.runs;
    for (const r of rollup.mcpServers) {
      const row = serverRow(r.server);
      row.calledRuns += r.runs;
      row.calls += r.calls;
      row.tasks += r.tasks;
    }

    const since = sinceRow?.since ?? null;

    const unused = q.repositoryId
      ? await resolveUnusedTooling(db, {
          repositoryId: q.repositoryId,
          userId: q.allUsers ? null : userId,
          window,
          history: and(...scope, invocationAttributionFilter())!,
          rollup,
          observableInWindow: coverage.observable,
        })
      : null;

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      scope: {
        repositoryId: q.repositoryId,
        cliProviderId: q.cliProviderId,
        taskClass: q.taskClass,
        allUsers: q.allUsers,
      },
      coverage: {
        ...coverage,
        byProvider: [...byProvider.entries()]
          .map(([provider, counts]) => ({ provider, ...counts }))
          .sort((a, b) => b.total - a.total),
        assignedRecordedSince: since === null ? null : new Date(since).toISOString(),
      },
      personas: {
        assigned: capRanked(
          rollup.personasAssigned.map((r) => ({
            id: r.id,
            runs: r.runs,
            tasks: r.tasks,
            share: share(r.runs),
          })),
          (r) => r.runs,
          (r) => r.id,
        ),
        read: capRanked(
          rollup.personasRead.map((r) => ({
            id: r.id,
            reads: r.n,
            runs: r.runs,
            tasks: r.tasks,
            share: share(r.runs),
          })),
          (r) => r.reads,
          (r) => r.id,
        ),
      },
      skills: {
        invoked: capRanked(
          rollup.skillsInvoked.map((r) => ({
            id: r.id,
            calls: r.n,
            runs: r.runs,
            tasks: r.tasks,
            share: share(r.runs),
          })),
          (r) => r.calls,
          (r) => r.id,
        ),
        read: capRanked(
          rollup.skillsRead.map((r) => ({
            id: r.id,
            reads: r.n,
            runs: r.runs,
            tasks: r.tasks,
            share: share(r.runs),
          })),
          (r) => r.reads,
          (r) => r.id,
        ),
      },
      mcp: {
        servers: capRanked(
          [...servers.values()],
          (r) => r.calls,
          (r) => r.server,
        ),
        tools: capRanked(
          rollup.mcpTools.map((r) => ({
            server: r.server,
            tool: r.tool,
            calls: r.calls,
            runs: r.runs,
            tasks: r.tasks,
            share: share(r.runs),
          })),
          (r) => r.calls,
          (r) => `${r.server}/${r.tool}`,
        ),
      },
      subagents: capRanked(
        rollup.subagents.map((r) => ({ type: r.id, calls: r.n, runs: r.runs, tasks: r.tasks })),
        (r) => r.calls,
        (r) => r.type,
      ),
      nativeTools: capRanked(
        rollup.nativeTools.map((r) => ({ tool: r.id, calls: r.n, runs: r.runs })),
        (r) => r.calls,
        (r) => r.tool,
      ),
      unused,
    });
  });

  /**
   * Files read: which repository files agents read, ranked by how long their content stayed in
   * context, and what share of each step's prompt tokens that is (`buildFilesRead` states every
   * honesty rule). The same attribution filter as /tool-usage applies, so the run counts
   * reconcile with that tab's coverage line.
   *
   * A repository is required: a path names a file only inside one repository, so paths of
   * different repositories are not comparable and a window-wide ranking would merge unrelated
   * files. Without one the answer is `available: false` and the rollup never runs.
   */
  statsRoutes.get('/files-read', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }

    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const range = { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone };
    const scope = {
      repositoryId: q.repositoryId,
      cliProviderId: q.cliProviderId,
      taskClass: q.taskClass,
      allUsers: q.allUsers,
    };
    if (!q.repositoryId) {
      return c.json({ range, scope, available: false, reason: 'repository-required' });
    }

    const report = buildFilesRead(
      await rollupFilesRead(ctx.db, {
        where: invocationWindowFilter(q, userId, from, to),
        rowLimit: FILES_READ_ROW_LIMIT,
      }),
    );
    return c.json({ range, scope, available: true, ...report });
  });

  /**
   * Reliability: what wasted time, and where.
   *
   * The dimension the original request did not name and the most actionable one in a multi-CLI
   * tool — every column here already existed and none of it was surfaced anywhere.
   *
   * Two counts are deliberately NOT filtered by `invocationAttributionFilter`. Superseded rows
   * ARE the waste being measured (re-rolled work thrown away), and a run killed before it could
   * be attributed to a step is exactly the failure worth counting. Every other figure keeps the
   * filter so it reconciles with the task pages.
   */
  statsRoutes.get('/reliability', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;
    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const providerTerm = q.cliProviderId
      ? [eq(schema.cliInvocations.cliProviderId, q.cliProviderId)]
      : [];
    const window = and(
      ...scope,
      ...providerTerm,
      isNotNull(schema.cliInvocations.startedAt),
      gte(schema.cliInvocations.startedAt, from),
      lt(schema.cliInvocations.startedAt, to),
    );

    const [totals] = await db
      .select({
        invocations: sql<number>`count(*)::int`,
        superseded: sql<number>`count(*) filter (where ${schema.cliInvocations.supersededAt} is not null)::int`,
        // A NULL exit code on a run that ENDED is a process that was killed or orphaned, not one
        // still going: the live rows are excluded by the ended_at test.
        killed: sql<number>`count(*) filter (where ${schema.cliInvocations.endedAt} is not null and ${schema.cliInvocations.exitCode} is null)::int`,
        nonZeroExit: sql<number>`count(*) filter (where ${schema.cliInvocations.exitCode} is not null and ${schema.cliInvocations.exitCode} <> 0)::int`,
        // Within 2% of the hard budget. A run that ends AT its timeout was cut off, and that is
        // invisible in an exit code (the process is killed, so it reports none).
        nearTimeout: sql<number>`count(*) filter (where ${schema.cliInvocations.timeoutMs} is not null and ${schema.cliInvocations.durationMs} >= ${schema.cliInvocations.timeoutMs} * 0.98)::int`,
        withTimeout: sql<number>`count(*) filter (where ${schema.cliInvocations.timeoutMs} is not null)::int`,
        identityDiffers: sql<number>`count(*) filter (where ${schema.cliInvocations.modelIdentity} ->> 'match' = 'differs')::int`,
        identityKnown: sql<number>`count(*) filter (where ${schema.cliInvocations.modelIdentity} ->> 'match' in ('exact', 'differs'))::int`,
      })
      .from(schema.cliInvocations)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
      .where(window);

    const fatalRows = await db
      .select({
        provider: schema.cliProviders.name,
        fatalClass: schema.cliInvocations.providerFatalClass,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.cliInvocations)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.cliInvocations.taskId))
      .leftJoin(
        schema.cliProviders,
        eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
      )
      .where(and(window, isNotNull(schema.cliInvocations.providerFatalClass)))
      .groupBy(schema.cliProviders.name, schema.cliInvocations.providerFatalClass);

    // Steps are scoped through their task, and by the task's own window rather than the
    // invocation clock: a step has no started_at until it runs.
    const stepWindow = and(
      ...scope,
      gte(schema.taskSteps.createdAt, from),
      lt(schema.taskSteps.createdAt, to),
    );
    const [stepTotals] = await db
      .select({
        steps: sql<number>`count(*)::int`,
        failed: sql<number>`count(*) filter (where ${schema.taskSteps.status} = 'failed')::int`,
        // Output that could not be parsed and silently fell back to a stub. A quality loss that
        // finalises as `done`, so nothing else reports it.
        degraded: sql<number>`count(*) filter (where ${schema.taskSteps.degradedNote} is not null)::int`,
        maxRound: sql<number>`coalesce(max(${schema.taskSteps.round}), 0)::int`,
      })
      .from(schema.taskSteps)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
      .where(stepWindow);

    const failingSteps = await db
      .select({ stepId: schema.taskSteps.stepId, n: sql<number>`count(*)::int` })
      .from(schema.taskSteps)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
      .where(and(stepWindow, eq(schema.taskSteps.status, 'failed')))
      .groupBy(schema.taskSteps.stepId)
      .orderBy(sql`count(*) desc`)
      .limit(10);

    const eventRows = await db
      .select({ eventType: schema.taskEvents.eventType, n: sql<number>`count(*)::int` })
      .from(schema.taskEvents)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskEvents.taskId))
      .where(
        and(
          ...scope,
          gte(schema.taskEvents.createdAt, from),
          lt(schema.taskEvents.createdAt, to),
          inArray(schema.taskEvents.eventType, ['step.retry', 'step.revise', 'step.failed']),
        ),
      )
      .groupBy(schema.taskEvents.eventType);

    const invocations = Number(totals?.invocations) || 0;
    const steps = Number(stepTotals?.steps) || 0;
    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      invocations: {
        total: invocations,
        superseded: Number(totals?.superseded) || 0,
        killed: Number(totals?.killed) || 0,
        nonZeroExit: Number(totals?.nonZeroExit) || 0,
        nearTimeout: Number(totals?.nearTimeout) || 0,
        withTimeout: Number(totals?.withTimeout) || 0,
        identityDiffers: Number(totals?.identityDiffers) || 0,
        identityKnown: Number(totals?.identityKnown) || 0,
        supersededRatio: sampledRatio(Number(totals?.superseded) || 0, invocations),
        killedRatio: sampledRatio(Number(totals?.killed) || 0, invocations),
        nearTimeoutRatio: sampledRatio(
          Number(totals?.nearTimeout) || 0,
          Number(totals?.withTimeout) || 0,
        ),
      },
      fatalClasses: fatalRows.map((r) => ({
        provider: r.provider ?? NO_PROVIDER_LABEL,
        fatalClass: r.fatalClass ?? 'unknown',
        count: Number(r.n) || 0,
      })),
      steps: {
        total: steps,
        failed: Number(stepTotals?.failed) || 0,
        degraded: Number(stepTotals?.degraded) || 0,
        maxRound: Number(stepTotals?.maxRound) || 0,
        failedRatio: sampledRatio(Number(stepTotals?.failed) || 0, steps),
        degradedRatio: sampledRatio(Number(stepTotals?.degraded) || 0, steps),
        topFailing: failingSteps.map((r) => ({ stepId: r.stepId, count: Number(r.n) || 0 })),
      },
      events: Object.fromEntries(eventRows.map((r) => [r.eventType, Number(r.n) || 0])),
    });
  });

  statsRoutes.get('/change-size', async (c) => {
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const events = await ctx.db
      .select({
        id: schema.taskEvents.id,
        taskId: schema.taskEvents.taskId,
        eventType: schema.taskEvents.eventType,
        payload: schema.taskEvents.payload,
        createdAt: schema.taskEvents.createdAt,
      })
      .from(schema.taskEvents)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskEvents.taskId))
      .where(
        and(
          ...taskScopeFilter(q, c.get('userId')),
          inArray(schema.taskEvents.eventType, [
            'change_size.delivered',
            'change_size.delivery_invalidated',
            'change_size.delivery_reverted',
          ]),
        ),
      );
    return c.json({
      range: {
        from: new Date(q.fromMs).toISOString(),
        to: new Date(q.toMs).toISOString(),
        timeZone: q.timeZone,
      },
      ...buildDeliveredChangeSizes(events, q),
    });
  });

  /**
   * Quality: what the reviewers raised, and what became of it.
   *
   * Two things this must not claim. `fixed` is deliberately never written to `review_findings`,
   * so an `open` row is NOT evidence that a defect still stands — a reviewer that was skipped,
   * budget-killed or simply reworded produces the same absence. And `dimension` lives in `raw`
   * and only when the reviewer emitted it, so anything else is reported as `unclassified` rather
   * than folded into a neighbour.
   */
  statsRoutes.get('/quality', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;
    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);
    const window = and(
      ...scope,
      gte(schema.reviewFindings.createdAt, from),
      lt(schema.reviewFindings.createdAt, to),
      notLike(schema.reviewFindings.reviewerId, `${DEEP_SCAN_REVIEWER_PREFIX}%`),
    );

    const [totals] = await db
      .select({
        findings: sql<number>`count(*)::int`,
        blocking: sql<number>`count(*) filter (where ${schema.reviewFindings.blocking})::int`,
        recurring: sql<number>`count(*) filter (where ${schema.reviewFindings.recurrenceCount} > 0)::int`,
        tasks: sql<number>`count(distinct ${schema.reviewFindings.taskId})::int`,
      })
      .from(schema.reviewFindings)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.reviewFindings.taskId))
      .where(window);

    const [bySeverity, byDisposition, byReviewer, byDimension] = await Promise.all([
      db
        .select({ key: schema.reviewFindings.severity, n: sql<number>`count(*)::int` })
        .from(schema.reviewFindings)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.reviewFindings.taskId))
        .where(window)
        .groupBy(schema.reviewFindings.severity),
      db
        .select({ key: schema.reviewFindings.disposition, n: sql<number>`count(*)::int` })
        .from(schema.reviewFindings)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.reviewFindings.taskId))
        .where(window)
        .groupBy(schema.reviewFindings.disposition),
      db
        .select({
          reviewerId: schema.reviewFindings.reviewerId,
          n: sql<number>`count(*)::int`,
          refuted: sql<number>`count(*) filter (where ${schema.reviewFindings.disposition} = 'dismissed_refuted')::int`,
          blocking: sql<number>`count(*) filter (where ${schema.reviewFindings.blocking})::int`,
        })
        .from(schema.reviewFindings)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.reviewFindings.taskId))
        .where(window)
        .groupBy(schema.reviewFindings.reviewerId)
        .orderBy(sql`count(*) desc`)
        .limit(20),
      db
        .select({
          // `raw ->> 'dimension'` is present only when the reviewer emitted one; coalescing to a
          // named bucket keeps that visible instead of implying full coverage.
          key: sql<string>`coalesce(${schema.reviewFindings.raw} ->> 'dimension', 'unclassified')`,
          n: sql<number>`count(*)::int`,
        })
        .from(schema.reviewFindings)
        .innerJoin(schema.tasks, eq(schema.tasks.id, schema.reviewFindings.taskId))
        .where(window)
        .groupBy(sql`coalesce(${schema.reviewFindings.raw} ->> 'dimension', 'unclassified')`),
    ]);

    // One row per task, however many committed gate 3 rows it has.
    const committed = await db
      .select({ stamp: schema.tasks.verificationStamp })
      .from(schema.tasks)
      .where(
        and(
          ...scope,
          exists(
            db
              .select({ one: sql`1` })
              .from(schema.taskSteps)
              .where(
                and(
                  eq(schema.taskSteps.taskId, schema.tasks.id),
                  eq(schema.taskSteps.stepId, '10-gate-3-commit'),
                  eq(schema.taskSteps.status, 'done'),
                  sql`${schema.taskSteps.output} ->> 'committed' = 'true'`,
                  gte(schema.taskSteps.endedAt, from),
                  lt(schema.taskSteps.endedAt, to),
                ),
              ),
          ),
        ),
      );

    const observed = await db
      .select({
        taskId: schema.taskEvents.taskId,
        title: schema.tasks.title,
        createdAt: schema.taskEvents.createdAt,
        payload: schema.taskEvents.payload,
      })
      .from(schema.taskEvents)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskEvents.taskId))
      .where(
        and(
          ...scope,
          eq(schema.taskEvents.eventType, GATE_OBSERVED_EVENT),
          gte(schema.taskEvents.createdAt, from),
          lt(schema.taskEvents.createdAt, to),
        ),
      );

    const findings = Number(totals?.findings) || 0;
    const asCounts = (rows: Array<{ key: string | null; n: number }>) =>
      rows
        .map((r) => ({ key: r.key ?? 'unknown', count: Number(r.n) || 0 }))
        .sort((a, b) => b.count - a.count);

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      totals: {
        findings,
        blocking: Number(totals?.blocking) || 0,
        recurring: Number(totals?.recurring) || 0,
        tasksWithFindings: Number(totals?.tasks) || 0,
        recurringRatio: sampledRatio(Number(totals?.recurring) || 0, findings),
      },
      bySeverity: asCounts(bySeverity),
      byDisposition: asCounts(byDisposition),
      byDimension: asCounts(byDimension),
      byReviewer: byReviewer.map((r) => ({
        reviewerId: r.reviewerId,
        count: Number(r.n) || 0,
        blocking: Number(r.blocking) || 0,
        // How much of what this reviewer raised was disproved by the refutation pass. A high
        // share is reviewer NOISE, which is the only thing here that judges a reviewer.
        refutedRatio: sampledRatio(Number(r.refuted) || 0, Number(r.n) || 0),
      })),
      verification: summarizeVerificationStamps(committed.map((row) => row.stamp)),
      gateObserved: summarizeGateObserved(observed),
      // Stated on the response rather than left for the reader to infer, because absence of a
      // finding is the one thing this table cannot be read as.
      caveat:
        'A finding is never marked fixed: absence in a later round is not evidence of a fix, since a skipped or budget-killed reviewer produces the same absence.',
    });
  });

  /**
   * Estimate accuracy across every repository, using the same aggregator the per-repo dashboard
   * already uses so the two cannot disagree about what these figures mean here.
   */
  statsRoutes.get('/estimates', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;
    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);
    const scope = taskScopeFilter(q, userId);

    const rows = await db
      .select({
        id: schema.tasks.id,
        title: schema.tasks.title,
        completedAt: schema.tasks.completedAt,
        aiEstimatedTimeHours: schema.tasks.aiEstimatedTimeHours,
        estimatedTimeHours: schema.tasks.estimatedTimeHours,
      })
      .from(schema.tasks)
      .where(
        and(
          ...scope,
          eq(schema.tasks.status, 'completed'),
          isNotNull(schema.tasks.completedAt),
          gte(schema.tasks.completedAt, from),
          lt(schema.tasks.completedAt, to),
          isNotNull(schema.tasks.aiEstimatedTimeHours),
        ),
      );

    const recorded = recordedEstimateHours(
      rows.length
        ? await db.query.taskEvents.findMany({
            where: and(
              inArray(
                schema.taskEvents.taskId,
                rows.map((r) => r.id),
              ),
              eq(schema.taskEvents.eventType, ESTIMATE_RECORDED_EVENT),
            ),
            columns: { taskId: true, payload: true, createdAt: true },
          })
        : [],
    );

    const effortByTask = new Map<string, number>();
    if (rows.length > 0) {
      const stepRows = await db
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
        .where(
          inArray(
            schema.taskSteps.taskId,
            rows.map((r) => r.id),
          ),
        );
      const byTask = new Map<string, (typeof stepRows)[number][]>();
      for (const s of stepRows) {
        const list = byTask.get(s.taskId);
        if (list) list.push(s);
        else byTask.set(s.taskId, [s]);
      }
      const now = Date.now();
      for (const t of rows) {
        // Capped at the task's own completion, for the reason the per-repo endpoint records: an
        // uncapped open step inflates "actual" and biases the estimator against its own past.
        const endMs = t.completedAt ? t.completedAt.getTime() : now;
        const timing = computeTaskTiming(byTask.get(t.id) ?? [], endMs);
        effortByTask.set(t.id, (timing.workMs + timing.userActiveMs) / 3_600_000);
      }
    }

    const accuracy = buildEstimationAccuracy(
      rows.map((t) => ({
        taskId: t.id,
        title: t.title,
        completedAt: t.completedAt ? t.completedAt.toISOString() : null,
        aiEstimatedHours: recorded.get(t.id) ?? t.aiEstimatedTimeHours ?? 0,
        confirmedHours: t.estimatedTimeHours ?? null,
        actualHours: Math.round((effortByTask.get(t.id) ?? 0) * 100) / 100,
      })),
    );

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      ...accuracy,
    });
  });

  /**
   * Plan progress and velocity.
   *
   * Two different questions, deliberately reported as two different numbers:
   *
   *  - PROGRESS is "how much of the plan already exists" — a snapshot over `status`. A
   *    `from_repo` plan starts partly complete by construction, because its nodes describe code
   *    that is already written.
   *  - VELOCITY is "how much did we finish in this window" — and it can only count nodes that
   *    TRANSITIONED into `done`, which is what `plan_nodes.done_at` records. A node created
   *    already done contributes to progress and not to velocity. Conflating the two produces a
   *    chart that is one enormous spike on the day the plan was built.
   *
   * Coverage is reported rather than assumed: a node greened before `done_at` existed, or one
   * restored from the committed plan mirror, carries no date. Those are counted and named, so a
   * low velocity reading can be told apart from a missing measurement.
   *
   * Scoped through `repositories.user_id` — `plan_nodes` carries neither a user nor a task.
   */
  statsRoutes.get('/plan', async (c) => {
    const userId = c.get('userId');
    const q = parseStatsQuery(c.req.query());
    if (q.allUsers && c.get('userRole') !== 'admin') {
      throw new HttpError(403, 'Admin access required for install-wide statistics');
    }
    const db = ctx.db;
    const from = new Date(q.fromMs);
    const to = new Date(q.toMs);

    const scope = [
      ...(q.allUsers ? [] : [eq(schema.repositories.userId, userId)]),
      ...(q.repositoryId ? [eq(schema.planNodes.repositoryId, q.repositoryId)] : []),
    ];

    const rows = await db
      .select({
        repositoryId: schema.planNodes.repositoryId,
        repositoryName: schema.repositories.name,
        status: schema.planNodes.status,
        taskable: schema.planNodes.taskable,
        n: sql<number>`count(*)::int`,
        // Done nodes whose completion moment is actually known. The complement is what the
        // coverage note names.
        dated: sql<number>`count(*) filter (where ${schema.planNodes.doneAt} is not null)::int`,
      })
      .from(schema.planNodes)
      .innerJoin(schema.repositories, eq(schema.repositories.id, schema.planNodes.repositoryId))
      .where(scope.length ? and(...scope) : undefined)
      .groupBy(
        schema.planNodes.repositoryId,
        schema.repositories.name,
        schema.planNodes.status,
        schema.planNodes.taskable,
      );

    // Nodes that TRANSITIONED into done inside the window, for the velocity series. Bucketed by
    // the same JS day-cutter every other series uses, so a plan chart and a spend chart agree
    // about where a day starts.
    const completedRows = await db
      .select({ doneAt: schema.planNodes.doneAt })
      .from(schema.planNodes)
      .innerJoin(schema.repositories, eq(schema.repositories.id, schema.planNodes.repositoryId))
      .where(
        and(
          ...scope,
          isNotNull(schema.planNodes.doneAt),
          gte(schema.planNodes.doneAt, from),
          lt(schema.planNodes.doneAt, to),
        ),
      );

    const byDay = new Map<string, number>();
    for (const key of dayKeysBetween(q.fromMs, q.toMs, q.timeZone)) byDay.set(key, 0);
    for (const r of completedRows) {
      if (!r.doneAt) continue;
      const key = dayKey(r.doneAt.getTime(), q.timeZone);
      byDay.set(key, (byDay.get(key) ?? 0) + 1);
    }

    interface RepoAcc {
      repositoryId: string;
      name: string;
      total: number;
      taskable: number;
      byStatus: Record<string, number>;
      doneDated: number;
    }
    const repos = new Map<string, RepoAcc>();
    for (const r of rows) {
      const acc = repos.get(r.repositoryId) ?? {
        repositoryId: r.repositoryId,
        name: r.repositoryName ?? 'unknown',
        total: 0,
        taskable: 0,
        byStatus: {},
        doneDated: 0,
      };
      const n = Number(r.n) || 0;
      acc.total += n;
      if (r.taskable) acc.taskable += n;
      acc.byStatus[r.status] = (acc.byStatus[r.status] ?? 0) + n;
      if (r.status === 'done') acc.doneDated += Number(r.dated) || 0;
      repos.set(r.repositoryId, acc);
    }

    const repoList = [...repos.values()].sort((a, b) => b.total - a.total);
    const totals = repoList.reduce(
      (acc, r) => {
        acc.nodes += r.total;
        acc.taskable += r.taskable;
        acc.doneDated += r.doneDated;
        for (const [k, v] of Object.entries(r.byStatus))
          acc.byStatus[k] = (acc.byStatus[k] ?? 0) + v;
        return acc;
      },
      { nodes: 0, taskable: 0, doneDated: 0, byStatus: {} as Record<string, number> },
    );

    const done = totals.byStatus['done'] ?? 0;
    // `not_applicable` counts as settled: it is a verdict a person entered, and a node written
    // off is not outstanding work. Same rule the status roll-up applies when greening a parent.
    const settled = done + (totals.byStatus['not_applicable'] ?? 0);
    const remaining = Math.max(0, totals.nodes - settled);

    const completedInWindow = completedRows.length;
    const windowDays = Math.max(1, (q.toMs - q.fromMs) / 86_400_000);
    const perWeek = completedInWindow > 0 ? (completedInWindow / windowDays) * 7 : 0;

    return c.json({
      range: { from: from.toISOString(), to: to.toISOString(), timeZone: q.timeZone },
      totals: {
        nodes: totals.nodes,
        taskable: totals.taskable,
        byStatus: totals.byStatus,
        settled,
        remaining,
        // Progress over the WHOLE plan, not the window: "how much of this project exists".
        progressRatio: sampledRatio(settled, totals.nodes),
      },
      velocity: {
        completedInWindow,
        perWeek: Math.round(perWeek * 10) / 10,
        // Remaining work at the rate this window actually showed. Null rather than Infinity when
        // nothing completed: "at zero per week it never finishes" is arithmetic, not a forecast.
        projectedWeeksRemaining: perWeek > 0 ? Math.round((remaining / perWeek) * 10) / 10 : null,
        days: [...byDay.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([bucket, completed]) => ({ bucket, completed })),
      },
      coverage: {
        doneTotal: done,
        doneDated: totals.doneDated,
        doneUndated: Math.max(0, done - totals.doneDated),
      },
      repositories: repoList,
    });
  });
  return statsRoutes;
}
