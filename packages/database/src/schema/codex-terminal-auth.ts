import { sql } from 'drizzle-orm';
import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** Durable obligations deliberately have no foreign keys: owner deletion cannot release a login. */
export const codexTerminalAuth = pgTable(
  'codex_terminal_auth',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: text('scope').notNull(),
    generation: uuid('generation').notNull().defaultRandom(),
    terminalScope: text('terminal_scope').$type<'task' | 'repo'>().notNull(),
    ownerKey: text('owner_key').notNull(),
    userId: uuid('user_id').notNull(),
    providerId: uuid('provider_id').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    taskId: uuid('task_id'),
    sourceVolume: text('source_volume').notNull(),
    credentialVolume: text('credential_volume').notNull(),
    containerName: text('container_name').notNull(),
    containerId: text('container_id'),
    sourceLabels: jsonb('source_labels').$type<Record<string, string>>().notNull(),
    destinations: jsonb('destinations').$type<string[]>().notNull(),
    loginGeneration: uuid('login_generation').notNull(),
    state: text('state').notNull().default('draining'),
    reasonCode: text('reason_code'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    releasedAt: timestamp('released_at'),
  },
  (table) => [
    uniqueIndex('codex_terminal_auth_generation_idx').on(table.generation),
    uniqueIndex('codex_terminal_auth_scope_unresolved_idx')
      .on(table.scope)
      .where(sql`${table.state} <> 'released'`),
  ],
);
