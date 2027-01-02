import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { lockRepositoryTasksKey, schema, type MergeResolveState } from '@haive/database';
import { safeErrorDetails } from '@haive/shared/logger';
import { taskSecretMaskPolicy } from '../queues/cli-exec/secret-mask.js';
import { readCheckoutBranch } from '../repo/checkout-head.js';
import { baseCheckoutHolders } from './base-sync.js';
import {
  abortMerge,
  fixerLeftoversWarning,
  recordFixerLeftovers,
  relocateFixerChanges,
  revParse,
  uncheckedFixerWarning,
} from './git-merge.js';
import { releaseMergeDir, withMergeDirSection } from './merge-dir-claim.js';
import { recordedIncomingSha, resolverMergeRef } from './merge-landing.js';
import { settleProjections } from './merge-projections.js';
import type { StepContext } from './step-definition.js';
import { appendStepWarning, updateOwnedStep } from './step-ownership.js';

async function activeBaseMerge({ db, taskStepId: stepId }: StepContext) {
  const row = await db.query.taskSteps.findFirst({
    where: eq(schema.taskSteps.id, stepId),
    columns: { mergeResolveState: true },
  });
  const state = row?.mergeResolveState;
  if (
    !state ||
    state.mode !== 'same-branch' ||
    state.phase === 'done' ||
    state.phase === 'pushing'
  ) {
    return null;
  }
  return state;
}

async function holdsClaim({ db, taskStepId: stepId, repoPath: mergeDir }: StepContext) {
  // A clean halt can leave the resolver state without a claim. Never adopt another merge.
  const claim = await db.query.mergeDirClaims.findFirst({
    where: eq(schema.mergeDirClaims.mergeDir, mergeDir),
    columns: { taskStepId: true },
  });
  return claim?.taskStepId === stepId;
}

function foreignMerge(difference: string) {
  return new Error(
    `A merge Haive did not start is open in the checkout (${difference}); end it in the repository terminal, then Retry.`,
  );
}

async function baseMergeMismatch(state: MergeResolveState, open: string) {
  const { featureBranch, baseBranch, mergeDir } = state;
  if (featureBranch !== `origin/${baseBranch}`) return 'the incoming branch differs';
  // Detect fetches again on Retry, so the tracking ref may have moved since the conflict.
  const incoming =
    recordedIncomingSha(state, '00a-sync-base') ??
    (await revParse(mergeDir, `${resolverMergeRef(state, '00a-sync-base')}^{commit}`));
  if (open !== incoming) return 'MERGE_HEAD differs from the expected incoming commit';
  if ((await readCheckoutBranch(mergeDir)).branch !== baseBranch)
    return 'the checked-out branch differs';
  if (state.baseShaBefore && (await revParse(mergeDir, 'HEAD')) !== state.baseShaBefore)
    return 'HEAD differs from the original base commit';
  return null;
}

/** The form is a snapshot. Apply repeats the proof under the checkout locks before any abort. */
export async function hasOpenBaseMerge(ctx: StepContext) {
  const state = await activeBaseMerge(ctx);
  if (!state || state.mergeDir !== ctx.repoPath || !(await holdsClaim(ctx))) return false;
  const open = await revParse(ctx.repoPath, 'MERGE_HEAD');
  return !!open && (await baseMergeMismatch(state, open)) === null;
}

/** Retry keeps the resolver's state and claim even when the new form declines the merge. */
export async function releaseBaseMerge(ctx: StepContext, repositoryId: string, declined: boolean) {
  const { db, repoPath: mergeDir, taskId, taskStepId: stepId, epoch } = ctx;
  const owner = { mergeDir, stepId, taskId, epoch };
  const state = await activeBaseMerge(ctx);
  if (!state) {
    // A claim this step left when its release failed would hold every other task out of the checkout.
    await releaseMergeDir(db, owner);
    return null;
  }

  if (!(await holdsClaim(ctx))) return null;
  const { featureBranch, baseBranch, fixBaseline } = state;
  const merge = `merge of ${featureBranch} into ${baseBranch}`;
  const failure = `Haive could not abort the open ${merge}. Check it in the repository terminal and retry this step.`;
  if (state.mergeDir !== mergeDir) throw foreignMerge('the recorded checkout differs');
  const policy = declined && fixBaseline ? await taskSecretMaskPolicy(db, taskId) : null;
  let markReported: (() => Promise<void>) | undefined;
  const result = await withMergeDirSection(db, owner, async (tx) => {
    await lockRepositoryTasksKey(tx, repositoryId);
    const open = await revParse(mergeDir, 'MERGE_HEAD');
    if (!open) {
      if (fixBaseline) await appendStepWarning(tx, stepId, uncheckedFixerWarning());
      return 'closed';
    }
    const difference = await baseMergeMismatch(state, open);
    if (difference) throw foreignMerge(difference);
    if (!declined)
      throw new Error(
        `The ${merge} is still open. Once the fetch works, Retry offers to finish it, or you can end it in the repository terminal.`,
      );
    if (await baseCheckoutHolders(tx, ctx, repositoryId))
      throw new Error(
        `Another task is working in this checkout. Retry once it finishes to abort the ${merge}.`,
      );

    if (fixBaseline) {
      const leftovers = await relocateFixerChanges(
        mergeDir,
        fixBaseline,
        { taskId, runId: state.fixInvocationId ?? randomUUID() },
        async () => policy,
      );
      if (leftovers) {
        await recordFixerLeftovers(tx, taskId, stepId, featureBranch, leftovers, (mark) => {
          markReported = mark;
        });
        await appendStepWarning(tx, stepId, fixerLeftoversWarning(taskId, leftovers));
        if (leftovers.indexHeld) return 'index-held';
      }
      await updateOwnedStep(tx, stepId, { mergeResolveState: { ...state, fixBaseline: null } });
    }
    const aborted = await abortMerge(mergeDir).catch((err: unknown) => {
      ctx.logger.warn(
        { taskId, stepId, ...safeErrorDetails(err) },
        'sync base: merge abort failed',
      );
      return { ok: false };
    });
    if (aborted.ok) {
      ctx.logger.info({ taskId, base: baseBranch, incomingSha: open }, 'sync base: merge aborted');
      return 'aborted';
    }
    await tx.insert(schema.taskEvents).values({
      taskId,
      taskStepId: stepId,
      eventType: 'merge.abort_failed',
      payload: { featureBranch, baseBranch },
    });
    return 'failed';
  });
  await markReported?.();
  if (result === 'index-held')
    throw new Error(
      `Haive could not take a merge fixer's changes back out of the Git index, so the ${merge} is still open. Retry, or end the merge in the repository terminal.`,
    );
  if (result === 'failed') throw new Error(failure);

  // The projection handoff needs its own transaction while the claim still protects the checkout.
  if (result === 'aborted' || state.keptMetadata)
    await settleProjections(db, repositoryId, { ...state, fixBaseline: null }, (cleared, handle) =>
      updateOwnedStep(handle, stepId, { mergeResolveState: cleared }),
    );
  await withMergeDirSection(db, owner, async (tx) => {
    if (await revParse(mergeDir, 'MERGE_HEAD')) throw foreignMerge('a new merge opened');
    await updateOwnedStep(tx, stepId, { mergeResolveState: null });
    await releaseMergeDir(tx, owner);
  });
  return result === 'aborted' ? `The earlier ${merge} was aborted.` : null;
}
