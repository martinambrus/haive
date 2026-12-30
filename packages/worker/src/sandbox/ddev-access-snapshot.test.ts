import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accessSnapshotProgram,
  parseAccessSnapshotResult,
  snapshotAccessScript,
} from './ddev-access-snapshot.js';

const exec = promisify(execFile);
let root: string;
let snapshots: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'ddev-access-snapshot-'));
  snapshots = path.join(root, '.ddev/db_snapshots');
  await mkdir(snapshots, { recursive: true });
  await mkdir(path.join(root, 'bin'));
  await writeFile(
    path.join(root, 'bin/ddev'),
    `#!${process.execPath}\n` +
      String.raw`
const fs = require('node:fs/promises');
async function main() {
  const args = process.argv.slice(2);
  const name = args.find(a => a.startsWith('--name=')).slice(7);
  const directory = '.ddev/db_snapshots';
  if (args.includes('--cleanup')) {
    for (const file of await fs.readdir(directory)) if (file === name + '-postgres_17.zst') await fs.rm(directory + '/' + file, { recursive: true });
    return;
  }
  // DDEV refuses a prefix collision with exit zero and writes nothing.
  if ((await fs.readdir(directory)).some(file => file.startsWith(name + '-'))) return;
  await fs.writeFile('snapshot-started', '');
  await new Promise(resolve => setTimeout(resolve, 200));
  await fs.writeFile(directory + '/' + name + '-postgres_17.zst', process.env.EMPTY ? '' : 'database', { flag: 'wx', mode: process.env.WRITE_ONLY ? 0o200 : 0o600 });
  if (process.env.FAIL_SNAPSHOT) process.exitCode = 1;
}
main().catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
`,
    { mode: 0o755 },
  );
  env = { ...process.env, PATH: path.join(root, 'bin') + ':' + process.env.PATH };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function snapshot(extra: NodeJS.ProcessEnv = {}, key = 'task') {
  const { stdout } = await exec(
    'flock',
    ['--exclusive', path.join(root, 'lock'), process.execPath, '-e', accessSnapshotProgram(key)],
    { cwd: root, env: { ...env, ...extra }, timeout: 10_000 },
  );
  return parseAccessSnapshotResult(key, stdout);
}

describe('runner snapshot permissions', () => {
  it('runs the script serialized by tsx in a standalone Node process', async () => {
    // Vitest transforms functions differently from the worker started by tsx.
    const { stdout: script } = await exec(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "import { snapshotAccessScript } from './src/sandbox/ddev-access-snapshot.ts'; process.stdout.write(snapshotAccessScript);",
    ]);
    const probe =
      script +
      "\nprocess.stdout.write(String(readable(require('node:fs').lstatSync('.ddev/db_snapshots'), true)));";
    const { stdout } = await exec(process.execPath, ['-e', probe], { cwd: root });
    expect(stdout).toBe('true');
  });

  it.each([
    [0, 81, 0o040, false, true],
    [0, 82, 0o050, true, true],
    [0, 82, 0o040, true, false],
    [0, 81, 0o004, false, false],
    [1000, 81, 0o044, false, false],
    [0, 83, 0o040, false, false],
    [0, 1000, 0o040, false, true],
  ] as const)('checks %i:%i mode %i (directory %s)', (uid, gid, mode, directory, expected) => {
    const readable = runInNewContext(snapshotAccessScript + '\nreadable', {
      process: { getuid: () => 1000, getgid: () => 1000, getgroups: () => [81, 82] },
    });
    expect(readable({ uid, gid, mode }, directory)).toBe(expected);
  });
});

describe('atomic access snapshot transaction', () => {
  it('selects a different slot after a concurrent predecessor completes and keeps its backup until restoration', async () => {
    const first = snapshot();
    // Start the second before the first has created its snapshot: selecting on
    // the host before flock would pick the same empty slot for both callers.
    for (let attempts = 0; ; attempts++) {
      try {
        await access(path.join(root, 'snapshot-started'));
        break;
      } catch {
        if (attempts === 100) throw new Error('First snapshot did not start');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = snapshot();
    expect(await first).toEqual({ next: 'haive-access-task-0', previous: null });
    expect(await second).toEqual({ next: 'haive-access-task-1', previous: 'haive-access-task-0' });
    expect((await readdir(snapshots)).sort()).toEqual([
      'haive-access-task-0-postgres_17.zst',
      'haive-access-task-1-postgres_17.zst',
    ]);
  });

  it('keeps the previous nonempty slot if rotation fails beside a newer empty file', async () => {
    const valid = path.join(snapshots, 'haive-access-task-0-postgres_17.zst');
    await writeFile(valid, 'data');
    await utimes(valid, 1, 1);
    await writeFile(path.join(snapshots, 'haive-access-task-1-postgres_17.zst'), '');
    await expect(snapshot({ FAIL_SNAPSHOT: '1' })).rejects.toThrow();
    await expect(access(valid)).resolves.toBeUndefined();
  });

  it('creates a base snapshot after an interrupted Keep despite prefix refusal', async () => {
    const leftover =
      'haive-access-pending-task-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a-postgres_17.zst';
    const other = leftover.replace('task-live-', 'other-live-');
    await writeFile(path.join(snapshots, other), 'other');
    await writeFile(path.join(snapshots, leftover), 'interrupted');
    expect(await snapshot()).toEqual({ next: 'haive-access-task-0', previous: null });
    const promoted = 'haive-access-task-0-postgres_17.zst';
    expect((await readdir(snapshots)).sort()).toEqual([other, promoted]);
    expect(await readFile(path.join(snapshots, promoted), 'utf8')).toBe('database');
  });

  it('leaves an interrupted copy provisional and retains the previous completed recovery point', async () => {
    await snapshot();
    await expect(snapshot({ FAIL_SNAPSHOT: '1' })).rejects.toThrow();
    expect((await readdir(snapshots)).sort()).toEqual([
      'haive-access-pending-task-postgres_17.zst',
      'haive-access-task-0-postgres_17.zst',
    ]);
    expect(await snapshot()).toEqual({
      next: 'haive-access-task-1',
      previous: 'haive-access-task-0',
    });
    expect((await readdir(snapshots)).sort()).toEqual([
      'haive-access-task-0-postgres_17.zst',
      'haive-access-task-1-postgres_17.zst',
    ]);
  });

  it('prunes obsolete legacy copies while preserving unrelated backups and the newest recovery point', async () => {
    await writeFile(path.join(snapshots, 'haive-access-task-100-postgres_17.zst'), 'old');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(path.join(snapshots, 'haive-access-task-200-postgres_17.zst'), 'new');
    await writeFile(path.join(snapshots, 'haive-import-task-postgres_17.zst'), 'import');
    await writeFile(path.join(snapshots, 'haive-access-other-0-postgres_17.zst'), 'other');
    expect(await snapshot()).toEqual({
      next: 'haive-access-task-0',
      previous: 'haive-access-task-200',
    });
    expect((await readdir(snapshots)).sort()).toEqual([
      'haive-access-other-0-postgres_17.zst',
      'haive-access-task-0-postgres_17.zst',
      'haive-access-task-200-postgres_17.zst',
      'haive-import-task-postgres_17.zst',
    ]);
  });

  it('rejects transaction metadata that could target another task or an arbitrary snapshot', () => {
    for (const next of ['haive-access-other-0', 'haive-import-task', 'haive-access-task-3']) {
      expect(() =>
        parseAccessSnapshotResult(
          'task',
          'HAIVE_ACCESS_SNAPSHOT=' + JSON.stringify({ next, previous: null }),
        ),
      ).toThrow();
    }
    expect(() => parseAccessSnapshotResult('task', 'missing metadata')).toThrow();
  });
});

it('leaves a write-only snapshot provisional despite a successful command', async () => {
  await expect(snapshot({ WRITE_ONLY: '1' })).rejects.toThrow();
  expect(await readdir(snapshots)).toEqual(['haive-access-pending-task-postgres_17.zst']);
});

it('keeps a readable slot as the previous backup over a newer one ddev cannot read', async () => {
  const readable = path.join(snapshots, 'haive-access-task-0-postgres_17.zst');
  await writeFile(readable, 'data');
  await utimes(readable, 1, 1);
  await writeFile(path.join(snapshots, 'haive-access-task-1-postgres_17.zst'), 'data', {
    mode: 0o200,
  });
  expect(await snapshot()).toMatchObject({
    previous: 'haive-access-task-0',
    next: 'haive-access-task-1',
  });
  await expect(access(readable)).resolves.toBeUndefined();
});

it('rejects a zero-byte snapshot despite a successful command', async () => {
  await expect(snapshot({ EMPTY: '1' })).rejects.toThrow();
});
it('rotates only the new slots while the rejected backup stays in place', async () => {
  const key = 'task-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a';
  const original = 'haive-access-task-0-postgres_17.zst';
  await writeFile(path.join(snapshots, original), 'original');
  await writeFile(path.join(snapshots, 'haive-access-task-1-postgres_17.zst'), 'other');
  for (const slot of [0, 1, 0])
    expect((await snapshot({}, key)).next).toBe('haive-access-' + key + '-' + slot);
  expect(await readdir(snapshots)).toContain(original);
});
