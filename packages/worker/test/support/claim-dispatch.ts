import type { ClaimContext, ClaimDispatch } from '@haive/shared/task-claims';

// Only an explicit dispatch can produce a grant. The caller must carry it through to the insert.
export function grantFor(pass?: ClaimDispatch): ClaimContext | undefined {
  if (!pass || pass.epoch == null) return;
  return {
    version: 1,
    seat: pass.seat,
    userId: pass.userId,
    stepGeneration: pass.stepGeneration,
    epoch: pass.epoch,
    canSend: true,
    canReceive: false,
    inboundExposed: false,
    repositoryId: 'repository',
    claimedAt: 'tenure',
  };
}
