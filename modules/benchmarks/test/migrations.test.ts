import { beforeEach, describe, expect, it, vi } from 'vitest';
const assets = vi.hoisted(() => ({ names: [] as string[], read: vi.fn() }));
vi.mock('@haive/shared/fs-safe', () => ({
  readdirNoFollow: async () => assets.names.map((name) => ({ name, isFile: () => true })),
  readFileNoFollow: assets.read,
}));
import { loadMigrations, applyMigrations } from '../src/ensure-schema.js';
import type { ModuleSchemaContext } from '@haive/shared/module-db';

describe('benchmark migration assets', () => {
  beforeEach(() => {
    assets.names = ['0001_initial.sql'];
    assets.read.mockReset().mockResolvedValue({ data: Buffer.from('SELECT 1;'), truncated: false });
  });
  it('loads contiguous migrations in order and ignores non-SQL notes', async () => {
    assets.names = ['0002_next.sql', 'README.md', '0001_initial.sql'];
    expect((await loadMigrations('/trusted-assets')).map((m) => m.version)).toEqual([
      '0001',
      '0002',
    ]);
    expect(assets.read).toHaveBeenCalledTimes(2);
  });
  it.each(['0002.sql', '002_wrong.sql', '0002_.sql', 'next.sql', '0002_next.SQL'])(
    'refuses a misnamed SQL file: %s',
    async (name) => {
      assets.names.push(name);
      await expect(loadMigrations('/trusted-assets')).rejects.toThrow(/migration.*name/i);
      expect(assets.read).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['0001_initial.sql', '0001_duplicate.sql'],
    ['0001_initial.sql', '0003_gap.sql'],
    ['0002_missing_first.sql'],
    ['0000_zero.sql', '0001_initial.sql'],
  ])('refuses noncontiguous migration numbers: %j', async (...names) => {
    assets.names = names;
    await expect(loadMigrations('/trusted-assets')).rejects.toThrow(/migration.*sequence/i);
    expect(assets.read).not.toHaveBeenCalled();
  });
  it('refuses a gap before acquiring the schema lock for direct applies', async () => {
    const withSchemaLock = vi.fn();
    const ctx = { moduleId: 'benchmarks', withSchemaLock } as unknown as ModuleSchemaContext;
    await expect(
      applyMigrations(ctx, [
        { version: '0001', sql: 'SELECT 1;' },
        { version: '0003', sql: 'SELECT 3;' },
      ]),
    ).rejects.toThrow(/migration.*sequence/i);
    expect(withSchemaLock).not.toHaveBeenCalled();
  });
});
