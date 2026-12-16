import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { schema } from '../src/index.js';

it('appends the opt-in implementation checks column, off for existing and new repositories', () => {
  const column = getTableConfig(schema.repositories).columns.at(-1)!;
  expect(column.name).toBe('checks_in_implementation');
  expect(column.getSQLType()).toBe('boolean');
  expect(column.notNull).toBe(true);
  expect(column.default).toBe(false);
});
