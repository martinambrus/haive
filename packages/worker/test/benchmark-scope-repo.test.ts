import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { restoreBaseFromPack } from '../src/benchmark/pack-restore.js';
import { ResourceRefusal } from '../src/benchmark/resource-guards.js';
import { restoreIntoScope } from '../src/benchmark/scope-repo.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  buildPack,
  buildRestoreFixture,
  type RestoreFixture,
} from './support/benchmark-pack-restore-fixture.js';

afterEach(removeTempDirs);

const PACK = { manifest: {}, objects: new Map() } as unknown as Pack;

type Restore = NonNullable<Parameters<typeof restoreIntoScope>[0]['restoreBase']>;

/** A fake restore that makes `<parent>/<directory>` (when `make` is set) and records what it saw. */
function fakeRestore(
  directory: string | undefined,
  make: (dir: string) => Promise<void> = async (dir) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'f.txt'), 'x');
  },
) {
  const seen: { unitId: string; parent: string; parentMode: number }[] = [];
  let released = 0;
  const restoreBase: Restore = async (_pack, unitId, parent) => {
    seen.push({ unitId, parent, parentMode: statSync(parent).mode & 0o777 });
    if (directory !== undefined && directory !== '') await make(path.join(parent, directory));
    return {
      anchor: '/proc/self/fd/999',
      ...(directory === undefined ? {} : { directory }),
      release: async () => {
        released += 1;
        throw new Error('release failed');
      },
    };
  };
  return { restoreBase, seen, released: () => released };
}

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('restoreIntoScope', () => {
  it('restores into <scopeDir>/repos made 0700 and returns the host path of the directory', async () => {
    const scopeDir = tempDir('bench-scope-repo-');
    const directory = `replay-${randomUUID()}`;
    const f = fakeRestore(directory);
    const restored = await restoreIntoScope({
      scopeDir,
      pack: PACK,
      unitId: 'implement-a',
      restoreBase: f.restoreBase,
    });
    const repos = path.join(scopeDir, 'repos');
    expect(f.seen).toEqual([{ unitId: 'implement-a', parent: repos, parentMode: 0o700 }]);
    expect(restored.path).toBe(path.join(repos, directory));
    expect(statSync(repos).mode & 0o777).toBe(0o700);
    expect(readdirSync(repos)).toEqual([directory]);
  });

  const unsafe: [string, string | undefined][] = [
    ['missing', undefined],
    ['..', '..'],
    ['a/b', 'a/b'],
    ['.hidden', '.hidden'],
    ['empty', ''],
    ['with a space', 'a b'],
    ['naming nothing', 'ghost'],
  ];
  it.each(unsafe)('releases once and refuses a directory that is %s', async (_n, directory) => {
    const scopeDir = tempDir('bench-scope-repo-');
    const f = fakeRestore(directory, directory === 'ghost' ? async () => undefined : undefined);
    const error = await refusal(
      restoreIntoScope({ scopeDir, pack: PACK, unitId: 'u', restoreBase: f.restoreBase }),
    );
    expect(error).toBeInstanceOf(ResourceRefusal);
    expect((error as ResourceRefusal).code).toBe('mount_bind_arbitrary');
    expect(f.released()).toBe(1);
  });

  it('refuses a directory that is a link in repos', async () => {
    const scopeDir = tempDir('bench-scope-repo-');
    const elsewhere = tempDir('bench-scope-elsewhere-');
    const f = fakeRestore('link', async (dir) => symlinkSync(elsewhere, dir));
    const error = await refusal(
      restoreIntoScope({ scopeDir, pack: PACK, unitId: 'u', restoreBase: f.restoreBase }),
    );
    expect((error as ResourceRefusal).code).toBe('mount_bind_arbitrary');
    expect(f.released()).toBe(1);
  });

  it('refuses a directory that is a regular file', async () => {
    const scopeDir = tempDir('bench-scope-repo-');
    const f = fakeRestore('file', async (dir) => writeFile(dir, 'x'));
    const error = await refusal(
      restoreIntoScope({ scopeDir, pack: PACK, unitId: 'u', restoreBase: f.restoreBase }),
    );
    expect((error as ResourceRefusal).code).toBe('mount_bind_arbitrary');
    expect(f.released()).toBe(1);
  });

  it('a throwing restore leaves repos empty and rethrows', async () => {
    const scopeDir = tempDir('bench-scope-repo-');
    const boom = new Error('restore failed');
    await expect(
      restoreIntoScope({
        scopeDir,
        pack: PACK,
        unitId: 'u',
        restoreBase: async () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(readdirSync(path.join(scopeDir, 'repos'))).toEqual([]);
  });

  it('refuses a link planted as the repos directory', async () => {
    const scopeDir = tempDir('bench-scope-repo-');
    const elsewhere = tempDir('bench-scope-elsewhere-');
    symlinkSync(elsewhere, path.join(scopeDir, 'repos'));
    const f = fakeRestore('x');
    await expect(
      restoreIntoScope({ scopeDir, pack: PACK, unitId: 'u', restoreBase: f.restoreBase }),
    ).rejects.toBeDefined();
    expect(f.seen).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  describe('with the real restore on a synthetic pack', () => {
    let fx: RestoreFixture;
    beforeAll(async () => {
      fx = await buildRestoreFixture();
    });
    afterAll(async () => {
      await fx.dispose();
    });

    it('accepts the real restore, whose anchor is a descriptor path, and returns its host path', async () => {
      const scopeDir = tempDir('bench-scope-repo-');
      const repos = path.join(scopeDir, 'repos');
      let returned: string | undefined;
      let releases = 0;
      const restored = await restoreIntoScope({
        scopeDir,
        pack: buildPack(fx),
        unitId: 'implement-a',
        restoreBase: async (...args) => {
          const real = await restoreBaseFromPack(...args);
          returned = real.directory;
          return {
            ...real,
            release: async () => {
              releases += 1;
              await real.release();
            },
          };
        },
      });
      expect(restored.anchor).toMatch(/^\/proc\/self\/fd\/\d+$/);
      expect(returned).toMatch(/^replay-[0-9a-f-]{36}$/);
      expect(restored.path).toBe(path.join(repos, returned!));
      expect(readdirSync(repos)).toEqual([returned]);
      expect(readdirSync(restored.path).length).toBeGreaterThan(0);
      const first = readdirSync(restored.path).find((n) =>
        statSync(path.join(restored.path, n)).isFile(),
      );
      expect(readFileSync(path.join(restored.path, first!)).length).toBeGreaterThanOrEqual(0);
      await restored.release();
      expect(releases).toBe(1);
      expect(readdirSync(repos)).toEqual([]);
    });
  });
});
