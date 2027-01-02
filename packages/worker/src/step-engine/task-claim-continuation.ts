import { recordInvocationPurpose } from './delivery-writers.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  boundedLockWait,
  isLockNotAvailable,
  LATE_LOCK_WAIT_MS,
  lockStepRows,
  isUniqueViolationOf,
  schema,
  type DbTx,
} from '@haive/database';
import { type CliExecJobPayload } from '@haive/shared';
import {
  admitAdjustedClaimUnits,
  buildClaimRevisitPrompt,
  claimDeferredUnitSchema,
  claimParkEnvelopeSchema,
  claimParkingEnabled,
  claimResumeSchema,
  claimsEnabled,
  lockTaskClaimRepository,
  releaseSetIdentity,
  validateRevisitDecision,
  type ClaimDeferredUnit,
  type ClaimResume,
  type ClaimReleaseEvidence,
  type SprintClaimAdmission,
} from '@haive/shared/task-claims';
import { scanFences } from '@haive/shared/markdown-fences';
import { relUnder } from '@haive/shared/fs-safe';
import {
  recoverClaimLanding,
  syncClaimLanding,
  type LandingFetchOptions,
} from './claim-landing-sync.js';
import { recordedBranch } from '../repo/checkout-head.js';
import { loadTaskBaseBranch } from '../repo/task-worktree.js';
import { currentBuildStamp } from '../build-stamp.js';
import { buildMergeFixPrompt, isCommitAncestor, revParse } from './git-merge.js';
import { resolveMergePhase } from './merge-resolver.js';
import { prepareReplannerDispatch } from './replanner-dispatch.js';
import { StepSupersededError, taskWriteTarget } from './step-ownership.js';
import { type StepContext } from './step-definition.js';
import { type AdvanceStepParams } from './step-runner.js';
import { REPO_IS_DATA_AUTHORING_LINES } from './steps/_untrusted-repo.js';
import { overrideOr } from './dispatch-timeout.js';
import { runFinishedCleanly, runNeverAnswered, runnerAdmissionFailure } from './run-wait.js';
import { noteSavedCliSkip } from './saved-cli-skip.js';
import type { DispatchPlan } from '../orchestrator/dispatcher.js';

export const MAX_CLAIM_REVISIT_RETRIES = 2;

/** The revisit journal charges every replacement, even a run refused before start. */
export function nextRevisitRetry(used = 0, limit = MAX_CLAIM_REVISIT_RETRIES): number | null {
  return used >= limit ? null : used + 1;
}

/** Admitting adjusted paths gates the unit, so it outwaits an ordinary claim write. */
const CLAIM_ADMISSION_LOCK_MS = 5_000;
const promptHash = (prompt: string) => createHash('sha256').update(prompt).digest('hex');

type Park = typeof schema.taskClaimParks.$inferSelect;
type Source = typeof schema.taskSteps.$inferSelect;
interface PreparedRevisit {
  providerId: string;
  prompt: string;
  effort: typeof schema.cliInvocations.$inferInsert.effort;
  assignedAgentIds: string[];
  spec: unknown;
  dispatchPlan?: DispatchPlan;
}
export interface ClaimContinuationSeams extends LandingFetchOptions {
  revisitRetryLimit?: number;
  claimLockMs?: number;
  pinBase(base: string): Promise<string | null>;
  contains(ancestor: string, descendant: string): Promise<boolean>;
  resolveMerge(
    journal: ClaimResume,
    context: StepContext,
  ): Promise<{ status: 'merged' | 'conflicted' | 'refused'; detail?: string }>;
  prepareRevisit(prompt: string): Promise<PreparedRevisit>;
  /** Crash injection at committed boundaries; never supplied by a production caller. */
  cut?(stage: 'reservation' | 'decision' | 'applied'): Promise<void>;
}
export interface ClaimContinuationResult {
  status:
    | 'waiting_releases'
    | 'held'
    | 'disabled'
    | 'merging'
    | 'waiting_cli'
    | 'complete'
    | 'failed'
    | 'retry';
  reason?: string;
  journal?: ClaimResume;
  /** The single-mode caller consumes this same journalled revision on replay. */
  units?: ClaimDeferredUnit[];
}
class JournalAdvanced extends Error {}

/** Ordinary recovery changes epoch, not either source generation. Explicit Retry invalidates
 * the attempt; replanning also invalidates the plan identity. Runs/DAG precede this ordered
 * step batch; the task is last, with park/dependency leaves bounded after it. */
async function fence(
  ctx: StepContext,
  tx: DbTx,
  park: Park,
  source: Source,
  expected?: ClaimResume,
): Promise<void> {
  await lockStepRows(
    tx,
    and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      inArray(schema.taskSteps.id, [source.id, ctx.taskStepId]),
    ),
  );
  const rows = await tx
    .select()
    .from(schema.taskSteps)
    .where(inArray(schema.taskSteps.id, [source.id, ctx.taskStepId]));
  const planner = rows.find((row) => row.id === source.id),
    step = rows.find((row) => row.id === ctx.taskStepId);
  const admission = (planner?.output as { claimAdmission?: SprintClaimAdmission } | null)
    ?.claimAdmission;
  const latest = await tx.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
    columns: { id: true },
  });
  if (
    !planner ||
    latest?.id !== planner.id ||
    planner.status !== 'done' ||
    planner.rerunGeneration !== (expected?.source.plannerGeneration ?? source.rerunGeneration) ||
    !admission ||
    admission.version !== 1 ||
    admission.state !== 'verified' ||
    !admission.claimWritten ||
    admission.sourceGeneration !== planner.rerunGeneration ||
    admission.planningGeneration !== park.planningGeneration ||
    !step ||
    step.taskId !== ctx.taskId ||
    step.rerunGeneration !== (ctx.rerunGeneration ?? 0) ||
    (expected && step.rerunGeneration !== expected.source.stepGeneration) ||
    step.round !== ctx.round ||
    step.claimWaitId !== park.id ||
    !['running', 'waiting_cli', 'waiting_form'].includes(step.status)
  )
    throw new StepSupersededError(ctx.taskStepId);
  const [task] = await tx
    .select({ id: schema.tasks.id, repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(
      and(
        taskWriteTarget(ctx.taskId, ctx.epoch == null ? undefined : { epoch: ctx.epoch }, true),
        eq(schema.tasks.userId, ctx.userId),
        eq(schema.tasks.type, 'workflow'),
        eq(schema.tasks.currentStepId, step.stepId),
        eq(schema.tasks.currentRound, ctx.round),
        isNull(schema.tasks.deadAt),
      ),
    )
    .for('share');
  if (
    !task?.repositoryId ||
    expected?.releaseSet.some((release) => release.repositoryId !== task.repositoryId)
  )
    throw new StepSupersededError(ctx.taskStepId);
  const livePark = await tx.query.taskClaimParks.findFirst({
    where: and(
      eq(schema.taskClaimParks.id, park.id),
      eq(schema.taskClaimParks.waitStartedAt, park.waitStartedAt),
      eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
      eq(schema.taskClaimParks.taskStepId, ctx.taskStepId),
      eq(schema.taskClaimParks.planningGeneration, park.planningGeneration),
      sql`${schema.taskClaimParks.waitStartedAt} = (select waiting_started_at from task_steps where id = ${ctx.taskStepId}::uuid)`,
      inArray(
        schema.taskClaimParks.state,
        expected?.applied ? ['released'] : ['waiting', 'resuming'],
      ),
    ),
    columns: { id: true },
  });
  if (!livePark) throw new StepSupersededError(ctx.taskStepId);
}

async function publish(
  ctx: StepContext,
  park: Park,
  source: Source,
  before: ClaimResume | null,
  after: ClaimResume | ReturnType<typeof claimParkEnvelopeSchema.parse>,
  work?: (tx: DbTx) => Promise<void>,
  afterFence?: (tx: DbTx) => Promise<void>,
): Promise<void> {
  const validated =
    'phase' in after ? claimParkEnvelopeSchema.parse(after) : claimResumeSchema.parse(after);
  await ctx.db.transaction(async (tx) => {
    await work?.(tx);
    await fence(ctx, tx, park, source, before ?? undefined);
    await afterFence?.(tx);
    if (before === null && !('phase' in validated))
      await tx
        .update(schema.taskSteps)
        .set({ mergeResolveState: null })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
    const changed = await boundedLockWait(
      tx,
      () =>
        tx
          .update(schema.taskClaimParks)
          .set({
            ...('phase' in validated
              ? {}
              : { state: validated.applied ? ('released' as const) : ('resuming' as const) }),
            resumeState: validated,
          })
          .where(
            and(
              eq(schema.taskClaimParks.id, park.id),
              eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
              eq(schema.taskClaimParks.taskStepId, ctx.taskStepId),
              eq(schema.taskClaimParks.planningGeneration, park.planningGeneration),
              inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
              before === null
                ? park.resumeState === null
                  ? isNull(schema.taskClaimParks.resumeState)
                  : sql`${schema.taskClaimParks.resumeState} = ${JSON.stringify(park.resumeState)}::jsonb`
                : sql`${schema.taskClaimParks.resumeState} = ${JSON.stringify(before)}::jsonb`,
            ),
          )
          .returning({ id: schema.taskClaimParks.id }),
      LATE_LOCK_WAIT_MS,
    );
    if (changed.length !== 1) throw new JournalAdvanced();
  });
  // A later publish in this poll must compare against the committed recovery pins.
  if ('phase' in validated) park.resumeState = validated;
}

/** Strict whole JSON or one closed JSON fence. No repair, earlier-example fallback or
 * hand-written fence reader: an ambiguous reply fails closed without another agent call. */
function parseReply(raw: string): unknown {
  const parse = (text: string): unknown =>
    JSON.parse(text, (key, value: unknown) => {
      if (key.includes('\0') || (typeof value === 'string' && value.includes('\0')))
        throw new Error('NUL is not valid revisit text');
      return value;
    });
  try {
    return parse(raw);
  } catch {
    /* a single fenced reply is also supported */
  }
  const fences = scanFences(raw.split('\n')).filter((f) => f.lang.toLowerCase() === 'json');
  if (fences.length !== 1 || fences[0]!.close === null)
    throw new Error('Expected one complete revisit JSON decision');
  return parse(fences[0]!.content.join('\n'));
}

async function holderContext(ctx: StepContext, releases: ClaimReleaseEvidence[]) {
  const holders = [];
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  for (const release of releases) {
    const task = await ctx.db.query.tasks.findFirst({
      where: and(
        eq(schema.tasks.id, release.holderTaskId),
        eq(schema.tasks.repositoryId, release.repositoryId),
      ),
      columns: { userId: true, changedPaths: true },
    });
    const claim = await ctx.db.query.taskClaims.findFirst({
      where: and(
        eq(schema.taskClaims.taskId, release.holderTaskId),
        eq(schema.taskClaims.claimedAt, release.claimedAt),
      ),
      columns: { actualFiles: true, componentIds: true },
    });
    const ids = (Array.isArray(claim?.componentIds) ? claim.componentIds : []).filter(
      (id) =>
        typeof id === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id),
    );
    const components = ids.length
      ? await ctx.db
          .select({ name: schema.planNodes.title })
          .from(schema.planNodes)
          .where(
            and(
              eq(schema.planNodes.repositoryId, release.repositoryId),
              inArray(schema.planNodes.id, ids),
            ),
          )
      : [];
    // Read authored copy only after same-user authorization. No foreign task object is spread.
    let summary: string | null = null,
      commitMessage: string | null = null;
    if (task?.userId === ctx.userId) {
      const ending = await ctx.db.query.taskSteps.findFirst({
        where: and(
          eq(schema.taskSteps.taskId, release.holderTaskId),
          eq(schema.taskSteps.stepId, '10-gate-3-commit'),
        ),
        orderBy: [desc(schema.taskSteps.round)],
        columns: { summary: true, output: true },
      });
      summary = ending?.summary ?? null;
      const output = ending?.output as { commitMessage?: unknown; message?: unknown } | null;
      const message = output?.commitMessage ?? output?.message;
      commitMessage = typeof message === 'string' ? message : null;
    }
    holders.push({
      userId: task?.userId,
      changedPaths: [...strings(task?.changedPaths), ...strings(claim?.actualFiles)],
      components: components.map((c) => c.name),
      summary,
      commitMessage,
    });
  }
  return holders;
}

/** Every effect is covered by an existing admitted park; this function creates
 * no park and starts no workflow. */
export async function advanceClaimContinuation(
  ctx: StepContext,
  parkId: string,
  deferred: ClaimDeferredUnit[],
  params: AdvanceStepParams,
  seams: Partial<ClaimContinuationSeams> = {},
): Promise<ClaimContinuationResult> {
  ctx.throwIfCancelled();
  if (ctx.epoch == null || ctx.rerunGeneration == null)
    throw new Error('Claim continuation requires an explicit epoch and step generation');
  const park = await ctx.db.query.taskClaimParks.findFirst({
    where: and(
      eq(schema.taskClaimParks.id, parkId),
      eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
      eq(schema.taskClaimParks.taskStepId, ctx.taskStepId),
    ),
  });
  const source = await ctx.db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
  });
  if (!park || !source) throw new StepSupersededError(ctx.taskStepId);
  const parkedInput = claimParkEnvelopeSchema.safeParse(park.resumeState);
  let journal =
    park.resumeState === null || parkedInput.success
      ? null
      : claimResumeSchema.parse(park.resumeState);
  if (
    parkedInput.success &&
    (parkedInput.data.source.plannerStepId !== source.id ||
      parkedInput.data.source.plannerGeneration !== source.rerunGeneration ||
      parkedInput.data.source.stepGeneration !== ctx.rerunGeneration)
  )
    throw new StepSupersededError(ctx.taskStepId);
  if (journal && journal.source.plannerStepId !== source.id)
    throw new StepSupersededError(ctx.taskStepId);
  await ctx.db.transaction((tx) => fence(ctx, tx, park, source, journal ?? undefined));
  const hold = async (reason: string, reservationId?: string): Promise<ClaimContinuationResult> => {
    if (reservationId && journal) {
      // A permanent hold owns retirement in its journal transaction. Otherwise boot
      // ends an unqueued reservation and the next tick retries the changed prompt,
      // or the live-per-step index blocks all later work. Only explicit Retry opens it.
      await persist(
        { ...journal, revisit: { ...journal.revisit, holdReason: reason } },
        async (tx) => {
          await tx
            .update(schema.cliInvocations)
            .set({
              consumedAt: sql`coalesce(${schema.cliInvocations.consumedAt}, clock_timestamp())`,
              supersededAt: sql`coalesce(${schema.cliInvocations.supersededAt}, clock_timestamp())`,
            })
            .where(eq(schema.cliInvocations.id, reservationId));
        },
      );
    }
    await ctx.db.transaction(async (tx) => {
      await fence(ctx, tx, park, source, journal ?? undefined);
      await tx
        .update(schema.taskSteps)
        .set({ statusMessage: reason })
        .where(eq(schema.taskSteps.id, ctx.taskStepId));
    });
    return { status: 'held', reason, journal: journal ?? undefined };
  };
  const enabled = async (): Promise<boolean | undefined> => {
    try {
      return await claimParkingEnabled();
    } catch (err) {
      ctx.logger.warn({ err }, 'claim continuation config unreadable; retaining hold');
      return undefined;
    }
  };
  const contains = async (ancestor: string, descendant: string): Promise<boolean> => {
    try {
      if (seams.contains) return await seams.contains(ancestor, descendant);
      // Even equal names need an object proof; isCommitAncestor alone short-circuits them.
      if (
        !(await revParse(ctx.workspacePath, `${ancestor}^{commit}`)) ||
        !(await revParse(ctx.workspacePath, `${descendant}^{commit}`))
      )
        return false;
      return await isCommitAncestor(ctx.workspacePath, ancestor, descendant);
    } catch (err) {
      ctx.logger.warn({ err }, 'claim continuation ancestry unavailable; retaining hold');
      return false;
    }
  };
  const persist = async (
    after: ClaimResume,
    work?: (tx: DbTx) => Promise<void>,
    afterFence?: (tx: DbTx) => Promise<void>,
  ) => {
    ctx.throwIfCancelled();
    await publish(ctx, park, source, journal, after, work, afterFence);
    journal = after;
  };
  try {
    // The integration resolver may need a fixer before it reaches the revisit.
    if ((!params.providers || !params.deps) && !journal?.applied)
      return hold('Release revisit dispatch dependencies are unavailable; retaining the hold.');
    if (!journal) {
      const parking = await enabled();
      if (parking === undefined)
        return hold('Claim continuation configuration could not be read; retaining the hold.');
      const envelope = parkedInput.data;
      if (!parking && !envelope?.landingMove) return { status: 'disabled' };
      const waiter = await ctx.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { repositoryId: true },
      });
      if (!waiter?.repositoryId) throw new StepSupersededError(ctx.taskStepId);
      if (envelope?.landingMove) {
        const recovery = await recoverClaimLanding(
          ctx,
          waiter.repositoryId,
          envelope.landingMove,
          seams,
        );
        if (recovery) return hold(recovery);
        await publish(ctx, park, source, null, { ...envelope, landingMove: undefined });
      }
      if (!parking) return { status: 'disabled' };
      const units = deferred.map((unit) => claimDeferredUnitSchema.parse(unit));
      const admission = (source.output as { claimAdmission: SprintClaimAdmission }).claimAdmission;
      if (
        !units.length ||
        new Set(units.map((u) => u.key)).size !== units.length ||
        units.some((u) => !admission.units.some((a) => a.kind === u.kind && a.key === u.key))
      )
        throw new Error('Deferred units are not part of this admitted plan');
      const dependencies = await ctx.db
        .select()
        .from(schema.taskClaimDependencies)
        .where(
          and(
            eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
            eq(schema.taskClaimDependencies.planningGeneration, park.planningGeneration),
            inArray(
              schema.taskClaimDependencies.unitKey,
              units.map((u) => u.key),
            ),
            eq(schema.taskClaimDependencies.state, 'unresolved'),
          ),
        );
      if (dependencies.some((dependency) => dependency.repositoryId !== waiter.repositoryId))
        throw new StepSupersededError(ctx.taskStepId);
      if (
        units.some((u) => !dependencies.some((d) => d.unitKey === u.key && d.unitKind === u.kind))
      )
        throw new Error('Deferred unit has no unresolved claim dependency');
      const releaseMap = new Map<string, ClaimReleaseEvidence>();
      for (const dependency of dependencies) {
        const release = await ctx.db.query.taskClaimReleases.findFirst({
          where: and(
            eq(schema.taskClaimReleases.repositoryId, dependency.repositoryId),
            eq(schema.taskClaimReleases.claimedAt, dependency.holderClaimedAt),
            eq(schema.taskClaimReleases.holderTaskId, dependency.holderTaskId),
          ),
        });
        if (!release) return { status: 'waiting_releases' };
        releaseMap.set(`${release.repositoryId}/${release.claimedAt}`, {
          repositoryId: release.repositoryId,
          holderTaskId: release.holderTaskId,
          claimedAt: release.claimedAt,
          outcome: release.outcome,
          landedCommit: release.landedCommit,
          landedBase: release.landedBase,
        });
      }
      const releases = [...releaseMap.values()].sort((a, b) => {
        const left = releaseSetIdentity([a]),
          right = releaseSetIdentity([b]);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      const resumeSource = {
        plannerStepId: source.id,
        plannerGeneration: source.rerunGeneration,
        stepGeneration: ctx.rerunGeneration,
      };
      const landed = releases.filter((r) => r.outcome === 'landed');
      let baseBranch: string | null = null,
        baseCommit: string | null = null;
      if (landed.length) {
        if (!envelope?.landingMove) {
          const recovery = await recoverClaimLanding(ctx, waiter.repositoryId, undefined, seams);
          if (recovery) return hold(recovery);
        }
        baseBranch = await recordedBranch(
          ctx.repoPath,
          await loadTaskBaseBranch(ctx.db, ctx.taskId),
        );
        if (!baseBranch)
          return hold('The recorded base is unavailable; holder landing cannot be proven.');
        const pin =
          seams.pinBase ??
          ((base: string) => revParse(ctx.repoPath, `refs/heads/${base}^{commit}`));
        baseCommit = await pin(baseBranch);
        if (!baseCommit || landed.some((r) => !r.landedCommit))
          return hold('Holder landing evidence is incomplete for the recorded base.');
        const missing = [];
        for (const release of landed)
          if (!(await contains(release.landedCommit!, baseCommit))) missing.push(release);
        if (missing.length) {
          const message = 'Holder landing does not reach the recorded base; retaining the hold.';
          const before = baseCommit;
          const base = baseBranch;
          const reason = await syncClaimLanding(
            ctx,
            waiter.repositoryId,
            baseBranch,
            baseCommit,
            missing,
            (tip) =>
              publish(ctx, park, source, null, {
                version: 1,
                phase: 'parked',
                source: resumeSource,
                units,
                landingMove: tip ? { base, before, tip } : undefined,
              }),
            seams,
          );
          if (reason) return hold(`${message} ${reason}`);
          baseCommit = await pin(baseBranch);
          for (const release of landed)
            if (!baseCommit || !(await contains(release.landedCommit!, baseCommit)))
              return hold(message);
        }
      }
      const initial: ClaimResume = {
        version: 1,
        source: resumeSource,
        releaseSet: releases,
        releaseSetId: releaseSetIdentity(releases),
        units,
        baseBranch,
        baseCommit,
        merge: { status: landed.length ? 'intent' : 'skipped' },
        revisit: {
          invocationId: null,
          payload: null,
          retries: 0,
          enqueued: false,
          decision: null,
          failure: null,
        },
        applied: false,
      };
      await persist(initial);
    }
    let state: ClaimResume = journal!;
    if (!state.applied && state.merge.status !== 'skipped') {
      for (const release of state.releaseSet.filter((r) => r.outcome === 'landed'))
        if (!release.landedCommit || !(await contains(release.landedCommit, state.baseCommit!)))
          return hold(
            'Holder landing is unavailable or does not reach the pinned base; retaining the hold.',
          );
    }
    if (!state.applied && !['merged', 'skipped'].includes(state.merge.status)) {
      ctx.throwIfCancelled();
      let outcome: { status: 'merged' | 'conflicted' | 'refused'; detail?: string };
      // The production resolver must also close its directory claim and resolver
      // state after a commit-before-ack crash. Its pinned open path proves ancestry
      // without issuing another merge. A seam models that settlement as one result.
      if (seams.resolveMerge && (await contains(state.baseCommit!, 'HEAD')))
        outcome = { status: 'merged' };
      else if (seams.resolveMerge) outcome = await seams.resolveMerge(state, ctx);
      else {
        const current = await ctx.db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        });
        const task = await ctx.db.query.tasks.findFirst({
          where: eq(schema.tasks.id, ctx.taskId),
          columns: { worktreeBranch: true, worktreePath: true },
        });
        if (
          !task?.worktreeBranch ||
          task.worktreePath !== ctx.workspacePath ||
          !relUnder(ctx.repoPath, ctx.workspacePath)
        )
          return hold('The task integration worktree is unavailable; nothing was merged.');
        const result = await resolveMergePhase(
          ctx.db,
          {
            ...params.stepDef,
            mergeResolve: {
              requiredCapabilities: ['tool_use'],
              selectedMerge: () => true,
              buildFixPrompt: ({ featureBranch, guidance }) =>
                buildMergeFixPrompt(featureBranch, undefined, guidance, true),
              buildClarificationForm: ({ uncertainty }) => ({
                title: 'Release sync needs guidance',
                submitAction: 'clarify',
                fields: [{ id: 'guidance', type: 'textarea', label: uncertainty, required: true }],
              }),
            },
          },
          current!,
          ctx,
          {
            ...params,
            claimIntegrationSync: { pinnedCommit: state.baseCommit!, branch: task.worktreeBranch },
            claimContinuationFence: (tx) => fence(ctx, tx, park, source, state),
            claimMergeHalt: async (tx, detail) => {
              const refused = claimResumeSchema.parse({
                ...state,
                merge: { status: 'refused', detail },
              });
              const changed = await boundedLockWait(
                tx,
                () =>
                  tx
                    .update(schema.taskClaimParks)
                    .set({ resumeState: refused })
                    .where(
                      and(
                        eq(schema.taskClaimParks.id, park.id),
                        sql`${schema.taskClaimParks.resumeState} = ${JSON.stringify(state)}::jsonb`,
                        inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
                      ),
                    )
                    .returning({ id: schema.taskClaimParks.id }),
                LATE_LOCK_WAIT_MS,
              );
              if (changed.length !== 1) throw new JournalAdvanced();
              journal = refused;
            },
          },
        );
        if (!result.resolved && result.result.status === 'failed')
          return {
            status: 'held',
            journal: journal!,
            reason: 'Release sync needs repair; Retry after resolving the merge refusal.',
          };
        outcome = result.resolved
          ? { status: 'merged' }
          : result.result.status === 'failed'
            ? {
                status: 'refused',
                detail: 'Release sync needs repair; Retry after resolving the merge refusal.',
              }
            : { status: 'conflicted' };
      }
      ctx.throwIfCancelled();
      // The resolver returning success is insufficient without Git ancestry proof.
      if (outcome.status === 'merged' && !(await contains(state.baseCommit!, 'HEAD')))
        return hold('The pinned base is not incorporated; retaining the hold.');
      await persist({ ...state, merge: outcome });
      state = journal!;
      if (outcome.status === 'refused')
        return { status: 'held', journal: state, reason: outcome.detail };
      if (outcome.status === 'conflicted') return { status: 'merging', journal: state };
    }
    // A recorded merge settles even after disable. Once settled, stop optional
    // revisit work (including an enqueued reservation); the queue durably bypasses
    // the park and retires that reservation. A saved decision still publishes once.
    if (!state.applied && !state.revisit.decision) {
      const parking = await enabled();
      if (parking === undefined)
        return hold('Claim continuation configuration could not be read; retaining the hold.');
      if (!parking) return { status: 'disabled', journal: state };
    }
    if (state.revisit.failure)
      return { status: 'failed', reason: state.revisit.failure, journal: state };
    if (state.applied) return completed(state);
    if (state.revisit.holdReason) {
      const parking = await enabled();
      if (parking === false) return { status: 'disabled', journal: state };
      return hold(state.revisit.holdReason);
    }
    let prepared: PreparedRevisit | undefined;
    const prepare = async (): Promise<PreparedRevisit | null> => {
      const prompt =
        REPO_IS_DATA_AUTHORING_LINES.join('\n') +
        '\n' +
        buildClaimRevisitPrompt(
          state.units,
          await holderContext(ctx, state.releaseSet),
          ctx.userId,
          state.merge.status === 'merged',
        );
      if (seams.prepareRevisit) return seams.prepareRevisit(prompt);
      const dispatch = await prepareReplannerDispatch(
        {
          ...params,
          cliProviderId: state.revisit.payload?.cliProviderId ?? params.cliProviderId,
        },
        prompt,
      );
      if (dispatch.mode === 'skip' || dispatch.invocation?.kind !== 'cli' || !dispatch.providerId)
        return null;
      return {
        providerId: dispatch.providerId,
        effort: dispatch.effort ?? null,
        assignedAgentIds: dispatch.invocation.spec.assignedAgentIds ?? [],
        prompt: dispatch.effectivePrompt ?? prompt,
        spec: dispatch.invocation.spec,
        dispatchPlan: dispatch,
      };
    };
    if (!state.revisit.invocationId) {
      if (!params.providers || !params.deps)
        return hold('Release revisit dispatch dependencies are unavailable; retaining the hold.');
      const parking = await enabled();
      if (parking === undefined)
        return hold('Claim continuation configuration could not be read; retaining the hold.');
      if (!parking) return { status: 'disabled', journal: state };
      prepared = (await prepare()) ?? undefined;
      if (!prepared) return hold('No replanner provider is available for the release revisit.');
      // The switch may change while provider preparation reads its inputs.
      const stillEnabled = await enabled();
      if (stillEnabled === undefined)
        return hold('Claim continuation configuration could not be read; retaining the hold.');
      if (!stillEnabled) return { status: 'disabled', journal: state };
      const invocationId = randomUUID();
      const current = await ctx.db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, ctx.taskStepId),
      });
      if (!current) throw new StepSupersededError(ctx.taskStepId);
      const payload = {
        invocationId,
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        userId: ctx.userId,
        cliProviderId: prepared.providerId,
        kind: 'cli' as const,
        promptHash: promptHash(prepared.prompt),
        timeoutMs: overrideOr(current, 30 * 60 * 1000)!,
      };
      const reservation = prepared;
      await persist(
        { ...state, revisit: { ...state.revisit, invocationId, payload: { ...payload } } },
        async (tx) => {
          await tx.insert(schema.cliInvocations).values({
            id: invocationId,
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            cliProviderId: reservation.providerId,
            mode: 'cli',
            prompt: reservation.prompt,
            effort: reservation.effort,
            assignedAgentIds: reservation.assignedAgentIds,
            haiveBuild: currentBuildStamp(),
          });
        },
        reservation.dispatchPlan
          ? (tx) =>
              noteSavedCliSkip(
                tx as unknown as StepContext['db'],
                ctx.taskStepId,
                reservation.dispatchPlan!,
              )
          : undefined,
      );
      await recordInvocationPurpose(
        ctx.db,
        ctx.taskId,
        {
          invocationId,
          taskStepId: ctx.taskStepId,
          stepId: params.stepDef.metadata.id,
          generation: current.rerunGeneration ?? 0,
          round: current.round,
          issueId: null,
          role: 'read_only',
          providerId: reservation.providerId,
          cliName: reservation.dispatchPlan?.providerName ?? null,
        },
        ctx.logger,
      );
      state = journal!;
      await seams.cut?.('reservation');
    }
    const invocation = await ctx.db.query.cliInvocations.findFirst({
      where: and(
        eq(schema.cliInvocations.id, state.revisit.invocationId!),
        eq(schema.cliInvocations.taskId, ctx.taskId),
        eq(schema.cliInvocations.taskStepId, ctx.taskStepId),
      ),
    });
    const fail = async (reason: string) => {
      await persist({ ...state, revisit: { ...state.revisit, failure: reason } });
      return { status: 'failed' as const, reason, journal: journal! };
    };
    if (!state.revisit.decision) {
      if (
        !invocation ||
        invocation.supersededAt ||
        (invocation.endedAt &&
          !invocation.consumedAt &&
          (runNeverAnswered(invocation) ||
            !runFinishedCleanly(invocation) ||
            !invocation.rawOutput?.trim()))
      ) {
        const retries = nextRevisitRetry(state.revisit.retries, seams.revisitRetryLimit);
        if (retries === null) {
          const guidance =
            invocation && runnerAdmissionFailure(invocation)
              ? "Retry once the task's runtime is ready."
              : 'Retry after restoring the provider.';
          return hold(
            `The release revisit infrastructure retry limit was reached; retaining the hold. ${guidance}`,
            state.revisit.invocationId ?? undefined,
          );
        }
        await persist(
          {
            ...state,
            revisit: {
              invocationId: null,
              payload: null,
              enqueued: false,
              decision: null,
              failure: null,
              retries,
            },
          },
          async (tx) => {
            if (invocation)
              await tx
                .update(schema.cliInvocations)
                .set({
                  consumedAt: sql`coalesce(${schema.cliInvocations.consumedAt}, clock_timestamp())`,
                  supersededAt: sql`coalesce(${schema.cliInvocations.supersededAt}, clock_timestamp())`,
                })
                .where(eq(schema.cliInvocations.id, invocation.id));
          },
        );
        return { status: 'retry', journal: journal! };
      }
      if (!invocation.endedAt) {
        if (!state.revisit.enqueued && !invocation.startedAt) {
          const parking = await enabled();
          if (parking === undefined)
            return hold('Claim continuation configuration could not be read; retaining the hold.');
          if (!parking) return { status: 'disabled', journal: state };
          if (!params.providers || !params.deps)
            return hold(
              'Release revisit dispatch dependencies are unavailable; retaining the hold.',
            );
          const payload = state.revisit.payload;
          if (
            !payload ||
            payload.invocationId !== invocation.id ||
            payload.taskId !== ctx.taskId ||
            payload.taskStepId !== ctx.taskStepId ||
            payload.userId !== ctx.userId ||
            payload.cliProviderId !== invocation.cliProviderId ||
            payload.kind !== 'cli'
          )
            throw new Error('Invalid persisted revisit dispatch envelope');
          prepared ??= (await prepare()) ?? undefined;
          if (!prepared || prepared.providerId !== payload.cliProviderId)
            return hold('The reserved revisit provider is unavailable; retaining the hold.');
          if (
            promptHash(prepared.prompt) !== payload.promptHash ||
            promptHash(invocation.prompt ?? '') !== payload.promptHash
          )
            return hold(
              'The rebuilt release revisit prompt differs from its reservation; retaining the hold.',
              invocation.id,
            );
          // Preparation can race the kill switch, including during crash recovery.
          const stillEnabled = await enabled();
          if (stillEnabled === undefined)
            return hold('Claim continuation configuration could not be read; retaining the hold.');
          if (!stillEnabled) return { status: 'disabled', journal: state };
          await ctx.db.transaction((tx) => fence(ctx, tx, park, source, state));
          // Queue acknowledgement loss reuses the same durable job id and invocation.
          // The CLI pickup fence also refuses an already started/ended invocation.
          const { promptHash: _promptHash, ...envelope } = payload;
          await params.deps.enqueueCliInvocation(
            { ...envelope, spec: prepared.spec } satisfies CliExecJobPayload,
            `claim-revisit-${invocation.id}`,
          );
          await persist({ ...state, revisit: { ...state.revisit, enqueued: true } });
          state = journal!;
        }
        return { status: 'waiting_cli', journal: state };
      }
      if (invocation.consumedAt)
        return fail(
          'The revisit reply was consumed without this journal decision; refusing an orphan.',
        );
      let decision;
      try {
        if (invocation.exitCode !== 0 || invocation.errorMessage || !invocation.rawOutput)
          throw new Error('Unusable invocation');
        decision = validateRevisitDecision(parseReply(invocation.rawOutput), state.units);
        if (
          state.merge.status !== 'merged' &&
          decision.decisions.some(
            (d) => d.action === 'drop' && d.disposition === 'supplied_by_holder',
          )
        )
          throw new Error('Supplied work requires a merged landing');
      } catch {
        return fail(
          'The release revisit returned no valid complete decision; failing closed. Explicit Retry is required.',
        );
      }
      await persist({ ...state, revisit: { ...state.revisit, decision } }, async (tx) => {
        const consumed = await tx
          .update(schema.cliInvocations)
          .set({ consumedAt: new Date() })
          .where(
            and(
              eq(schema.cliInvocations.id, invocation.id),
              isNull(schema.cliInvocations.consumedAt),
              isNull(schema.cliInvocations.supersededAt),
            ),
          )
          .returning({ id: schema.cliInvocations.id });
        if (consumed.length !== 1) throw new JournalAdvanced();
      });
      state = journal!;
      await seams.cut?.('decision');
    }
    if (state.merge.status === 'merged' && !(await contains(state.baseCommit!, 'HEAD')))
      return hold(
        'The integration worktree no longer contains its pinned base; retaining the hold.',
      );
    // An adjusted unit may name paths another task holds: admit them in this same publish.
    const adjusted = state.revisit.decision!.decisions.flatMap((decision) =>
      decision.action === 'adjust'
        ? [
            {
              kind: state.units.find((u) => u.key === decision.unitKey)!.kind,
              key: decision.unitKey,
              estimatedFiles: decision.estimatedFiles,
            },
          ]
        : [],
    );
    let admit: { repositoryId: string; parking: boolean } | undefined;
    if (adjusted.length) {
      const parking = await enabled();
      const claims = await claimsEnabled().catch(() => undefined);
      if (parking === undefined || claims === undefined)
        return hold('Claim continuation configuration could not be read; retaining the hold.');
      if (claims) {
        const task = await ctx.db.query.tasks.findFirst({
          where: eq(schema.tasks.id, ctx.taskId),
          columns: { repositoryId: true },
        });
        if (task?.repositoryId) admit = { repositoryId: task.repositoryId, parking };
      }
    }
    let hotspots: string[] | null = null;
    // The claims key comes before any row, and the fence's step rows before the units.
    const lockClaims = async (tx: DbTx) => {
      if (admit) {
        hotspots = await lockTaskClaimRepository(
          tx,
          admit.repositoryId,
          seams.claimLockMs ?? CLAIM_ADMISSION_LOCK_MS,
        );
        // The key is repository-wide, so every later row wait of this publish stays short: a
        // Retry, Stop or task delete must not keep every other claim write waiting. A timeout
        // rolls the publish back and the next poll applies the journalled decision again.
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LATE_LOCK_WAIT_MS}ms'`));
      }
    };
    const apply = async (tx: DbTx) => {
      const dagPlan = await tx.query.taskDagPlans.findFirst({
        where: and(
          eq(schema.taskDagPlans.taskId, ctx.taskId),
          eq(schema.taskDagPlans.taskStepId, source.id),
        ),
      });
      for (const decision of state.revisit.decision!.decisions) {
        const unit = state.units.find((u) => u.key === decision.unitKey)!;
        if (unit.kind === 'single' || decision.action === 'keep') continue;
        if (!dagPlan) throw new Error('Claim revisit has no current DAG plan');
        const changed = await tx
          .update(schema.taskDagIssues)
          .set(
            decision.action === 'adjust'
              ? {
                  description: decision.description,
                  estimatedFiles: decision.estimatedFiles,
                  updatedAt: new Date(),
                }
              : {
                  resolution:
                    decision.disposition === 'supplied_by_holder'
                      ? 'supplied_by_holder'
                      : 'claim_undelivered',
                  outcome: 'completed',
                  reviewStatus: 'skipped',
                  errorMessage: decision.reason,
                  endedAt: new Date(),
                  updatedAt: new Date(),
                },
          )
          .where(
            and(
              eq(schema.taskDagIssues.dagPlanId, dagPlan.id),
              eq(schema.taskDagIssues.taskId, ctx.taskId),
              eq(schema.taskDagIssues.issueKey, decision.unitKey),
              eq(schema.taskDagIssues.outcome, 'pending'),
              isNull(schema.taskDagIssues.resolution),
              isNull(schema.taskDagIssues.cliInvocationId),
              isNull(schema.taskDagIssues.worktreePath),
            ),
          )
          .returning({ id: schema.taskDagIssues.id });
        if (changed.length !== 1) throw new StepSupersededError(ctx.taskStepId);
      }
      // Retire only edges this journal actually observed; no arriving/new hold can be consumed.
      for (const unit of state.units)
        for (const release of state.releaseSet)
          await tx
            .update(schema.taskClaimDependencies)
            .set({
              state: 'released',
              resolvedAt: sql`clock_timestamp()`,
              resolvedByParkId: park.id,
            })
            .where(
              and(
                eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
                eq(schema.taskClaimDependencies.planningGeneration, park.planningGeneration),
                eq(schema.taskClaimDependencies.unitKind, unit.kind),
                eq(schema.taskClaimDependencies.unitKey, unit.key),
                eq(schema.taskClaimDependencies.repositoryId, release.repositoryId),
                eq(schema.taskClaimDependencies.holderClaimedAt, release.claimedAt),
                eq(schema.taskClaimDependencies.state, 'unresolved'),
              ),
            );
      if (admit && hotspots)
        await admitAdjustedClaimUnits(
          tx,
          ctx.taskId,
          admit.repositoryId,
          (source.output as { claimAdmission: SprintClaimAdmission }).claimAdmission,
          adjusted,
          hotspots,
          admit.parking,
        );
    };
    try {
      await persist({ ...state, applied: true }, lockClaims, apply);
    } catch (err) {
      // The decision is journalled, so the next poll applies it again.
      if (admit && isLockNotAvailable(err)) return { status: 'retry' };
      throw err;
    }
    await seams.cut?.('applied');
    return completed(journal!);
  } catch (error) {
    if (
      error instanceof JournalAdvanced ||
      isUniqueViolationOf(error, 'cli_invocations_one_live_per_step_idx')
    )
      return { status: 'retry' };
    throw error;
  }
}

function completed(journal: ClaimResume): ClaimContinuationResult {
  const units = journal.units.flatMap((unit) => {
    const decision = journal.revisit.decision!.decisions.find((d) => d.unitKey === unit.key)!;
    return decision.action === 'drop'
      ? []
      : [
          decision.action === 'adjust'
            ? {
                ...unit,
                description: decision.description,
                estimatedFiles: decision.estimatedFiles,
              }
            : unit,
        ];
  });
  return { status: 'complete', journal, units };
}
