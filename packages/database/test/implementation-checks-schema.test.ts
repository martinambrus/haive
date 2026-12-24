import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { schema } from '../src/index.js';

it('appends the opt-in implementation checks column, off for existing and new repositories', () => {
  const columns = getTableConfig(schema.repositories).columns;
  const index = columns.findIndex((c) => c.name === 'checks_in_implementation');
  expect(columns.slice(index + 1).map((c) => c.name)).toEqual([
    'verification_trailer_enabled',
    'onboarding_reset_removals',
  ]);
  const column = columns[index]!;
  expect(column.getSQLType()).toBe('boolean');
  expect(column.notNull).toBe(true);
  expect(column.default).toBe(false);
});
