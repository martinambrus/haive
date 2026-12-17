import { beforeEach, describe, expect, it, vi } from 'vitest';
const io = vi.hoisted(() => ({
  tree: {} as Record<string, { name: string; kind: string }[]>,
  read: vi.fn(async (_anchor: string, _rel: string, maxBytes: number) => {
    if (maxBytes < 2) throw new Error('Metadata byte limit');
    return { data: Buffer.from('ok') };
  }),
  write: vi.fn(async () => 'created'),
  mkdir: vi.fn(async () => undefined),
  identity: vi.fn(),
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
  fileIdentity: io.identity,
  writeFileNoFollow: io.write,
}));
vi.mock('../src/benchmark/manifest-inputs.js', () => ({ readObject: io.read }));
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import {
  copyRestorationGitMetadata,
  createRestorationGitMetadata,
  GIT_METADATA_LIMITS,
} from '../src/benchmark/git-metadata.js';
import { EXTRACT_UID } from '../src/repo/tool-spawn.js';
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
  describe('real store directory', () => {
    const stores = async () =>
      (await readdir(os.tmpdir())).filter((n) => n.startsWith('.haive-benchmark-git-'));
    async function useRealStore() {
      const actual =
        await vi.importActual<typeof import('@haive/shared/fs-safe')>('@haive/shared/fs-safe');
      io.mkdir.mockImplementationOnce(actual.ensureDirNoFollow as never);
      io.identity.mockImplementation(actual.fileIdentity as never);
    }
    it('creates a 0700 store owned by the extraction uid as root, else by the current uid', async () => {
      await useRealStore();
      const store = await createRestorationGitMetadata();
      try {
        const st = await store.handle.stat();
        expect(st.mode & 0o777).toBe(0o700);
        expect(st.uid).toBe(process.getuid?.() === 0 ? EXTRACT_UID : process.getuid?.());
      } finally {
        await store.close();
      }
    });
    it('removes its directory when a step after the mkdir fails', async () => {
      await useRealStore();
      // A private TMPDIR: another worker restoring a unit holds its own store in the shared one.
      const saved = process.env.TMPDIR;
      const own = await mkdtemp(path.join(os.tmpdir(), 'bench-meta-'));
      process.env.TMPDIR = own;
      try {
        const before = new Set(await stores());
        io.identity.mockRejectedValueOnce(new Error('identity failed'));
        await expect(createRestorationGitMetadata()).rejects.toThrow('identity failed');
        expect((await stores()).filter((n) => !before.has(n))).toEqual([]);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        await rm(own, { recursive: true, force: true });
      }
    });
  });
});
