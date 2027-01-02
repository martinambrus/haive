import type { PlanOrderingProgress } from './api-client';

/** An open reservation keeps Order disabled even when no work is running. */
export function orderingBlockerMessage(task: PlanOrderingProgress['activeTask']): string {
  if (task?.deadAt != null)
    return 'An ordering pass is blocked by unavailable steps. Open its task to inspect or cancel it.';
  if (task?.budgetParkedAt != null)
    return 'An ordering pass is held by its budget. Open its task to adjust the budget or cancel it.';
  if (task?.pausedAt != null || task?.status === 'paused')
    return 'An ordering pass is paused. Resume or cancel it before starting another.';
  if (task?.status === 'waiting_user')
    return 'An ordering pass is waiting for your input. Open its task to continue or cancel it.';
  if (task?.status === 'queued' || task?.status === 'created')
    return 'An ordering pass is queued. Open its task to follow or cancel it.';
  if (task?.status === 'running')
    return 'An ordering pass is already running. Open its task to follow or cancel it.';
  return 'An ordering pass is open. Open its task to continue or cancel it.';
}
