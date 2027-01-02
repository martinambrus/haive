import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it, expect } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { addWorktreeSubmodule } from '../../test/support/submodule-worktree.js';
import { pruneWorktreesBeforeAdd } from './git-workspace.js';
import { WORKTREE_SUBDIR } from './worktree-paths.js';
import { removeTaskWorktree, removeWorktreeDir } from './worktree-remove.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}
async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** A repo on `main` with one commit plus a linked worktree at .haive/worktrees/feat,
 *  mirroring 01-worktree-setup's layout. */
async function setupRepoWithWorktree(): Promise<{ root: string; wt: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'wt-root-'));
  await git(root, ['init', '-b', 'main']);
  await writeFile(path.join(root, 'f.txt'), 'one\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-m', 'one']);
  const wt = path.join(root, '.haive', 'worktrees', 'feat');
  await git(root, ['worktree', 'add', '-b', 'feat', wt, 'main']);
  return { root, wt };
}

describe('removeWorktreeDir', () => {
  it('removes a live worktree and clears the admin entry', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      expect((await git(root, ['worktree', 'list'])).trim().split('\n')).toHaveLength(2);
      const res = await removeWorktreeDir(root, wt);
      // `git worktree remove --force` is no longer used: the anchored walk deletes the tree and
      // `git worktree prune` clears the admin entry, which is the only thing `remove` added.
      expect(res).toEqual({ removed: true, worktreePath: wt, method: 'rmdir' });
      expect(await exists(wt)).toBe(false);
      // The parent's .git/worktrees admin entry is gone too (back to one worktree).
      expect((await git(root, ['worktree', 'list'])).trim().split('\n')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to rm when the parent .git is gone (orphaned worktree)', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      // Simulate a repo reset: drop the parent .git so the linked worktree dangles
      // and `git worktree remove` can no longer resolve it.
      await rm(path.join(root, '.git'), { recursive: true, force: true });
      expect(await exists(wt)).toBe(true);
      const res = await removeWorktreeDir(root, wt);
      expect(res.removed).toBe(true);
      expect(res.method).toBe('rmdir');
      expect(await exists(wt)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rm-only path when no parent repo root is known', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const res = await removeWorktreeDir(null, wt);
      expect(res).toMatchObject({ removed: true, method: 'rmdir' });
      expect(await exists(wt)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Task 82949225: a sandbox agent rewrote the gitfile to its container-side path, so
  // `git worktree remove` died with "is not a .git file" and the worktree survived.
  it('repairs a gitfile poisoned with a container path, then removes it', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      await writeFile(
        path.join(wt, '.git'),
        'gitdir: /haive/workdir/.git/worktrees/feat\n',
        'utf8',
      );
      const res = await removeWorktreeDir(root, wt);
      expect(res.removed).toBe(true);
      expect(res.method).toBe('rmdir');
      expect(await exists(wt)).toBe(false);
      expect((await git(root, ['worktree', 'list'])).trim().split('\n')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Step 12 keys its (loud) failure on removed === false, so an unremovable worktree must report
  // failure rather than claim success. The path validation is what produces that now — and it is
  // also what stops a `tasks.worktree_path` row aiming a RECURSIVE DELETE at the repository root.
  it('reports removed:false with an error for a path that is not a worktree', async () => {
    const { root } = await setupRepoWithWorktree();
    try {
      const res = await removeWorktreeDir(root, root);
      expect(res.removed).toBe(false);
      expect(res.method).toBeNull();
      expect(res.error).toContain(WORKTREE_SUBDIR);
      // The repository root and its contents are untouched.
      expect(await exists(path.join(root, 'f.txt'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // This case used to assert FAILURE: `chmod -R u+w` on the worktree could not fix a read-only
  // PARENT, so unlinking the worktree's own directory entry stayed impossible. `repairPermissions`
  // grants u+rwx on whichever directory refuses the operation — parents included — so it succeeds
  // now. Unprivileged only: root ignores DAC.
  it.skipIf(process.getuid?.() === 0)(
    'repairs a read-only parent directory and still removes the worktree',
    async () => {
      const { root, wt } = await setupRepoWithWorktree();
      const parentOfWt = path.dirname(wt);
      try {
        await chmod(parentOfWt, 0o555);
        const res = await removeWorktreeDir(root, wt);
        expect(res.removed).toBe(true);
        expect(await exists(wt)).toBe(false);
      } finally {
        await chmod(parentOfWt, 0o755).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  // Drupal ships sites/default at 0555. Root ignores DAC, so this only exercises the
  // chmod fallback when the suite runs unprivileged — as the worker does (USER node).
  it.skipIf(process.getuid?.() === 0)(
    'removes a worktree containing a 0555 directory',
    async () => {
      const { root, wt } = await setupRepoWithWorktree();
      try {
        const locked = path.join(wt, 'sites', 'default');
        await mkdir(locked, { recursive: true });
        await writeFile(path.join(locked, 'settings.php'), '<?php\n', 'utf8');
        await chmod(locked, 0o555);

        const res = await removeWorktreeDir(root, wt);
        expect(res.removed).toBe(true);
        expect(await exists(wt)).toBe(false);
      } finally {
        await exec('chmod', ['-R', 'u+w', root]).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

/** db stub: the task row carries the durable columns, the repositories row the repo
 *  root, and the 01-worktree-setup step row whatever `stepOutput` says (null models a
 *  Retry cascade having wiped it). */
function mkDb(
  task: { worktreePath: string | null; worktreeBranch: string | null },
  storagePath: string,
  stepOutput: unknown = null,
  /** Row findWorktreePathClaimant should see: another live task on the same worktree. */
  sharer: { id: string; title: string; status: string } | null = null,
  stepStatus = 'done',
): Database {
  // The two findFirst calls read the task itself, then (via
  // findWorktreePathClaimant) any other live task pointing at the same path.
  let taskCalls = 0;
  return {
    query: {
      taskEvents: { findFirst: async () => undefined },
      tasks: {
        findMany: async () => [],
        findFirst: async () => {
          taskCalls += 1;
          return taskCalls === 1 ? { repositoryId: 'r1', ...task } : (sharer ?? undefined);
        },
      },
      repositories: { findFirst: async () => ({ storagePath }) },
    },
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => Promise.resolve([{ output: stepOutput, status: stepStatus }]),
          }),
        }),
      }),
    }),
  } as unknown as Database;
}

async function branchExists(root: string, branch: string): Promise<boolean> {
  try {
    await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

describe('removeTaskWorktree', () => {
  // The task-27706aba leak: Retry cascaded over 01-worktree-setup and nulled its
  // output, so the reaper could no longer find the worktree it had created.
  it('removes the worktree from the task row even when the step output was reset', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root, null);
      const res = await removeTaskWorktree(db, 'task1');
      expect(res.removed).toBe(true);
      expect(await exists(wt)).toBe(false);
      // 'feat' has no commits of its own, so the safe delete succeeds.
      expect(res.branchDeleted).toBe(true);
      expect(await branchExists(root, 'feat')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // G1: a Skipped 01 leaves its output null and the columns set; the recorded tree is still on disk
  // and still the reaper's to remove.
  it('G1 removes the recorded worktree after 01 was skipped', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root, null, null, 'skipped');
      const res = await removeTaskWorktree(db, 'task1');
      expect(res.removed).toBe(true);
      expect(await exists(wt)).toBe(false);
      expect(await branchExists(root, 'feat')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to the step output for tasks predating the columns', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: null, worktreeBranch: null }, root, {
        mode: 'worktree',
        worktreePath: wt,
        branchName: 'feat',
      });
      const res = await removeTaskWorktree(db, 'task1');
      expect(res.removed).toBe(true);
      expect(await exists(wt)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps an unmerged branch: cancel must not destroy committed work', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      await writeFile(path.join(wt, 'work.txt'), 'wip\n', 'utf8');
      await git(wt, ['add', '-A']);
      await git(wt, ['commit', '-m', 'work on the feature branch']);

      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root, null);
      const res = await removeTaskWorktree(db, 'task1');
      expect(res.removed).toBe(true);
      expect(res.branchDeleted).toBe(false);
      expect(await branchExists(root, 'feat')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Tasks handed the same branch name share ONE worktree directory (worktreeDirName maps
  // a branch to exactly one path), so cancelling one must not delete the other's tree.
  it('leaves the worktree alone when another live task is still using it', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root, null, {
        id: 'task2',
        title: 'Other task',
        status: 'waiting_user',
      });
      const res = await removeTaskWorktree(db, 'task1');
      expect(res).toMatchObject({ removed: false, worktreePath: wt, branchDeleted: false });
      expect(await exists(wt)).toBe(true);
      expect(await branchExists(root, 'feat')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the worktree when a live sharer recorded its path only in setup', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const fake = createFakeDb({
        tasks: schema.tasks,
        taskSteps: schema.taskSteps,
        taskEvents: schema.taskEvents,
      });
      const taskId = randomUUID();
      const sharer = randomUUID();
      fake.insert(schema.tasks, { id: taskId, status: 'cancelled', worktreePath: wt });
      fake.insert(schema.tasks, { id: sharer, status: 'running', worktreePath: null });
      fake.insert(schema.taskSteps, {
        taskId: sharer,
        stepId: '01-worktree-setup',
        round: 0,
        status: 'done',
        output: { worktreePath: wt },
      });
      const res = await removeTaskWorktree(fake.db as unknown as Database, taskId);
      expect(res).toMatchObject({ removed: false, worktreePath: wt, branchDeleted: false });
      expect(await exists(wt)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('no-ops when neither the task row nor the step output names a worktree', async () => {
    const { root } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: null, worktreeBranch: null }, root, null);
      const res = await removeTaskWorktree(db, 'task1');
      expect(res).toMatchObject({ removed: false, worktreePath: null, method: null });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('removeTaskWorktree and submodule history', () => {
  it('checks an in-tree repository listed only in the gitfile-less checkout index', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const child = path.join(wt, 'mod');
      await git(wt, ['init', '-b', 'main', child]);
      await git(child, ['remote', 'add', 'origin', root]);
      await git(child, ['commit', '--allow-empty', '-m', 'local only']);
      const sha = (await git(child, ['rev-parse', 'HEAD'])).trim();
      await git(wt, ['update-index', '--add', '--cacheinfo', '160000', sha, 'mod']);
      expect(await git(root, ['ls-files', 'mod'])).toBe('');
      await rm(path.join(wt, '.git'));
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
      expect(await removeTaskWorktree(db, 'task1')).toMatchObject({
        removed: false,
        cause: 'submodule_history',
      });
      await pruneWorktreesBeforeAdd(root);
      expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain(
        'locked submodule_history',
      );
      expect(await git(child, ['cat-file', '-t', sha])).toBe('commit\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['gitfile', 'directory'] as const)(
    'locks unpushed history after losing the %s',
    async (lost) => {
      const { root, wt } = await setupRepoWithWorktree();
      const sub = await addWorktreeSubmodule(wt, 'unpushed');
      try {
        const admin = (await git(path.join(wt, 'mod'), ['rev-parse', '--absolute-git-dir'])).trim();
        await rm(lost === 'gitfile' ? path.join(wt, '.git') : wt, { recursive: true });
        const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
        const result = await removeTaskWorktree(db, 'task1');
        await git(root, ['worktree', 'prune']);
        expect.soft(result).toMatchObject({ removed: false, branchDeleted: false });
        expect.soft(await exists(wt)).toBe(lost === 'gitfile');
        expect
          .soft(await git(root, ['worktree', 'list', '--porcelain']))
          .toContain('locked submodule_history');
        expect(
          await git(root, [`--git-dir=${admin}`, '--work-tree=.', 'cat-file', '-t', sub.sha]),
        ).toBe('commit\n');
      } finally {
        await sub.cleanup();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['missing', 'restored'] as const)(
    'releases its history lock after a push with the gitfile %s',
    async (gitfile) => {
      const { root, wt } = await setupRepoWithWorktree();
      const sub = await addWorktreeSubmodule(wt, 'unpushed');
      try {
        const remove = () =>
          removeTaskWorktree(mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root), 'task1');
        await rm(path.join(wt, '.git'));
        expect(await remove()).toMatchObject({ cause: 'submodule_history' });
        if (gitfile === 'restored') await git(root, ['worktree', 'repair']);
        expect(await exists(path.join(wt, '.git'))).toBe(gitfile === 'restored');
        await pruneWorktreesBeforeAdd(root);
        expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain(
          'locked submodule_history',
        );
        await git(path.join(wt, 'mod'), ['push', 'origin', 'HEAD:refs/heads/saved']);
        expect(await remove()).toMatchObject({ removed: true });
        expect(await exists(wt)).toBe(false);
        expect(await git(root, ['worktree', 'list', '--porcelain'])).not.toContain(wt);
      } finally {
        await sub.cleanup();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('leaves a user lock alone during a sweep and a removal', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const sentinel = 'private submodule_history sentinel';
      await git(root, ['worktree', 'lock', '--reason', sentinel, wt]);
      await rm(path.join(wt, '.git'));
      await pruneWorktreesBeforeAdd(root);
      const result = await removeWorktreeDir(root, wt);
      expect(result).toMatchObject({ removed: false, cause: 'locked' });
      expect(result.error).toContain("git worktree unlock '" + wt + "'");
      expect.soft(result.error).not.toContain(sentinel);
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain('locked ' + sentinel);
      expect(await exists(wt)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('respects a manual registration lock even during anchored removal', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      await git(root, ['worktree', 'lock', wt]);
      expect((await removeWorktreeDir(root, wt)).removed).toBe(false);
      expect(await exists(wt)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('locks an unreadable modules directory instead of pruning it', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const admin = (await git(wt, ['rev-parse', '--absolute-git-dir'])).trim();
      await writeFile(path.join(admin, 'modules'), 'invalid');
      await rm(path.join(wt, '.git'));
      expect((await removeWorktreeDir(root, wt)).removed).toBe(false);
      await git(root, ['worktree', 'prune']);
      expect(await git(root, ['worktree', 'list', '--porcelain'])).toContain(
        'locked submodule_history',
      );
      expect(await exists(wt)).toBe(true);
      await rm(path.join(admin, 'modules'));
      await pruneWorktreesBeforeAdd(root);
      expect(await git(root, ['worktree', 'list', '--porcelain'])).not.toContain(wt);
      expect((await removeWorktreeDir(root, wt)).removed).toBe(true);
      expect(await exists(wt)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['unpushed', 'pushed', 'tag'] as const)(
    'checks a deinitialized submodule (%s)',
    async (state) => {
      const { root, wt } = await setupRepoWithWorktree();
      const sub = await addWorktreeSubmodule(wt, state);
      try {
        const admin = (await git(path.join(wt, 'mod'), ['rev-parse', '--absolute-git-dir'])).trim();
        await git(wt, ['submodule', 'deinit', '-f', 'mod']);
        expect(await exists(path.join(wt, 'mod/.git'))).toBe(false);
        const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
        const result = await removeTaskWorktree(db, 'task1');
        expect(result.removed).toBe(state !== 'unpushed');
        if (state === 'unpushed') {
          expect(
            await git(root, [`--git-dir=${admin}`, '--work-tree=.', 'cat-file', '-t', sub.sha]),
          ).toBe('commit\n');
          await git(wt, ['rm', '--cached', 'mod']);
          expect((await removeTaskWorktree(db, 'task1')).removed).toBe(false);
        }
      } finally {
        await sub.cleanup();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('keeps the worktree and branch while a submodule holds an unpushed commit', async () => {
    const { root, wt } = await setupRepoWithWorktree();
    const sub = await addWorktreeSubmodule(wt, 'unpushed');
    try {
      // Merged, so that only the worktree check stands between a cancel and `branch -d`.
      await git(root, ['merge', '--ff-only', 'feat']);
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
      const res = await removeTaskWorktree(db, 'task1');
      expect(res).toMatchObject({ removed: false, branchDeleted: false });
      expect(await sub.read()).toBe('commit');
      expect(await branchExists(root, 'feat')).toBe(true);
    } finally {
      await sub.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['tag', 'pushed'] as const)(
    'removes a worktree whose submodule commit is retained: %s',
    async (state) => {
      const { root, wt } = await setupRepoWithWorktree();
      const sub = await addWorktreeSubmodule(wt, state);
      try {
        const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
        expect((await removeTaskWorktree(db, 'task1')).removed).toBe(true);
        expect(await exists(wt)).toBe(false);
      } finally {
        await sub.cleanup();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

it('retains a cancelled task backup, records the refusal, and removes it after discard', async () => {
  const { root, wt } = await setupRepoWithWorktree();
  try {
    const snapshot = 'haive-pre-rename-task-backup';
    const dir = path.join(wt, '.ddev/db_snapshots');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, snapshot + '-mysql.gz');
    await writeFile(file, 'data');
    const events: unknown[] = [];
    const database = (payload: Record<string, unknown>) => {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
      Object.assign(db.query.taskEvents, { findFirst: async () => ({ id: 'owed', payload }) });
      Object.assign(db, {
        insert: () => ({ values: async (event: unknown) => events.push(event) }),
      });
      return db;
    };
    await expect(removeTaskWorktree(database({ snapshot }), 'task')).rejects.toThrow(
      /database restore is owed/,
    );
    expect(await exists(file)).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: 'worktree.removal_refused',
        payload: expect.objectContaining({ snapshot }),
      }),
    );
    expect(
      (await removeTaskWorktree(database({ snapshot, outcome: 'discard_rename' }), 'task')).removed,
    ).toBe(true);
    expect(await exists(file)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([{ snapshot: 'haive-import-task', probe: 'started', started: true }, { snapshot: null }])(
  'allows cleanup when no file exists for %j',
  async (payload) => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
      Object.assign(db.query.taskEvents, { findFirst: async () => ({ id: 'probe', payload }) });
      expect((await removeTaskWorktree(db, 'task')).removed).toBe(true);
      expect(await exists(wt)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([{ snapshot: 'haive-import-task', probe: 'started', started: true }, { snapshot: null }])(
  'protects a real legacy file despite an uncertain receipt %j',
  async (payload) => {
    const { root, wt } = await setupRepoWithWorktree();
    try {
      const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
      const dir = path.join(wt, '.ddev/db_snapshots');
      await mkdir(dir, { recursive: true });
      const backup = path.join(dir, 'haive-import-task');
      await writeFile(backup, 'data');
      Object.assign(db.query.taskEvents, { findFirst: async () => ({ id: 'probe', payload }) });
      Object.assign(db, { insert: () => ({ values: async () => {} }) });
      await expect(removeTaskWorktree(db, 'task')).rejects.toThrow(/database restore is owed/);
      expect(await exists(backup)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('removes the retained backup with the worktree after Keep', async () => {
  const { root, wt } = await setupRepoWithWorktree();
  try {
    const db = mkDb({ worktreePath: wt, worktreeBranch: 'feat' }, root);
    const snapshot = 'haive-import-task';
    const dir = path.join(wt, '.ddev/db_snapshots', snapshot);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'database.sql');
    await writeFile(file, 'original');
    Object.assign(db.query.taskEvents, {
      findFirst: async () => ({
        id: 'decision',
        payload: { snapshot, restored: false, outcome: 'keep_live' },
      }),
    });
    expect((await removeTaskWorktree(db, 'task')).removed).toBe(true);
    expect(await exists(file)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
