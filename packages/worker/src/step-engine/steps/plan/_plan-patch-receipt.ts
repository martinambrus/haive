import {
  boundedLockWait,
  isLockNotAvailable,
  LATE_LOCK_WAIT_MS,
  lockRepositoryTasksKey,
  TASK_START_LOCK_TIMEOUT_MS,
  type DbTx,
} from '@haive/database';
import { PlanPatchError, type ApplyPlanPatchResult, type DbOrTx } from '@haive/shared/plan';
import { retryPlanPatch } from '../../../plan/patch-retry.js';
import { withReceipt } from '../../apply-receipt.js';
import type { StepContext } from '../../step-definition.js';
import { StepSupersededError } from '../../step-ownership.js';

// Delete takes the task key and repository row before the step. Taking the same key
// first keeps it out of the interval between our step claim and the patch's KEY SHARE.
async function lockPlanTaskKey(tx: DbTx, repositoryId: string) {
  try {
    await boundedLockWait(
      tx,
      () => lockRepositoryTasksKey(tx, repositoryId),
      TASK_START_LOCK_TIMEOUT_MS,
    );
  } catch (err) {
    if (!isLockNotAvailable(err)) throw err;
    throw new PlanPatchError('busy', 'The repository is busy. Try again.');
  }
}

// The runner needs the unconsumed invocation to supply the same reply on recovery.
// Claim it on the locked step instead, retaining the generated node ids and partial results.
export function applyInvocationPatchOnce(
  ctx: StepContext,
  claim: {
    kind: 'plan-chat' | 'plan-reconcile' | 'external-plan-sync';
    invocationId: string | null | undefined;
    repositoryId: string;
    input: string;
  },
  apply: (db: DbOrTx, repositoryLockTimeoutMs?: number) => Promise<ApplyPlanPatchResult>,
) {
  const { kind, invocationId: id, repositoryId, input } = claim;
  if (!id) return retryPlanPatch(() => apply(ctx.db));
  return retryPlanPatch(() =>
    withReceipt(
      ctx,
      async (receipt, write, tx) => {
        if (receipt) {
          if (receipt.kind !== kind || receipt.id !== id || receipt.input !== input)
            throw new StepSupersededError(ctx.taskStepId);
          if (kind === 'plan-chat' && typeof receipt.result?.refusal === 'string')
            return { refusal: receipt.result.refusal };
          if (!receipt.result?.patch) throw new StepSupersededError(ctx.taskStepId);
          return receipt.result.patch as ApplyPlanPatchResult;
        }
        // Keep the late-lock bound because the step and task rows are already held.
        const patch = await apply(tx, LATE_LOCK_WAIT_MS);
        await write({ kind, id, input, result: { patch } });
        return patch;
      },
      (tx) => lockPlanTaskKey(tx, repositoryId),
    ),
  );
}
