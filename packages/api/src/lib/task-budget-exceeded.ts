/** A refusal rolls the optimistic latch clear back with the whole Resume transaction. */
export class TaskBudgetExceededError extends Error {
  readonly code = 'task_budget_exceeded';
  constructor(readonly budget: Record<string, unknown>) {
    super('Raise or clear the task budget before resuming');
  }
}
