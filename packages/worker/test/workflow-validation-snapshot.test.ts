import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { TaskCancelledError } from '@haive/shared/step';
import {
  affectedValidationFiles,
  validationSnapshotDigest,
  readValidationSnapshot,
} from '../src/step-engine/steps/workflow/_validation-snapshot.js';

import * as changeReads from '../src/orchestrator/house-rules-dispatch.js';

// Pass-through: behaviour is unchanged unless a test installs a hook.
const fsHooks = vi.hoisted(() => ({
  openCalls: 0,
  onOpen: null as null | (() => void),
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const original = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...original,
    openFileNoFollow: ((...args: Parameters<typeof original.openFileNoFollow>) => {
      fsHooks.openCalls++;
      fsHooks.onOpen?.();
      return original.openFileNoFollow(...args);
    }) as typeof original.openFileNoFollow,
  };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fsHooks.openCalls = 0;
  fsHooks.onOpen = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// The base repository is built once; each test writes to its own copy (testing.md, fixtures).
let seed = '';
beforeAll(async () => {
  seed = await mkdtemp(path.join(tmpdir(), 'haive-validation-snapshot-seed-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: seed, stdio: 'pipe' });
  git('init', '-qb', 'main');
  git('config', 'user.email', 'test@test.local');
  git('config', 'user.name', 'Test');
  await writeFile(path.join(seed, 'app.ts'), 'old');
  await writeFile(path.join(seed, '.gitignore'), 'ignored-output\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'task');
});
afterAll(async () => {
  if (seed) await rm(seed, { recursive: true, force: true });
});

async function checkout() {
  const dir = await mkdtemp(path.join(tmpdir(), 'haive-validation-snapshot-'));
  dirs.push(dir);
  execFileSync('cp', ['-a', `${seed}/.`, dir]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  await writeFile(path.join(dir, 'app.ts'), 'implementation');
  const fake = createFakeDb({ taskSteps: schema.taskSteps });
  fake.insert(schema.taskSteps, {
    taskId: '00000000-0000-4000-8000-000000000001',
    stepId: '01-worktree-setup',
    round: 0,
    output: { worktreePath: dir, baseBranch: 'main' },
  });
  const read = (
    options?: Parameters<typeof readValidationSnapshot>[1],
    extraCtx: { throwIfCancelled?: () => void } = {},
  ) =>
    readValidationSnapshot(
      {
        db: fake.db as unknown as Database,
        taskId: '00000000-0000-4000-8000-000000000001',
        ...extraCtx,
      },
      options,
    );
  return { dir, git, read };
}

describe('the final changes affected since validation', () => {
  it('requires complete bytes to prove unchanged, retaining bounded-prefix validation otherwise', async () => {
    const w = await checkout();
    await writeFile(path.join(w.dir, 'app.ts'), 'abcd');
    expect(
      await w.read({ requireComplete: true, maxFileBytes: 4, maxHashBytes: 0 }),
    ).not.toBeNull();
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdX');
    expect(await w.read({ requireComplete: true, maxFileBytes: 4, maxHashBytes: 0 })).toBeNull();
    expect(await w.read({ maxFileBytes: 4, maxHashBytes: 0 })).not.toBeNull();
  });
  it('sees a same-size edit past the prefix limit in a file within the budget', async () => {
    const w = await checkout();
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdX');
    const before = await w.read({ maxFileBytes: 4 });
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdY');
    expect(affectedValidationFiles(before, (await w.read({ maxFileBytes: 4 }))!)).toEqual([
      'app.ts',
    ]);
  });
  it('reads by prefix past the byte budget, and then cannot prove equality', async () => {
    const w = await checkout();
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdX');
    const options = { maxFileBytes: 4, maxHashBytes: 0 };
    const before = await w.read(options);
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdY');
    expect(affectedValidationFiles(before, (await w.read(options))!)).toEqual([]);
    await writeFile(path.join(w.dir, 'app.ts'), 'abcZY');
    expect(affectedValidationFiles(before, (await w.read(options))!)).toEqual(['app.ts']);
    expect(await w.read({ ...options, requireComplete: true })).toBeNull();
  });
  it('spends one byte budget over the files in sorted order', async () => {
    const w = await checkout();
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdX');
    await writeFile(path.join(w.dir, 'b.ts'), 'abcdX');
    const options = { maxFileBytes: 4, maxHashBytes: 5 };
    const before = await w.read(options);
    await writeFile(path.join(w.dir, 'app.ts'), 'abcdY');
    await writeFile(path.join(w.dir, 'b.ts'), 'abcdY');
    expect(affectedValidationFiles(before, (await w.read(options))!)).toEqual(['app.ts']);
  });
  it('keeps the stored stamp format of a small file', async () => {
    const w = await checkout();
    const stamp = createHash('sha256')
      .update(JSON.stringify(['file', 0]))
      .update(JSON.stringify('implementation'.length))
      .update('implementation')
      .digest('hex');
    expect(await w.read()).toEqual({ 'app.ts': stamp });
  });
  it('cannot prove equality from a nested checkout HEAD alone', async () => {
    const w = await checkout();
    w.git('init', '-q', 'nested');
    await writeFile(path.join(w.dir, 'nested', 'app.ts'), 'nested edits');
    expect(await w.read()).not.toBeNull();
    expect(await w.read({ requireComplete: true })).toBeNull();
  });
  it('does not hide a staged gitlink move behind submodule ignore=all', async () => {
    const w = await checkout();
    w.git('init', '-q', 'nested');
    await writeFile(path.join(w.dir, 'nested', 'app.ts'), 'nested base');
    w.git('-C', 'nested', 'add', '.');
    w.git(
      '-C',
      'nested',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@local',
      'commit',
      '-qm',
      'base',
    );
    await writeFile(
      path.join(w.dir, '.gitmodules'),
      '[submodule "nested"]\n path = nested\n url = ./nested\n',
    );
    w.git('add', '-A');
    w.git('commit', '-qm', 'existing submodule');
    w.git('branch', '-f', 'main', 'HEAD');
    w.git('config', 'submodule.nested.ignore', 'all');
    await writeFile(path.join(w.dir, 'app.ts'), 'pending reviewed changes');
    expect(await w.read({ requireComplete: true })).not.toBeNull();
    const ordinary = await w.read();
    await writeFile(path.join(w.dir, 'nested', 'app.ts'), 'nested changed');
    w.git('-C', 'nested', 'add', '.');
    w.git(
      '-C',
      'nested',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@local',
      'commit',
      '-qm',
      'changed',
    );
    expect(w.git('status', '--porcelain').toString()).not.toContain('nested');
    expect(affectedValidationFiles(ordinary, (await w.read())!)).toContain('nested');
    expect(await w.read({ requireComplete: true })).toBeNull();
    w.git('add', '-A');
    expect(w.git('diff', '--cached', '--raw', '--ignore-submodules=none').toString()).toContain(
      '160000',
    );
    w.git('commit', '-qm', 'recorded gitlink change');
    expect(await w.read({ requireComplete: true })).toBeNull();
  });
  it('includes committed DAG changes and dirty edits without changing the real index', async () => {
    const w = await checkout();
    w.git('add', '-A');
    w.git('commit', '-qm', 'DAG merge');
    const before = await w.read();
    const index = w.git('ls-files', '--stage').toString();
    await writeFile(path.join(w.dir, 'app.test.ts'), 'new test');
    const after = await w.read();
    expect(affectedValidationFiles(before, after!)).toEqual(['app.test.ts']);
    expect(w.git('ls-files', '--stage').toString()).toBe(index);
  });

  it('does not revalidate no edits or ignored test artifacts', async () => {
    const w = await checkout();
    const before = await w.read();
    await writeFile(path.join(w.dir, 'ignored-output'), 'test output');
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual([]);
  });

  it('detects modifications, deletions and a reversion to the original tree', async () => {
    const w = await checkout();
    const before = await w.read();
    await writeFile(path.join(w.dir, 'app.ts'), 'fixer edit');
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual(['app.ts']);
    await unlink(path.join(w.dir, 'app.ts'));
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual(['app.ts']);
    await writeFile(path.join(w.dir, 'app.ts'), 'old');
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual(['app.ts']);
  });

  it('detects executable-bit edits and link target edits without following a link', async () => {
    const w = await checkout();
    await symlink('/outside/one', path.join(w.dir, 'link'));
    const before = await w.read();
    await chmod(path.join(w.dir, 'app.ts'), 0o755);
    await unlink(path.join(w.dir, 'link'));
    await symlink('/outside/two', path.join(w.dir, 'link'));
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual(['app.ts', 'link']);
  });

  it('fingerprints a changed file over 8 MiB', async () => {
    const w = await checkout();
    const file = path.join(w.dir, 'large.bin');
    await writeFile(file, Buffer.alloc(9 * 1024 * 1024, 1));
    const before = await w.read();
    expect(before).not.toBeNull();
    expect(before).toHaveProperty('large.bin');
    await writeFile(file, Buffer.alloc(10 * 1024 * 1024, 1));
    expect(affectedValidationFiles(before, (await w.read())!)).toEqual(['large.bin']);
  });

  it('retries one transient git failure before giving up', async () => {
    const w = await checkout();
    const original = changeReads.readChangedFiles;
    const read = vi
      .spyOn(changeReads, 'readChangedFiles')
      .mockResolvedValueOnce(null)
      .mockImplementation(original);
    expect(await w.read()).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('returns unknown for a failed Git read instead of an empty snapshot', async () => {
    const w = await checkout();
    w.git('branch', '-D', 'main');
    expect(await w.read()).toBeNull();
  });
});

/**
 * A worktree whose change list is faked: cancellation is control flow around the reads, not Git
 * behaviour, so these tests start no Git process. The listed files exist on disk to be read.
 */
async function listedChanges(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'haive-validation-snapshot-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body);
  const changed = vi.spyOn(changeReads, 'readChangedFiles').mockResolvedValue(Object.keys(files));
  const fake = createFakeDb({ taskSteps: schema.taskSteps });
  fake.insert(schema.taskSteps, {
    taskId: '00000000-0000-4000-8000-000000000001',
    stepId: '01-worktree-setup',
    round: 0,
    output: { worktreePath: dir, baseBranch: 'main' },
  });
  const read = (
    options?: Parameters<typeof readValidationSnapshot>[1],
    extraCtx: { throwIfCancelled?: () => void } = {},
  ) =>
    readValidationSnapshot(
      {
        db: fake.db as unknown as Database,
        taskId: '00000000-0000-4000-8000-000000000001',
        ...extraCtx,
      },
      options,
    );
  return { changed, read };
}

describe('cancellation', () => {
  it('rejects before any read when the step is already cancelled', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation' });
    await expect(
      w.read(undefined, {
        throwIfCancelled: () => {
          throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(w.changed).toHaveBeenCalledTimes(0);
  });

  it('stops between files and does not turn the cancel into an unknown snapshot', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation', 'b.ts': 'b', 'c.ts': 'c' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1000);
    fsHooks.onOpen = () => {
      if (fsHooks.openCalls === 1) vi.advanceTimersByTime(1000);
    };
    const settled = await w
      .read(undefined, {
        throwIfCancelled: () => {
          if (controller.signal.aborted) throw new TaskCancelledError();
        },
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    expect(settled).toHaveProperty('error');
    expect((settled as { error: unknown }).error).toBeInstanceOf(TaskCancelledError);
    expect(fsHooks.openCalls).toBe(1);
  });

  it('stops between the chunks of one file', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation' });
    let chunks = 0;
    const stream = changeReads.streamFileNoFollow;
    vi.spyOn(changeReads, 'streamFileNoFollow').mockImplementation(
      (anchor, rel, want, onChunk, options) =>
        stream(
          anchor,
          rel,
          want,
          (chunk) => {
            chunks++;
            onChunk(chunk);
          },
          { ...options, chunkBytes: 2 },
        ),
    );
    await expect(
      w.read(undefined, {
        throwIfCancelled: () => {
          if (chunks > 0) throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(chunks).toBe(1);
  });

  it('checks again before the retry attempt', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation' });
    let calls = 0;
    w.changed.mockResolvedValueOnce(null);
    await expect(
      w.read(undefined, {
        throwIfCancelled: () => {
          if (++calls === 2) throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(w.changed).toHaveBeenCalledTimes(1);
  });

  it('does not swallow a cancel that lands during the last attempt', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation', 'b.ts': 'b' });
    w.changed.mockResolvedValueOnce(null);
    let cancelled = false;
    fsHooks.onOpen = () => {
      cancelled = true;
    };
    await expect(
      w.read(undefined, {
        throwIfCancelled: () => {
          if (cancelled) throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
  });

  it('still reads a snapshot when the context carries no cancel check', async () => {
    const w = await listedChanges({ 'app.ts': 'implementation' });
    expect(await w.read(undefined, {})).toHaveProperty('app.ts');
  });
});

it('snapshot digests bind sorted paths and their content/kind/mode stamps in fixed-size evidence', () => {
  const first = validationSnapshotDigest({ 'b.ts': 'file-stamp', 'a.ts': 'link-stamp' });
  expect(first).toEqual(validationSnapshotDigest({ 'a.ts': 'link-stamp', 'b.ts': 'file-stamp' }));
  expect(first).toMatchObject({
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    incomplete: false,
  });
  const changedSnapshots: Record<string, string>[] = [
    { 'b.ts': 'file-stamp' },
    { 'b.ts': 'file-stamp', 'renamed.ts': 'link-stamp' },
    { 'b.ts': 'file-stamp', 'a.ts': 'different-kind-or-content' },
  ];
  for (const changed of changedSnapshots)
    expect(validationSnapshotDigest(changed)).not.toEqual(first);
  expect(validationSnapshotDigest(null)).toEqual({ sha256: null, incomplete: true });
  expect(validationSnapshotDigest({})).toMatchObject({ incomplete: false });
});
