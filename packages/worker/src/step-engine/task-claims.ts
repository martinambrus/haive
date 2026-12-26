import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { isLockNotAvailable, lockStepRows, schema, type DbTx } from '@haive/database';
import {
  CONFIG_KEYS,
  configService,
  rethrowIfConfigUnavailable,
  sprintPlanSchema,
  type SprintPlan,
} from '@haive/shared';
import {
  TASK_CLAIM_TERMINAL_STATUSES,
  readPlannerClaims,
  claimParkingEnabled,
  claimPlanningUnits,
  recordClaimDependencies,
  type SprintClaimAdmission,
  refreshTaskClaim,
  writeTaskClaim,
  type PlannerClaims,
} from '@haive/shared/task-claims';
import { boundClaimPaths } from '@haive/shared/task-claim-paths';
import { openDirNoFollow, relUnder } from '@haive/shared/fs-safe';
import { loadTaskForkBase } from '../repo/task-worktree.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import { resolveForkPoint } from '../orchestrator/fork-point-personas.js';
import { gitExec } from '../repo/git-exec.js';
import { loadPreviousStepOutput } from './steps/onboarding/_helpers.js';
import { taskWriteTarget, StepSupersededError } from './step-ownership.js';
import { TaskCancelledError, type StepContext } from './step-definition.js';
import { hasPersistedClaimBatch } from './dag-claim-batches.js';

/** A short observation write still belongs to the current step attempt. */
async function guardClaimWrite(ctx: StepContext, tx: DbTx): Promise<void> {
  const [step] = await tx
    .select({
      id: schema.taskSteps.id,
      status: schema.taskSteps.status,
      stepId: schema.taskSteps.stepId,
    })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.id, ctx.taskStepId),
        eq(schema.taskSteps.taskId, ctx.taskId),
        eq(schema.taskSteps.rerunGeneration, ctx.rerunGeneration ?? 0),
      ),
    )
    .for('no key update');
  if (!step || !['running', 'waiting_cli', 'waiting_form'].includes(step.status))
    throw new StepSupersededError(ctx.taskStepId);
  const [task] = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        taskWriteTarget(ctx.taskId, ctx.epoch == null ? undefined : { epoch: ctx.epoch }, true),
        eq(schema.tasks.userId, ctx.userId),
        eq(schema.tasks.currentStepId, step.stepId),
        eq(schema.tasks.currentRound, ctx.round),
        isNull(schema.tasks.deadAt),
      ),
    )
    .for('share');
  if (!task) throw new StepSupersededError(ctx.taskStepId);
}

/** Retire only unresolved generations, after the owned step/task fence. */
async function supersedeClaimDependencies(
  tx: DbTx,
  taskId: string,
  planningGeneration?: string,
): Promise<void> {
  await tx
    .update(schema.taskClaimDependencies)
    .set({ state: 'superseded', resolvedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(schema.taskClaimDependencies.waiterTaskId, taskId),
        ...(planningGeneration
          ? [sql`${schema.taskClaimDependencies.planningGeneration} <> ${planningGeneration}::uuid`]
          : []),
        eq(schema.taskClaimDependencies.state, 'unresolved'),
      ),
    );
}

/** Plan and claim commit together when observation succeeds; a rolled-back observation
 * falls back to one fenced plan commit. Inactive claims retain the original persist path. */
export async function recordSprintClaim(
  ctx: StepContext,
  plan: SprintPlan,
  persist: (db: StepContext['db']) => Promise<void>,
  effectiveMode: 'single' | 'dag' = plan.mode,
): Promise<SprintClaimAdmission | undefined> {
  const observationFailed = (err: unknown) => {
    if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'cross-task claim failed; retaining sprint plan');
  };
  let task;
  let parking = false;
  let parkingUnknown = false;
  let admission: SprintClaimAdmission | undefined;
  try {
    if (await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true)) {
      task = await ctx.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { type: true, repositoryId: true },
      });
    }
  } catch (err) {
    observationFailed(err);
  }
  if (task?.type !== 'workflow' || !task.repositoryId) {
    await persist(ctx.db);
    return;
  }
  try {
    parking = await claimParkingEnabled();
  } catch (err) {
    parkingUnknown = true;
    observationFailed(err);
  }
  const prepareAdmission = async () => {
    const source = await ctx.db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, ctx.taskStepId),
      columns: { output: true },
    });
    const prior = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
      ?.claimAdmission;
    const units = claimPlanningUnits(plan, effectiveMode);
    admission = {
      version: 1,
      planningGeneration:
        prior?.sourceGeneration === (ctx.rerunGeneration ?? 0) &&
        JSON.stringify(prior.units) === JSON.stringify(units)
          ? prior.planningGeneration
          : randomUUID(),
      sourceGeneration: ctx.rerunGeneration ?? 0,
      state: 'unverified',
      claimWritten: false,
      units,
    };
  };
  if (parking || parkingUnknown) await prepareAdmission();
  const publishAdmission = async (tx: DbTx) => {
    if (!admission) return;
    await tx
      .update(schema.taskSteps)
      .set({
        output: sql`jsonb_set(coalesce(${schema.taskSteps.output},'{}'::jsonb),'{claimAdmission}',${JSON.stringify(admission)}::jsonb)`,
      })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
  };
  const publish = async (tx: DbTx) => {
    // Successful observation retires old generations even with parking disabled.
    await supersedeClaimDependencies(tx, ctx.taskId, admission?.planningGeneration);
    await publishAdmission(tx);
  };
  let persisted = false;
  const persistFenced = async (tx: DbTx) => {
    // The owned step/task fence precedes the DAG rows: every DAG writer takes its step row first.
    await guardClaimWrite(ctx, tx);
    await persist(tx as unknown as StepContext['db']);
  };
  const persistObserved = async (tx: DbTx) => {
    await persistFenced(tx);
    await publish(tx);
    persisted = true;
  };
  try {
    const spec = await loadPreviousStepOutput(ctx.db, ctx.taskId, '04-phase-0b-pre-planning');
    const named =
      (spec?.output as { affectedComponents?: { named?: unknown } } | null)?.affectedComponents
        ?.named ?? [];
    const input = {
      taskId: ctx.taskId,
      expectedFiles:
        plan.mode === 'single'
          ? (plan.estimated_files ?? [])
          : plan.issues.flatMap((issue) => issue.estimated_files),
      componentIds: Array.isArray(named)
        ? named.flatMap((node: unknown) => {
            if (!node || typeof node !== 'object' || !('id' in node)) return [];
            return typeof node.id === 'string' ? [node.id] : [];
          })
        : [],
    };
    if (admission && parking) {
      await writeTaskClaim(
        ctx.db,
        input,
        persistObserved,
        {},
        async (tx, repositoryId, hotspots) => {
          const coverage = await recordClaimDependencies(
            tx,
            ctx.taskId,
            repositoryId,
            admission!,
            hotspots,
          );
          admission!.claimWritten = true;
          admission!.state =
            !coverage.incomplete &&
            admission!.units.length > 0 &&
            admission!.units.every((unit) => !unit.incomplete) &&
            !boundClaimPaths(admission!.units.flatMap((unit) => unit.files)).truncated
              ? 'verified'
              : 'unverified';
          await publish(tx);
        },
      );
    } else await writeTaskClaim(ctx.db, input, persistObserved);
  } catch (err) {
    // writeTaskClaim has fully rolled back, including any planning callback writes.
    // Its late-write timeout can abort the planning callback too. Retry outside that
    // observation bound; a genuine persistence failure still rejects in the fallback.
    observationFailed(err);
    persisted = false;
    if (admission) {
      admission.claimWritten = false;
      admission.state = 'unverified';
    }
  }
  // A disable or repository/task change between admission reads must not silently skip planning.
  // The fallback has no observation lock timeout; ownership refusals still roll it back.
  if (!persisted) {
    // Even observation-only fallback must survive a crash with a durable repair input.
    if (!admission) await prepareAdmission();
    admission!.claimWritten = false;
    admission!.state = 'unverified';
    await ctx.db.transaction(async (tx) => {
      await persistFenced(tx);
      // Do not repeat failed dependency maintenance. The unverified marker forces
      // entry repair before dependencies can be trusted (best effort with parking off).
      await publishAdmission(tx);
    });
  }
  return admission;
}

/** Best-effort host observation; a failed read leaves both cached files and their timestamp intact. */
export const CLAIM_GIT_TIMEOUT_MS = 10_000;
export async function refreshClaimActualFiles(
  ctx: StepContext,
  options: { gitTimeoutMs?: number } = {},
): Promise<void> {
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true))) return;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { type: true, worktreePath: true },
    });
    if (task?.type !== 'workflow') return;
    const claim = await ctx.db.query.taskClaims.findFirst({
      where: eq(schema.taskClaims.taskId, ctx.taskId),
      columns: { taskId: true },
    });
    if (!claim) return;
    const workspace = task.worktreePath ?? ctx.workspacePath;
    const prefix = relUnder(ctx.repoPath, workspace);
    if (!prefix) throw new Error('Claim worktree unavailable');
    const dir = await openDirNoFollow(ctx.repoPath, prefix);
    let files: string[];
    try {
      const base = await loadTaskForkBase(ctx.db, ctx.taskId);
      if (!base) throw new Error('Claim base unavailable');
      const cwd = `/proc/self/fd/${dir.fd}`;
      const run = (args: string[]) =>
        gitExec(args, {
          cwd,
          env: STORED_OBJECTS_GIT_ENV,
          timeout: options.gitTimeoutMs ?? CLAIM_GIT_TIMEOUT_MS,
          signal: ctx.signal,
        });
      const fork = await resolveForkPoint(cwd, base, {
        signal: ctx.signal,
        timeout: options.gitTimeoutMs ?? CLAIM_GIT_TIMEOUT_MS,
      });
      if (!fork) throw new Error('Claim base unreadable');
      const changed = await run([
        '--no-optional-locks',
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        fork,
        '--',
      ]);
      const untracked = await run([
        '--no-optional-locks',
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ]);
      files = [...changed.stdout.split('\0'), ...untracked.stdout.split('\0')].filter(Boolean);
    } finally {
      await dir.close();
    }
    ctx.throwIfCancelled();
    await refreshTaskClaim(ctx.db, ctx.taskId, files, new Date(), (tx) => guardClaimWrite(ctx, tx));
  } catch (err) {
    if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'cross-task actual-file refresh failed; retaining previous cache');
  }
}

/** Advisory observation follows the existing claims failure rule: log and omit on read failure. */
export async function loadPlannerClaims(ctx: StepContext): Promise<PlannerClaims | undefined> {
  try {
    const claims = await readPlannerClaims(ctx.db, ctx.taskId);
    return claims.files.length || claims.components.length ? claims : undefined;
  } catch (err) {
    // Constructed detect/prepare contexts may omit these observation-only services.
    // The production step runner always supplies both.
    ctx.throwIfCancelled?.();
    ctx.logger?.warn({ err }, 'cross-task planner claims unavailable; omitting advisory context');
    return undefined;
  }
}

/** A repair that gates implementation fails the step, so it outwaits contention that an
 * observation write gives up on. Late waits run while the repository key is held, so they stay
 * under the 1 s another writer waits for that key. */
const CLAIM_REPAIR_LIMITS = { repositoryLockMs: 5_000, lateLockMs: 750 };
const CLAIM_REPAIR_BACKOFF_MS = [500, 2_000];

/** Before any implementation pipeline, including persisted detect replay. A missing claim
 * is retried using durable bounded planning inputs; no implementation dispatch can overtake
 * a failed enforced admission. The master observation switch still disables all this work. */
export async function repairSprintClaimBeforeImplementation(
  ctx: StepContext,
  // Only the DAG step row can own a batch journal.
  mayHoldBatch = true,
): Promise<true | void> {
  // Outside the try: a failed read must not pass for "no batch" and switch executors mid-run.
  const journalled = mayHoldBatch && (await hasPersistedClaimBatch(ctx));
  // Match slice-1 observation on an unreadable config: visible warning, no implicit toggle.
  let parking: boolean;
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true)))
      return journalled ? true : undefined;
    parking = await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, false);
    if (journalled) return true;
  } catch (err) {
    ctx.throwIfCancelled();
    ctx.logger.warn(
      { err },
      'cross-task admission config unreadable; skipping repair until config recovers',
    );
    rethrowIfConfigUnavailable(err);
    return journalled ? true : undefined;
  }
  const hasClaimTarget = async () => {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { type: true, repositoryId: true, status: true },
    });
    return (
      task?.type === 'workflow' &&
      !!task.repositoryId &&
      !TASK_CLAIM_TERMINAL_STATUSES.some((status) => status === task.status)
    );
  };
  for (let attempt = 0; ; attempt++) {
    let verifiedBeforeRepair = false;
    try {
      if (!(await hasClaimTarget())) return;
      const source = await ctx.db.query.taskSteps.findFirst({
        where: and(
          eq(schema.taskSteps.taskId, ctx.taskId),
          eq(schema.taskSteps.stepId, '06b-sprint-planning'),
        ),
        orderBy: (steps, { desc }) => [desc(steps.round)],
      });
      if (!source || source.status !== 'done') return; // quick_bugfix/legacy workflows have no planner.
      const output = source.output as {
        mode?: string;
        claimAdmission?: SprintClaimAdmission;
      } | null;
      const existing = await ctx.db.query.taskClaims.findFirst({
        where: eq(schema.taskClaims.taskId, ctx.taskId),
        columns: { taskId: true },
      });
      let admission = output?.claimAdmission;
      // A plan made without an admission never parks; it only gets a missing claim back.
      const planned = !!admission;
      if (!planned && parking)
        ctx.logger.warn(
          { taskId: ctx.taskId, taskStepId: ctx.taskStepId },
          'cross-task admission missing; using the level executor',
        );
      if (existing && (!admission || admission.claimWritten)) {
        if (parking && admission?.state === 'verified') return true;
        if (parking && admission)
          ctx.logger.warn(
            { taskId: ctx.taskId, taskStepId: ctx.taskStepId },
            'cross-task admission unverified; using the level executor',
          );
        return;
      }
      if (!admission) {
        // Legacy plan-only fallback: recover DAG estimates when present. A single-mode plan
        // without retained hints remains explicitly unverified rather than inventing coverage.
        const stored = await ctx.db.query.taskDagPlans.findFirst({
          where: eq(schema.taskDagPlans.taskStepId, source.id),
          columns: { planJson: true },
        });
        const parsed = sprintPlanSchema.safeParse(stored?.planJson ?? { mode: 'single' });
        const plan = parsed.success ? parsed.data : sprintPlanSchema.parse({ mode: 'single' });
        admission = {
          version: 1,
          planningGeneration: randomUUID(),
          sourceGeneration: source.rerunGeneration ?? 0,
          state: 'unverified',
          claimWritten: false,
          units: claimPlanningUnits(plan, output?.mode === 'dag' ? 'dag' : 'single'),
        };
      }
      verifiedBeforeRepair = admission.state === 'verified';
      const repair = { ...admission, claimWritten: true };
      // A rebuilt admission stays unverified: the next pass would read it as 06b's verdict.
      repair.state =
        planned &&
        repair.units.length > 0 &&
        repair.units.every((unit) => !unit.incomplete) &&
        !boundClaimPaths(repair.units.flatMap((unit) => unit.files)).truncated
          ? 'verified'
          : 'unverified';
      let written = false;
      let currentOutput: Record<string, unknown> | null = null;
      const spec = await loadPreviousStepOutput(ctx.db, ctx.taskId, '04-phase-0b-pre-planning');
      const named = (spec?.output as { affectedComponents?: { named?: unknown } } | null)
        ?.affectedComponents?.named;
      const componentIds = Array.isArray(named)
        ? named.flatMap((node) =>
            node && typeof node === 'object' && typeof node.id === 'string' ? [node.id] : [],
          )
        : [];
      await writeTaskClaim(
        ctx.db,
        {
          taskId: ctx.taskId,
          expectedFiles: repair.units.flatMap((unit) => unit.files),
          expectedFilesTruncated: repair.units.some(
            (unit) => unit.incomplete && unit.files.length > 0,
          ),
          componentIds,
        },
        async (tx) => {
          // Retry/Stop take one ordered step batch, then the task fence. Never invert it.
          await lockStepRows(
            tx,
            and(
              eq(schema.taskSteps.taskId, ctx.taskId),
              inArray(schema.taskSteps.id, [source.id, ctx.taskStepId]),
            ),
          );
          const current = await tx.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, source.id),
          });
          const currentAdmission = (
            current?.output as { claimAdmission?: SprintClaimAdmission } | null
          )?.claimAdmission;
          if (
            !current ||
            current.status !== 'done' ||
            current.rerunGeneration !== source.rerunGeneration ||
            currentAdmission?.planningGeneration !== output?.claimAdmission?.planningGeneration
          )
            throw new StepSupersededError(source.id);
          currentOutput = current.output as Record<string, unknown> | null;
          await guardClaimWrite(ctx, tx);
        },
        parking && verifiedBeforeRepair ? CLAIM_REPAIR_LIMITS : {},
        async (tx, repositoryId, hotspots) => {
          if (parking) {
            const coverage = await recordClaimDependencies(
              tx,
              ctx.taskId,
              repositoryId,
              repair,
              hotspots,
            );
            if (coverage.incomplete) repair.state = 'unverified';
          } else {
            // Best effort with parking off: the savepoint keeps a failed supersede from undoing
            // the claim write; the next 06b apply retires those rows instead.
            try {
              await tx.transaction((savepoint) =>
                supersedeClaimDependencies(savepoint, ctx.taskId, repair.planningGeneration),
              );
            } catch (err) {
              ctx.logger.warn(
                { err },
                'cross-task earlier planning dependencies were not superseded',
              );
            }
          }
          await tx
            .update(schema.taskSteps)
            .set({ output: { ...currentOutput, claimAdmission: repair } })
            .where(eq(schema.taskSteps.id, source.id));
          written = true;
        },
      );
      if (
        !written &&
        parking &&
        (await hasClaimTarget()) &&
        (await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true))
      )
        throw new Error('Claim admission could not be verified before implementation');
      if (parking && repair.state !== 'verified')
        ctx.logger.warn(
          { taskId: ctx.taskId, taskStepId: ctx.taskStepId },
          'cross-task admission unverified after repair; using the level executor',
        );
      return parking && written && repair.state === 'verified' ? true : undefined;
    } catch (err) {
      if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
      ctx.throwIfCancelled();
      const gating = parking && verifiedBeforeRepair;
      if (isLockNotAvailable(err) && attempt < (gating ? CLAIM_REPAIR_BACKOFF_MS.length : 1)) {
        ctx.logger.warn({ err }, 'cross-task admission lock timed out; retrying');
        if (gating) {
          await delay(CLAIM_REPAIR_BACKOFF_MS[attempt]);
          ctx.throwIfCancelled();
        }
        continue;
      }
      ctx.logger.warn(
        { err, taskId: ctx.taskId, taskStepId: ctx.taskStepId },
        'cross-task missing-claim repair failed; admission remains unverified',
      );
      if (gating) throw err;
      return;
    }
  }
}
