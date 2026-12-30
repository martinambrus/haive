import type { PlanScratchRefusal } from '@haive/shared/plan-merge-admission';
import { HttpError } from '../context.js';

function message(refusal: PlanScratchRefusal) {
  switch (refusal.reason) {
    case 'plan_merge_cancelled':
      return `Cancelled merge task ${refusal.taskId} ${refusal.finished ? 'still holds an answer' : 'has not finished discarding its answer'} in \`.haive/worktrees/plan-merge\`. Resolve with an agent retries cleanup. Try again after cleanup finishes. If cleanup keeps failing, check in the repository terminal that no git process holds that worktree, such as a leftover \`index.lock\`.`;
    case 'plan_merge_failed':
      return `Failed merge task ${refusal.taskId} may still hold an answer. Retry or Cancel it before starting another merge.`;
    case 'plan_merge_open':
      return `Merge task ${refusal.taskId} is already open for this repository.`;
    case 'plan_merge_shared':
      return 'Another repository using this folder holds the merge. Resolve it from that repository first.';
    case 'plan_merge_unowned':
      return 'Haive cannot tell which merge task left the saved merge in `.haive/worktrees/plan-merge`. To remove it, open the Plan page and choose Discard. Then try again. Save and Pull still work.';
    case 'plan_merge_unverified':
      return 'Haive cannot verify the plan merge worktree at `.haive/worktrees/plan-merge`. Check its registration with `git worktree list` in the repository terminal, then try again.';
  }
}

export class PlanMergeConflictError extends HttpError {
  constructor(readonly refusal: PlanScratchRefusal) {
    super(409, message(refusal), refusal.reason);
  }
}
