import { HttpError } from '../context.js';

export class PlanOrderingConflictError extends HttpError {
  constructor(
    readonly taskId: string,
    type: string,
  ) {
    const kind = type === 'plan_build' ? 'plan build' : 'ordering pass';
    super(
      409,
      `Another ${kind} is open for this plan. Finish or cancel it before continuing this task.`,
      'plan_ordering_open',
    );
  }
}
