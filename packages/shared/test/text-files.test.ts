import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BINARY_EXTENSIONS = new Set(['.ico', '.png']);

function nulOffenders(root: string): string[] {
  // The default 1 MiB output buffer would fail with ENOBUFS once the tracked tree grows.
  const maxBuffer = 64 * 1024 * 1024;
  const listing = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
  });
  const attributes = execFileSync('git', ['check-attr', '-z', '--stdin', 'text'], {
    cwd: root,
    maxBuffer,
    input: listing,
    encoding: 'utf8',
  }).split('\0');
  const binary = new Set<string>();
  for (let i = 0; i + 2 < attributes.length; i += 3) {
    // `-text` and the `binary` macro both leave the text attribute unset.
    if (attributes[i + 2] === 'unset') binary.add(attributes[i]!);
  }
  const offenders: string[] = [];
  for (const rel of listing.split('\0')) {
    if (!rel || binary.has(rel) || BINARY_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
    const abs = path.join(root, rel);
    if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = readFileSync(abs);
    const at = bytes.indexOf(0);
    if (at === -1) continue;
    offenders.push(`${rel}:${bytes.subarray(0, at).toString('utf8').split('\n').length}`);
  }
  return offenders;
}

describe('tracked text files', () => {
  // grep reads a file holding a NUL byte as binary, and ripgrep skips it without a word.
  // It reads every tracked file, which can outlast the 5 s default on a cold page cache.
  it('hold no NUL byte', () => {
    expect(nulOffenders(REPO_ROOT)).toEqual([]);
  }, 20_000);

  it('skips files with the text attribute unset while still flagging text outside the glob', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'text-files-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      writeFileSync(
        path.join(root, '.gitattributes'),
        readFileSync(path.join(REPO_ROOT, '.gitattributes')),
      );
      const pack = 'benchmarks/packs/example';
      mkdirSync(path.join(root, pack, 'objects/sha256'), { recursive: true });
      for (const rel of [`${pack}/objects/sha256/payload`, `${pack}/notes.txt`, 'image.png']) {
        writeFileSync(path.join(root, rel), Buffer.from('first\nsecond\0byte'));
      }
      execFileSync('git', ['add', '.'], { cwd: root });
      expect(nulOffenders(root)).toEqual([`${pack}/notes.txt:2`]);
      const attrs = execFileSync(
        'git',
        ['check-attr', 'binary', 'diff', 'merge', 'text', '--', `${pack}/objects/sha256/payload`],
        { cwd: root, encoding: 'utf8' },
      );
      // No line-ending conversion, but diffs stay on so pack corrections remain reviewable.
      expect(attrs).toContain(': text: unset');
      expect(attrs).toContain(': diff: unspecified');
      expect(attrs).toContain(': merge: unspecified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
