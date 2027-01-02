import { sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import { TASK_OUTCOMES } from '../constants/activity-events.js';

/** A successor can fall outside the reporting window or even have an earlier
 * committer date. Follow the event link independently of the outer time filter. */
export function currentOutcomeSql() {
  const { taskEvents } = schema;
  return sql`not exists (
    select 1 from ${taskEvents} as successor
    where successor.task_id = ${taskEvents.taskId}
      and successor.event_type in (${TASK_OUTCOMES.reverted}, ${TASK_OUTCOMES.reapplied})
      and successor.payload->>'supersedes' = ${taskEvents.id}::text
  )`;
}
