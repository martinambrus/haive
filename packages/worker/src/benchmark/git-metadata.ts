import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import {
  ensureDirNoFollow,
  openDirNoFollow,
  lstatNoFollow,
  readdirNoFollow,
  writeFileNoFollow,
  removeNoFollow,
  fileIdentity,
} from '@haive/shared/fs-safe';
import { EXTRACT_UID } from '../repo/tool-spawn.js';
import { readObject } from './manifest-inputs.js';

export const GIT_METADATA_LIMITS = Object.freeze({
  bytes: 8 * 1024 * 1024,
  entries: 4096,
  depth: 16,
});
export type GitMetadataLimits = Partial<{ [K in keyof typeof GIT_METADATA_LIMITS]: number }>;

/** Git init and ref/index writers reopen canonical paths. Keep one unprivileged 0700 store per
 * invocation outside the root-private checkout parent, then copy through held descriptors.
 * It is never shared/reused and holds only the selected bundle; no overlays or grading objects. */
export async function createRestorationGitMetadata() {
  const parent = os.tmpdir();
  const rel = `.haive-benchmark-git-${randomUUID()}`;
  const owner = process.getuid?.() === 0 ? { uid: EXTRACT_UID, gid: EXTRACT_UID } : undefined;
  if (await lstatNoFollow(parent, rel, { strict: true }))
    throw new Error('Git metadata destination exists');
  await ensureDirNoFollow(parent, rel, { mode: 0o700, owner });
  let handle: FileHandle | undefined;
  let identity: Awaited<ReturnType<typeof fileIdentity>> | undefined;
  try {
    handle = await openDirNoFollow(parent, rel);
    identity = await fileIdentity(handle);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await removeNoFollow(parent, rel, {
      recursive: true,
      ...(identity ? { expectedDirectory: identity } : {}),
    }).catch(() => undefined);
    throw error;
  }
  const held = handle;
  const storeIdentity = identity;
  return {
    handle: held,
    anchor: `/proc/self/fd/${held.fd}`,
    async close() {
      try {
        await held.close();
      } finally {
        await removeNoFollow(parent, rel, { recursive: true, expectedDirectory: storeIdentity });
      }
    },
  };
}

export async function copyRestorationGitMetadata(
  source: string,
  repositoryAnchor: string,
  limits: GitMetadataLimits = {},
) {
  const cap = {
    bytes: limits.bytes ?? GIT_METADATA_LIMITS.bytes,
    entries: limits.entries ?? GIT_METADATA_LIMITS.entries,
    depth: limits.depth ?? GIT_METADATA_LIMITS.depth,
  };
  if (Object.values(cap).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid Git metadata limits');
  let bytes = 0;
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > cap.depth) throw new Error('Git metadata depth limit');
    const listed = await readdirNoFollow(source, dir, {
      strict: true,
      strictNames: true,
      maxEntries: Math.max(1, cap.entries - entries + 1),
    });
    if (!listed) throw new Error('Missing Git metadata');
    for (const entry of listed) {
      if (++entries > cap.entries) throw new Error('Git metadata entry limit');
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await ensureDirNoFollow(repositoryAnchor, `.git/${rel}`, { mode: 0o700 });
        await walk(rel, depth + 1);
      } else if (entry.isFile()) {
        const data = (await readObject(source, rel, cap.bytes - bytes)).data;
        bytes += data.length;
        await writeFileNoFollow(repositoryAnchor, `.git/${rel}`, data, {
          mode: 'create-exclusive',
          fileMode: 0o600,
        });
      } else throw new Error('Git metadata link/special entry refused');
    }
  };
  await walk('', 0);
}
