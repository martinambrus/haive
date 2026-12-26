import {
  pgTable,
  uuid,
  text,
  varchar,
  integer,
  bigint,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { users } from './auth.js';

/** Chunked-upload session for a database dump. Mirrors repo_uploads, but the
 *  finished dump is imported into a task's ephemeral DB (then deleted) instead
 *  of extracted into a repository. status: uploading | completing | complete | reaping |
 *  cancelled | consumed (set once the import step has loaded it, in the transaction that records
 *  the task's imported_at; the file is removed after that commit and may outlive a failed removal); reaping is a session or completed dump whose files a cancel or the upload reaper
 *  is still removing; reap_failed is a reaping row whose removal kept failing for a day. */
export const dbUploads = pgTable(
  'db_uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    dumpFormat: varchar('dump_format', { length: 16 }).notNull(),
    totalSize: bigint('total_size', { mode: 'number' }).notNull(),
    bytesReceived: bigint('bytes_received', { mode: 'number' }).notNull().default(0),
    chunkSize: integer('chunk_size').notNull(),
    dumpPath: text('dump_path').notNull(),
    status: varchar('status', { length: 16 }).notNull().default('uploading'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('db_uploads_user_id_idx').on(table.userId),
    index('db_uploads_status_idx').on(table.status),
  ],
);

export const dbUploadsRelations = relations(dbUploads, ({ one }) => ({
  user: one(users, { fields: [dbUploads.userId], references: [users.id] }),
}));
