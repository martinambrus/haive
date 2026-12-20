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
  it('exports all three tables through the database barrel and fake database query surface', () => {
    const tables = {
      taskClaimDependencies: schema.taskClaimDependencies,
      taskClaimReleases: schema.taskClaimReleases,
      taskClaimParks: schema.taskClaimParks,
    };
    expect(Object.values(tables).map((table) => getTableConfig(table).name)).toEqual([
      'task_claim_dependencies',
      'task_claim_releases',
      'task_claim_parks',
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

  it('appends nullable structural markers without changing existing defaults', () => {
    expect(columns(schema.taskSteps).at(-1)).toBe('claim_wait_id');
    expect(columns(schema.taskDagPlans).at(-1)).toBe('execution_batch');
    for (const column of [schema.taskSteps.claimWaitId, schema.taskDagPlans.executionBatch]) {
      expect(column.notNull).toBe(false);
      expect(column.hasDefault).toBe(false);
    }
  });
});
