import { describe, expect, it } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { schema } from '@haive/database';
import { eq, sql } from 'drizzle-orm';
import { frozenDatabase } from '../src/benchmark/manifest-inputs.js';
import {
  validateHostPathBindings,
  WORKSPACE_SENTINEL,
} from '../src/benchmark/preparation-payload.js';
import { sqlProjection, hostWorkspaceColumns } from '../src/benchmark/sql-projection.js';

describe('exact SQL projection handling (carry 55)', () => {
  it('counts expressions, quoted commas, nested calls and multiline projections', () => {
    const query = `select coalesce(nullif("title", ','), 'a,b'),\n "worktree_path", ' from , ', $$a,b from c$$ from "tasks"`;
    expect(sqlProjection(query)).toHaveLength(4);
    expect(hostWorkspaceColumns(query)).toEqual([1]);
  });
  it('keeps ARRAY constructors and subscripts in a single wire column', () => {
    const query = `select ARRAY['a,b', 'c'], "worktree_path", (ARRAY[1,2])[1] from "tasks"`;
    expect(sqlProjection(query)).toHaveLength(3);
    expect(hostWorkspaceColumns(query)).toEqual([1]);
    expect(() => sqlProjection('select ARRAY[1,2), "local_path" from "tasks"')).toThrow(
      'projection',
    );
  });
  it.each([
    'select "worktree_path" || \'suffix\' from "tasks"',
    'select coalesce("local_path", \'x\') from "tasks"',
    'select * from "tasks"',
    'select ("a" from "tasks"',
    'select "a", from "tasks"',
    'select "a" /* hidden */ from "tasks"',
  ])('refuses ambiguous or unsupported projection: %s', (query) => {
    expect(() => hostWorkspaceColumns(query)).toThrow('projection');
  });
  it('refuses an external workspace after a function with an internal comma, even when caught', async () => {
    const actual = frozenDatabase([])
      .db.select({
        title: sql<string>`coalesce(${schema.tasks.title}, ${'fallback'})`,
        worktreePath: schema.tasks.worktreePath,
      })
      .from(schema.tasks)
      .toSQL();
    const matched = frozenDatabase(
      [
        {
          ...actual,
          params: JSON.parse(JSON.stringify(actual.params)),
          method: 'all',
          rows: [['title', '/outside']],
        },
      ],
      '/owned',
    );
    await matched.db
      .select({
        title: sql<string>`coalesce(${schema.tasks.title}, ${'fallback'})`,
        worktreePath: schema.tasks.worktreePath,
      })
      .from(schema.tasks)
      .catch(() => undefined);
    expect(() => matched.assertComplete()).toThrow('refused');
  });
  it('accepts the correctly aligned owned workspace after a comma-containing expression', async () => {
    const query = () =>
      frozenDatabase([])
        .db.select({
          title: sql<string>`coalesce(${schema.tasks.title}, ${'fallback'})`,
          worktreePath: schema.tasks.worktreePath,
        })
        .from(schema.tasks);
    const actual = query().toSQL();
    const frozen = frozenDatabase(
      [
        {
          ...actual,
          params: JSON.parse(JSON.stringify(actual.params)),
          method: 'all',
          rows: [['title', '/owned']],
        },
      ],
      '/owned',
    );
    await expect(
      frozen.db
        .select({
          title: sql<string>`coalesce(${schema.tasks.title}, ${'fallback'})`,
          worktreePath: schema.tasks.worktreePath,
        })
        .from(schema.tasks),
    ).resolves.toEqual([{ title: 'title', worktreePath: '/owned' }]);
    frozen.assertComplete();
  });
  it.each([{ rows: [['one']] }, { rows: [['one', null, 'extra']] }])(
    'refuses missing/extra wire columns: %j',
    async ({ rows }) => {
      const db = frozenDatabase([]).db;
      const query = db
        .select({ title: schema.tasks.title, worktreePath: schema.tasks.worktreePath })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'id'))
        .toSQL();
      const frozen = frozenDatabase(
        [{ ...query, params: JSON.parse(JSON.stringify(query.params)), method: 'all', rows }],
        '/owned',
      );
      await frozen.db
        .select({ title: schema.tasks.title, worktreePath: schema.tasks.worktreePath })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'id'))
        .catch(() => undefined);
      expect(() => frozen.assertComplete()).toThrow('refused');
    },
  );
  it('binds the correct column after a comma-containing expression', () => {
    const value = {
      hostPathBindings: ['/database/0/rows/0/1'],
      readSet: {
        detect: {},
        upstream: {},
        database: [
          {
            sql: `select coalesce("title", 'a,b'), "worktree_path" from "tasks"`,
            rows: [['title', WORKSPACE_SENTINEL]],
          },
        ],
      },
    };
    expect(() => validateHostPathBindings(value as never)).not.toThrow();
    expect(canonicalJson(value)).toContain(WORKSPACE_SENTINEL);
  });
});
