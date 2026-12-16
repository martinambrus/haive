import { and, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { evaluateTaskBudget } from '../task-budget.js';
import { loadTaskBudgetUsage } from './task-budget.js';

export const TASK_BUDGET_RECONCILE_ATTEMPTS = 3;
export const TASK_BUDGET_TERMINAL_STATUSES = ['completed', 'cancelled', 'failed'] as const;
export const taskBudgetColumns = {
  status: true,
  budgetTokenLimit: true,
  budgetCostLimitUsd: true,
  budgetParkedAt: true,
} as const;
export type BudgetTask = Pick<
  typeof schema.tasks.$inferSelect,
  'status' | 'budgetTokenLimit' | 'budgetCostLimitUsd' | 'budgetParkedAt'
>;

export function taskBudgetIsLive(task: { status: string }): boolean {
  return !TASK_BUDGET_TERMINAL_STATUSES.some((status) => status === task.status);
}

/** No run/step locks and no task lock spanning usage publication. The latch and
 * its single event commit together; admission always reads recorded usage itself. */
export async function reconcileTaskBudget(
  db: Database,
  taskId: string,
  invocationId: string | null = null,
  observed?: BudgetTask,
  attempts = TASK_BUDGET_RECONCILE_ATTEMPTS,
): Promise<boolean> {
  const task =
    observed ??
    (await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: taskBudgetColumns,
    }));
  if (!task || !taskBudgetIsLive(task)) return false;
  if (task.budgetParkedAt) return true;
  const limits = {
    tokenLimit: task.budgetTokenLimit ?? null,
    costLimitUsd: task.budgetCostLimitUsd ?? null,
  };
  if (limits.tokenLimit === null && limits.costLimitUsd === null) return false;
  const usage = await loadTaskBudgetUsage(db, taskId);
  const evaluation = evaluateTaskBudget(limits, usage);
  if (!evaluation.exceeded) return false;
  await db.transaction(async (tx) => {
    const [parked] = await tx
      .update(schema.tasks)
      .set({ budgetParkedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.tasks.id, taskId),
          isNull(schema.tasks.budgetParkedAt),
          notInArray(schema.tasks.status, [...TASK_BUDGET_TERMINAL_STATUSES]),
          // A limit edited since the observation requires a new evaluation.
          sql`${schema.tasks.budgetTokenLimit} is not distinct from ${limits.tokenLimit}`,
          sql`${schema.tasks.budgetCostLimitUsd} is not distinct from ${limits.costLimitUsd}`,
        ),
      )
      .returning({ id: schema.tasks.id });
    if (parked)
      await tx.insert(schema.taskEvents).values({
        taskId,
        taskStepId: null,
        eventType: 'task.budget_parked',
        payload: {
          version: 1,
          totalTokens: usage.totalTokens,
          costUsd: usage.costUsd,
          ...limits,
          partial: evaluation.partial,
          inFlightCount: usage.inFlightCount,
          invocationId,
        },
      });
  });
  // Re-read after commit, including a losing swap or a concurrent Resume/limit edit.
  const current = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: taskBudgetColumns,
  });
  if (!current || !taskBudgetIsLive(current)) return false;
  if (current.budgetParkedAt) return true;
  if (attempts <= 1) throw new Error('Task budget changed repeatedly during admission');
  return reconcileTaskBudget(db, taskId, invocationId, current, attempts - 1);
}
