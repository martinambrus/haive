import type { PlanOrderingProgress } from './api-client';

export function orderingConflictTaskId(error: unknown): string | null {
  const refusal = error as { code?: unknown; body?: { taskId?: unknown } } | null;
  return refusal?.code === 'plan_ordering_open' && typeof refusal.body?.taskId === 'string'
    ? refusal.body.taskId
    : null;
}

/** An open reservation keeps Order disabled even when no work is running. */
export function orderingBlockerMessage(task: PlanOrderingProgress['activeTask']): string {
  const subject =
    task?.type === 'plan_build' ? 'A plan build that includes ordering' : 'An ordering pass';
  if (task?.deadAt != null)
    return `${subject} is blocked by unavailable steps. Open its task to inspect or cancel it.`;
  if (task?.budgetParkedAt != null)
    return `${subject} is held by its budget. Open its task to adjust the budget or cancel it.`;
  if (task?.pausedAt != null || task?.status === 'paused')
    return `${subject} is paused. Resume or cancel it before starting another.`;
  if (task?.status === 'waiting_user')
    return `${subject} is waiting for your input. Open its task to continue or cancel it.`;
  if (task?.status === 'queued')
    return `${subject} is queued. Open its task to follow or cancel it.`;
  if (task?.status === 'running')
    return `${subject} is already running. Open its task to follow or cancel it.`;
  return `${subject} is open. Open its task to continue or cancel it.`;
}
