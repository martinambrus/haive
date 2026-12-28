import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '@haive/database';
import { expect, it, vi } from 'vitest';
import { reapAbandonedUploads } from '../src/repo/upload-reaper.js';

vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  readdirNoFollow: async () => [],
}));

it('rechecks failed imports in the dump claim after locking the upload', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const user = '00000000-0000-4000-8000-000000000002';
  const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (
      sql.startsWith('select') &&
      sql.includes('from "db_uploads"') &&
      params.includes('complete')
    ) {
      if (sql.includes('for update')) return { rows: [[id]] };
      if (sql.includes('dump_path'))
        return { rows: [[id, user, root + '/_uploads/' + user + '/db-' + id + '.sql']] };
    }
    return { rows: [] };
  });
  // The proxy compiles real PostgreSQL statements but has no transactions.
  await reapAbandonedUploads(
    Object.assign(db, {
      transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    }) as unknown as Database,
  );
  const locked = queries.findIndex((q) => q.sql.includes('for update'));
  expect(locked).toBeGreaterThanOrEqual(0);
  const claim = queries[locked + 1]!;
  expect(claim.sql).toMatch(
    /update "db_uploads".*not exists.*"tasks".*exists.*"task_database_states".*"task_id" = "tasks"."id".*"imported_at" is not null/,
  );
  // The first binding belongs to the ended status list, the second to the import guard.
  expect(claim.params.filter((value) => value === 'failed')).toHaveLength(2);
});
