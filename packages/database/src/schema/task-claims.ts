import {
  pgTable,
  bigserial,
  check,
  smallint,
  varchar,
  uuid,
  timestamp,
  jsonb,
  boolean,
  text,
  primaryKey,
  unique,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './auth.js';
import { repositories } from './repos.js';
import { tasks, taskSteps } from './tasks.js';

/** Observation only: liveness comes from tasks.status; this row carries no release state.
 * Releases live in task_claim_releases. */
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

/** Storage contract only (0264); admission and resolution arrive with claim parking.
 * A generation is a UUID allocated for one committed 06b apply, retained on recovery,
 * replaced on a new plan publication. It is not a task epoch or mutable DAG plan id.
 * 06b admission records it in 06b output even for unverified or dependency-free admission.
 * Unit keys are DAG issue keys, or 'spec' for kind 'single' (no synthetic DAG row).
 * Holder ids and tenure are immutable values: deleting/reviving a holder must not
 * remove the waiter's history or retarget it to the holder's next claim. */
export const taskClaimDependencies = pgTable(
  'task_claim_dependencies',
  {
    waiterTaskId: uuid('waiter_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    planningGeneration: uuid('planning_generation').notNull(),
    unitKind: text('unit_kind').$type<'dag_issue' | 'single'>().notNull(),
    unitKey: text('unit_key').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    holderClaimedAt: timestamp('holder_claimed_at', { mode: 'string' }).notNull(),
    holderTaskId: uuid('holder_task_id').notNull(),
    overlapFiles: jsonb('overlap_files').$type<string[]>().notNull().default([]),
    state: text('state')
      .$type<'unresolved' | 'released' | 'proceeded' | 'superseded' | 'bypassed'>()
      .notNull()
      .default('unresolved'),
    resolvedAt: timestamp('resolved_at', { mode: 'string' }),
    createdAt: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    resolvedByParkId: uuid('resolved_by_park_id').references(() => taskClaimParks.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    primaryKey({
      name: 'task_claim_dependencies_pk',
      columns: [
        table.waiterTaskId,
        table.planningGeneration,
        table.unitKind,
        table.unitKey,
        table.repositoryId,
        table.holderClaimedAt,
      ],
    }),
    index('task_claim_dependencies_waiter_unresolved_idx')
      .on(table.waiterTaskId)
      .where(sql`${table.state} = 'unresolved'`),
    index('task_claim_dependencies_holder_unresolved_idx')
      .on(table.repositoryId, table.holderClaimedAt)
      .where(sql`${table.state} = 'unresolved'`),
  ],
);

/** The release reconciler inserts once per tenure with ON CONFLICT DO NOTHING. No FK to the
 * mutable task_claims row or holder task: old outcomes survive revival/deletion.
 * landedBase names the proven destination ref; landedCommit pins what landed.
 * Both are nullable for a no-landing outcome or evidence not yet available. */
export const taskClaimReleases = pgTable(
  'task_claim_releases',
  {
    repositoryId: uuid('repository_id').notNull(),
    claimedAt: timestamp('claimed_at', { mode: 'string' }).notNull(),
    holderTaskId: uuid('holder_task_id').notNull(),
    outcome: text('outcome').$type<'landed' | 'ended_without_landing'>().notNull(),
    landedCommit: text('landed_commit'),
    landedBase: text('landed_base'),
    releasedAt: timestamp('released_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.repositoryId, table.claimedAt] })],
);

/** Release sync/revisit and the claim park own publication. resumeState is an
 * opaque journal for release-set identity, pinned base, merge, invocation and
 * validated revisit decisions; its versioned shape belongs to those consumers.
 * Keep the original wait stamp through polls; a new wait gets a new identity.
 * Actor deletion removes the user reference, preserving the override time. */
export const taskClaimParks = pgTable(
  'task_claim_parks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    waiterTaskId: uuid('waiter_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    taskStepId: uuid('task_step_id')
      .notNull()
      .references(() => taskSteps.id, { onDelete: 'cascade' }),
    planningGeneration: uuid('planning_generation').notNull(),
    waitStartedAt: timestamp('wait_started_at', { mode: 'string' }).notNull(),
    state: text('state')
      .$type<'waiting' | 'resuming' | 'released' | 'proceeded' | 'superseded' | 'bypassed'>()
      .notNull()
      .default('waiting'),
    resumeState: jsonb('resume_state').$type<Record<string, unknown>>(),
    proceededBy: uuid('proceeded_by').references(() => users.id, { onDelete: 'set null' }),
    proceededAt: timestamp('proceeded_at', { mode: 'string' }),
    createdAt: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    unique('task_claim_parks_wait_key').on(
      table.waiterTaskId,
      table.taskStepId,
      table.planningGeneration,
      table.waitStartedAt,
    ),
    index('task_claim_parks_waiter_unresolved_idx')
      .on(table.waiterTaskId)
      .where(sql`${table.state} in ('waiting', 'resuming')`),
    uniqueIndex('task_claim_parks_step_live_idx')
      .on(table.taskStepId)
      .where(sql`${table.state} in ('waiting', 'resuming')`),
  ],
);

/** One publication survives replans and summary expiry. The owner snapshot prevents a joint
 * transfer of both tasks from granting access to the former owner's text. */
export const taskClaimEvents = pgTable(
  'task_claim_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    publicationKey: varchar('publication_key', { length: 256 }).notNull(),
    version: smallint('version').notNull().default(1),
    kind: varchar('kind', {
      length: 32,
      enum: ['made', 'grown', 'landed', 'ended_without_landing', 'proceeded', 'announce'],
    }).notNull(),
    announceKind: varchar('announce_kind', {
      length: 32,
      enum: ['contract_change', 'rename', 'removal', 'new_api'],
    }),
    repositoryId: uuid('repository_id').notNull(),
    sourceTaskId: uuid('source_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sourceUserId: uuid('source_user_id').notNull(),
    sourceClaimedAt: timestamp('source_claimed_at', { mode: 'string' }),
    createdAt: timestamp('created_at', { mode: 'string' })
      .notNull()
      .default(sql`clock_timestamp()`),
    sourceStepId: uuid('source_step_id'),
    sourceInvocationId: uuid('source_invocation_id'),
    parkId: uuid('park_id'),
    data: jsonb('data')
      .$type<{
        paths?: string[];
        componentIds?: string[];
        proceededBy?: string;
        matchesIncomplete?: boolean;
      }>()
      .notNull()
      .default({}),
    summary: varchar('summary', { length: 512 }),
    summaryScrubbedAt: timestamp('summary_scrubbed_at', { mode: 'string' }),
  },
  (t) => [
    unique('task_claim_events_publication_key').on(t.publicationKey),
    check(
      'task_claim_events_kind',
      sql`${t.kind} in ('made', 'grown', 'landed', 'ended_without_landing', 'proceeded', 'announce')`,
    ),
    check(
      'task_claim_events_announce_kind',
      sql`(${t.kind} = 'announce') = (${t.announceKind} is not null)
      and ${t.announceKind} in ('contract_change', 'rename', 'removal', 'new_api')`,
    ),
    check(
      'task_claim_events_data',
      sql`jsonb_typeof(${t.data}) = 'object' and octet_length(${t.data}::text) <= 262144`,
    ),
    check(
      'task_claim_events_summary',
      sql`${t.summary} is null or (${t.kind} = 'announce' and octet_length(${t.summary}) <= 512 and ${t.summaryScrubbedAt} is null)`,
    ),
    index('task_claim_events_source_time_idx').on(t.sourceTaskId, t.createdAt),
  ],
);

/** Keep the steer target and evidence when a different invocation takes the prompt fallback.
 * The current state's deadline drives recovery without expiring a held receiver. */
export const taskClaimEventDeliveries = pgTable(
  'task_claim_event_deliveries',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => taskClaimEvents.id, { onDelete: 'cascade' }),
    receiverTaskId: uuid('receiver_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    receiverClaimedAt: timestamp('receiver_claimed_at', { mode: 'string' }).notNull(),
    matchedPaths: jsonb('matched_paths').$type<string[]>().notNull().default([]),
    componentNames: jsonb('component_names').$type<string[]>().notNull().default([]),
    sameOwnerAtSend: boolean('same_owner_at_send').notNull(),
    orderKey: bigserial('order_key', { mode: 'bigint' }).notNull(),
    state: varchar('state', {
      length: 24,
      enum: [
        'visible',
        'pending',
        'steering',
        'steered',
        'prompt_pending',
        'prompt_reserved',
        'prompted',
        'undelivered',
        'uncertain',
        'expired',
        'disabled',
      ],
    }).notNull(),
    targetInvocationId: uuid('target_invocation_id'),
    attemptId: uuid('attempt_id'),
    deadlineAt: timestamp('deadline_at', { mode: 'string' }),
    steerWrittenAt: timestamp('steer_written_at', { mode: 'string' }),
    steerConsumedAt: timestamp('steer_consumed_at', { mode: 'string' }),
    promptInvocationId: uuid('prompt_invocation_id'),
    promptReservedAt: timestamp('prompt_reserved_at', { mode: 'string' }),
    promptedAt: timestamp('prompted_at', { mode: 'string' }),
    replayedAt: timestamp('replayed_at', { mode: 'string' }),
    settledAt: timestamp('settled_at', { mode: 'string' }),
    reason: varchar('reason', {
      length: 32,
      enum: [
        'no_target',
        'publish_failed',
        'rejected',
        'superseded',
        'no_evidence',
        'receiver_ended',
        'tenure_changed',
        'no_match',
        'disabled',
        'uncertain',
      ],
    }),
    matchesIncomplete: boolean('matches_incomplete').notNull().default(false),
  },
  (t) => [
    primaryKey({ name: 'task_claim_event_deliveries_pk', columns: [t.eventId, t.receiverTaskId] }),
    check(
      'task_claim_event_deliveries_matches',
      sql`jsonb_typeof(${t.matchedPaths}) = 'array' and octet_length(${t.matchedPaths}::text) <= 262144
      and jsonb_typeof(${t.componentNames}) = 'array' and octet_length(${t.componentNames}::text) <= 65536`,
    ),
    check(
      'task_claim_event_deliveries_state',
      sql`${t.state} in ('visible', 'pending', 'steering', 'steered', 'prompt_pending', 'prompt_reserved', 'prompted', 'undelivered', 'uncertain', 'expired', 'disabled')`,
    ),
    check(
      'task_claim_event_deliveries_reason',
      sql`${t.reason} in ('no_target', 'publish_failed', 'rejected', 'superseded', 'no_evidence', 'receiver_ended', 'tenure_changed', 'no_match', 'disabled', 'uncertain')`,
    ),
    uniqueIndex('task_claim_event_deliveries_receiver_order_idx').on(t.receiverTaskId, t.orderKey),
    index('task_claim_event_deliveries_outstanding_idx')
      .on(t.state, t.deadlineAt)
      .where(sql`${t.state} in ('pending', 'steering', 'prompt_pending', 'prompt_reserved')`),
  ],
);
