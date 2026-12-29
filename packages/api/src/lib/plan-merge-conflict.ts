import type { PlanScratchRefusal } from '@haive/shared/plan-merge-admission';
import { HttpError } from '../context.js';

function message(refusal: PlanScratchRefusal) {
  switch (refusal.reason) {
    case 'plan_merge_cancelled':
      return `Cancelled merge task ${refusal.taskId} ${refusal.finished ? 'still holds an answer' : 'has not finished discarding its answer'}. Resolve with an agent retries cleanup. Try again after cleanup finishes.`;
    case 'plan_merge_failed':
      return `Failed merge task ${refusal.taskId} may still hold an answer. Retry or Cancel it before starting another merge.`;
    case 'plan_merge_open':
      return `Merge task ${refusal.taskId} is already open for this repository.`;
    case 'plan_merge_unowned':
      return 'No active or failed task owns the saved merge. Review the plan-merge worktree in the repository terminal before removing it and trying again.';
  }
}

export class PlanMergeConflictError extends HttpError {
  constructor(readonly refusal: PlanScratchRefusal) {
    super(409, message(refusal), refusal.reason);
  }
}
