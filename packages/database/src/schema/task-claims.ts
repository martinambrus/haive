import { pgTable, uuid, timestamp, jsonb, boolean, uniqueIndex } from 'drizzle-orm/pg-core';
import { repositories } from './repos.js';
import { tasks } from './tasks.js';

/** Observation only: liveness comes from tasks.status, with no release bookkeeping. */
export const taskClaims = pgTable(
  'task_claims',
  {
    taskId: uuid('task_id')
      .primaryKey()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    // String mode retains the microsecond order PostgreSQL allocates under the repository lock.
    claimedAt: timestamp('claimed_at', { mode: 'string' }).notNull().defaultNow(),
    expectedFiles: jsonb('expected_files').$type<string[]>().notNull().default([]),
    actualFiles: jsonb('actual_files').$type<string[]>().notNull().default([]),
    actualFilesReadAt: timestamp('actual_files_read_at'),
    componentIds: jsonb('component_ids').$type<string[]>().notNull().default([]),
    expectedFilesTruncated: boolean('expected_files_truncated').notNull().default(false),
    actualFilesTruncated: boolean('actual_files_truncated').notNull().default(false),
  },
  (table) => [
    uniqueIndex('task_claims_repository_order_idx').on(table.repositoryId, table.claimedAt),
  ],
);
