import { posix } from 'node:path';
import { ensureDirNoFollow, lstatNoFollow } from '@haive/shared/fs-safe';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { CHILD_REPOS_DIR } from './child-protocol.js';
import { restoreBaseFromPack } from './pack-restore.js';
import { ResourceRefusal } from './resource-guards.js';
import type { ReplayDeps } from './replay.js';

/** The alphabet restore-unit.ts enforces for a directory name; it also rules out `/` and `..`. */
const DIRECTORY_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/**
 * A unit's base tree restored under `<scopeDir>/repos`, the bind root a sandbox may mount. It lives
 * and dies with the scope directory. The returned `anchor` keeps an open directory descriptor until
 * `release()`: the caller releases it BEFORE the scope finishes (a FileHandle collected by GC is
 * fatal on Node 26). `path` is the only value a bind may use.
 */
export async function restoreIntoScope(input: {
  scopeDir: string;
  pack: Pack;
  unitId: string;
  restoreBase?: ReplayDeps['restoreBase'];
}): Promise<{ anchor: string; path: string; release(): Promise<void> }> {
  const restoreBase = input.restoreBase ?? restoreBaseFromPack;
  await ensureDirNoFollow(input.scopeDir, CHILD_REPOS_DIR, { mode: 0o700 });
  const parent = posix.join(input.scopeDir, CHILD_REPOS_DIR);
  const restored = await restoreBase(input.pack, input.unitId, parent);
  const { directory } = restored;
  const found =
    typeof directory === 'string' && DIRECTORY_NAME.test(directory)
      ? await lstatNoFollow(parent, directory, { strict: true }).catch(() => null)
      : null;
  if (found?.kind !== 'directory') {
    await restored.release().catch(() => undefined);
    throw new ResourceRefusal(
      'mount_bind_arbitrary',
      'a restored repository that is not a directory directly under the scope repos directory',
    );
  }
  return {
    anchor: restored.anchor,
    path: posix.join(parent, directory!),
    release: restored.release,
  };
}
