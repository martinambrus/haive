import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { randomUuid } from './random-uuid';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('randomUuid', () => {
  it('builds a v4 id when the origin is not secure and randomUUID is missing', () => {
    const insecure = { getRandomValues: crypto.getRandomValues.bind(crypto) } as Crypto;
    const ids = new Set(Array.from({ length: 64 }, () => randomUuid(insecure)));
    expect(ids.size).toBe(64);
    for (const id of ids) expect(id).toMatch(V4);
  });

  it('sets the version and variant bits whatever the random bytes are', () => {
    for (const fill of [0x00, 0xff]) {
      const fixed = {
        getRandomValues: <T extends ArrayBufferView | null>(array: T) => {
          (array as unknown as Uint8Array).fill(fill);
          return array;
        },
      } as Crypto;
      expect(randomUuid(fixed)).toMatch(V4);
    }
  });

  it('uses randomUUID where the browser defines it', () => {
    const secure = { getRandomValues: () => null, randomUUID: () => 'native-id' };
    expect(randomUuid(secure as unknown as Crypto)).toBe('native-id');
  });
});

// The browser code runs on whatever origin the install is reached at.
it('no browser source calls crypto.randomUUID directly', async () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const roots = ['packages/web/src', 'packages/web-kit/src', 'modules'];
  const scanned: string[] = [];
  const offenders: string[] = [];
  for (const root of roots) {
    const dir = path.join(repo, root);
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name))
        continue;
      const file = path.relative(repo, path.join(entry.parentPath, entry.name));
      if (root === 'modules' && !/^modules\/[^/]+\/src\/(web|dashboard)\//.test(file)) continue;
      scanned.push(file);
      if (/crypto\s*\??\.\s*randomUUID\s*\(/.test(await readFile(path.join(repo, file), 'utf8')))
        offenders.push(file);
    }
  }
  // The walk must reach the steer viewer, or it proves nothing.
  expect(scanned).toContain('packages/web/src/components/terminal/CliStreamViewer.tsx');
  expect(offenders).toEqual([]);
});
