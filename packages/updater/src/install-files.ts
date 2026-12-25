import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { join } from 'node:path';
import { RELEASE_BUNDLE_FILES, RELEASE_SCRIPT_FILES } from '@haive/shared/release';
import { assertStackLease } from './lease-fence.js';
import { UpgradeRefusal } from './refusal.js';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';

type Owner = Pick<Stats, 'uid' | 'gid' | 'mode'>;
const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export const INSTALL_FILE_NAMES = ['.env', ...RELEASE_BUNDLE_FILES, '.haive-bundle.json'] as const;
const WRITTEN_NAMES = [...INSTALL_FILE_NAMES, ...RELEASE_SCRIPT_FILES, '.haive-backup-kind'];
const TEMP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Under the upgrade lock, clean only our writer's crash leftovers in its known directories. */
export async function cleanupInstallTemps(path: string): Promise<void> {
  const info = await lstat(path).catch((error: unknown) => {
    if (absent(error)) return undefined;
    throw error;
  });
  if (!info) return;
  await inInstall(path, async (root) => {
    await root.removeTemps();
    await withExistingDirectory(root, '.haive-upgrade', async (upgrades) => {
      for (const name of await upgrades.names()) {
        if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
        await withExistingDirectory(upgrades, name, (run) =>
          withExistingDirectory(run, name === 'pending' ? 'new' : 'previous', (files) =>
            files.removeTemps(),
          ),
        );
      }
    });
  });
}

async function withExistingDirectory(
  parent: InstallDirectory,
  name: string,
  work: (dir: InstallDirectory) => Promise<void>,
): Promise<void> {
  const info = await lstat(parent.path(name)).catch((error: unknown) => {
    if (absent(error)) return undefined;
    throw error;
  });
  // Never descend into a symlink, even if its target is another install directory.
  if (!info?.isDirectory()) return;
  const child = await parent.child(name);
  try {
    await work(child);
  } finally {
    await child.close();
  }
}

/** Refuse links before readers or writers can disagree about which install file they use. */
export async function requireRegularInstallFiles(dir: string): Promise<void> {
  for (const name of INSTALL_FILE_NAMES) {
    const info = await lstat(join(dir, name)).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (info?.isSymbolicLink())
      throw new UpgradeRefusal(
        'install-file-linked',
        `install file must be a regular file: ${name}`,
      );
    if (info && !info.isFile())
      throw new UpgradeRefusal(
        'install-file-not-regular',
        `install file must be a regular file: ${name}`,
      );
  }
}

async function preserveOwner(file: FileHandle, owner: Owner): Promise<void> {
  try {
    await file.chown(owner.uid, owner.gid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // Some shares refuse even a no-op chown. Accept only ownership verified on the held fd.
    const current = await file.stat();
    if (current.uid !== owner.uid || current.gid !== owner.gid) throw error;
  }
}

/** The install is operator-owned, not a sandbox repository. Hold each directory while using it:
 * no intermediate component or final file inside it may redirect a root updater through a link. */
export class InstallDirectory {
  constructor(
    private readonly handle: FileHandle,
    public owner: Owner,
  ) {}

  static async open(path: string): Promise<InstallDirectory> {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    return new InstallDirectory(handle, await handle.stat());
  }

  path(name: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..')
      throw new Error('unsafe install entry');
    return `/proc/self/fd/${this.handle.fd}/${name}`;
  }

  async child(name: string, create = false): Promise<InstallDirectory> {
    let created = false;
    if (create) {
      await assertStackLease();
      try {
        await mkdir(this.path(name), { mode: this.owner.mode & 0o777 });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const dir = await InstallDirectory.open(this.path(name));
    if (created) {
      try {
        await preserveOwner(dir.handle, this.owner);
        await dir.handle.chmod(this.owner.mode & 0o777);
        dir.owner = await dir.handle.stat();
        await dir.sync();
        await this.sync();
      } catch (error) {
        await dir.close();
        throw error;
      }
    }
    return dir;
  }

  async entry(name: string): Promise<Stats | undefined> {
    const info = await lstat(this.path(name)).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (info && !info.isFile()) throw new Error(`refusing non-regular install file: ${name}`);
    return info;
  }

  /** With `maxBytes`, reads at most maxBytes + 1 bytes, so an oversize file never costs more than that. */
  async read(
    name: string,
    maxBytes?: number,
  ): Promise<{ bytes: Buffer; owner: Owner } | undefined> {
    const file = await open(
      this.path(name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (!file) return undefined;
    try {
      const owner = await file.stat();
      if (!owner.isFile()) throw new Error(`refusing non-regular install file: ${name}`);
      if (maxBytes === undefined) return { bytes: await file.readFile(), owner };
      const limit = maxBytes + 1;
      const buffer = Buffer.alloc(limit);
      let length = 0;
      while (length < limit) {
        const { bytesRead } = await file.read(buffer, length, limit - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return { bytes: buffer.subarray(0, length), owner };
    } finally {
      await file.close();
    }
  }

  async atomic(name: string, bytes: Buffer, owner?: Owner): Promise<void> {
    await assertStackLease();
    const replaced = await this.entry(name);
    const mode = owner ?? replaced ?? { ...this.owner, mode: 0o644 };
    const temp = `.${name}.${randomUUID()}`;
    const file = await open(this.path(temp), 'wx', mode.mode & 0o7777);
    try {
      await preserveOwner(file, mode);
      await file.chmod(mode.mode & 0o7777);
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      // A raced-in link is refused too; rename itself never follows a final component.
      await this.entry(name);
      await assertStackLease();
      await rename(this.path(temp), this.path(name));
      await this.sync();
    } finally {
      await file.close().catch(() => {});
      await unlink(this.path(temp)).catch((error: unknown) => {
        if (!absent(error)) throw error;
      });
    }
  }

  /** Create-or-fail: EEXIST propagates and is how a contender learns the name is taken. */
  async createExclusive(name: string, bytes: Buffer): Promise<void> {
    const file = await open(this.path(name), 'wx', 0o644);
    try {
      await preserveOwner(file, this.owner);
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
    } catch (error) {
      await file.close().catch(() => {});
      await unlink(this.path(name)).catch(() => {});
      throw error;
    }
  }

  /** Rewrite an existing file in place; never creates it, never follows a link. */
  async overwrite(name: string, bytes: Buffer, onTruncated?: () => void): Promise<void> {
    const file = await open(
      this.path(name),
      constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      // O_TRUNC has taken effect only after open succeeds. Callers may tolerate a torn
      // record after a later failure, never after a refused open.
      onTruncated?.();
      if (!(await file.stat()).isFile())
        throw new Error(`refusing non-regular install file: ${name}`);
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
  }

  async remove(name: string): Promise<void> {
    if (await this.entry(name)) {
      // Lock release and stale-tomb removal obey the lock protocol itself.
      if (name !== '.haive-stack-lock' && !name.startsWith('.haive-stack-lock.stale.'))
        await assertStackLease();
      await unlink(this.path(name));
      await this.sync();
    }
  }

  async names(): Promise<string[]> {
    return readdir(`/proc/self/fd/${this.handle.fd}`);
  }
  async removeTemps(): Promise<void> {
    for (const name of await this.names()) {
      if (
        !WRITTEN_NAMES.some((file) => {
          const prefix = `.${file}.`;
          return name.startsWith(prefix) && TEMP_UUID.test(name.slice(prefix.length));
        })
      )
        continue;
      // unlink removes a leftover link itself. Never follow it or recursively remove directories.
      const info = await lstat(this.path(name)).catch((error: unknown) => {
        if (absent(error)) return undefined;
        throw error;
      });
      if (!info || info.isDirectory()) continue;
      await assertStackLease();
      await unlink(this.path(name)).catch((error: unknown) => {
        if (!absent(error)) throw error;
      });
      await this.sync();
    }
  }
  async sync(): Promise<void> {
    await this.handle.sync();
  }
  async close(): Promise<void> {
    await this.handle.close();
  }

  /** Prune only inside a held directory; a linked child is refused, never traversed. */
  async removeTree(name: string): Promise<void> {
    const info = await lstat(this.path(name)).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (!info) return;
    if (!info.isDirectory()) {
      await this.remove(name);
      return;
    }
    const child = await this.child(name);
    try {
      for (const entry of await child.names()) await child.removeTree(entry);
    } finally {
      await child.close();
    }
    await assertStackLease();
    await rmdir(this.path(name));
    await this.sync();
  }
}

export async function inInstall<T>(
  path: string,
  work: (dir: InstallDirectory) => Promise<T>,
): Promise<T> {
  const dir = await InstallDirectory.open(path);
  try {
    return await work(dir);
  } finally {
    await dir.close();
  }
}

export async function inDirectories<T>(
  root: InstallDirectory,
  parts: string[],
  create: boolean,
  work: (dir: InstallDirectory) => Promise<T>,
): Promise<T> {
  if (!parts.length) return work(root);
  const child = await root.child(parts[0]!, create);
  try {
    return await inDirectories(child, parts.slice(1), create, work);
  } finally {
    await child.close();
  }
}
