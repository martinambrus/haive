import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/index.js';
import { createFakeDb } from '../src/testing/fake-db.js';

const columns = (table: PgTable) => getTableConfig(table).columns.map((c) => c.name);
const references = (table: PgTable) =>
  getTableConfig(table).foreignKeys.map((fk) => ({
    columns: fk.reference().columns.map((c) => c.name),
    table: getTableConfig(fk.reference().foreignTable).name,
    onDelete: fk.onDelete,
  }));

describe('durable cross-task claim protocol', () => {
  it('exports the protocol tables through the database barrel and fake database query surface', () => {
    const tables = {
      taskClaimDependencies: schema.taskClaimDependencies,
      taskClaimReleases: schema.taskClaimReleases,
      taskClaimParks: schema.taskClaimParks,
      taskClaimEvents: schema.taskClaimEvents,
      taskClaimEventDeliveries: schema.taskClaimEventDeliveries,
    };
    expect(Object.values(tables).map((table) => getTableConfig(table).name)).toEqual([
      'task_claim_dependencies',
      'task_claim_releases',
      'task_claim_parks',
      'task_claim_events',
      'task_claim_event_deliveries',
    ]);
    expect(Object.keys(createFakeDb(tables).db.query)).toEqual(Object.keys(tables));
    const omitted = createFakeDb({ tasks: schema.tasks });
    for (const table of Object.values(tables)) {
      expect(() => omitted.rows(table)).toThrow(/was not given to createFakeDb/);
    }
  });

  it('keys many-to-many dependencies by waiter, apply generation, unit and exact holder tenure', () => {
    const config = getTableConfig(schema.taskClaimDependencies);
    expect(config.primaryKeys[0]?.columns.map((c) => c.name)).toEqual([
      'waiter_task_id',
      'planning_generation',
      'unit_kind',
      'unit_key',
      'repository_id',
      'holder_claimed_at',
    ]);
    expect(schema.taskClaimDependencies.holderClaimedAt.dataType).toBe('string');
    expect(references(schema.taskClaimDependencies)).toEqual([
      { columns: ['waiter_task_id'], table: 'tasks', onDelete: 'cascade' },
      { columns: ['resolved_by_park_id'], table: 'task_claim_parks', onDelete: 'set null' },
    ]);
    expect(columns(schema.taskClaimDependencies).at(-1)).toBe('resolved_by_park_id');
    expect(schema.taskClaimDependencies.resolvedByParkId.notNull).toBe(false);
    // Neither a mutable DAG issue nor a deletable holder owns the dependency's evidence.
    expect(columns(schema.taskClaimDependencies)).toContain('holder_task_id');
    expect(config.checks).toEqual([]);
    const dialect = new PgDialect();
    expect(
      config.indexes.map(({ config: index }) => ({
        columns: index.columns.map((c) => 'name' in c && c.name),
        predicate: index.where && dialect.sqlToQuery(index.where).sql,
      })),
    ).toEqual([
      {
        columns: ['waiter_task_id'],
        predicate: '"task_claim_dependencies"."state" = \'unresolved\'',
      },
      {
        columns: ['repository_id', 'holder_claimed_at'],
        predicate: '"task_claim_dependencies"."state" = \'unresolved\'',
      },
    ]);
  });

  it('keeps tenure-keyed release evidence independently of holder deletion or revival', () => {
    const config = getTableConfig(schema.taskClaimReleases);
    expect(config.primaryKeys[0]?.columns.map((c) => c.name)).toEqual([
      'repository_id',
      'claimed_at',
    ]);
    expect(schema.taskClaimReleases.claimedAt.dataType).toBe('string');
    expect(references(schema.taskClaimReleases)).toEqual([]);
    expect(schema.taskClaimReleases.landedCommit.notNull).toBe(false);
    expect(schema.taskClaimReleases.landedBase.notNull).toBe(false);
    expect(config.checks).toEqual([]);
  });

  it('binds a park to one live wait and preserves Proceed evidence after actor deletion', () => {
    const config = getTableConfig(schema.taskClaimParks);
    expect(config.uniqueConstraints[0]?.columns.map((c) => c.name)).toEqual([
      'waiter_task_id',
      'task_step_id',
      'planning_generation',
      'wait_started_at',
    ]);
    expect(references(schema.taskClaimParks)).toEqual([
      { columns: ['waiter_task_id'], table: 'tasks', onDelete: 'cascade' },
      { columns: ['task_step_id'], table: 'task_steps', onDelete: 'cascade' },
      { columns: ['proceeded_by'], table: 'users', onDelete: 'set null' },
    ]);
    expect(schema.taskClaimParks.waitStartedAt.dataType).toBe('string');
    expect(schema.taskClaimParks.resumeState.dataType).toBe('json');
    expect(config.checks).toEqual([]);
  });

  it('keeps publication history and delivery order independent of mutable claims and steps', () => {
    const events = schema.taskClaimEvents;
    const deliveries = schema.taskClaimEventDeliveries;
    expect(references(events)).toEqual([
      { columns: ['source_task_id'], table: 'tasks', onDelete: 'cascade' },
    ]);
    expect(references(deliveries)).toEqual([
      { columns: ['event_id'], table: 'task_claim_events', onDelete: 'cascade' },
      { columns: ['receiver_task_id'], table: 'tasks', onDelete: 'cascade' },
    ]);
    expect(events.sourceClaimedAt.dataType).toBe('string');
    expect(deliveries.receiverClaimedAt.dataType).toBe('string');
    expect(columns(deliveries).at(-1)).toBe('matches_incomplete');
    expect(deliveries.matchesIncomplete).toMatchObject({ notNull: true, default: false });
    expect(events.summary.notNull).toBe(false);
    expect(events.summaryScrubbedAt.notNull).toBe(false);
    expect(getTableConfig(events).uniqueConstraints[0]?.columns.map((c) => c.name)).toEqual([
      'publication_key',
    ]);
    expect(getTableConfig(deliveries).primaryKeys[0]?.columns.map((c) => c.name)).toEqual([
      'event_id',
      'receiver_task_id',
    ]);
    const indexColumns = (table: PgTable) =>
      getTableConfig(table).indexes.map(({ config }) =>
        config.columns.map((column) => 'name' in column && column.name),
      );
    expect(indexColumns(events)).toEqual([['source_task_id', 'created_at']]);
    expect(indexColumns(deliveries)).toEqual([
      ['receiver_task_id', 'order_key'],
      ['state', 'deadline_at'],
    ]);
    const predicate = getTableConfig(deliveries).indexes[1]!.config.where!;
    expect(new PgDialect().sqlToQuery(predicate).sql).toBe(
      `"task_claim_event_deliveries"."state" in ('pending', 'steering', 'prompt_pending', 'prompt_reserved')`,
    );
  });

  it('appends nullable structural markers without changing existing defaults', () => {
    expect(columns(schema.taskSteps).at(-1)).toBe('claim_wait_id');
    expect(columns(schema.taskDagPlans).at(-1)).toBe('execution_batch');
    expect(columns(schema.cliInvocations).slice(-2)).toEqual(['integrations', 'claim_context']);
    for (const column of [
      schema.taskSteps.claimWaitId,
      schema.taskDagPlans.executionBatch,
      schema.cliInvocations.claimContext,
    ]) {
      expect(column.notNull).toBe(false);
      expect(column.hasDefault).toBe(false);
    }
  });
});
