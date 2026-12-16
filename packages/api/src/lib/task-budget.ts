import { sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { TaskBudgetLimits } from '@haive/shared';

/** Scalar subqueries snapshot defaults in the task's own INSERT statement. No
 * separate read can race default changes; a missing settings row yields NULL.
 * An explicit override replaces both dimensions, including explicit off. */
export function taskBudgetSnapshot(userId: string, override?: TaskBudgetLimits) {
  const settings = schema.userTaskBudgetSettings;
  return override
    ? {
        budgetTokenLimit: override.tokenLimit,
        budgetCostLimitUsd: override.costLimitUsd,
      }
    : {
        budgetTokenLimit: sql<
          number | null
        >`(select ${settings.tokenLimit} from ${settings} where ${settings.userId} = ${userId})`,
        budgetCostLimitUsd: sql<
          string | null
        >`(select ${settings.costLimitUsd} from ${settings} where ${settings.userId} = ${userId})`,
      };
}
