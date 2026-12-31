import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect } from 'vitest';

// Only a detection repair on this step can make a recovered row owe a confirmation.
export function detectionRepairQuery(where: SQL, stepId: unknown) {
  const { sql, params } = new PgDialect().sqlToQuery(where);
  expect(sql).toContain('"task_events"."task_step_id" = $1');
  expect(sql).toContain('"task_events"."event_type" = $2');
  expect(sql).toContain(`"task_events"."payload"->>'phase' = 'detect'`);
  expect(params).toEqual([stepId, 'step.ai_fix_consumed']);

  return params;
}
