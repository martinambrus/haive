import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import { CONFIG_KEYS, configService, type SprintPlan } from '@haive/shared';
import {
  readPlannerClaims,
  claimParkingEnabled,
  claimPlanningUnits,
  recordClaimDependencies,
  type SprintClaimAdmission,
  refreshTaskClaim,
  writeTaskClaim,
  type PlannerClaims,
} from '@haive/shared/task-claims';
import { openDirNoFollow, relUnder } from '@haive/shared/fs-safe';
import { loadTaskBaseBranch } from '../repo/task-worktree.js';
import { gitExec } from '../repo/git-exec.js';
import { loadPreviousStepOutput } from './steps/onboarding/_helpers.js';
import { taskWriteTarget, StepSupersededError } from './step-ownership.js';
import { TaskCancelledError, type StepContext } from './step-definition.js';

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
    observationFailed(err);
  }
  if (parking) {
    const source = await ctx.db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, ctx.taskStepId),
      columns: { output: true },
    });
    const prior = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
      ?.claimAdmission;
    admission = {
      version: 1,
      planningGeneration:
        prior?.sourceGeneration === (ctx.rerunGeneration ?? 0)
          ? prior.planningGeneration
          : randomUUID(),
      sourceGeneration: ctx.rerunGeneration ?? 0,
      state: 'unverified',
      claimWritten: false,
      units: claimPlanningUnits(plan, effectiveMode),
    };
  }
  const publish = async (tx: DbTx) => {
    if (!admission) return;
    await tx
      .update(schema.taskSteps)
      .set({
        output: sql`jsonb_set(coalesce(${schema.taskSteps.output},'{}'::jsonb),'{claimAdmission}',${JSON.stringify(admission)}::jsonb)`,
      })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
  };
  let persisted = false;
  const persistFenced = async (tx: DbTx) => {
    await persist(tx as unknown as StepContext['db']);
    // DAG rows precede the owned step/task fence, matching Retry's lock order.
    await guardClaimWrite(ctx, tx);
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
    if (admission) {
      input.expectedFiles = admission.units.flatMap((unit) => unit.files);
      await writeTaskClaim(ctx.db, input, persistFenced, {}, async (tx, repositoryId, hotspots) => {
        await recordClaimDependencies(tx, ctx.taskId, repositoryId, admission!, hotspots);
        admission!.claimWritten = true;
        admission!.state = admission!.units.every((unit) => !unit.incomplete)
          ? 'verified'
          : 'unverified';
        await publish(tx);
      });
    } else await writeTaskClaim(ctx.db, input, persistFenced);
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
  if (!persisted) await ctx.db.transaction(persistFenced);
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
      const base = await loadTaskBaseBranch(ctx.db, ctx.taskId);
      if (!base) throw new Error('Claim base unavailable');
      const cwd = `/proc/self/fd/${dir.fd}`;
      const run = (args: string[]) =>
        gitExec(args, {
          cwd,
          timeout: options.gitTimeoutMs ?? CLAIM_GIT_TIMEOUT_MS,
          signal: ctx.signal,
        });
      const fork = (await run(['merge-base', '--end-of-options', 'HEAD', base])).stdout.trim();
      if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(fork)) throw new Error('Claim base unreadable');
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
    return await readPlannerClaims(ctx.db, ctx.taskId);
  } catch (err) {
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'cross-task planner claims unavailable; omitting advisory context');
    return undefined;
  }
}
