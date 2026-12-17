import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  readPackDirectory,
  sealManifest,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { assertPrivateParent, comparePacks, publishPack } from '../src/benchmark/publish-pack.js';
import { fixture } from './support/benchmark-fixture.js';

const freshPack = (): Pack => {
  const pack = fixture();
  return { manifest: sealManifest(pack.manifest), objects: pack.objects };
};
const otherPack = (): Pack => {
  const pack = fixture();
  const extra = Buffer.from('another synthetic answer\n');
  const hash = sha256(extra);
  pack.manifest.key = { ...pack.manifest.key, rubric: { sha256: hash, bytes: extra.length } };
  pack.objects.set(hash, extra);
  return { manifest: sealManifest(pack.manifest), objects: pack.objects };
};

interface Entry {
  rel: string;
  kind: string;
  mode: number;
  ino: number;
  mtimeMs: number;
  digest: string;
}
const snapshot = (root: string, rel = ''): Entry[] => {
  const full = path.join(root, rel);
  const st = lstatSync(full);
  const entry: Entry = {
    rel,
    kind: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file',
    mode: st.mode & 0o7777,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    digest: st.isFile() ? createHash('sha256').update(readFileSync(full)).digest('hex') : '',
  };
  if (!st.isDirectory()) return [entry];
  return [
    entry,
    ...readdirSync(full)
      .sort()
      .flatMap((name) => snapshot(root, path.posix.join(rel, name))),
  ];
};
const deadPid = () => {
  const result = spawnSync(process.execPath, ['-e', '']);
  return result.pid;
};

let parent: string;
beforeEach(() => {
  parent = mkdtempSync(path.join(tmpdir(), 'publish-pack-'));
});
afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});
const out = () => path.join(parent, 'out');
const leftovers = () =>
  readdirSync(parent).filter((n) => n.includes('.capture-lock') || n.includes('.staging-'));

describe('publishPack', () => {
  it('round trips a pack and leaves no lock or staging directory', async () => {
    const pack = freshPack();
    expect(await publishPack(pack, { parent, name: 'out' })).toBe('published');
    const read = await readPackDirectory(parent, 'out');
    expect(comparePacks(read, pack)).toEqual({ same: true, reason: null });
    expect(leftovers()).toEqual([]);
    const file = path.join(out(), 'manifest.json');
    expect(readFileSync(file, 'utf8')).toBe(
      `${JSON.stringify(JSON.parse(canonicalJson(pack.manifest)), null, 2)}\n`,
    );
    expect(lstatSync(file).mode & 0o777).toBe(0o644);
  });

  it('is a byte- and inode-identical no-op the second time', async () => {
    const pack = freshPack();
    await publishPack(pack, { parent, name: 'out' });
    const before = snapshot(out());
    expect(await publishPack(pack, { parent, name: 'out' })).toBe('unchanged');
    expect(snapshot(out())).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it('refuses different content for an existing name and leaves it unchanged', async () => {
    await publishPack(freshPack(), { parent, name: 'out' });
    const before = snapshot(out());
    await expect(publishPack(otherPack(), { parent, name: 'out' })).rejects.toThrow(
      'Output exists with different content',
    );
    expect(snapshot(out())).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it('removes staging and lock when interrupted before the rename, leaving other packs alone', async () => {
    await publishPack(freshPack(), { parent, name: 'original' });
    const before = snapshot(path.join(parent, 'original'));
    await expect(
      publishPack(
        otherPack(),
        { parent, name: 'out' },
        {
          beforeRename: async () => {
            throw new Error('interrupted');
          },
        },
      ),
    ).rejects.toThrow('interrupted');
    expect(existsSync(out())).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(snapshot(path.join(parent, 'original'))).toEqual(before);
  });

  describe('crash recovery', () => {
    const lockPath = () => path.join(parent, '.out.capture-lock');
    it('recovers a stale lock with a dead owner and removes its staging directory', async () => {
      const staging = '.out.staging-deadbeef01';
      mkdirSync(path.join(parent, staging, 'objects'), { recursive: true });
      writeFileSync(path.join(parent, staging, 'objects', 'partial'), 'x');
      writeFileSync(lockPath(), JSON.stringify({ pid: deadPid(), staging }));
      expect(await publishPack(freshPack(), { parent, name: 'out' })).toBe('published');
      expect(existsSync(path.join(parent, staging))).toBe(false);
      expect(leftovers()).toEqual([]);
    });

    it('refuses a live owner and deletes nothing', async () => {
      const staging = '.out.staging-deadbeef01';
      mkdirSync(path.join(parent, staging));
      writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, staging }));
      await expect(publishPack(freshPack(), { parent, name: 'out' })).rejects.toThrow(
        '.out.capture-lock',
      );
      expect(existsSync(path.join(parent, staging))).toBe(true);
      expect(existsSync(lockPath())).toBe(true);
      expect(existsSync(out())).toBe(false);
    });

    it('refuses a malformed lock and deletes nothing', async () => {
      const staging = '.out.staging-deadbeef01';
      mkdirSync(path.join(parent, staging));
      writeFileSync(lockPath(), '{not json');
      await expect(publishPack(freshPack(), { parent, name: 'out' })).rejects.toThrow(
        '.out.capture-lock',
      );
      expect(existsSync(path.join(parent, staging))).toBe(true);
      expect(existsSync(lockPath())).toBe(true);
    });

    it('never removes a directory whose name does not match the staging pattern', async () => {
      for (const staging of ['original', '.out.staging-XYZ', '.other.staging-deadbeef01', '../x']) {
        mkdirSync(path.join(parent, 'original'), { recursive: true });
        writeFileSync(lockPath(), JSON.stringify({ pid: deadPid(), staging }));
        await expect(publishPack(freshPack(), { parent, name: 'out' })).rejects.toThrow(
          '.out.capture-lock',
        );
        expect(existsSync(path.join(parent, 'original'))).toBe(true);
        expect(existsSync(lockPath())).toBe(true);
        rmSync(lockPath());
      }
    });

    it('does not follow a link standing at the stale staging name', async () => {
      const victim = path.join(parent, 'victim');
      mkdirSync(victim);
      writeFileSync(path.join(victim, 'keep'), 'keep');
      const staging = '.out.staging-deadbeef01';
      symlinkSync(victim, path.join(parent, staging));
      writeFileSync(lockPath(), JSON.stringify({ pid: deadPid(), staging }));
      await expect(publishPack(freshPack(), { parent, name: 'out' })).rejects.toThrow();
      expect(readFileSync(path.join(victim, 'keep'), 'utf8')).toBe('keep');
      expect(existsSync(out())).toBe(false);
    });
  });

  describe('setup failure before the staging identity is known', () => {
    it('keeps the lock that names the staging directory, and a later run recovers both', async () => {
      await expect(
        publishPack(
          freshPack(),
          { parent, name: 'out' },
          {
            afterStagingCreated: async () => {
              throw new Error('setup failed');
            },
          },
        ),
      ).rejects.toThrow('setup failed');
      const lock = path.join(parent, '.out.capture-lock');
      const staging = readdirSync(parent).filter((n) => n.includes('.staging-'));
      expect(staging).toHaveLength(1);
      const owner = JSON.parse(readFileSync(lock, 'utf8'));
      expect(owner.staging).toBe(staging[0]);
      // The failed process is gone: the lock now names a dead owner.
      writeFileSync(lock, JSON.stringify({ ...owner, pid: deadPid() }));
      expect(await publishPack(freshPack(), { parent, name: 'out' })).toBe('published');
      expect(leftovers()).toEqual([]);
    });
  });

  it('matches a staging name literally, with no pattern built from the pack name', async () => {
    const name = 'a.b';
    const staging = '.aXb.staging-deadbeef01';
    mkdirSync(path.join(parent, staging));
    writeFileSync(
      path.join(parent, `.${name}.capture-lock`),
      JSON.stringify({ pid: deadPid(), staging }),
    );
    await expect(publishPack(freshPack(), { parent, name })).rejects.toThrow('.capture-lock');
    expect(existsSync(path.join(parent, staging))).toBe(true);
    const source = readFileSync(
      path.join(import.meta.dirname, '../src/benchmark/publish-pack.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/new RegExp\(/);
  });

  it('lets exactly one of two concurrent publications through', async () => {
    const pack = freshPack();
    let reached!: () => void;
    const atBarrier = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = publishPack(
      pack,
      { parent, name: 'out' },
      {
        beforeRename: async () => {
          reached();
          await gate;
        },
      },
    );
    await atBarrier;
    await expect(publishPack(pack, { parent, name: 'out' })).rejects.toThrow('.out.capture-lock');
    expect(existsSync(out())).toBe(false);
    release();
    expect(await first).toBe('published');
    expect(leftovers()).toEqual([]);
    expect(comparePacks(await readPackDirectory(parent, 'out'), pack).same).toBe(true);
  });

  it('creates nothing for an invalid pack', async () => {
    const pack = freshPack();
    const [hash] = [...pack.objects.keys()];
    pack.objects.set(hash!, Buffer.from('corrupt'));
    await expect(publishPack(pack, { parent, name: 'out' })).rejects.toThrow();
    expect(readdirSync(parent)).toEqual([]);
  });

  it('writes owner-only modes in private mode', async () => {
    await publishPack(freshPack(), { parent, name: 'out' }, { private: true });
    for (const entry of snapshot(out())) {
      expect(entry.mode).toBe(entry.kind === 'dir' ? 0o700 : 0o600);
    }
  });

  it('never follows a link standing at the output name', async () => {
    const victim = path.join(parent, 'victim');
    mkdirSync(victim);
    const before = snapshot(victim);
    symlinkSync(victim, out());
    await expect(publishPack(freshPack(), { parent, name: 'out' })).rejects.toThrow();
    expect(snapshot(victim)).toEqual(before);
    expect(lstatSync(out()).isSymbolicLink()).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('rejects an unsafe output name', async () => {
    for (const name of ['', '.', '..', 'a/b', '.hidden', 'a b']) {
      await expect(publishPack(freshPack(), { parent, name })).rejects.toThrow();
    }
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe('assertPrivateParent', () => {
  it('accepts an owner-only directory', async () => {
    chmodSync(parent, 0o700);
    await expect(assertPrivateParent(parent)).resolves.toBeUndefined();
  });

  it('refuses group or other access, links, a missing path and a regular file', async () => {
    const message = 'Private parent must be an owner-only directory';
    for (const mode of [0o750, 0o705, 0o770, 0o755]) {
      chmodSync(parent, mode);
      await expect(assertPrivateParent(parent)).rejects.toThrow(message);
    }
    chmodSync(parent, 0o700);
    const link = path.join(parent, 'link');
    symlinkSync(parent, link);
    await expect(assertPrivateParent(link)).rejects.toThrow(message);
    const sub = path.join(parent, 'sub');
    mkdirSync(sub, { mode: 0o700 });
    const viaLink = path.join(link, 'sub');
    await expect(assertPrivateParent(viaLink)).rejects.toThrow(message);
    await expect(assertPrivateParent(path.join(parent, 'missing'))).rejects.toThrow(message);
    const file = path.join(parent, 'file');
    writeFileSync(file, 'x');
    await expect(assertPrivateParent(file)).rejects.toThrow(message);
  });
});

describe('comparePacks', () => {
  it('reports the first difference class without printing bodies', () => {
    const base = freshPack();
    expect(comparePacks(base, freshPack())).toEqual({ same: true, reason: null });

    const changedByte = freshPack();
    const [hash, bytes] = [...changedByte.objects][0]!;
    changedByte.objects.set(
      hash,
      Buffer.concat([bytes.subarray(0, bytes.length - 1), Buffer.from('X')]),
    );
    const byteResult = comparePacks(base, changedByte);
    expect(byteResult.same).toBe(false);
    expect(byteResult.reason).toContain('object-bytes');

    const extra = freshPack();
    extra.objects.set('c'.repeat(64), Buffer.from('extra body'));
    const extraResult = comparePacks(base, extra);
    expect(extraResult.reason).toContain('object-set');

    const manifest = freshPack();
    (manifest.manifest as { packId: string }).packId = 'changed-pack-id';
    const manifestResult = comparePacks(base, manifest);
    expect(manifestResult.reason).toContain('manifest');

    for (const result of [byteResult, extraResult, manifestResult]) {
      expect(result.reason).not.toMatch(/synthetic|extra body|changed-pack-id/);
    }
  });
});
