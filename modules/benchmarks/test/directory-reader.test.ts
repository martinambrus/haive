import { beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  size: 2,
  nested: false,
  change: 'none' as 'none' | 'stat' | 'eof',
  stats: 0,
  opens: 0,
  closes: 0,
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  readdirNoFollow: async (_anchor: string, rel: string) => {
    const directory = io.nested && !rel.endsWith('sha256');
    const name = directory ? (rel.endsWith('objects') ? 'sha256' : 'objects') : 'manifest.json';
    return [{ name, isDirectory: () => directory, isFile: () => !directory }];
  },
  openFileNoFollow: async () => {
    io.opens++;
    return {
      stat: async () => ({
        nlink: 1,
        size: io.size,
        mtimeMs: io.change === 'stat' ? io.stats++ : 0,
        ctimeMs: 0,
      }),
      read: async (data: Buffer) => {
        data.write('{}');
        return { bytesRead: io.change === 'eof' ? 0 : data.length };
      },
      close: async () => {
        io.closes++;
      },
    };
  },
}));
const { readPackDirectory } = await import('../src/pack-codec.js');

describe('directory reader bounds and moving files', () => {
  beforeEach(() =>
    Object.assign(io, { size: 2, nested: false, change: 'none', stats: 0, opens: 0, closes: 0 }),
  );
  it('refuses an oversize entry before allocation and closes the descriptor', async () => {
    io.size = 5;
    await expect(readPackDirectory('/fixture', 'pack', { jsonBytes: 4 })).rejects.toThrow(
      'Linked/oversize pack entry',
    );
    expect(io.closes).toBe(1);
  });
  it('counts parent directories against the total entry bound before opening the excess entry', async () => {
    io.nested = true;
    await expect(readPackDirectory('/fixture', 'pack', { entries: 2 })).rejects.toThrow(
      'Pack entry limit',
    );
    expect(io.opens).toBe(0);
  });
  it.each(['../outside', 'pack/../../outside', '/absolute'])(
    'refuses traversal in relative: %s',
    async (relative) => {
      await expect(readPackDirectory('/fixture', relative)).rejects.toThrow();
      expect(io.opens).toBe(0);
    },
  );
  it.each(['stat', 'eof'] as const)('refuses change during read: %s', async (change) => {
    io.change = change;
    await expect(readPackDirectory('/fixture', 'pack')).rejects.toThrow(
      'Pack entry changed during read',
    );
    expect(io.closes).toBe(1);
  });
});
