import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { schema } from '../src/index.js';

it('appends the storage-only derived strategy without changing existing enum order', () => {
  expect(schema.runListStrategyEnum.enumValues).toEqual([
    'static',
    'workflow_paths',
    'run_app_modes',
    'derived',
  ]);
});

it('appends definition columns with their nullability, defaults, named checks and restrictive self-FK', () => {
  const table = getTableConfig(schema.taskTypeDefinitions);
  expect(
    table.columns
      .slice(table.columns.findIndex((column) => column.name === 'prompt_steps'))
      .map((column) => [column.name, column.notNull]),
  ).toEqual([
    ['prompt_steps', true],
    ['base_slug', false],
    ['changes', false],
    ['execution_contract', false],
    ['data_role_bindings', false],
    ['selects_own_providers', true],
  ]);
  for (const name of ['base_slug', 'changes', 'execution_contract', 'data_role_bindings']) {
    expect(table.columns.find((column) => column.name === name)?.hasDefault).toBe(false);
  }
  const providerSelection = table.columns.at(-1)!;
  expect([
    providerSelection.name,
    providerSelection.default,
    providerSelection.getSQLType(),
  ]).toEqual(['selects_own_providers', false, 'boolean']);
  expect(table.checks.map((constraint) => constraint.name)).toEqual([
    'task_type_definitions_derived_shape_check',
    'task_type_definitions_non_derived_shape_check',
    'task_type_definitions_base_not_self_check',
  ]);
  const fk = table.foreignKeys.find(
    (constraint) =>
      constraint.getName() === 'task_type_definitions_base_slug_task_type_definitions_slug_fk',
  );
  expect(fk?.onDelete).toBe('restrict');
  expect(fk?.reference().columns.map((column) => column.name)).toEqual(['base_slug']);
  expect(fk?.reference().foreignTable).toBe(schema.taskTypeDefinitions);
  expect(fk?.reference().foreignColumns.map((column) => column.name)).toEqual(['slug']);
  expect(table.columns.find((column) => column.name === 'slug')?.primary).toBe(true);
});

it('appends the nullable task plan after every existing task column', () => {
  const columns = getTableConfig(schema.tasks).columns;
  const start = columns.findIndex((column) => column.name === 'pr_remote_url');
  expect(columns.slice(start, start + 5).map((column) => [column.name, column.notNull])).toEqual([
    ['pr_remote_url', false],
    ['derived_run_plan', false],
    ['auto_act_on_insights', true],
    ['data_edge_plan', false],
    ['execution_contract', false],
  ]);
});

it('defaults insight auto-action off and keeps it after the derived run plan', () => {
  const columns = getTableConfig(schema.tasks).columns;
  const column = columns[columns.findIndex((c) => c.name === 'derived_run_plan') + 1]!;
  expect(column.name).toBe('auto_act_on_insights');
  expect(column.default).toBe(false);
  expect(column.getSQLType()).toBe('boolean');
});
