import {
  isRenameBackup,
  pendingDatabaseRestore,
  type PendingDatabaseRestore,
} from '@haive/shared/database-restore';
import { claimParkStateSql } from '@haive/shared/task-claims';
import { loadStepRagQueryCounts } from './_rag-queries.js';
import {
  composedLspAllowedSet,
  resolvePreferredProvider,
  type PreferredProviderRecord,
} from '@haive/shared/cli-preferred-provider';
import { parseImageReferences } from '@haive/shared/composed-image-references';
import {
  ExecutionContractError,
  FIX_LOOP_TARGET_STEP_ID,
  executionContractSchema,
  fixLoopTargetStepId,
  pinnedTaskStepIds,
} from '@haive/shared/modularity';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import {
  logger,
  decideTaskWorktree,
  WORKTREE_SUBDIR,
  worktreeDirName,
  MODEL_HEALTH_STEP_IDS,
  resolveTaskCliProviderId,
  taskMayRunWithoutRepository,
  taskScratchSubpath,
  type CliRoleDescriptor,
  type CliTokenUsage,
  type InvocationCompaction,
  observedCompactionTokens,
  resolveContextWindow,
  codeReviewSeatRuns,
  adversarialQaRuns,
  adversarySeatRuns,
  refuterSeatRuns,
  REFUTER_SEAT_IDS,
  verifierSeatRuns,
  VERIFIER_SEAT_IDS,
  CONFIG_KEYS,
  configService,
  type PanelSettings,
} from '@haive/shared';
import { RESOURCE_LIMITS, lstatNoFollow, relUnder } from '@haive/shared/fs-safe';
import { summarizeThroughput, type ThroughputSummary } from '@haive/shared/stats';
import {
  providerBreakdownWhere,
  outputTokensSumSql,
  outputUnknownRunsSql,
  tokenSumSql,
  realCostUsdSql,
  type TaskProviderUsage,
} from '@haive/shared/stats-server';
import { getDb } from '../../db.js';
import { clearTaskPause } from '../../lib/task-control.js';
import { appendTaskEvent } from '../../lib/task-events.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../../lib/audit.js';
import { HttpError } from '../../context.js';
import {
  canRetryWithAi,
  compositionSurvivesWithout,
  type StepFlagMap,
} from '../../lib/step-flags.js';
import { uploadsStorageRoot } from '../../lib/uploads.js';
import { resolveMiningSeats, type MiningSeatMap } from '../../modules/mining-seats.js';
import { INSIGHT_AUTO_ACTION_AVAILABLE } from '@haive/shared/schemas';
import { museCodeGateOpen } from '../../lib/muse-code-gate.js';

export const TASK_REPOSITORY_COLUMNS = {
  id: true,
  name: true,
  source: true,
  writable: true,
} as const;

export const MAX_FILE_CONTENT_BYTES = 512 * 1024;
export const TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yml',
  '.yaml',
  '.toml',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.php',
  '.sh',
  '.html',
  '.css',
  '.scss',
  '.sql',
  '.xml',
  '.env',
  '.lock',
  '.ini',
  '.conf',
  '.gitignore',
  '.dockerignore',
  '.editorconfig',
]);

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.avif',
]);

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

/** Best-effort MIME for the raw-bytes endpoint. Images get a precise type so
 *  the browser previews them; everything else is octet-stream (forces a
 *  download rather than rendering untrusted bytes inline). */
export function mimeForExtension(ext: string): string {
  return IMAGE_MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** The explicit per-step CLI preference rows, keyed by step. Loaded once for a set of steps
 *  and shared by the two readers of the same rules: the step enricher below (one task, every
 *  step) and the listing's provider resolution (many tasks, one current step each), which
 *  would otherwise need an enricher call — and its queries — per row of a 3s-polled page. */
interface StepCliPrefRows {
  byStep: Map<string, string>;
  byStepEffort: Map<string, string | null>;
  roleByStep: Map<string, Map<string, string>>;
  roleEffortByStep: Map<string, Map<string, string | null>>;
}

function emptyStepCliPrefRows(): StepCliPrefRows {
  return {
    byStep: new Map(),
    byStepEffort: new Map(),
    roleByStep: new Map(),
    roleEffortByStep: new Map(),
  };
}

async function loadStepCliPrefRows(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  userId: string,
  stepIds: string[],
  miningSeats: MiningSeatMap,
): Promise<StepCliPrefRows> {
  const out = emptyStepCliPrefRows();
  if (stepIds.length === 0) return out;
  const prefs = await db
    .select()
    .from(schema.userStepCliPreferences)
    .where(
      and(
        eq(schema.userStepCliPreferences.userId, userId),
        inArray(schema.userStepCliPreferences.stepId, stepIds),
        // Only explicit per-step overrides surface in the UI; legacy
        // auto-recorded rows (explicit=false) fall back to the task default.
        eq(schema.userStepCliPreferences.explicit, true),
      ),
    );
  for (const p of prefs) {
    out.byStep.set(p.stepId, p.cliProviderId);
    out.byStepEffort.set(p.stepId, p.effortLevel);
  }

  // Per-role prefs, only for steps that declare CLI roles or fan-out seats. Both kinds
  // live in the same (user, step, role) table, so one query serves both.
  const roleStepIds = stepIds.filter((sid) => flags.get(sid)?.cliRoles ?? miningSeats[sid]);
  if (roleStepIds.length > 0) {
    const rolePrefs = await db
      .select()
      .from(schema.userStepCliRolePreferences)
      .where(
        and(
          eq(schema.userStepCliRolePreferences.userId, userId),
          inArray(schema.userStepCliRolePreferences.stepId, roleStepIds),
          eq(schema.userStepCliRolePreferences.explicit, true),
        ),
      );
    for (const p of rolePrefs) {
      const m = out.roleByStep.get(p.stepId) ?? new Map<string, string>();
      m.set(p.role, p.cliProviderId);
      out.roleByStep.set(p.stepId, m);
      const me = out.roleEffortByStep.get(p.stepId) ?? new Map<string, string | null>();
      me.set(p.role, p.effortLevel);
      out.roleEffortByStep.set(p.stepId, me);
    }
  }
  return out;
}

interface TaskCliChoice {
  cliProviderId: string | null;
  effortLevel: string | null;
  roundChoice?: boolean;
}

/** `task_step_cli_choices` as taskId -> stepId -> role -> choice: what was picked for a slot
 *  WITHIN that task, read before any saved preference. A NULL provider is the task clearing
 *  the slot, so the saved preference stays out of it there. */
async function loadTaskCliChoices(
  db: ReturnType<typeof getDb>,
  taskIds: string[],
): Promise<Map<string, Map<string, Map<string, TaskCliChoice>>>> {
  const out = new Map<string, Map<string, Map<string, TaskCliChoice>>>();
  if (taskIds.length === 0) return out;
  const rows = await db
    .select()
    .from(schema.taskStepCliChoices)
    .where(inArray(schema.taskStepCliChoices.taskId, taskIds))
    // Keep full database timestamp precision and the worker's tie break.
    .orderBy(desc(schema.taskStepCliChoices.updatedAt), asc(schema.taskStepCliChoices.role));
  for (const r of rows) {
    const byStep = out.get(r.taskId) ?? new Map<string, Map<string, TaskCliChoice>>();
    const byRole = byStep.get(r.stepId) ?? new Map<string, TaskCliChoice>();
    byRole.set(r.role, { cliProviderId: r.cliProviderId, effortLevel: r.effortLevel });
    byStep.set(r.stepId, byRole);
    out.set(r.taskId, byStep);
  }
  return out;
}

async function loadFixTargetStepIds(
  db: ReturnType<typeof getDb>,
  taskIds: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (taskIds.length === 0) return out;
  const rows = await db
    .select({ id: schema.tasks.id, executionContract: schema.tasks.executionContract })
    .from(schema.tasks)
    .where(inArray(schema.tasks.id, taskIds));
  for (const r of rows) {
    out.set(r.id, fixTargetStepIdOrNull(r.executionContract));
  }
  return out;
}

function fixTargetStepIdOrNull(contract: unknown): string | null {
  try {
    return fixLoopTargetStepId(contract);
  } catch (err) {
    if (!(err instanceof ExecutionContractError)) throw err;
    return null;
  }
}

const hasRoundSlot = (byRole: Map<string, TaskCliChoice> | undefined): boolean =>
  [...(byRole?.keys() ?? [])].some((role) => role.startsWith('fix:'));

// loadTaskCliChoices keeps each role map newest first. Only the implementation's
// exact fix round competes with the ordinary default slot; other roles stay independent.
function taskCliSlot(
  choices: Map<string, TaskCliChoice> | undefined,
  stepId: string,
  role: string,
  round = 0,
  fixTarget: string | null = FIX_LOOP_TARGET_STEP_ID,
): TaskCliChoice | undefined {
  if (stepId !== fixTarget || role !== 'default' || round < 1) return choices?.get(role);
  const roundRole = `fix:${round}:default`;
  const match = [...(choices ?? [])].find(([slot]) => slot === role || slot === roundRole);
  return match ? { ...match[1], roundChoice: match[0] === roundRole } : undefined;
}

/** The worker refuses an active round slot when its provider was deleted, is no longer
 * owned, or is disabled. An ordinary NULL choice still clears the slot and falls through. */
function unavailableRoundChoice(
  choice: TaskCliChoice | undefined,
  ownedProviders: readonly { id: string; enabled: boolean }[],
): boolean {
  return (
    !!choice?.roundChoice && !ownedProviders.some((p) => p.id === choice.cliProviderId && p.enabled)
  );
}

const INSIGHT_STEP_ID = '08e-insights-triage';
const INSIGHT_TRIAGE_SEAT = 'triage';

interface SeatTask {
  autoActOnInsights?: boolean | null;
  adversarialQaLevel?: string | null;
}

const hasPanel = (stepId: string): boolean =>
  stepId === '08c-code-review' || stepId === '08d-adversarial-qa';

interface PanelSettingsByStep {
  refute: PanelSettings;
  verify: PanelSettings;
}

/** The live admin settings for 08c's refuter panel and 08d's verifier panel. Undefined when they
 *  cannot be read, which lists every seat. */
async function loadPanelSettings(): Promise<PanelSettingsByStep | undefined> {
  try {
    const [refuteEnabled, refuteLenses, verifyEnabled, verifyLenses] = await Promise.all([
      configService.getBoolean(CONFIG_KEYS.REVIEW_REFUTE_ENABLED, true),
      configService.getNumber(CONFIG_KEYS.REVIEW_REFUTE_LENSES, REFUTER_SEAT_IDS.length),
      configService.getBoolean(CONFIG_KEYS.QA_VERIFY_ENABLED, true),
      configService.getNumber(CONFIG_KEYS.QA_VERIFY_LENSES, VERIFIER_SEAT_IDS.length),
    ]);
    return {
      refute: { enabled: refuteEnabled, lensCount: refuteLenses },
      verify: { enabled: verifyEnabled, lensCount: verifyLenses },
    };
  } catch (err) {
    logger.warn({ err }, 'Cannot read the review panel settings; listing every seat');
    return undefined;
  }
}

/** The settings one step's panel runs by: what its `detect` stored, which the worker prefers to the
 *  live read (`refuteEnabled ?? configService…`), else the live one. */
function panelsFor(
  live: PanelSettingsByStep | undefined,
  detectOutput: unknown,
): PanelSettingsByStep | undefined {
  if (!live) return undefined;
  const d = (detectOutput ?? {}) as {
    refuteEnabled?: boolean;
    refuteLensCount?: number;
    verifyEnabled?: boolean;
    verifyLensCount?: number;
  };
  return {
    refute: {
      enabled: d.refuteEnabled ?? live.refute.enabled,
      lensCount: d.refuteLensCount ?? live.refute.lensCount,
    },
    verify: {
      enabled: d.verifyEnabled ?? live.verify.enabled,
      lensCount: d.verifyLensCount ?? live.verify.lensCount,
    },
  };
}

/** By task id, the `detect` output of each listed task's current 08c or 08d row in its current
 *  round, for `panelsFor`. */
async function loadPanelDetects(
  db: ReturnType<typeof getDb>,
  tasks: readonly { id: string; currentStepId: string | null; currentRound?: number }[],
): Promise<Map<string, unknown>> {
  const atPanel = tasks.filter((t) => t.currentStepId && hasPanel(t.currentStepId));
  if (atPanel.length === 0) return new Map();
  const rows = await db
    .select({
      taskId: schema.taskSteps.taskId,
      stepId: schema.taskSteps.stepId,
      round: schema.taskSteps.round,
      detectOutput: schema.taskSteps.detectOutput,
    })
    .from(schema.taskSteps)
    .where(
      and(
        inArray(
          schema.taskSteps.taskId,
          atPanel.map((t) => t.id),
        ),
        inArray(schema.taskSteps.stepId, ['08c-code-review', '08d-adversarial-qa']),
      ),
    );
  const byRow = new Map(rows.map((r) => [`${r.taskId}:${r.stepId}:${r.round}`, r.detectOutput]));
  return new Map(
    atPanel.map((t) => [t.id, byRow.get(`${t.id}:${t.currentStepId}:${t.currentRound ?? 0}`)]),
  );
}

/** Whether this task dispatches the seat: the insight step's Triage seat only when the task acts
 *  on insights automatically, 08c's lens reviewers and 08d's adversaries by its QA level, 08c's
 *  refuter and 08d's verifier seats by the admin's panel settings, and none of 08d's where the level
 *  skips 08d. */
function taskRunsSeat(
  task: SeatTask,
  stepId: string,
  seatId: string,
  panels?: PanelSettingsByStep,
): boolean {
  if (stepId === INSIGHT_STEP_ID && seatId === INSIGHT_TRIAGE_SEAT) {
    return INSIGHT_AUTO_ACTION_AVAILABLE && task.autoActOnInsights === true;
  }
  if (stepId === '08c-code-review') {
    return (
      codeReviewSeatRuns(seatId, task.adversarialQaLevel) &&
      (!panels || refuterSeatRuns(seatId, panels.refute))
    );
  }
  if (stepId === '08d-adversarial-qa') {
    return (
      adversarialQaRuns(task.adversarialQaLevel) &&
      adversarySeatRuns(seatId, task.adversarialQaLevel) &&
      (!panels || verifierSeatRuns(seatId, panels.verify))
    );
  }
  return true;
}

/** Without a task every seat is listed, so this returns undefined. */
async function loadSeatTask(
  db: ReturnType<typeof getDb>,
  taskId: string | null,
  stepIds: readonly string[],
): Promise<SeatTask | undefined> {
  if (
    taskId === null ||
    !stepIds.some(
      (id) => id === INSIGHT_STEP_ID || id === '08c-code-review' || id === '08d-adversarial-qa',
    )
  ) {
    return undefined;
  }
  const [task] = await db
    .select({
      autoActOnInsights: schema.tasks.autoActOnInsights,
      adversarialQaLevel: schema.tasks.adversarialQaLevel,
    })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId));
  return task ?? {};
}

/** Read the same retained effective references as worker lspDispatchState, without readiness I/O. */
export async function loadComposedProviderSets(
  db: ReturnType<typeof getDb>,
  taskIds: string[],
  onMalformedPin?: (taskId: string) => void,
) {
  const out = new Map<string, string[]>();
  if (!taskIds.length) return out;
  const tasks = await db
    .select({
      id: schema.tasks.id,
      envTemplateId: schema.tasks.envTemplateId,
      metadata: schema.tasks.metadata,
      cliProviderId: schema.tasks.cliProviderId,
    })
    .from(schema.tasks)
    .where(inArray(schema.tasks.id, taskIds));
  const templateIds = [
    ...new Set(tasks.flatMap((t) => (t.envTemplateId ? [t.envTemplateId] : []))),
  ];
  if (!templateIds.length) return out;
  const templates = await db
    .select({ id: schema.envTemplates.id, declaredDeps: schema.envTemplates.declaredDeps })
    .from(schema.envTemplates)
    .where(inArray(schema.envTemplates.id, templateIds));
  for (const task of tasks) {
    if (
      templates.find((t) => t.id === task.envTemplateId)?.declaredDeps
        ?.lspInstallContractVersion === 2
    ) {
      try {
        out.set(
          task.id,
          parseImageReferences(task.metadata)
            .entries.filter((e) => e.effective)
            .map((e) => e.providerId),
        );
      } catch {
        onMalformedPin?.(task.id);
        logger.warn({ taskId: task.id }, 'Cannot read composed provider pin; using raw CLI view');
      }
    }
  }
  return out;
}

function effectiveStepProvider(args: {
  providers: readonly (PreferredProviderRecord & { createdAt: Date })[];
  composedIds: string[];
  taskProviderId: string | null;
  choices: Map<string, TaskCliChoice> | undefined;
  stepId: string;
  role: string;
  round: number;
  fixTarget: string | null | undefined;
  ignoreSaved: boolean;
  savedDefault: string | null;
  savedRoles: Map<string, string>;
  museCodeAllowed?: boolean;
}): { preferredId: string | null; effectiveId: string | null } {
  const { providers, taskProviderId } = args;
  const listed = (id: string | null | undefined) => !!id && providers.some((p) => p.id === id);
  const slot = (role: string, round: number) =>
    taskCliSlot(args.choices, args.stepId, role, round, args.fixTarget);
  let id = taskProviderId;
  let saved = false;
  const read = (role: string, round: number): boolean => {
    const choice = slot(role, round);
    if (choice) {
      if (listed(choice.cliProviderId)) {
        id = choice.cliProviderId;
        return true;
      }
      return role === 'default'; // default clear stops saved fallthrough; role clear falls to default
    }
    const pref = role === 'default' ? args.savedDefault : args.savedRoles.get(role);
    if (!args.ignoreSaved && listed(pref)) {
      id = pref!;
      saved = true;
      return true;
    }
    return false;
  };
  if (args.role === 'default' || !read(args.role, 0))
    read('default', args.role === 'default' ? args.round : 0);
  const preferred = resolvePreferredProvider({
    providers,
    preferredProviderId: id,
    savedPreference: saved ? { taskProviderId } : undefined,
    composedLspProviderIds: args.composedIds,
  });
  if (preferred.kind === 'locked') return { preferredId: null, effectiveId: null };
  if (preferred.kind === 'disabled')
    return { preferredId: preferred.provider.id, effectiveId: preferred.provider.id };
  const allowed = composedLspAllowedSet(providers, args.composedIds)!;
  return {
    preferredId: preferred.providerId,
    effectiveId:
      preferred.providerId ??
      resolveTaskCliProviderId(
        null,
        providers.filter((p) => allowed.has(p.id)),
        args.museCodeAllowed,
      ),
  };
}

export async function enrichStepsWithCliPreferences<
  T extends { stepId: string; round?: number; detectOutput?: unknown },
>(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  userId: string,
  steps: T[],
  taskId: string | null,
  ignoreSaved = false,
  round = 0,
): Promise<
  (T & {
    preferredCliProviderId: string | null;
    /** Post-lock providers for display; an empty array is a dispatch refusal. */
    effectiveCliProviderIds?: string[];
    /** Post-lock explicit binding; null floats and must not count as a disable hold. */
    effectivePreferredCliProviderId?: string | null;
    /** Active round choice cannot dispatch; never interpret it as a cleared slot. */
    roundCliUnavailable?: true;
    /** Per-step effort override (null = use the provider's configured effort);
     *  drives the per-step effort dropdown's selected value. */
    preferredEffortLevel: string | null;
    /** Present only for multi-CLI steps (catalog cli_roles); drives the per-role
     *  dropdowns and their currently-selected providers in the UI. */
    cliRoles?: readonly CliRoleDescriptor[];
    cliRoleProviders?: Record<string, string | null>;
    cliRoleEfforts?: Record<string, string | null>;
    /** Present only for fan-out steps (core or active module seats); drives the per-seat
     *  dropdowns. Deliberately a SEPARATE field from cliRoles: that one's presence and
     *  length carry loop semantics (loopPassesPerRound, isResumableStep), which a
     *  parallel fan-out must not inherit. */
    miningSeats?: readonly CliRoleDescriptor[];
    miningSeatProviders?: Record<string, string | null>;
    miningSeatEfforts?: Record<string, string | null>;
  })[]
> {
  const stepIds = [...new Set(steps.map((s) => s.stepId))];
  const miningSeats = await resolveMiningSeats(db);
  const seatTask = await loadSeatTask(db, taskId, stepIds);
  const panels = seatTask && stepIds.some(hasPanel) ? await loadPanelSettings() : undefined;
  const { byStep, byStepEffort, roleByStep, roleEffortByStep } = await loadStepCliPrefRows(
    db,
    flags,
    userId,
    stepIds,
    miningSeats,
  );
  const choicesByStep =
    stepIds.length > 0 && taskId !== null
      ? ((await loadTaskCliChoices(db, [taskId])).get(taskId) ??
        new Map<string, Map<string, TaskCliChoice>>())
      : new Map<string, Map<string, TaskCliChoice>>();
  const fixTarget =
    taskId !== null && steps.some((s) => hasRoundSlot(choicesByStep.get(s.stepId)))
      ? (await loadFixTargetStepIds(db, [taskId])).get(taskId)
      : FIX_LOOP_TARGET_STEP_ID;
  const hasRoundChoice = steps.some(
    (s) =>
      taskCliSlot(choicesByStep.get(s.stepId), s.stepId, 'default', s.round ?? round, fixTarget)
        ?.roundChoice,
  );
  const composedSets = await loadComposedProviderSets(db, taskId ? [taskId] : []);
  const composedIds = taskId ? composedSets.get(taskId) : undefined;
  const [taskProvider] =
    composedIds !== undefined
      ? await db
          .select({ cliProviderId: schema.tasks.cliProviderId })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, taskId!))
      : [];
  const ownedProviders =
    hasRoundChoice || composedIds !== undefined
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
  const museCodeAllowed =
    !ownedProviders.some((p) => p.name === 'muse-code') || (await museCodeGateOpen(userId));
  return steps.map((s) => {
    const roles = flags.get(s.stepId)?.cliRoles ?? undefined;
    const seats = seatTask
      ? miningSeats[s.stepId]?.filter((seat) =>
          taskRunsSeat(seatTask, s.stepId, seat.id, panelsFor(panels, s.detectOutput)),
        )
      : miningSeats[s.stepId];
    const roleProviders = roleByStep.get(s.stepId) ?? new Map<string, string>();
    const roleEfforts = roleEffortByStep.get(s.stepId) ?? new Map<string, string | null>();
    const choices = choicesByStep.get(s.stepId);
    const honor = (value: string | null): string | null => (ignoreSaved ? null : value);
    const provider = (role: string, saved: string | null): string | null => {
      const choice = taskCliSlot(choices, s.stepId, role, s.round ?? round, fixTarget);
      return choice ? choice.cliProviderId : honor(saved);
    };
    // A cleared slot has no effort, including one whose chosen provider was deleted since:
    // SET NULL clears the provider and leaves the effort that went with it.
    const effort = (role: string, saved: string | null): string | null => {
      const choice = taskCliSlot(choices, s.stepId, role, s.round ?? round, fixTarget);
      if (choice) return choice.cliProviderId ? choice.effortLevel : null;
      return honor(saved);
    };
    const effective =
      composedIds !== undefined
        ? (role: string) =>
            effectiveStepProvider({
              providers: ownedProviders,
              composedIds,
              taskProviderId: taskProvider?.cliProviderId ?? null,
              choices,
              stepId: s.stepId,
              role,
              round: s.round ?? round,
              fixTarget,
              ignoreSaved,
              savedDefault: byStep.get(s.stepId) ?? null,
              savedRoles: roleProviders,
              museCodeAllowed,
            })
        : null;
    const unavailable = unavailableRoundChoice(
      taskCliSlot(choices, s.stepId, 'default', s.round ?? round, fixTarget),
      ownedProviders,
    );
    const effectiveIds = effective
      ? [
          ...new Set(
            ['default', ...(roles ?? []).map((r) => r.id), ...(seats ?? []).map((r) => r.id)]
              .map((role) => effective(role).effectiveId)
              .filter((id): id is string => !!id),
          ),
        ]
      : undefined;
    return {
      ...s,
      ...(effective
        ? {
            effectivePreferredCliProviderId: unavailable ? null : effective('default').preferredId,
            effectiveCliProviderIds: unavailable ? [] : effectiveIds!,
          }
        : {}),
      preferredCliProviderId: provider('default', byStep.get(s.stepId) ?? null),
      preferredEffortLevel: effort('default', byStepEffort.get(s.stepId) ?? null),
      ...(unavailableRoundChoice(
        taskCliSlot(choices, s.stepId, 'default', s.round ?? round, fixTarget),
        ownedProviders,
      )
        ? { roundCliUnavailable: true as const }
        : {}),
      ...(roles
        ? {
            cliRoles: roles,
            cliRoleProviders: Object.fromEntries(
              roles.map((r) => [r.id, provider(r.id, roleProviders.get(r.id) ?? null)]),
            ),
            cliRoleEfforts: Object.fromEntries(
              roles.map((r) => [r.id, effort(r.id, roleEfforts.get(r.id) ?? null)]),
            ),
          }
        : {}),
      ...(seats
        ? {
            miningSeats: seats,
            miningSeatProviders: Object.fromEntries(
              seats.map((r) => [r.id, provider(r.id, roleProviders.get(r.id) ?? null)]),
            ),
            miningSeatEfforts: Object.fromEntries(
              seats.map((r) => [r.id, effort(r.id, roleEfforts.get(r.id) ?? null)]),
            ),
          }
        : {}),
    };
  });
}

/** Every CLI provider each task's CURRENT step will actually spend, keyed by task id.
 *
 *  `tasks.cli_provider_id` is the fallback of LAST RESORT, not the answer: a per-step choice
 *  made in the task, else an explicit saved preference — and, on a fan-out/multi-role step, a
 *  per-seat one — overrides it, exactly as the worker's `resolvePreferredCli` resolves it at
 *  dispatch. The listing's usage
 *  strip is scoped to the rows on screen and had only the task column to key on, so it named
 *  an allowance the tasks were not spending: MEASURED on the dev install, two tasks whose task
 *  provider was an ollama fixture had run 233 codex and 14 claude-code invocations and zero
 *  ollama ones, and the strip therefore drew nothing at all while both subscriptions had live
 *  meters.
 *
 *  Same fall-through and dedup as web's `stepCliProviderIds`, which does
 *  this on the task DETAIL page from the already-enriched step objects. This is the batched
 *  server-side twin for listing rows, which carry no steps: a few queries for a whole page.
 *
 *  A task with no current step (or whose step has no pref) yields just its own provider, i.e.
 *  what the listing already showed. The result is never empty-by-accident: an empty array
 *  means the user has no enabled provider to default to (and no saved pref names one). A pick
 *  whose provider exists is kept even when it is switched off, since the worker holds the step
 *  on it; only a provider that no longer exists falls through, and the task's implicit default
 *  stays the oldest enabled one. */
export async function resolveCurrentStepCliProviderIds(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  userId: string,
  tasks: readonly {
    id: string;
    currentStepId: string | null;
    currentRound?: number;
    cliProviderId: string | null;
    ignoreSavedStepClis: boolean;
    autoActOnInsights?: boolean;
    adversarialQaLevel?: string | null;
  }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (tasks.length === 0) return out;
  const stepIds = [...new Set(tasks.map((t) => t.currentStepId).filter((s): s is string => !!s))];
  // A pick on a provider that exists is kept even when it is switched off: the worker holds
  // the step on it. Only a pick whose provider no longer exists falls through to the default.
  const providerRows = await db
    .select({
      id: schema.cliProviders.id,
      name: schema.cliProviders.name,
      label: schema.cliProviders.label,
      enabled: schema.cliProviders.enabled,
      createdAt: schema.cliProviders.createdAt,
    })
    .from(schema.cliProviders)
    .where(eq(schema.cliProviders.userId, userId));
  const listed = new Set(providerRows.map((p) => p.id));
  const miningSeats = await resolveMiningSeats(db);
  const prefs = await loadStepCliPrefRows(db, flags, userId, stepIds, miningSeats);
  const choices = await loadTaskCliChoices(
    db,
    tasks.map((t) => t.id),
  );

  const fixTargets = await loadFixTargetStepIds(
    db,
    tasks
      .filter((t) => t.currentStepId && hasRoundSlot(choices.get(t.id)?.get(t.currentStepId)))
      .map((t) => t.id),
  );

  const composedSets = await loadComposedProviderSets(
    db,
    tasks.map((t) => t.id),
  );
  const museCodeAllowed =
    !providerRows.some((p) => p.name === 'muse-code') || (await museCodeGateOpen(userId));
  const panels = stepIds.some(hasPanel) ? await loadPanelSettings() : undefined;
  const panelDetects = panels ? await loadPanelDetects(db, tasks) : new Map<string, unknown>();
  for (const task of tasks) {
    const stepId = task.currentStepId;
    const taskPanels = panelsFor(panels, panelDetects.get(task.id));
    const stepChoices = stepId ? choices.get(task.id)?.get(stepId) : undefined;
    if (
      unavailableRoundChoice(
        taskCliSlot(
          stepChoices,
          stepId ?? '',
          'default',
          task.currentRound,
          fixTargets.get(task.id),
        ),
        providerRows,
      )
    ) {
      out.set(task.id, []);
      continue;
    }
    const composedIds = composedSets.get(task.id);
    if (composedIds !== undefined) {
      const roles = [
        ...((stepId ? miningSeats[stepId] : undefined) ?? []),
        ...((stepId ? flags.get(stepId)?.cliRoles : undefined) ?? []),
      ].filter((r) => taskRunsSeat(task, stepId ?? '', r.id, taskPanels));
      const ids = ['default', ...roles.map((r) => r.id)].map(
        (role) =>
          effectiveStepProvider({
            providers: providerRows,
            composedIds,
            taskProviderId: task.cliProviderId,
            choices: stepChoices,
            stepId: stepId ?? '',
            role,
            round: task.currentRound ?? 0,
            fixTarget: fixTargets.get(task.id),
            ignoreSaved: task.ignoreSavedStepClis,
            savedDefault: (stepId ? prefs.byStep.get(stepId) : null) ?? null,
            savedRoles: (stepId ? prefs.roleByStep.get(stepId) : null) ?? new Map(),
            museCodeAllowed,
          }).effectiveId,
      );
      out.set(task.id, [...new Set(ids.filter((id): id is string => !!id))]);
      continue;
    }
    const honor = (value: string | null): string | null =>
      task.ignoreSavedStepClis ? null : value;
    const slot = (role: string, saved: string | null): string | null => {
      const choice = taskCliSlot(
        stepChoices,
        stepId ?? '',
        role,
        task.currentRound,
        fixTargets.get(task.id),
      );
      return choice ? choice.cliProviderId : honor(saved);
    };
    const usable = (id: string | null): string | null => (id && listed.has(id) ? id : null);
    const roleProviders =
      (stepId ? prefs.roleByStep.get(stepId) : undefined) ?? new Map<string, string>();
    const stepDefault =
      usable(stepId ? slot('default', prefs.byStep.get(stepId) ?? null) : null) ??
      resolveTaskCliProviderId(task.cliProviderId, providerRows, museCodeAllowed);

    const ids: string[] = [];
    const push = (id: string | null) => {
      if (id && !ids.includes(id)) ids.push(id);
    };
    push(stepDefault);
    // The step default is kept even when every seat is set: it is the fallthrough for a seat
    // the user never touched, and it runs a fan-out step's summary pass.
    for (const seat of (stepId ? miningSeats[stepId] : undefined) ?? []) {
      if (!taskRunsSeat(task, stepId ?? '', seat.id, taskPanels)) continue;
      push(usable(slot(seat.id, roleProviders.get(seat.id) ?? null)) ?? stepDefault);
    }
    for (const role of (stepId ? flags.get(stepId)?.cliRoles : undefined) ?? []) {
      push(usable(slot(role.id, roleProviders.get(role.id) ?? null)) ?? stepDefault);
    }
    out.set(task.id, ids);
  }
  return out;
}

export async function findActiveCliInvocation(
  db: ReturnType<typeof getDb>,
  taskId: string,
  options: { startedOnly?: boolean } = {},
): Promise<{ id: string; taskStepId: string | null; steerable: boolean } | null> {
  const rows = await db
    .select({
      id: schema.cliInvocations.id,
      taskStepId: schema.cliInvocations.taskStepId,
      steerable: schema.cliInvocations.steerable,
    })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskId, taskId),
        options.startedOnly ? isNotNull(schema.cliInvocations.startedAt) : undefined,
        isNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
      ),
    )
    .orderBy(desc(schema.cliInvocations.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

/** The runs of a task that GET /tasks/:id/tool-usage rolls up: not replaced, attributed to a step
 *  or to a step's recap. */
export function rolledUpRunsOf(taskId: string): SQL {
  const inv = schema.cliInvocations;
  return and(
    eq(inv.taskId, taskId),
    isNull(inv.supersededAt),
    or(isNotNull(inv.taskStepId), isNotNull(inv.summaryForStepId)),
  )!;
}

/** Digest of the rolled-up runs that have ended: which, when, and whether `tool_usage` is written.
 *  Not their number, which stays put when a run is replaced and its replacement finishes. */
export async function loadFinishedRunsRevision(
  db: ReturnType<typeof getDb>,
  taskId: string,
): Promise<string> {
  const inv = schema.cliInvocations;
  const runState = sql`concat_ws(' ', ${inv.id}, ${inv.endedAt}, ${inv.toolUsage} is not null)`;
  const [row] = await db
    .select({ revision: sql<string | null>`md5(string_agg(${runState}, ',' order by ${inv.id}))` })
    .from(inv)
    .where(and(rolledUpRunsOf(taskId), isNotNull(inv.endedAt)));
  return row?.revision ?? '';
}

/** `task_steps.id` of every step in `taskIds` that is WHOLLY parked on the agent gate: it holds
 *  an invocation enqueued but not started (`started_at IS NULL`, not ended, not superseded) and
 *  none of its invocations is actually running — a job sitting in the cli-exec queue because
 *  MAX_PARALLEL_AGENTS is saturated or the per-task cap deferred it. Feeds deriveSlotWait's
 *  agent-slot branch.
 *
 *  The "none running" half is what makes a FAN-OUT step honest. A mining/DAG step dispatches N
 *  invocations at once and cli-exec runs `concurrency` of them, so N > concurrency leaves
 *  siblings enqueued for the whole step — on the queued-row test alone every such step reads as
 *  parked while its agents stream output, which drops the task out of the "Running" listing and
 *  badges it "waiting: agent slot". A step with one live agent is working, not queued.
 *
 *  Two queries per page rather than a correlated NOT EXISTS: same round-trip cost in practice
 *  and the set arithmetic stays readable. Empty set when called with no ids. */
export async function findQueuedInvocationStepIds(
  db: ReturnType<typeof getDb>,
  taskIds: string[],
): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const stepIdsWhere = (startedAt: ReturnType<typeof isNull>) =>
    db
      .selectDistinct({ taskStepId: schema.cliInvocations.taskStepId })
      .from(schema.cliInvocations)
      .where(
        and(
          inArray(schema.cliInvocations.taskId, taskIds),
          startedAt,
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
        ),
      );
  const [queued, running] = await Promise.all([
    stepIdsWhere(isNull(schema.cliInvocations.startedAt)),
    stepIdsWhere(isNotNull(schema.cliInvocations.startedAt)),
  ]);
  const busy = new Set(running.map((r) => r.taskStepId));
  return new Set(
    queued.map((r) => r.taskStepId).filter((id): id is string => id !== null && !busy.has(id)),
  );
}

/** SQL predicate for the `waiting_slot` listing filter: the task's CURRENT step is parked
 *  waiting for capacity. Mirrors deriveSlotWait rule-for-rule as fed by
 *  findQueuedInvocationStepIds (runtime park = pending + a live wait marker; agent park =
 *  waiting_cli OR running, plus an unstarted invocation and NOTHING running — see that helper
 *  for why a fan-out step needs the second half). `running` stays here for the moment between a
 *  mining / DAG fan-out barrier and the hand-off: the barrier reports `waiting_cli` upward
 *  without writing it to the step row, and the hand-off (`handleResult`) then writes it to a row
 *  still reading `running`. Before the hand-off wrote it a step blocked on N queued agents kept
 *  `running` and a status-only test listed it as working. Kept in lockstep with
 *  AGENT_PARK_STATUSES in @haive/shared's deriveSlotWait —
 *  when these two disagree the badge and the filter contradict each other. Scoped to
 *  current_step_id/current_round for the same reason the helper is — a stale marker on an
 *  older round must not make a working task look queued. Caller adds the
 *  `tasks.status = 'running'` term, so this stays a pure "is the current step parked" test and
 *  the count query and the page query can share it. */
export function currentStepParkedSql() {
  return sql`EXISTS (
    SELECT 1 FROM ${schema.taskSteps} ts
    WHERE ts.task_id = ${schema.tasks.id}
      AND ts.step_id = ${schema.tasks.currentStepId}
      AND ts.round = ${schema.tasks.currentRound}
      AND (
        (ts.status IN ('pending', 'running', 'waiting_cli') AND ${claimParkStateSql({ id: sql`ts.id`, taskId: sql`ts.task_id`, claimWaitId: sql`ts.claim_wait_id`, waitingStartedAt: sql`ts.waiting_started_at`, rerunGeneration: sql`ts.rerun_generation` })} IS NOT NULL)
        OR (${schema.tasks.status} = 'running' AND ts.claim_wait_id IS NULL AND ts.status = 'pending' AND ts.waiting_started_at IS NOT NULL)
        OR (${schema.tasks.status} = 'running' AND ts.claim_wait_id IS NULL AND ts.status IN ('waiting_cli', 'running') AND EXISTS (
          SELECT 1 FROM ${schema.cliInvocations} ci
          WHERE ci.task_step_id = ts.id
            AND ci.started_at IS NULL
            AND ci.ended_at IS NULL
            AND ci.superseded_at IS NULL)
          AND NOT EXISTS (
          SELECT 1 FROM ${schema.cliInvocations} ci
          WHERE ci.task_step_id = ts.id
            AND ci.started_at IS NOT NULL
            AND ci.ended_at IS NULL
            AND ci.superseded_at IS NULL))
      ))`;
}

/** Why the "What the agent did" panel is empty when it should not be.
 *
 *  The recap pass is best-effort end to end: a failed one leaves `task_steps.summary` NULL and
 *  never touches the step machine, so the step reads as a clean success and the panel simply
 *  does not render. Absence alone cannot tell "this step asked for no recap" from "the
 *  summarizer errored", and the second case is a misconfigured CLI the user has to be told
 *  about — a summary provider pointed at an unreachable endpoint fails every step of the task
 *  in silence.
 *
 *  Decided here rather than in the browser for the same reason `modelIdentityBanner` is decided
 *  at capture: this is where the evidence (exit code, end time, error text) is. The web gates
 *  on the PRESENCE of this object and uses `message` only as the words inside the panel. */
export interface StepSummaryFailure {
  message: string;
  /** Which CLI was asked to write the recap — `tasks.summary_cli_provider_id` when set, else
   *  the step's own chain. Named because the fix is usually to change that provider. */
  providerLabel: string | null;
}

/** Shape of the aggregated latest recap invocation. Dates arrive as strings via json_build_object. */
interface LatestSummaryRun {
  endedAt: string | null;
  exitCode: number | null;
  errorMessage: string | null;
  providerLabel: string | null;
}

/** The same failure test `supersedeBlockingInvocation` uses: a non-zero exit, a NULL exit
 *  (killed / orphaned), or any error text on a run that ended without a result. A run still in
 *  flight (`endedAt` null) is not a failure — the recap may yet arrive. */
function resolveSummaryFailure(run: LatestSummaryRun | null): StepSummaryFailure | null {
  if (!run || run.endedAt == null) return null;
  const errorText = run.errorMessage?.trim() ?? '';
  const failed = run.exitCode == null || run.exitCode !== 0 || errorText.length > 0;
  if (!failed) return null;
  const message =
    errorText.length > 0
      ? errorText
      : run.exitCode == null
        ? 'The summary run was killed before it reported a result.'
        : `The summary CLI exited with code ${run.exitCode}.`;
  return { message, providerLabel: run.providerLabel };
}

/** Runs of one step can share a peak, and the stamp does not record which supplied it. Of the
 *  percentage runs (grok's) that yield the saved window, "estimated" only if none reported one. */
function isEstimatedWindow(
  runs: CliTokenUsage[],
  tokens: number | null | undefined,
  saved: number | null | undefined,
): boolean {
  if (tokens == null || saved == null) return false;
  const reported = (u: CliTokenUsage) => (u.contextWindow ?? 0) > 0;
  const matches = runs.filter((u) => {
    if (u.peakPromptTokens !== tokens || u.autoCompactPercent === undefined) return false;
    const window = reported(u) ? u.contextWindow! : resolveContextWindow('grok', null);
    return Math.max(1, Math.floor((window * u.autoCompactPercent) / 100)) === saved;
  });
  return matches.length > 0 && !matches.some(reported);
}

/** Annotate each step with the count of non-superseded CLI invocations attached
 *  to it AND the summed token usage across those invocations. The count drives
 *  the inline-terminal toggle (hidden on steps that never spawned a CLI); the
 *  token sum is surfaced per step and aggregated into the task total client-side.
 *  Uses the same `supersededAt IS NULL` filter as the per-step invocation panel,
 *  so a step's token total reconciles with the invocations shown there. Single
 *  GROUP BY keeps it O(1) round-trips regardless of step count.
 *
 *  Counters stay on `task_step_id` ("did this step run a CLI"); the token/cost sums also
 *  fold in the step's summary pass via `summary_for_step_id` ("what did this step cost").
 *  RAG counts use a separate grouped read with the panel's time-window attribution,
 *  shared by both task detail and the steps endpoint without extra browser requests. */
export async function enrichStepsWithCliStats<
  T extends { id: string; contextTokens?: number | null; contextWindowSize?: number | null },
>(
  db: ReturnType<typeof getDb>,
  taskId: string,
  steps: T[],
): Promise<
  (T & {
    cliInvocationCount: number;
    ragQueryCount: number;
    attemptCount: number;
    rejectedReplyCount: number;
    tokenUsage: TaskTokenUsage | null;
    throughput: ThroughputSummary;
    summaryError: StepSummaryFailure | null;
    compactedAtTokens: number | null;
    contextWindowEstimated: boolean;
  })[]
> {
  if (steps.length === 0) return [];
  const ragCounts = await loadStepRagQueryCounts(db, taskId);
  const tu = schema.cliInvocations.tokenUsage;
  // Counting the summary row would give a finished step a terminal toggle it has no
  // invocation for, and read as an auto-retry — so the counters below stay on task_step_id.
  const attributedStepId = sql<
    string | null
  >`coalesce(${schema.cliInvocations.taskStepId}, ${schema.cliInvocations.summaryForStepId})`;
  const ownInvocation = sql`${schema.cliInvocations.taskStepId} is not null`;
  // The step's own recap pass. task_step_id IS NULL is what separates it from the step's
  // real invocations, which share this group via the coalesce above.
  const summaryInvocation = sql`${schema.cliInvocations.taskStepId} is null and ${schema.cliInvocations.summaryForStepId} is not null`;
  const rows = await db
    .select({
      stepId: attributedStepId,
      count: sql<number>`count(*) filter (where ${ownInvocation})::int`,
      // All singleton calls, including successful planned continuations. Kept for DTO
      // compatibility; this count does not prove any reply was rejected.
      attemptCount: sql<number>`count(*) filter (where ${ownInvocation} and ${schema.cliInvocations.mode} not in ('agent_mining', 'dag_parallel'))::int`,
      // The host records this event atomically with consuming an unusable reply for
      // redispatch. A manual reset supersedes the invocation, so its event stops counting
      // under this query's existing scope. No inference from titles, exits or warning copy.
      rejectedReplyCount: sql<number>`count(*) filter (where ${ownInvocation}
        and ${schema.cliInvocations.mode} not in ('agent_mining', 'dag_parallel')
        and ${schema.cliInvocations.consumedAt} is not null
        and exists (select 1 from ${schema.taskEvents}
          where ${schema.taskEvents.id} = ${schema.cliInvocations.id}
            and ${schema.taskEvents.taskId} = ${schema.cliInvocations.taskId}
            and ${schema.taskEvents.taskStepId} = ${schema.cliInvocations.taskStepId}
            and ${schema.taskEvents.eventType} = 'step.reply_rejected'))::int`,
      compactions: sql<
        InvocationCompaction[] | null
      >`json_agg(${schema.cliInvocations.compaction}) filter (
        where ${ownInvocation} and ${schema.cliInvocations.mode} <> 'agent_mining'
        and ${schema.cliInvocations.compaction} is not null
        and (${tu} ->> 'autoCompactWindow') is null
        and (${tu} ->> 'autoCompactPercent') is null
      )`,
      percentRuns: sql<CliTokenUsage[] | null>`json_agg(${tu}) filter (
        where ${ownInvocation} and ${schema.cliInvocations.mode} <> 'agent_mining'
        and (${tu} ->> 'autoCompactPercent') is not null
      )`,
      inputTokens: tokenSumSql(tu, 'inputTokens'),
      outputTokens: outputTokensSumSql(tu),
      outputUnknownRuns: outputUnknownRunsSql(tu),
      totalTokens: tokenSumSql(tu, 'totalTokens'),
      cacheReadTokens: tokenSumSql(tu, 'cacheReadTokens'),
      cacheCreationTokens: tokenSumSql(tu, 'cacheCreationTokens'),
      // Real dollars, decided by the shared rule (snapshot when the cost pass ran,
      // legacy metered + api_key filter otherwise).
      costUsd: realCostUsdSql(),
      runs: sql<Array<[number | null, number | null, number | null]>>`json_agg(json_build_array(
        (${tu} ->> 'outputTokens')::double precision,
        extract(epoch from (${schema.cliInvocations.endedAt} - ${schema.cliInvocations.startedAt})) * 1000,
        ${schema.cliInvocations.apiDurationMs}
      ))`,
      // The LATEST recap pass, whatever its outcome — not the latest FAILED one. A newer
      // pass that ran is the answer about the current state of the panel even when it
      // exited 0 and wrote nothing, and reporting an older round's error there would
      // describe a run that has since been replaced.
      latestSummaryRun: sql<LatestSummaryRun | null>`(array_agg(json_build_object(
        'endedAt', ${schema.cliInvocations.endedAt},
        'exitCode', ${schema.cliInvocations.exitCode},
        'errorMessage', ${schema.cliInvocations.errorMessage},
        'providerLabel', ${schema.cliProviders.label}
      ) order by ${schema.cliInvocations.createdAt} desc) filter (where ${summaryInvocation}))[1]`,
    })
    .from(schema.cliInvocations)
    .leftJoin(schema.cliProviders, eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId))
    .where(
      and(eq(schema.cliInvocations.taskId, taskId), isNull(schema.cliInvocations.supersededAt)),
    )
    .groupBy(attributedStepId);

  const byStep = new Map<
    string,
    {
      count: number;
      attemptCount: number;
      rejectedReplyCount: number;
      tokenUsage: TaskTokenUsage | null;
      throughput: ThroughputSummary;
      summaryError: StepSummaryFailure | null;
      compactedAtTokens: number | null;
      percentRuns: CliTokenUsage[];
    }
  >();
  for (const row of rows) {
    if (!row.stepId) continue;
    const inputTokens = Number(row.inputTokens) || 0;
    const outputTokens = row.outputTokens === null ? null : Number(row.outputTokens);
    const outputUnknownRuns = Number(row.outputUnknownRuns) || 0;
    const totalTokens = Number(row.totalTokens) || 0;
    const cacheReadTokens = Number(row.cacheReadTokens) || 0;
    const cacheCreationTokens = Number(row.cacheCreationTokens) || 0;
    const costUsd = Number(row.costUsd) || 0;
    const hasTokens = totalTokens > 0 || inputTokens > 0 || (outputTokens ?? 0) > 0 || costUsd > 0;
    const tokenUsage: TaskTokenUsage | null = hasTokens
      ? {
          inputTokens,
          outputTokens,
          totalTokens,
          ...(outputUnknownRuns > 0 ? { outputUnknownRuns } : {}),
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
          ...(costUsd > 0 ? { costUsd } : {}),
        }
      : null;
    byStep.set(row.stepId, {
      count: row.count,
      attemptCount: Number(row.attemptCount) || 0,
      rejectedReplyCount: Number(row.rejectedReplyCount) || 0,
      tokenUsage,
      throughput: summarizeThroughput(
        (row.runs ?? []).map(([outputTokens, wallMs, apiMs]) => ({ outputTokens, wallMs, apiMs })),
      ),
      summaryError: resolveSummaryFailure(row.latestSummaryRun),
      compactedAtTokens: observedCompactionTokens(row.compactions),
      percentRuns: row.percentRuns ?? [],
    });
  }
  return steps.map((s) => {
    const stat = byStep.get(s.id);
    return {
      ...s,
      cliInvocationCount: stat?.count ?? 0,
      ragQueryCount: ragCounts.get(s.id) ?? 0,
      attemptCount: stat?.attemptCount ?? 0,
      rejectedReplyCount: stat?.rejectedReplyCount ?? 0,
      tokenUsage: stat?.tokenUsage ?? null,
      throughput: stat?.throughput ?? summarizeThroughput([]),
      summaryError: stat?.summaryError ?? null,
      compactedAtTokens: stat?.compactedAtTokens ?? null,
      contextWindowEstimated: isEstimatedWindow(
        stat?.percentRuns ?? [],
        s.contextTokens,
        s.contextWindowSize,
      ),
    };
  });
}

export async function loadTaskTypeLabels(
  db: ReturnType<typeof getDb>,
  slugs: string[],
): Promise<Map<string, string>> {
  const distinct = [...new Set(slugs)];
  if (distinct.length === 0) return new Map();
  const rows = await db
    .select({
      slug: schema.taskTypeDefinitions.slug,
      displayName: schema.taskTypeDefinitions.displayName,
    })
    .from(schema.taskTypeDefinitions)
    .where(inArray(schema.taskTypeDefinitions.slug, distinct));
  return new Map(rows.map((r) => [r.slug, r.displayName]));
}

/** The DTO `CliTokenUsage`: `outputUnknownRuns` is present only when some run never reported
 *  its output, in which case `outputTokens` is the sum of the others (null when none did). */
export type TaskTokenUsage = CliTokenUsage & { outputUnknownRuns?: number };

/** Sum each task's CLI token usage for the listing (GET /tasks). One GROUP BY
 *  over the whole page keeps it a single round-trip regardless of task count.
 *  Uses the same `supersededAt IS NULL` filter as the per-step stats, plus the same
 *  attribution rule, so a task's list total equals the sum of its per-step token
 *  badges on the detail page (which folds step totals and skips unattributed rows).
 *  Tasks with no token-bearing invocation are simply absent from the map.
 *
 *  The rule is `task_step_id IS NOT NULL OR summary_for_step_id IS NOT NULL` rather than no
 *  filter: a summary row predating that column carries neither, so it stays out of BOTH
 *  sides and the two totals keep matching on old tasks without a backfill. */
export async function sumTaskTokens(
  db: ReturnType<typeof getDb>,
  taskIds: string[],
): Promise<Map<string, TaskTokenUsage>> {
  const out = new Map<string, TaskTokenUsage>();
  if (taskIds.length === 0) return out;
  const tu = schema.cliInvocations.tokenUsage;
  const rows = await db
    .select({
      taskId: schema.cliInvocations.taskId,
      inputTokens: tokenSumSql(tu, 'inputTokens'),
      outputTokens: outputTokensSumSql(tu),
      outputUnknownRuns: outputUnknownRunsSql(tu),
      totalTokens: tokenSumSql(tu, 'totalTokens'),
      cacheReadTokens: tokenSumSql(tu, 'cacheReadTokens'),
      cacheCreationTokens: tokenSumSql(tu, 'cacheCreationTokens'),
      // Real dollars, decided by the shared rule (snapshot when the cost pass ran,
      // legacy metered + api_key filter otherwise).
      costUsd: realCostUsdSql(),
    })
    .from(schema.cliInvocations)
    .leftJoin(schema.cliProviders, eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId))
    .where(
      and(
        inArray(schema.cliInvocations.taskId, taskIds),
        isNull(schema.cliInvocations.supersededAt),
        or(
          isNotNull(schema.cliInvocations.taskStepId),
          isNotNull(schema.cliInvocations.summaryForStepId),
        ),
      ),
    )
    .groupBy(schema.cliInvocations.taskId);
  for (const row of rows) {
    const inputTokens = Number(row.inputTokens) || 0;
    const outputTokens = row.outputTokens === null ? null : Number(row.outputTokens);
    const outputUnknownRuns = Number(row.outputUnknownRuns) || 0;
    const totalTokens = Number(row.totalTokens) || 0;
    const cacheReadTokens = Number(row.cacheReadTokens) || 0;
    const cacheCreationTokens = Number(row.cacheCreationTokens) || 0;
    const costUsd = Number(row.costUsd) || 0;
    const hasTokens = totalTokens > 0 || inputTokens > 0 || (outputTokens ?? 0) > 0 || costUsd > 0;
    if (!hasTokens) continue;
    out.set(row.taskId, {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(outputUnknownRuns > 0 ? { outputUnknownRuns } : {}),
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
      ...(costUsd > 0 ? { costUsd } : {}),
    });
  }
  return out;
}

/** Per-provider token/cost split for a task's detail page. Tokens sum across ALL
 *  providers (always real); costUsd is whatever the shared rule counts as real, which
 *  since the pricing feature includes computed dollars for the claude-binary wrappers
 *  whose own reported total is Anthropic fiction. Ordered by token volume (the primary
 *  metric). Same superseded/attribution filter as the other aggregations, so a task's summary
 *  passes appear as their own provider row with their own cost. */
export async function sumTaskProviderBreakdown(
  db: ReturnType<typeof getDb>,
  taskId: string,
): Promise<TaskProviderUsage[]> {
  return providerBreakdownWhere(db, eq(schema.cliInvocations.taskId, taskId));
}

/** Reverse-lookup the role of each waiting_cli step's LIVE cli invocation (from its
 *  agentTitle, the role label) so the UI can react to the active pass — e.g. the
 *  browser panel hides during 08a's `fixer` pass. cli_invocations has no role
 *  column, so map the label back through the step's catalog cli_roles. null when not waiting on a
 *  role-bearing CLI. */
export async function enrichStepsWithActiveRole<
  T extends { id: string; stepId: string; status: string },
>(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  taskId: string,
  steps: T[],
): Promise<(T & { activeRole: string | null })[]> {
  const liveIds = steps
    .filter((s) => s.status === 'waiting_cli' && flags.get(s.stepId)?.cliRoles)
    .map((s) => s.id);
  if (liveIds.length === 0) return steps.map((s) => ({ ...s, activeRole: null }));
  const rows = await db
    .select({
      taskStepId: schema.cliInvocations.taskStepId,
      agentTitle: schema.cliInvocations.agentTitle,
    })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskId, taskId),
        inArray(schema.cliInvocations.taskStepId, liveIds),
        isNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
      ),
    );
  const titleByStep = new Map<string, string | null>();
  for (const r of rows) if (r.taskStepId) titleByStep.set(r.taskStepId, r.agentTitle);
  return steps.map((s) => {
    const title = titleByStep.get(s.id) ?? null;
    const role =
      title != null
        ? (flags.get(s.stepId)?.cliRoles?.find((r) => r.label === title)?.id ?? null)
        : null;
    return { ...s, activeRole: role };
  });
}

function spanEntryIds(executionContract: unknown): Set<string> {
  const parsed = executionContractSchema.safeParse(executionContract);
  return new Set(parsed.success ? parsed.data.guardedSpans.map((span) => span.firstStepId) : []);
}

/** A skipped row a guard owns: it carries guard state and is not a span entry. */
export function isGuardOwnedSkip(
  step: { status: string; stepId: string; guardState: unknown },
  executionContract: unknown,
): boolean {
  return (
    step.status === 'skipped' &&
    step.guardState != null &&
    !spanEntryIds(executionContract).has(step.stepId)
  );
}

/** Whether the user Skip action is permitted on a step. Beyond the catalog's allow_skip (steps
 *  whose StepDefinition opts in via allowSkip), 01-worktree-setup may be skipped on a run_app task,
 *  which runs from the project root instead of an isolated branch/worktree, and on a task whose run
 *  list snapshot stays as valid without it. The skip handler enforces the same rule. */
export function isStepSkippable(
  flags: StepFlagMap,
  stepId: string,
  task: {
    type?: string | null;
    runListSnapshot?: readonly string[] | null;
    derivedRunPlan?: unknown;
    executionPath?: string | null;
    executionContract?: unknown;
  },
): boolean {
  if (task.executionContract != null) {
    const parsed = executionContractSchema.safeParse(task.executionContract);
    if (!parsed.success || parsed.data.fixTarget?.stepId === stepId) return false;
  }
  if (spanEntryIds(task.executionContract).has(stepId)) return false;
  if (stepId === '00-triage' && task.derivedRunPlan != null && task.executionPath == null)
    return false;
  if (flags.get(stepId)?.allowSkip === true) return true;
  if (stepId !== '01-worktree-setup') return false;
  if (task.type === 'run_app') return true;
  const snapshot = pinnedTaskStepIds(task);
  return snapshot?.includes(stepId) === true && compositionSurvivesWithout(flags, snapshot, stepId);
}

export async function enrichStepsWithSkipFlag<
  T extends { id: string; status: string; stepId: string; guardState?: unknown },
>(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  taskId: string,
  steps: T[],
  restore?: PendingDatabaseRestore | null,
): Promise<
  (T & {
    manuallySkipped: boolean;
    canSkip: boolean;
    supportsAiFix: boolean;
    guardEntryRetryable: boolean;
    isPinnedFixTarget?: true;
  })[]
> {
  // canSkip: the step opts into the user-facing Skip action (the skip handler
  // enforces the same rule). Task-aware so the worktree can be skipped where the run list allows.
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: {
      id: true,
      type: true,
      runListSnapshot: true,
      derivedRunPlan: true,
      executionPath: true,
      executionContract: true,
    },
  });
  const fixTarget = fixTargetStepIdOrNull(task?.executionContract);
  const pending =
    restore === undefined && steps.some((s) => s.stepId === '07c-ddev-reconcile')
      ? await pendingDatabaseRestore(db, taskId)
      : restore;
  const renameOwed = isRenameBackup(task?.id ?? taskId, pending?.snapshot ?? null);
  const withFlags = async (s: T, manuallySkipped: boolean) => ({
    ...s,
    ...(fixTarget !== FIX_LOOP_TARGET_STEP_ID && s.stepId === fixTarget
      ? { isPinnedFixTarget: true as const }
      : {}),
    manuallySkipped,
    supportsAiFix: await canRetryWithAi(db, flags, taskId, s),
    canSkip:
      !(renameOwed && s.stepId === '07c-ddev-reconcile') &&
      isStepSkippable(flags, s.stepId, task ?? {}),
    // A guard-skipped span ENTRY looks auto-skipped, yet Retry on it is the one way to
    // re-run the span (members are refused by isGuardOwnedSkip).
    guardEntryRetryable:
      s.status === 'skipped' &&
      s.guardState != null &&
      spanEntryIds(task?.executionContract).has(s.stepId),
  });
  const skippedIds = steps.filter((s) => s.status === 'skipped').map((s) => s.id);
  if (skippedIds.length === 0) return Promise.all(steps.map((s) => withFlags(s, false)));
  const events = await db
    .select({ taskStepId: schema.taskEvents.taskStepId })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, 'step.skip'),
        inArray(schema.taskEvents.taskStepId, skippedIds),
      ),
    );
  const manualSet = new Set(events.map((e) => e.taskStepId).filter((v): v is string => !!v));
  return Promise.all(steps.map((s) => withFlags(s, manualSet.has(s.id))));
}

/** Annotate each step with how its CONCURRENT agent terminals ended, so the web can offer
 *  "re-run only the ones that failed" on a fan-out step (08c's peer reviewer, security reviewer
 *  and extra lenses).
 *
 *  Counted from `task_step_agent_minings.status`, the structural column, never from
 *  `error_message` — a message outlives the state it describes, and an agent that failed once
 *  and succeeded on a re-roll keeps its error text on the row.
 *
 *  `inFlight` counts the terminals that have NOT ended yet, and is what makes `failed > 0`
 *  safe to act on: a dead terminal alongside live siblings is a fan-out still in progress,
 *  not a settled one with something to re-run. Without it the web sees `failed > 0` the
 *  instant the FIRST terminal dies and offers a resume that kills every sibling sandbox,
 *  while its "N of M" reads the settled subset as if it were the whole fan-out.
 *
 *  All zero for a step with no fan-out, so callers need no null check and a sequential loop
 *  step simply reports nothing to re-run. */
export async function enrichStepsWithAgentCounts<T extends { id: string }>(
  db: ReturnType<typeof getDb>,
  taskId: string,
  steps: T[],
): Promise<(T & { agentCounts: { done: number; failed: number; inFlight: number } })[]> {
  if (steps.length === 0) return [];
  const rows = await db
    .select({
      taskStepId: schema.taskStepAgentMinings.taskStepId,
      done: sql<number>`count(*) filter (where ${schema.taskStepAgentMinings.status} = 'done')::int`,
      failed: sql<number>`count(*) filter (where ${schema.taskStepAgentMinings.status} = 'failed')::int`,
      inFlight: sql<number>`count(*) filter (where ${schema.taskStepAgentMinings.status} in ('pending', 'running'))::int`,
    })
    .from(schema.taskStepAgentMinings)
    .innerJoin(schema.taskSteps, eq(schema.taskSteps.id, schema.taskStepAgentMinings.taskStepId))
    .where(eq(schema.taskSteps.taskId, taskId))
    .groupBy(schema.taskStepAgentMinings.taskStepId);
  const byStep = new Map(rows.map((r) => [r.taskStepId, r]));
  return steps.map((s) => {
    const row = byStep.get(s.id);
    return {
      ...s,
      agentCounts: {
        done: Number(row?.done ?? 0),
        failed: Number(row?.failed ?? 0),
        inFlight: Number(row?.inFlight ?? 0),
      },
    };
  });
}

/** Annotate each step with whether it ever dispatches a CLI (llm | agentMining |
 *  dagExecute), from the catalog's dispatches_step_cli. Drives whether the web
 *  renders the per-step CLI picker — deterministic steps never consume a per-step
 *  provider, so the picker is hidden (and a "runs without an AI CLI" note shown)
 *  for them. The source of truth is the worker step registry, synced into step_catalog
 *  at every worker boot. */
export function enrichStepsWithCliUsage<T extends { stepId: string }>(
  flags: StepFlagMap,
  steps: T[],
): (T & { usesCli: boolean })[] {
  return steps.map((s) => ({ ...s, usesCli: flags.get(s.stepId)?.dispatchesStepCli === true }));
}

const MODEL_HEALTH_STEP_ID_SET = new Set<string>(MODEL_HEALTH_STEP_IDS);

/** The task's CLI steps that have NO `task_steps` row yet, with their saved provider /
 *  effort / role / seat preferences attached — the "CLIs" tab's whole content.
 *
 *  Rows are created lazily (when a step runs or parks), so a step the run has not reached
 *  has no card and therefore no picker. A step that never pauses before dispatching (its
 *  form sets `autoSubmit`, or it has none and the task is on auto-continue) consequently
 *  had NO window at all in which to choose its CLI — 08a-browser-verify's Tester/Fixer
 *  being the reported case. A choice is keyed (task, step, role) and read by the
 *  worker's resolvePreferredCli at DISPATCH time, so one made here lands on this task.
 *
 *  Deliberately routed through enrichStepsWithCliPreferences rather than re-deriving:
 *  that function needs only `stepId`, and already resolves roles, fan-out seats and the
 *  ignore_saved_step_clis gating. Two copies of that resolution would drift.
 *
 *  Filtered by the task's run list snapshot when it has one (a custom type's steps belong to
 *  several workflowTypes), else by workflowType, which OVER-lists rather than under-lists: a workflow task's
 *  execution_path can drop steps (orchestrator/execution-paths.ts is worker-side and not
 *  mirrored here), and a stored preference for a step that never runs is inert. The
 *  model-health canary is excluded — a CLI change there is a task-level decision that
 *  rewrites tasks.cli_provider_id (propagateModelHealthCliToTaskDefault), not a per-step
 *  preference, and it runs first in every pipeline anyway. */
export async function buildUpcomingCliSteps(
  db: ReturnType<typeof getDb>,
  flags: StepFlagMap,
  userId: string,
  taskId: string | null,
  taskType: string,
  existingStepIds: Iterable<string>,
  ignoreSaved = false,
  runListSnapshot: readonly string[] | null = null,
  round = 0,
) {
  const started = new Set<string>(existingStepIds);
  const candidates = runListSnapshot
    ? runListSnapshot.flatMap((id) => {
        const f = flags.get(id);
        return f?.dispatchesStepCli ? [f] : [];
      })
    : [...flags.values()]
        .filter((f) => f.dispatchesStepCli && f.workflowType === taskType)
        .sort(
          (a, b) =>
            (a.stepIndex ?? Infinity) - (b.stepIndex ?? Infinity) ||
            (a.stepId < b.stepId ? -1 : a.stepId > b.stepId ? 1 : 0),
        );
  const upcoming = candidates
    .filter((f) => !MODEL_HEALTH_STEP_ID_SET.has(f.stepId) && !started.has(f.stepId))
    .map((f) => ({ stepId: f.stepId, title: f.title }));
  if (upcoming.length === 0) return [];
  return enrichStepsWithCliPreferences(db, flags, userId, upcoming, taskId, ignoreSaved, round);
}

async function directoryExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveWorkspaceRoot(
  db: ReturnType<typeof getDb>,
  taskId: string,
  userId: string,
  options: { probeAbsence?: boolean } = {},
): Promise<{
  workspaceGone?: boolean;
  task: typeof schema.tasks.$inferSelect;
  /** The workspace: the task's worktree when it has one, else the repository root, else the
   *  repo-less task's scratch directory. */
  root: string;
  /** The repository root (or the scratch directory itself for a repo-less task) — the one path
   *  an fs-safe walk may follow. A worktree lives under `.haive/worktrees/`, which the sandbox
   *  and the task terminal can rewrite, so it is never the anchor; callers pass paths below
   *  `root` as rels below `anchor`. */
  anchor: string;
}> {
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)),
  });
  if (!task) throw new HttpError(404, 'Task not found');

  const repo = task.repositoryId
    ? await db.query.repositories.findFirst({
        where: eq(schema.repositories.id, task.repositoryId),
        columns: { storagePath: true, localPath: true },
      })
    : null;
  const repoRoot = repo?.storagePath ?? repo?.localPath ?? null;
  // A deleted repository leaves its tasks with `repository_id` NULL (`onDelete: 'set null'`)
  // and `worktree_path` still set, and the cancel/cleanup that follows the delete is queued,
  // not synchronous. With no repository there is nothing trusted to anchor at — the worktree
  // itself is what a still-running sandbox can rewrite — so that state is refused outright.
  if (task.worktreePath && !repoRoot) {
    throw new HttpError(409, 'Task workspace no longer belongs to a repository');
  }
  const latestSetup = repoRoot
    ? await db.query.taskSteps.findFirst({
        where: and(
          eq(schema.taskSteps.taskId, taskId),
          eq(schema.taskSteps.stepId, '01-worktree-setup'),
        ),
        orderBy: [desc(schema.taskSteps.round)],
        columns: { status: true, output: true },
      })
    : undefined;
  const decision = decideTaskWorktree({
    columnBranch: task.worktreeBranch,
    columnPath: task.worktreePath,
    latestStatus: latestSetup?.status,
    output: latestSetup?.output,
  });
  const worktreePath =
    decision.kind !== 'worktree'
      ? null
      : (decision.path ??
        (decision.branch && repoRoot
          ? resolve(repoRoot, WORKTREE_SUBDIR, worktreeDirName(decision.branch))
          : null));
  let root = worktreePath ?? repoRoot;
  if (!root) {
    // A task with neither a worktree nor a repository may still have a workspace: a repo-less
    // `kb_author` run gets an empty scratch directory, and its Editor tab is deliberately enabled
    // (only `workflow`/`run_app` are worktree-gated), so returning 409 here advertised a recovery
    // surface that could not open on exactly the running and failed tasks that need one.
    //
    // Entitlement is the RULE, and existence only confirms the directory is there to open.
    // Existence alone was wrong: an anchored task whose repository was deleted can already have
    // an empty scratch directory from before that case was refused, and the boot sweep keeps a
    // FAILED task's workspace on purpose — so the stale directory would have read as permission
    // and rooted the Editor in a workspace that was never this task's.
    //
    // `taskMayRunWithoutRepository` is the same function the worker applies, moved to
    // @haive/shared rather than copied, which is what makes "one authority" true here instead of
    // approximated. A task that has not started has no directory and still answers 409: there is
    // nothing to edit.
    const scratch = resolve(uploadsStorageRoot(), taskScratchSubpath(task.userId, task.id));
    if (taskMayRunWithoutRepository(task) && (await directoryExists(scratch))) root = scratch;
  }
  if (!root) {
    throw new HttpError(409, 'Task has no resolvable workspace path');
  }
  const anchor = resolve(repoRoot ?? root);
  try {
    relUnder(anchor, resolve(root));
  } catch {
    throw new HttpError(409, 'Task workspace is not inside its repository');
  }
  if (options.probeAbsence) {
    // Strict mode distinguishes missing entries from unreadable or redirected paths.
    const workspaceGone =
      (await lstatNoFollow(anchor, relUnder(anchor, resolve(root)), { strict: true })) === null;
    return { task, root: resolve(root), anchor, workspaceGone };
  }
  if (decision.kind === 'worktree' && worktreePath) {
    const entry = await lstatNoFollow(anchor, relUnder(anchor, resolve(worktreePath)), {
      rethrow: RESOURCE_LIMITS,
    });
    if (entry === null) {
      throw new HttpError(
        409,
        `The worktree for branch "${decision.branch ?? worktreePath}" was removed`,
      );
    }
  }
  return { task, root: resolve(root), anchor };
}

export { appendTaskEvent };

/** Stamped at write time, which follows the task row lock: findAdminPausedTaskIds orders by it. */
export async function appendPauseEvent(
  tx: DbTx,
  taskId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.insert(schema.taskEvents).values({
    taskId,
    taskStepId: null,
    eventType: 'task.paused',
    payload,
    createdAt: sql`clock_timestamp()`,
  });
}

/** Takes the caller's tx so the audit row commits or rolls back with the resume it records. */
export async function recordAdminResume(
  tx: DbTx,
  taskId: string,
  actorUserId: string,
  ownerUserId: string,
): Promise<AuditEvent> {
  await appendTaskEvent(tx, taskId, null, 'task.resumed', { by: actorUserId, byAdmin: true });
  const event: AuditEvent = {
    actorUserId,
    action: 'task.admin_resume',
    targetType: 'task',
    targetId: taskId,
    metadata: { ownerUserId },
  };
  await insertAuditEvent(tx, event);
  return event;
}

/** Audit a pause the cancel transaction cleared under the task lock. No task write remains
 * after commit: a refused audit cannot leave a cancelled task paused or suppress teardown. */
export async function auditCancelledTaskPause(
  db: ReturnType<typeof getDb>,
  taskId: string,
  actorUserId: string,
  ownerUserId: string,
): Promise<void> {
  try {
    const audit = await db.transaction(async (tx) => {
      if (!(await findAdminPausedTaskIds(tx, [taskId])).has(taskId)) return null;
      return recordAdminResume(tx, taskId, actorUserId, ownerUserId);
    });
    if (audit) logAuditEvent(audit);
  } catch (err) {
    logger.error(
      { err, taskId, code: 'cancel_pause_audit_failed' },
      'failed to audit administrator pause cleared by cancellation',
    );
  }
}

/** One statement binds at most 65534 parameters, so the ids go in chunks. */
const ADMIN_PAUSE_READ_CHUNK = 10_000;

/** Ids among `taskIds` whose newest `task.paused` event is an administrator's (`byAdmin`). */
export async function findAdminPausedTaskIds(
  db: Pick<ReturnType<typeof getDb>, 'select'>,
  taskIds: string[],
): Promise<Set<string>> {
  const held = new Set<string>();
  for (let from = 0; from < taskIds.length; from += ADMIN_PAUSE_READ_CHUNK) {
    const events = await db
      .select({ taskId: schema.taskEvents.taskId, payload: schema.taskEvents.payload })
      .from(schema.taskEvents)
      .where(
        and(
          inArray(schema.taskEvents.taskId, taskIds.slice(from, from + ADMIN_PAUSE_READ_CHUNK)),
          eq(schema.taskEvents.eventType, 'task.paused'),
        ),
      )
      .orderBy(desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id));
    const newest = new Map<string, boolean>();
    for (const { taskId, payload } of events) {
      if (!newest.has(taskId)) newest.set(taskId, payload?.byAdmin === true);
    }
    for (const [taskId, byAdmin] of newest) if (byAdmin) held.add(taskId);
  }
  return held;
}

/** An administrator's pause is lifted only by an administrator. */
export function adminPauseLocks(pausedByAdmin: boolean, role: string | undefined): boolean {
  return pausedByAdmin && role !== 'admin';
}

/** Judged again under the task row lock the caller holds. */
export async function liftReadPause(
  tx: DbTx,
  taskId: string,
  read: Date,
  role: string | undefined,
  actorUserId: string,
): Promise<AuditEvent | null> {
  const byAdmin = (await findAdminPausedTaskIds(tx, [taskId])).has(taskId);
  if (adminPauseLocks(byAdmin, role)) return null;
  if (!(await clearTaskPause(tx, taskId, read))) return null;
  // Retry is an owner action; an administrator owner can also lift an admin hold.
  return byAdmin ? recordAdminResume(tx, taskId, actorUserId, actorUserId) : null;
}

/** The model-health canary validates THE task's model, so swapping the CLI on a
 *  canary step (typically because the canary rejected the original model) is a
 *  task-level decision, not a per-step one: rewrite tasks.cli_provider_id so every
 *  later step that falls back to the task default — every step under
 *  ignore_saved_step_clis, and any untouched step otherwise — dispatches the new
 *  model instead of the rejected one. The worker re-reads tasks.cli_provider_id on
 *  each advance (resolveTaskContext), so the next step picks it up.
 *
 *  No-op (returns false) unless this is a canary step AND a concrete provider was
 *  picked: clearing the per-step pref back to the task default carries no new
 *  provider to propagate. Returns true when it rewrote the default. */
export async function propagateModelHealthCliToTaskDefault(
  db: ReturnType<typeof getDb> | DbTx,
  params: {
    taskId: string;
    taskStepId: string;
    stepId: string;
    cliProviderId: string | null;
    by: string;
  },
): Promise<boolean> {
  const { taskId, taskStepId, stepId, cliProviderId, by } = params;
  if (!cliProviderId || !MODEL_HEALTH_STEP_IDS.includes(stepId)) return false;
  await db
    .update(schema.tasks)
    .set({ cliProviderId, updatedAt: new Date() })
    .where(eq(schema.tasks.id, taskId));
  await appendTaskEvent(db, taskId, taskStepId, 'task.cli_provider_changed', {
    cliProviderId,
    via: stepId,
    by,
  });
  return true;
}

/** Only a successful anchored probe can remove workspace-dependent recovery choices. */
export async function taskWorkspaceGone(
  db: ReturnType<typeof getDb>,
  taskId: string,
  userId: string,
): Promise<boolean> {
  try {
    return (
      (await resolveWorkspaceRoot(db, taskId, userId, { probeAbsence: true })).workspaceGone ===
      true
    );
  } catch {
    // Missing ownership, an unresolved path, or a failed read is no proof of absence.
    return false;
  }
}
