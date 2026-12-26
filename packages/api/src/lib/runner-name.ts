import { and, gte, lte } from 'drizzle-orm';
import { schema } from '@haive/database';
import { getDb } from '../db.js';

export const RUNNER_NAME_COLLISION =
  'Runner name collision. Cannot safely connect to this task’s runner.';

/** The API has no Docker labels. Refuse an ambiguous DNS name across all owners
 * and statuses, including ended tasks awaiting cleanup. A bounded UUID range
 * uses the primary key without casting the column to text. */
export async function uniqueRunnerName(taskId: string): Promise<boolean> {
  const prefix = taskId.slice(0, 8);
  const rows = await getDb().query.tasks.findMany({
    columns: { id: true },
    where: and(
      gte(schema.tasks.id, `${prefix}-0000-0000-0000-000000000000`),
      lte(schema.tasks.id, `${prefix}-ffff-ffff-ffff-ffffffffffff`),
    ),
    limit: 2,
  });
  return rows.length === 1 && rows[0]!.id === taskId;
}
