import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  ensureDirNoFollow,
  fileIdentity,
  openDirNoFollow,
  removeNoFollow,
} from '@haive/shared/fs-safe';

export async function withScratch<T>(parent: string, use: (dir: string) => Promise<T>): Promise<T> {
  const name = `.bench-scratch-${randomBytes(8).toString('hex')}`;
  await ensureDirNoFollow(parent, name, { mode: 0o700 });
  const held = await openDirNoFollow(parent, name);
  try {
    return await use(path.join(parent, name));
  } finally {
    try {
      await removeNoFollow(parent, name, {
        recursive: true,
        expectedDirectory: await fileIdentity(held),
      });
    } finally {
      await held.close();
    }
  }
}
