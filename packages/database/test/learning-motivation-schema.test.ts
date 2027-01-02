import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { schema } from '../src/index.js';

it('appends the same nullable guidance column on migration and fresh schema creation', () => {
  const columns = getTableConfig(schema.stepGuidance).columns;
  expect(columns.at(-2)?.name).toBe('re_raised_after_injection');
  expect(columns.at(-1)).toMatchObject({ name: 'motivation', notNull: false, hasDefault: false });
  expect(columns.at(-1)?.getSQLType()).toBe('jsonb');
  const sql = readFileSync(
    new URL('../migrations/0275_learning_motivation.sql', import.meta.url),
    'utf8',
  );
  expect(sql.trim()).toMatch(
    /^ALTER TABLE step_guidance\s+ADD COLUMN IF NOT EXISTS motivation jsonb;$/i,
  );
});
