import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  canonicalJson,
  readPackDirectory,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import {
  chmodNoFollow,
  ensureDirNoFollow,
  fileIdentity,
  lstatNoFollow,
  openDirNoFollow,
  openFileNoFollow,
  removeFileIfIdentityNoFollow,
  removeNoFollow,
  renameNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';

const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const PRIVATE_PARENT = 'Private parent must be an owner-only directory';

export function comparePacks(a: Pack, b: Pack): { same: boolean; reason: string | null } {
  if (canonicalJson(a.manifest) !== canonicalJson(b.manifest))
    return { same: false, reason: 'manifest differs' };
  if (a.objects.size !== b.objects.size || [...a.objects.keys()].some((h) => !b.objects.has(h)))
    return { same: false, reason: 'object-set differs' };
  for (const [hash, bytes] of a.objects)
    if (!bytes.equals(b.objects.get(hash)!)) return { same: false, reason: 'object-bytes differ' };
  return { same: true, reason: null };
}

export async function assertPrivateParent(dir: string): Promise<void> {
  const absolute = path.resolve(dir);
  let held: FileHandle | undefined;
  try {
    held = await openDirNoFollow('/', absolute.slice(1));
    const stat = await held.stat();
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
      throw new Error(PRIVATE_PARENT);
  } catch {
    throw new Error(PRIVATE_PARENT);
  } finally {
    await held?.close();
  }
}

const isDead = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

async function recoverStaleLock(parent: string, name: string, lockRel: string): Promise<void> {
  const inspect = `Capture lock ${lockRel} is held or unreadable; inspect it and the staging directory it names, then remove them by hand if no capture is running`;
  const lock = await openFileNoFollow(parent, lockRel, 'read');
  if (!lock) return;
  try {
    let owner: { pid: number; staging: string };
    try {
      owner = JSON.parse((await lock.readFile()).toString('utf8'));
    } catch {
      throw new Error(inspect);
    }
    const stagingPrefix = `.${name}.staging-`;
    if (
      typeof owner !== 'object' ||
      owner === null ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.staging !== 'string' ||
      !owner.staging.startsWith(stagingPrefix) ||
      !/^[0-9a-f]+$/.test(owner.staging.slice(stagingPrefix.length)) ||
      !isDead(owner.pid)
    )
      throw new Error(inspect);
    const staging = await lstatNoFollow(parent, owner.staging);
    if (staging) {
      const held = await openDirNoFollow(parent, owner.staging);
      try {
        await removeNoFollow(parent, owner.staging, {
          recursive: true,
          expectedDirectory: await fileIdentity(held),
        });
      } finally {
        await held.close();
      }
    }
    await removeFileIfIdentityNoFollow(parent, lockRel, await fileIdentity(lock));
  } finally {
    await lock.close();
  }
}

export async function publishPack(
  pack: Pack,
  target: { parent: string; name: string },
  options: {
    private?: boolean;
    beforeRename?: () => Promise<void>;
    afterStagingCreated?: () => Promise<void>;
  } = {},
): Promise<'published' | 'unchanged'> {
  const { parent, name } = target;
  if (!SAFE_NAME.test(name)) throw new Error('Invalid output name');
  const valid = validatePack(pack);
  const lockRel = `.${name}.capture-lock`;
  const staging = `.${name}.staging-${randomBytes(8).toString('hex')}`;
  const takeLock = () => openFileNoFollow(parent, lockRel, 'create-exclusive', { fileMode: 0o600 });
  let lock: FileHandle;
  try {
    lock = await takeLock();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    await recoverStaleLock(parent, name, lockRel);
    lock = await takeLock();
  }
  const lockIdentity = await fileIdentity(lock);
  let stagingHeld: FileHandle | undefined;
  let stagingIdentity: Awaited<ReturnType<typeof fileIdentity>> | undefined;
  let stagingMade = false;
  let renamed = false;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, staging }));
    if (await lstatNoFollow(parent, name)) {
      const existing = await readPackDirectory(parent, name);
      if (comparePacks(existing, valid).same) return 'unchanged';
      throw new Error('Output exists with different content');
    }
    const dirMode = options.private ? 0o700 : 0o755;
    const fileMode = options.private ? 0o600 : 0o644;
    stagingMade = true;
    await ensureDirNoFollow(parent, staging, { mode: 0o700 });
    await options.afterStagingCreated?.();
    stagingHeld = await openDirNoFollow(parent, staging);
    stagingIdentity = await fileIdentity(stagingHeld);
    await ensureDirNoFollow(parent, `${staging}/objects/sha256`, { mode: dirMode });
    await chmodNoFollow(parent, `${staging}/objects`, dirMode);
    for (const [hash, bytes] of valid.objects)
      await writeFileNoFollow(parent, `${staging}/objects/sha256/${hash}`, bytes, {
        mode: 'create-exclusive',
        fileMode,
      });
    const manifest = `${JSON.stringify(JSON.parse(canonicalJson(valid.manifest)), null, 2)}\n`;
    await writeFileNoFollow(parent, `${staging}/manifest.json`, manifest, {
      mode: 'create-exclusive',
      fileMode,
    });
    const written = await readPackDirectory(parent, staging);
    const verdict = comparePacks(written, valid);
    if (!verdict.same)
      throw new Error(`Staged pack differs from the input pack: ${verdict.reason}`);
    await chmodNoFollow(parent, staging, dirMode);
    await options.beforeRename?.();
    await renameNoFollow(parent, staging, name, { noReplace: true });
    renamed = true;
    return 'published';
  } finally {
    try {
      if (!renamed && stagingIdentity)
        await removeNoFollow(parent, staging, {
          recursive: true,
          expectedDirectory: stagingIdentity,
        });
    } finally {
      await stagingHeld?.close();
      try {
        // A staging directory whose identity was never verified is not removed here; the lock
        // names it, so it stays for the next run's dead-owner recovery to clear with it.
        if (renamed || !stagingMade || stagingIdentity)
          await removeFileIfIdentityNoFollow(parent, lockRel, lockIdentity);
      } finally {
        await lock.close();
      }
    }
  }
}
