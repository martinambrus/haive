import { claimCodingSteps, type ClaimDispatch, type ClaimSeat } from '@haive/shared/task-claims';
import type { AdvanceStepParams, TaskStepRow } from './step-runner.js';

/** Only the host's coding dispatches opt in. In particular a DAG merge fixer never enters here. */
export function claimDispatch(
  params: Pick<AdvanceStepParams, 'epoch' | 'userId' | 'capturePreparedDispatch'>,
  current: Pick<TaskStepRow, 'id' | 'stepId' | 'rerunGeneration'>,
  seat: ClaimSeat | undefined,
): ClaimDispatch | undefined {
  if (!seat || params.capturePreparedDispatch || params.epoch == null) return;
  return {
    seat,
    stepId: current.stepId,
    taskStepId: current.id,
    userId: params.userId,
    epoch: params.epoch,
    stepGeneration: current.rerunGeneration,
  };
}

export function codingSeat(stepId: string, role: string, fix: boolean): ClaimSeat | undefined {
  if (stepId === claimCodingSteps.implementation && role === 'default')
    return fix ? 'fix' : 'implement';
  if (role !== 'fixer') return;
  if (stepId === claimCodingSteps.validation) return 'validator-fix';
  if (stepId === claimCodingSteps.browser) return 'browser-fix';
}
