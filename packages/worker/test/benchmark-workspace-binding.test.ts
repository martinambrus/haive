import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { frozenDatabase } from '../src/benchmark/manifest-inputs.js';
import {
  bindWorkspace,
  WORKSPACE_SENTINEL,
  type CapturedPreparationV2,
} from '../src/benchmark/preparation-payload.js';

const databaseRead = () => {
  const query = frozenDatabase([])
    .db.select({ title: schema.tasks.title, worktreePath: schema.tasks.worktreePath })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, 'id'))
    .toSQL();
  return { ...query, params: JSON.parse(JSON.stringify(query.params)), method: 'all' as const };
};
function preparation(bindings: string[]) {
  return {
    hostPathBindings: bindings,
    readSet: {
      detect: { title: 't', worktreePath: WORKSPACE_SENTINEL, 'a/b~c': { workspacePath: null } },
      upstream: {},
      database: [{ ...databaseRead(), rows: [['title', WORKSPACE_SENTINEL]] }],
    },
  } as unknown as CapturedPreparationV2;
}
const both = ['/detect/worktreePath', '/database/0/rows/0/1'];

describe('workspace binding', () => {
  it('binds every declared pointer in a copy and leaves the stored set portable', () => {
    const stored = preparation(both);
    const before = JSON.stringify(stored.readSet);
    const bound = bindWorkspace(stored, '/proc/self/fd/9');
    expect(bound.detect.worktreePath).toBe('/proc/self/fd/9');
    expect(bound.database[0]!.rows[0]![1]).toBe('/proc/self/fd/9');
    expect(JSON.stringify(stored.readSet)).toBe(before);
  });
  it('the bound anchor reaches the frozen database, the sentinel does not', async () => {
    const select = (db: ReturnType<typeof frozenDatabase>['db']) =>
      db
        .select({ title: schema.tasks.title, worktreePath: schema.tasks.worktreePath })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, 'id'));
    const anchor = '/proc/self/fd/9';
    const bound = frozenDatabase(bindWorkspace(preparation(both), anchor).database, anchor);
    await expect(select(bound.db)).resolves.toEqual([{ title: 'title', worktreePath: anchor }]);
    const unbound = frozenDatabase(preparation(both).readSet.database, anchor);
    await expect(select(unbound.db)).rejects.toThrow();
  });
  it('an empty list returns the same bytes', () => {
    const stored = preparation([]);
    stored.readSet.detect.worktreePath = null as never;
    stored.readSet.database[0]!.rows[0]![1] = null as never;
    const bound = bindWorkspace(stored, '/anchor');
    expect(JSON.stringify(bound)).toBe(JSON.stringify(stored.readSet));
    expect(bound).not.toBe(stored.readSet);
  });
  it.each([
    ['a non-sentinel value', ['/detect/title'], '/a', 'not the sentinel'],
    ['an unresolvable pointer', ['/detect/missing/worktreePath'], '/a', 'Unresolvable'],
    ['a missing leaf', ['/detect/nope'], '/a', 'Unresolvable'],
    ['a malformed pointer', ['detect/worktreePath'], '/a', 'Malformed'],
    ['a bad escape', ['/detect/a~2b'], '/a', 'Malformed'],
    ['an empty anchor', both, '', 'absolute'],
    ['a relative anchor', both, 'relative/path', 'absolute'],
    ['the sentinel as anchor', both, WORKSPACE_SENTINEL, 'sentinel'],
  ])('refuses %s', (_name, pointers, anchor, message) => {
    expect(() => bindWorkspace(preparation(pointers), anchor)).toThrow(message);
  });
});
