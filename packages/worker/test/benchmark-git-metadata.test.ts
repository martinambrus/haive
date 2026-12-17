import { beforeEach, describe, expect, it, vi } from 'vitest';
const io = vi.hoisted(() => ({
  tree: {} as Record<string, { name: string; kind: string }[]>,
  read: vi.fn(async (_anchor: string, _rel: string, maxBytes: number) => {
    if (maxBytes < 2) throw new Error('Metadata byte limit');
    return { data: Buffer.from('ok') };
  }),
  write: vi.fn(async () => 'created'),
  mkdir: vi.fn(async () => undefined),
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  readdirNoFollow: vi.fn(async (_anchor: string, rel: string) =>
    (io.tree[rel] ?? []).map((e) => ({
      name: e.name,
      isDirectory: () => e.kind === 'directory',
      isFile: () => e.kind === 'file',
    })),
  ),
  ensureDirNoFollow: io.mkdir,
  writeFileNoFollow: io.write,
}));
vi.mock('../src/benchmark/manifest-inputs.js', () => ({ readObject: io.read }));
import { copyRestorationGitMetadata, GIT_METADATA_LIMITS } from '../src/benchmark/git-metadata.js';
describe('bounded descriptor metadata handoff', () => {
  beforeEach(() => {
    io.tree = { '': [{ name: 'config', kind: 'file' }] };
    vi.clearAllMocks();
  });
  it('pins production limits and copies only regular bytes with private destination modes', async () => {
    expect(GIT_METADATA_LIMITS).toEqual({ bytes: 8388608, entries: 4096, depth: 16 });
    await copyRestorationGitMetadata('/held-source', '/held-destination', {
      bytes: 2,
      entries: 1,
      depth: 0,
    });
    expect(io.write).toHaveBeenCalledWith('/held-destination', '.git/config', Buffer.from('ok'), {
      mode: 'create-exclusive',
      fileMode: 0o600,
    });
  });
  it('enforces the remaining byte allowance before writing', async () => {
    await expect(copyRestorationGitMetadata('/source', '/dest', { bytes: 1 })).rejects.toThrow(
      'byte limit',
    );
    expect(io.write).not.toHaveBeenCalled();
  });
  it('refuses too many entries and excessive depth at injected limits', async () => {
    await expect(copyRestorationGitMetadata('/source', '/dest', { entries: 0 })).rejects.toThrow(
      'entry limit',
    );
    io.tree = { '': [{ name: 'objects', kind: 'directory' }] };
    await expect(copyRestorationGitMetadata('/source', '/dest', { depth: 0 })).rejects.toThrow(
      'depth limit',
    );
    expect(io.write).not.toHaveBeenCalled();
  });
  it.each(['symlink', 'fifo'])('refuses metadata %s before opening/copying it', async (kind) => {
    io.tree = { '': [{ name: 'redirect', kind }] };
    await expect(copyRestorationGitMetadata('/source', '/dest')).rejects.toThrow('link/special');
    expect(io.read).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
  });
});
