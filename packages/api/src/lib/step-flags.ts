import { parseDerivedRunPlan, pinnedTaskStepIds } from '@haive/shared/modularity';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import { IMPLEMENTATION_SUMMARY_DAG_STEP_ID } from '@haive/shared/step-outputs';
import {
  CLI_DISPATCH_STEPS,
  MAX_AUTO_CONFLICT_RETRIES,
  PROVIDER_SENSITIVE_STEP_IDS,
  SKIPPABLE_STEP_IDS,
  STEP_CLI_ROLES,
  type CliRoleDescriptor,
} from '@haive/shared';
import {
  composableStepEntrySchema,
  derivePromptStepComposable,
  parsePromptStepEntry,
  validateComposition,
  type CompositionIssue,
  type ComposableStepEntry,
} from '@haive/shared/modularity';
import type { getDb } from '../db.js';

export interface StepFlags {
  stepId: string;
  title: string;
  workflowType: string;
  allowSkip: boolean;
  /** The step itself dispatches a CLI; a merge fixer, which runs one only on a conflict, does not. */
  dispatchesStepCli: boolean;
  /** Includes conflict fixers, which do not use the normal step CLI picker. */
  dispatchesCli: boolean;
  providerSensitive: boolean;
  cliRoles: readonly CliRoleDescriptor[] | null;
  stepIndex: number | null;
  composable: ComposableStepEntry | null;
}

/** Keyed by step id. A step the catalog does not hold has no entry, and every reader treats that as no flags.
 *  A catalog the worker has not fully synced yet is answered from the static lists and not cached. */
export type StepFlagMap = ReadonlyMap<string, StepFlags>;

/** Only mergeResolve adds a CLI outside normal step dispatch. The DAG executor
 *  handles its own repair request for a held conflict. Deterministic steps use
 *  the generic repair phase, even though they never normally dispatch a CLI. */
export function supportsAiFix(flags: StepFlagMap, stepId: string): boolean {
  const step = flags.get(stepId);
  return step?.dispatchesCli === false || step?.dispatchesStepCli === true;
}

// The executor consumes a manual repair only at the merge of the current level.
// A partial run can own a later level while an earlier one waits on claims.
export async function canRetryWithAi(
  db: Pick<DbTx, 'query' | 'select'>,
  flags: StepFlagMap,
  taskId: string,
  step: { id: string; stepId: string; status: string; errorHint?: { type: string } | null },
): Promise<boolean> {
  if (step.errorHint?.type === 'knowledge_overlap') return false;
  if (!supportsAiFix(flags, step.stepId)) return false;
  if (step.stepId !== IMPLEMENTATION_SUMMARY_DAG_STEP_ID) return true;
  if (step.status !== 'failed') return false;

  const plan = await db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, taskId),
    columns: {
      id: true,
      mode: true,
      reviewEnabled: true,
      autoResolveConflicts: true,
      executionBatch: true,
    },
  });
  if (plan?.mode !== 'dag') return false;
  const batch = plan.executionBatch;
  if (batch && (batch.stepRowId !== step.id || !Array.isArray(batch.issueIds))) return false;
  const levels = schema.taskDagLevels;
  const [level] = await db
    .select({ level: levels.level, mergeState: levels.mergeState })
    .from(levels)
    .where(
      and(
        eq(levels.dagPlanId, plan.id),
        isNull(levels.checkpointedAt),
        typeof batch?.levelId === 'string' ? eq(levels.id, batch.levelId) : undefined,
      ),
    )
    .orderBy(levels.level)
    .limit(1);
  if (!level) return false;
  const state = level.mergeState as {
    fixInvocationId?: string | null;
    activeConflict?: string | null;
    conflictRetries?: Record<string, number>;
  } | null;
  // A saved fixer takes the ingestion path before the manual request can be read.
  // Only automatic resolution can dispatch again after that ingestion.
  if (state?.fixInvocationId && !plan.autoResolveConflicts) return false;

  const issues = schema.taskDagIssues;
  const conflicts = await db
    .select({
      id: issues.id,
      issueKey: issues.issueKey,
      resolution: issues.resolution,
      outcome: issues.outcome,
    })
    .from(issues)
    .where(
      and(
        eq(issues.dagPlanId, plan.id),
        eq(issues.level, level.level),
        eq(issues.mergeStatus, 'conflict'),
        isNotNull(issues.branchName),
      ),
    );
  const eligible = conflicts.filter((issue) => {
    if (batch && !(batch.issueIds as string[]).includes(issue.id)) return false;
    return plan.reviewEnabled
      ? issue.resolution === 'approved' || issue.resolution === 'completed_with_debt'
      : issue.outcome === 'completed' || issue.outcome === 'completed_with_debt';
  });
  if (!state?.fixInvocationId) return eligible.length > 0;
  if (eligible.length === 0) return false;

  const run = await db.query.cliInvocations.findFirst({
    where: and(
      eq(schema.cliInvocations.id, state.fixInvocationId),
      eq(schema.cliInvocations.taskStepId, step.id),
    ),
    columns: { startedAt: true, consumedAt: true, supersededAt: true, providerFatalClass: true },
  });
  // Ingestion halts on a provider refusal even if Retry supersedes the saved fixer.
  if (!run || run.providerFatalClass === 'content_filter') return false;
  // Retry supersedes unconsumed runs. The executor refunds that attempt on the
  // active issue, as it does for a run that never started, before checking each budget.
  const refund = run.supersededAt != null || run.consumedAt == null || run.startedAt == null;
  return eligible.some(({ issueKey }) => {
    const attempts = state.conflictRetries?.[issueKey] ?? 0;
    const refunded = refund && issueKey === state.activeConflict ? 1 : 0;
    return attempts - refunded < MAX_AUTO_CONFLICT_RETRIES;
  });
}

const CACHE_TTL_MS = 30_000;

let cached: { at: number; flags: StepFlagMap } | null = null;

export function resetStepFlagsCache(): void {
  cached = null;
}

/** What the api read before the catalog existed. Stands in until the worker has synced it. */
function staticStepFlags(): StepFlagMap {
  const out = new Map<string, StepFlags>();
  const get = (stepId: string): StepFlags => {
    let flags = out.get(stepId);
    if (!flags) {
      flags = {
        stepId,
        title: stepId,
        workflowType: 'workflow',
        allowSkip: false,
        dispatchesStepCli: false,
        dispatchesCli: false,
        providerSensitive: false,
        cliRoles: null,
        stepIndex: null,
        composable: null,
      };
      out.set(stepId, flags);
    }
    return flags;
  };
  CLI_DISPATCH_STEPS.forEach((s, i) => {
    Object.assign(get(s.id), {
      title: s.title,
      workflowType: s.workflowType,
      dispatchesStepCli: true,
      dispatchesCli: true,
      stepIndex: i,
    });
  });
  for (const id of SKIPPABLE_STEP_IDS) get(id).allowSkip = true;
  for (const id of PROVIDER_SENSITIVE_STEP_IDS) get(id).providerSensitive = true;
  for (const [id, roles] of Object.entries(STEP_CLI_ROLES)) get(id).cliRoles = roles;
  return out;
}

export async function loadStepFlags(
  db: Pick<ReturnType<typeof getDb>, 'select'>,
  now: number = Date.now(),
): Promise<StepFlagMap> {
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.flags;
  const rows = await db.select().from(schema.stepCatalog);
  if (rows.length === 0 || rows.some((row) => row.stepIndex === null)) return staticStepFlags();
  const flags = new Map<string, StepFlags>();
  for (const row of rows) {
    const entry = row.composable ? composableStepEntrySchema.safeParse(row.entry) : null;
    flags.set(row.stepId, {
      stepId: row.stepId,
      title: row.title,
      workflowType: row.workflowType,
      allowSkip: row.allowSkip,
      dispatchesStepCli: row.dispatchesStepCli,
      dispatchesCli: row.dispatchesCli,
      providerSensitive: row.providerSensitive,
      cliRoles: Array.isArray(row.cliRoles) ? (row.cliRoles as CliRoleDescriptor[]) : null,
      stepIndex: row.stepIndex,
      composable: entry?.success ? entry.data : null,
    });
  }
  cached = { at: now, flags };
  return flags;
}

/** The task's flags: the catalog's, plus one entry per prompt step the task pinned at creation.
 *  A prompt step always dispatches a CLI, cannot be skipped and has no roles. Returns a copy when
 *  it adds anything, so the cached catalog map is never written to. `requiresRepository` is the
 *  task type's flag, as the composer reads it. */
export function withTaskCustomSteps(
  flags: StepFlagMap,
  task: {
    type: string;
    requiresRepository: boolean;
    runListSnapshot: readonly string[] | null;
    customSteps: Record<string, unknown> | null;
    derivedRunPlan?: unknown;
    executionPath?: string | null;
  },
): StepFlagMap {
  const entries = Object.entries(task.customSteps ?? {});
  if (entries.length === 0) return flags;
  const merged = new Map(flags);
  for (const [stepId, raw] of entries) {
    const index = pinnedTaskStepIds(task)?.indexOf(stepId) ?? -1;
    const entry = parsePromptStepEntry(raw);
    if (index < 0 || entry === null) continue;
    merged.set(stepId, {
      stepId,
      title: entry.title,
      workflowType: 'custom',
      dispatchesCli: true,
      allowSkip: false,
      dispatchesStepCli: true,
      providerSensitive: false,
      cliRoles: null,
      stepIndex: index,
      composable: derivePromptStepComposable(entry, task.type, task.requiresRepository),
    });
  }
  return merged;
}

/** The task's flags, reading its type's repository flag only when the task pinned a prompt step. */
export async function loadTaskStepFlags(
  db: Pick<ReturnType<typeof getDb>, 'select'>,
  task: {
    type: string;
    runListSnapshot: readonly string[] | null;
    customSteps: Record<string, unknown> | null;
    derivedRunPlan?: unknown;
    executionPath?: string | null;
  },
): Promise<StepFlagMap> {
  const flags = await loadStepFlags(db);
  if (Object.keys(task.customSteps ?? {}).length === 0) return flags;
  if (task.derivedRunPlan != null)
    return withTaskCustomSteps(flags, {
      ...task,
      requiresRepository: parseDerivedRunPlan(task.derivedRunPlan).requiresRepository,
    });
  const [definition] = await db
    .select({ requiresRepository: schema.taskTypeDefinitions.requiresRepository })
    .from(schema.taskTypeDefinitions)
    .where(eq(schema.taskTypeDefinitions.slug, task.type))
    .limit(1);
  return withTaskCustomSteps(flags, {
    ...task,
    requiresRepository: definition?.requiresRepository ?? true,
  });
}

function issueKey(issue: CompositionIssue): string {
  const { index: _index, ...rest } = issue as CompositionIssue & { index?: number };
  return JSON.stringify(rest);
}

/** Whether a run list stays as valid with `stepId` removed as it is with it: no issue appears that
 *  the full list does not already have. An empty list is not an issue here. A step the catalog
 *  cannot compose is never judged removable. */
export function compositionSurvivesWithout(
  flags: StepFlagMap,
  stepIds: readonly string[],
  stepId: string,
): boolean {
  if (!flags.get(stepId)?.composable) return false;
  const catalog = new Map<string, ComposableStepEntry>();
  for (const f of flags.values()) if (f.composable) catalog.set(f.stepId, f.composable);
  const issues = (ids: readonly string[]) =>
    validateComposition(ids, catalog).filter((i) => i.kind !== 'empty');
  const before = new Set(issues(stepIds).map(issueKey));
  return issues(stepIds.filter((id) => id !== stepId)).every((i) => before.has(issueKey(i)));
}
