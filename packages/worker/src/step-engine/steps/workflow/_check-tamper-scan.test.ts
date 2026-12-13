import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gitExec } from '../../../repo/git-exec.js';
import { captureTestImage } from './_fix-test-edits.js';
import { scanCheckTamper } from './_check-tamper-scan.js';

let root: string, fork: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tamper-scan-'));
  await mkdir(join(root, 'tests'));
  await mkdir(join(root, 'build'));
  await gitExec(['init', '-b', 'main'], { cwd: root });
  await gitExec(['config', 'user.email', 'test@example.com'], { cwd: root });
  await gitExec(['config', 'user.name', 'Test'], { cwd: root });
  await writeFile(join(root, 'tests/old.test.ts'), 'test("a", () => {});\ntest("b", () => {});\n');
  await writeFile(join(root, 'tests/existing.test.ts'), 'test.skip("existing", () => {});\n');
  await writeFile(join(root, 'build/a.test.ts'), 'test("a", () => {});');
  await gitExec(['add', '.'], { cwd: root });
  await gitExec(['commit', '-m', 'base'], { cwd: root });
  fork = (await gitExec(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  await gitExec(['switch', '-c', 'task'], { cwd: root });
  await rename(join(root, 'tests/old.test.ts'), join(root, 'tests/new.test.ts'));
  await writeFile(join(root, 'tests/new.test.ts'), 'test("a", () => {});\n');
  await gitExec(['add', '.'], { cwd: root });
  await gitExec(['commit', '-m', 'DAG coder commit'], { cwd: root });
  await writeFile(
    join(root, 'tests/untracked.test.ts'),
    '\ntest.only("new", () => {});\nawait page.waitForTimeout(100);\n',
  );
  await writeFile(join(root, 'build/a.test.ts'), 'test.skip("a", () => {});');
  await writeFile(join(root, 'AGENTS.md'), 'new rules');
  await writeFile(join(root, 'tests/.env.test'), randomBytes(24).toString('hex'));
  await symlink('/etc/passwd', join(root, 'tests/link.test.ts'));
});
afterAll(async () => {
  if (root) await rm(root, { force: true, recursive: true });
});
it('host scan covers committed DAG change, untracked first-pass work and rename endpoints, refusing secret/link bytes', async () => {
  const image = await captureTestImage(root, '');
  const result = await scanCheckTamper(root, fork, image);
  expect(result).toMatchObject({ state: 'scanned', forkPoint: fork, unavailable: 3 });
  expect(result.flags).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: 'tests/old.test.ts', class: 'deleted-test' }),
      expect.objectContaining({ file: 'tests/untracked.test.ts', line: 2, class: 'skip-focus' }),
      expect.objectContaining({ file: 'tests/untracked.test.ts', line: 3, class: 'fixed-wait' }),
      expect.objectContaining({ file: 'AGENTS.md', class: 'check-definition' }),
    ]),
  );
  expect(result.flags.some((f) => f.file === 'tests/existing.test.ts')).toBe(false);
  const bounded = await scanCheckTamper(root, fork, image, undefined, { flags: 1, files: 1 });
  expect(bounded.flags).toHaveLength(1);
  expect(bounded.unavailable).toBeGreaterThan(0);
  const cut = await scanCheckTamper(root, fork, image, undefined, { flags: 1 });
  expect(cut.omitted).toBe(result.flags.length - 1);
  const bytes = await scanCheckTamper(root, fork, image, undefined, { bytes: 1 });
  expect(bytes.unavailable).toBeGreaterThan(result.unavailable!);
  expect(bytes.flags).toContainEqual(
    expect.objectContaining({ file: 'AGENTS.md', class: 'check-definition' }),
  );
});
it('unknown fork or capture never reports a clean scan', async () => {
  const image = await captureTestImage(root, '');
  expect(await scanCheckTamper(root, null, image)).toMatchObject({ state: 'unknown' });
  expect(await scanCheckTamper(root, fork, { state: 'not captured' })).toMatchObject({
    state: 'unknown',
  });
  expect(await scanCheckTamper(root, '0'.repeat(40), image)).toMatchObject({ state: 'unknown' });
});

it('a tracked test omitted by the image walk is unavailable, never deleted', async () => {
  const result = await scanCheckTamper(root, fork, await captureTestImage(root, ''));
  expect(result.flags.filter((f) => f.file === 'build/a.test.ts')).toEqual([]);
  expect(result.unavailable).toBe(3);
});
