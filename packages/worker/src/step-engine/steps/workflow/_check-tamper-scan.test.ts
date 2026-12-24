import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, rename, symlink, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as git from '../../../repo/git-exec.js';
import * as blobs from '../../../repo/git-blobs.js';
import { gitExec } from '../../../repo/git-exec.js';
import { captureTestImage } from './_fix-test-edits.js';
import { scanCheckTamper } from './_check-tamper-scan.js';

let root: string, fork: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tamper-scan-'));
  await mkdir(join(root, 'tests'));
  await mkdir(join(root, 'build'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/Button.cy.tsx'), 'it("button", f);');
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
  await writeFile(join(root, 'src/Button.cy.tsx'), 'it.only("button", f); cy.wait(100);');
  await writeFile(join(root, 'vite.config.ts'), 'export default { test: { retry: 3 } };');
  await writeFile(join(root, 'tests/.env.test'), randomBytes(24).toString('hex'));
  await symlink('/etc/passwd', join(root, 'tests/link.test.ts'));
});
afterAll(async () => {
  if (root) await rm(root, { force: true, recursive: true });
});
it('host scan covers committed DAG change, untracked first-pass work and rename endpoints, refusing secret/link bytes', async () => {
  const image = await captureTestImage(root, '');
  const result = await scanCheckTamper(root, fork, image);
  expect(image.files).toContainEqual(
    expect.objectContaining({ path: 'vite.config.ts', status: 'available' }),
  );
  expect(result.flags.filter((f) => f.file === 'vite.config.ts')).toMatchObject([
    { class: 'retries', setting: '3' },
  ]);
  expect(result.flags.filter((f) => f.file === 'vite.config.ts')).toHaveLength(1);
  expect(result).toMatchObject({ state: 'scanned', forkPoint: fork, unavailable: 3 });
  expect(result.flags).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: 'tests/old.test.ts', class: 'deleted-test' }),
      expect.objectContaining({ file: 'tests/untracked.test.ts', line: 2, class: 'skip-focus' }),
      expect.objectContaining({ file: 'tests/untracked.test.ts', line: 3, class: 'fixed-wait' }),
      expect.objectContaining({ file: 'AGENTS.md', class: 'check-definition' }),
      expect.objectContaining({ file: 'vite.config.ts', class: 'retries', setting: '3' }),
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

it('D5 uses one blob batch and a candidate-only ls-tree', async () => {
  const spy = vi.spyOn(git, 'gitRun');
  try {
    await scanCheckTamper(root, fork, await captureTestImage(root, ''));
    expect(spy.mock.calls.filter(([, args]) => args.includes('cat-file'))).toHaveLength(1);
    const listing = spy.mock.calls.find(([, args]) => args.includes('ls-tree'))![1];
    expect(listing).toContain('--');
    expect(listing).toContain(':(literal)tests/old.test.ts');
  } finally {
    spy.mockRestore();
  }
});
it('D5 exhausted total deadline is unknown with a reason, never partial clean', async () => {
  expect(
    await scanCheckTamper(root, fork, await captureTestImage(root, ''), undefined, {
      deadlineMs: 0,
    }),
  ).toMatchObject({ state: 'unknown', reason: expect.stringContaining('deadline'), flags: [] });
});

it('D5 the batch shares the total deadline with earlier git reads', async () => {
  const image = await captureTestImage(root, '');
  const realRun = git.gitRun;
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const runner = vi.spyOn(git, 'gitRun').mockImplementation(async (cwd, args, env, io) => {
    // Real git exercises its batch protocol; the fake clock alone consumes the scan budget.
    const result = await realRun(cwd, args, env, { ...io, timeout: 10_000 });
    now += 6000;
    return result;
  });
  try {
    const result = await scanCheckTamper(root, fork, image);
    expect(result).toMatchObject({
      state: 'unknown',
      flags: [],
      reason: expect.stringContaining('deadline'),
    });
    const batch = runner.mock.calls.find(([, args]) => args.includes('cat-file'))!;
    expect(batch[3]?.timeout).toBe(2000);
  } finally {
    runner.mockRestore();
    clock.mockRestore();
  }
});

it('R6 captures and scans Cypress focus, wait and deletion outside test directories', async () => {
  const image = await captureTestImage(root, '');
  expect(image.files).toContainEqual(
    expect.objectContaining({ path: 'src/Button.cy.tsx', status: 'available' }),
  );
  const result = await scanCheckTamper(root, fork, image);
  expect(result.flags.filter((f) => f.file === 'src/Button.cy.tsx')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ class: 'skip-focus' }),
      expect.objectContaining({ class: 'fixed-wait' }),
    ]),
  );
  const copy = await mkdtemp(join(tmpdir(), 'tamper-cypress-'));
  try {
    await cp(root, copy, { recursive: true });
    await rm(join(copy, 'src/Button.cy.tsx'));
    const deleted = await scanCheckTamper(copy, fork, await captureTestImage(copy, ''));
    expect(deleted.flags).toContainEqual(
      expect.objectContaining({ file: 'src/Button.cy.tsx', class: 'deleted-test' }),
    );
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

it.each([
  ['UTF-16', Buffer.from('test body', 'utf16le')],
  ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0xff])],
])(
  'R6 %s bytes retain deletion/config identity flags and count unavailable paths',
  async (_, bytes) => {
    const deletedPath = 'tests/ExampleTests.cs';
    const configPath = 'eslint.config.js';
    const deletedOid = 'a'.repeat(40);
    const configOid = 'b'.repeat(40);
    const runner = vi.spyOn(git, 'gitRun').mockImplementation(async (_cwd, args) => ({
      code: 0,
      stderr: '',
      stdout: args.includes('diff')
        ? `D\0${deletedPath}\0M\0${configPath}\0`
        : args.includes('ls-tree')
          ? `100644 blob ${deletedOid} ${bytes.length}\t${deletedPath}\0` +
            `100644 blob ${configOid} 3\t${configPath}\0`
          : '',
    }));
    const reader = vi.spyOn(blobs, 'readGitBlobs').mockResolvedValue(
      new Map([
        [deletedOid, bytes],
        [configOid, Buffer.from('old')],
      ]),
    );
    try {
      const result = await scanCheckTamper('/unused', fork, {
        state: 'captured',
        files: [
          {
            path: configPath,
            status: 'available',
            size: bytes.length,
            base64: bytes.toString('base64'),
          },
        ],
      });
      expect(result).toMatchObject({ state: 'scanned', unavailable: 2 });
      expect(result.flags).toEqual([
        expect.objectContaining({ file: configPath, class: 'check-definition' }),
        expect.objectContaining({ file: deletedPath, class: 'deleted-test' }),
      ]);
    } finally {
      reader.mockRestore();
      runner.mockRestore();
    }
  },
);

it.each(['working', 'fork'])(
  'a modified test file unreadable on the %s side is not a deletion and counts unavailable',
  async (side) => {
    const path = 'tests/ExampleTests.cs';
    const oid = 'a'.repeat(40);
    const unreadable = Buffer.from('test body', 'utf16le');
    const readable = Buffer.from('[Fact] void A() {}');
    const old = side === 'fork' ? unreadable : readable;
    const next = side === 'working' ? unreadable : readable;
    const runner = vi.spyOn(git, 'gitRun').mockImplementation(async (_cwd, args) => ({
      code: 0,
      stderr: '',
      stdout: args.includes('diff')
        ? `M\0${path}\0`
        : args.includes('ls-tree')
          ? `100644 blob ${oid} ${old.length}\t${path}\0`
          : '',
    }));
    const reader = vi.spyOn(blobs, 'readGitBlobs').mockResolvedValue(new Map([[oid, old]]));
    try {
      const result = await scanCheckTamper('/unused', fork, {
        state: 'captured',
        files: [{ path, status: 'available', size: next.length, base64: next.toString('base64') }],
      });
      expect(result).toMatchObject({ state: 'scanned', unavailable: 1 });
      expect(result.flags.filter((f) => f.class === 'deleted-test')).toEqual([]);
    } finally {
      reader.mockRestore();
      runner.mockRestore();
    }
  },
);
