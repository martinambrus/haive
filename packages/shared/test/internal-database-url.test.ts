import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const h = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('postgres', () => ({ default: h.open }));
const { default: realPostgres } = await vi.importActual<typeof import('postgres')>('postgres');
const { openModuleDatabase, moduleDatabaseName } = await import('../src/module-db/index.js');
const { openExistingRagDatabase, resolveRagConnection, ragDatabaseName } =
  await import('../src/rag/connection.js');
const { resolveGlobalKbConnection, GLOBAL_KB_DB_NAME } =
  await import('../src/global-kb/connection.js');

const found = { execute: async () => [{ exists: 1 }] } as unknown as Database;

/** The database the real driver asks the server for, given what the last opened pool was given. */
function openedDatabase(): unknown {
  const [url, options] = h.open.mock.calls.at(-1)!;
  // No query is sent, so the driver never connects.
  const { database, connection } = realPostgres(url, options).options;
  return { database, ...connection }.database;
}

describe.each(['', '?dbname=core_test', '?database=core_test', '?dbname=a&dbname=b&database=c'])(
  'internal stores with DATABASE_URL ending in "%s"',
  (query) => {
    beforeEach(() => {
      const secret = randomBytes(24).toString('hex');
      vi.stubEnv('DATABASE_URL', `postgres://fixture:${secret}@127.0.0.1/core_test${query}`);
      h.open
        .mockReset()
        .mockReturnValue({ end: async () => {}, unsafe: async () => [{ exists: 1 }] });
    });
    afterEach(() => vi.unstubAllEnvs());

    it('opens the module database', async () => {
      await openModuleDatabase(found, 'benchmarks');
      expect(openedDatabase()).toBe(moduleDatabaseName('benchmarks'));
    });

    it('opens the per-project RAG database', async () => {
      await openExistingRagDatabase(found, 'haive_rag_fixture');
      expect(openedDatabase()).toBe('haive_rag_fixture');
      await resolveRagConnection(
        { ragMode: 'internal', embeddingDimensions: 8 } as Parameters<
          typeof resolveRagConnection
        >[0],
        found,
        'fixture',
      );
      expect(openedDatabase()).toBe(ragDatabaseName('fixture'));
    });

    it('opens the global KB database', async () => {
      await resolveGlobalKbConnection(
        { mode: 'internal' } as Parameters<typeof resolveGlobalKbConnection>[0],
        found,
      );
      expect(openedDatabase()).toBe(GLOBAL_KB_DB_NAME);
    });
  },
);

it('keeps the other connection parameters', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://fixture@127.0.0.1/core_test?sslmode=require&dbname=x');
  h.open.mockReset().mockReturnValue({ end: async () => {} });
  await openModuleDatabase(found, 'benchmarks');
  expect(new URL(h.open.mock.calls[0]![0]).search).toBe('?sslmode=require');
  vi.unstubAllEnvs();
});
