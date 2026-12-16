import { randomBytes } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
const h = vi.hoisted(() => ({ open: vi.fn(), end: vi.fn(async () => {}) }));
vi.mock('postgres', () => ({ default: h.open }));
const { openModuleDatabase, moduleDatabaseName } = await import('../src/module-db/index.js');
describe('opening an existing module database for GET handlers', () => {
  beforeEach(() => {
    vi.stubEnv(
      'DATABASE_URL',
      `postgres://fixture:${randomBytes(24).toString('hex')}@127.0.0.1/core_test`,
    );
    h.open.mockReset().mockReturnValue({ end: h.end });
    h.end.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());
  it('does not probe or create a missing database, and keeps bounded pool closure', async () => {
    const execute = vi.fn(async () => {
      throw new Error('GET attempted core SQL');
    });
    const db = await openModuleDatabase({ execute } as unknown as Database, 'benchmarks', {
      createIfMissing: false,
    });
    expect(execute).not.toHaveBeenCalled();
    const [url, options] = h.open.mock.calls[0]!;
    expect(new URL(url).pathname).toBe('/' + moduleDatabaseName('benchmarks'));
    expect(options).toMatchObject({
      max: 2,
      connection: { client_connection_check_interval: 500 },
    });
    await db.close();
    expect(h.end).toHaveBeenCalledWith({ timeout: 5 });
  });
  it('retains the ordinary ensure hook probe and create behavior by default', async () => {
    const execute = vi.fn(async () => []);
    const db = await openModuleDatabase({ execute } as unknown as Database, 'benchmarks');
    expect(execute).toHaveBeenCalledTimes(2);
    await db.close();
  });
  it('retains the existing-database default without another creation', async () => {
    const execute = vi.fn(async () => [{ exists: 1 }]);
    const db = await openModuleDatabase({ execute } as unknown as Database, 'benchmarks');
    expect(execute).toHaveBeenCalledOnce();
    await db.close();
  });
});
