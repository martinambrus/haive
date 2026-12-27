import { sql } from 'drizzle-orm';
import * as schema from './schema/index.js';

/** The merge resolver's state with its retry budget handed back and every other key kept, since
 *  the repository routes read `merged`/`mergedAt` from failed rows. For a step row reset to rerun. */
export const ZERO_MERGE_RETRIES = sql`CASE WHEN jsonb_typeof(${schema.taskSteps.mergeResolveState} -> 'conflictRetries') = 'number' THEN jsonb_set(${schema.taskSteps.mergeResolveState}, '{conflictRetries}', '0'::jsonb) ELSE ${schema.taskSteps.mergeResolveState} END`;

type Position = Pick<typeof schema.taskSteps.$inferSelect, 'round' | 'runSeq' | 'stepIndex'>;

/** Only an upstream rerun can authorize a second merge. Keep the receipt until
 * cleanup can check the live feature tip, after the earlier steps have run. */
export function mergeStateForReset(row: Position & { stepId: string }, target?: Position) {
  if (!target || row.stepId !== '12-worktree-cleanup' || row.round !== target.round)
    return ZERO_MERGE_RETRIES;
  const downstream =
    target.runSeq != null
      ? row.runSeq != null && row.runSeq > target.runSeq
      : row.stepIndex > target.stepIndex;
  return downstream
    ? sql`jsonb_set(${ZERO_MERGE_RETRIES}, '{recheckFeature}', 'true'::jsonb)`
    : ZERO_MERGE_RETRIES;
}
