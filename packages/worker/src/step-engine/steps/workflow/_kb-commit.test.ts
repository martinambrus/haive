import { safeErrorMessage, serializeError } from '@haive/shared/logger';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { revertSkippedKnowledge } from '../../../queues/kb-skip.js';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as gitExec from '../../../repo/git-exec.js';
import * as stagedCredentials from './_staged-credentials.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import {
  KnowledgeCommitRefusedError,
  KB_PATHSPECS,
  commitKnowledgeTrees,
  fingerprintKnowledge,
  knowledgeRunBaseline,
  revertKnowledgeBase,
} from './_kb-commit.js';
import { killGit, type KilledGit } from '../../../../test/support/kill-git.js';

const exec = promisify(execFile);

const git = async (dir: string, args: string[]): Promise<void> => {
  await exec('git', ['-C', dir, ...args]);
};

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

describe('knowledgeRunBaseline', () => {
  const clean = { head: 'a'.repeat(40), dirty: [] };
  const path = KB_DIR + '/added.md';
  const pickup = {
    ...clean,
    dirty: [{ path, identity: '!\nbytes', tracked: false, indexed: false }],
  };

  it.each([
    { identity: '?\nbytes', indexed: false, tracked: false },
    { identity: '1 M.\nbytes', indexed: true, tracked: true },
    { identity: '1 A.\nother', indexed: true, tracked: false },
  ])('protects a status change that is not a matching reset addition (%#)', (end) => {
    const kbAfter = { ...clean, dirty: [{ path, ...end }] };
    expect(knowledgeRunBaseline({ kbBaseline: clean, kbAfter }, pickup).overlaps).toEqual([path]);
  });
});

describe('revertKnowledgeBase', () => {
  let repo: string;
  let before: Awaited<ReturnType<typeof fingerprintKnowledge>>;
  const snapshot = async () =>
    JSON.parse(JSON.stringify(await fingerprintKnowledge(repo, KB_PATHSPECS)));
  let shim: KilledGit | null = null;

  afterEach(async () => {
    await shim?.restore();
    shim = null;
    await rm(repo, { recursive: true, force: true });
  });

  const tracked = (): string => path.join(repo, KB_DIR, 'tracked.md');
  const added = (): string => path.join(repo, KB_DIR, 'added.md');

  async function makeRepo(withTrackedKb: boolean, withProposal = true): Promise<void> {
    repo = await mkdtemp(path.join(tmpdir(), 'haive-kb-revert-'));
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.email', 't@example.com']);
    await git(repo, ['config', 'user.name', 'T']);
    await git(repo, ['config', 'gc.auto', '0']);
    await mkdir(path.join(repo, KB_DIR), { recursive: true });
    await writeFile(path.join(repo, 'README.md'), 'hi\n');
    if (withTrackedKb) await writeFile(tracked(), 'original\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-qm', 'init']);
    before = {
      head: (await exec('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim(),
      dirty: [],
    };
    if (!withProposal) return;
    if (withTrackedKb) await writeFile(tracked(), 'declined edit\n');
    await writeFile(added(), 'declined new file\n');
  }

  it('keeps new personal files beside the proposal in one folder and across a form wait', async () => {
    await makeRepo(true, false);
    const folder = path.join(repo, KB_DIR, 'new');
    await mkdir(folder);
    const mine = path.join(folder, 'mine.md');
    const theirs = path.join(folder, 'agent.md');
    await writeFile(mine, 'mine');
    const kbBaseline = await snapshot();
    await writeFile(theirs, 'new');
    const kbAfter = await snapshot();
    await writeFile(mine, 'edited during review');
    await writeFile(tracked(), 'also mine');
    await git(repo, ['add', '--', tracked()]);
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, kbBaseline, kbAfter)).toEqual([
      KB_DIR + '/new/agent.md',
    ]);
    expect(await exists(theirs)).toBe(false);
    expect(await readFile(mine, 'utf8')).toBe('edited during review');
    expect((await exec('git', ['-C', repo, 'show', ':' + KB_DIR + '/tracked.md'])).stdout).toBe(
      'also mine',
    );
  });

  it('refuses a later inline edit before undoing any other proposal file', async () => {
    await makeRepo(true);
    const kbAfter = await snapshot();
    await writeFile(tracked(), 'later');
    await expect(revertKnowledgeBase(repo, KB_PATHSPECS, before, kbAfter)).rejects.toThrow(
      /tracked\.md.*by hand.*Keep/i,
    );
    expect(await readFile(tracked(), 'utf8')).toBe('later');
    expect(await exists(added())).toBe(true);
  });

  it('leaves ignored editor files alone even when they change', async () => {
    await makeRepo(true, false);
    await writeFile(path.join(repo, '.git/info/exclude'), '*.swp\n');
    const swap = path.join(repo, KB_DIR, 'notes.swp');
    await writeFile(swap, 'old');
    const baseline = await snapshot();
    await writeFile(added(), 'agent');
    const after = await snapshot();
    await writeFile(swap, 'new');
    const later = path.join(repo, KB_DIR, 'later.swp');
    await writeFile(later, 'later');
    await revertKnowledgeBase(repo, KB_PATHSPECS, baseline, after);
    expect(await readFile(swap, 'utf8')).toBe('new');
    expect(await readFile(later, 'utf8')).toBe('later');
    expect(await exists(added())).toBe(false);
  });

  it('keeps the first proposal measurable across a reroll without absorbing intervening edits', async () => {
    await makeRepo(true);
    const kbAfter = await snapshot();
    const mine = path.join(repo, KB_DIR, 'mine.md');
    await writeFile(mine, 'between attempts');
    const start = knowledgeRunBaseline({ kbBaseline: before, kbAfter }, await snapshot());
    await writeFile(added(), 'second proposal');
    const end = await snapshot();
    await revertKnowledgeBase(repo, KB_PATHSPECS, start, end);
    expect(await readFile(mine, 'utf8')).toBe('between attempts');
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
    expect(await exists(added())).toBe(false);
  });

  it('names every interrupted edit on direct decline and after a rerun', async () => {
    await makeRepo(true);
    await writeFile(path.join(repo, '.git/info/exclude'), '*.swp\n');
    await writeFile(path.join(repo, KB_DIR, 'notes.swp'), 'unverified');
    const kbBaseline = { ...before, openRun: true };
    const pickup = await snapshot();
    const next = knowledgeRunBaseline({ kbBaseline }, pickup);
    for (const [baseline, end] of [
      [kbBaseline, undefined],
      [next, pickup],
    ] as const) {
      const refusal = revertKnowledgeBase(repo, KB_PATHSPECS, baseline, end);
      await expect(refusal).rejects.toThrow(/added\.md.*by hand.*Apply/);
      await expect(refusal).rejects.toThrow(/notes\.swp/);
      await expect(refusal).rejects.toThrow(/tracked\.md/);
    }
    expect(await exists(added())).toBe(true);
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
  });

  it('refuses a legacy decline without a baseline before changing anything', async () => {
    await makeRepo(true);
    await expect(revertKnowledgeBase(repo, KB_PATHSPECS, undefined)).rejects.toThrow(/baseline/i);
    expect(await exists(added())).toBe(true);
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
  });

  it('preserves personal staged, unstaged and untracked bytes beside an unreported proposal', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', tracked()]);
    await writeFile(tracked(), 'personal worktree');
    const mine = path.join(repo, KB_DIR, 'my notes.md');
    await writeFile(mine, 'mine');
    const omitted = path.join(repo, KB_DIR, 'omitted.md');
    await writeFile(omitted, 'approved at 01e');
    await git(repo, ['add', '--', omitted]);
    await git(repo, ['commit', '-qm', 'approved', '--', omitted]);
    const baseline = await snapshot();
    await rm(omitted);
    await writeFile(path.join(repo, KB_DIR, '*.md'), 'agent');
    await revertKnowledgeBase(repo, KB_PATHSPECS, baseline, await snapshot());
    expect(await readFile(omitted, 'utf8')).toBe('approved at 01e');
    expect(await readFile(tracked(), 'utf8')).toBe('personal worktree');
    expect((await exec('git', ['-C', repo, 'show', ':' + KB_DIR + '/tracked.md'])).stdout).toBe(
      'declined edit\n',
    );
    expect(await readFile(mine, 'utf8')).toBe('mine');
    expect(await exists(path.join(repo, KB_DIR, '*.md'))).toBe(false);
  });

  it('names every overlap and refuses before changing either tree even with unchanged status codes', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', tracked()]);
    await writeFile(tracked(), 'personal');
    const baseline = await snapshot();
    await writeFile(tracked(), 'agent staged');
    await git(repo, ['add', '--', tracked()]);
    await writeFile(tracked(), 'personal');
    await writeFile(added(), 'agent untracked');
    const other = path.join(repo, KB_DIR, 'other.md');
    await writeFile(other, 'proposal');
    const refusal = revertKnowledgeBase(repo, KB_PATHSPECS, baseline, await snapshot());
    await expect(refusal).rejects.toThrow(/tracked\.md/);
    await expect(refusal).rejects.toThrow(/added\.md/);
    expect(await readFile(added(), 'utf8')).toBe('agent untracked');
    expect(await exists(other)).toBe(true);
  });

  it('refuses a baseline when Git is configured to hide a personal edit', async () => {
    await makeRepo(true);
    await git(repo, ['update-index', '--assume-unchanged', '--', KB_DIR + '/tracked.md']);
    await expect(snapshot()).rejects.toThrow(/hidden/i);
  });

  it('accepts an empty proposal despite an old error, a moved HEAD and stale overlaps', async () => {
    await makeRepo(true, false);
    const stale = { ...before, overlaps: ['old.md'] };
    const after = { ...before, head: 'b'.repeat(40) };
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, stale, after, 'old.md')).toEqual([]);
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, stale, after)).toEqual([]);
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, stale, before)).toEqual([]);
  });

  it('refuses a changed HEAD without touching later work', async () => {
    await makeRepo(true);
    const after = await snapshot();
    await git(repo, ['commit', '-qm', 'later', '--allow-empty']);
    await expect(revertKnowledgeBase(repo, KB_PATHSPECS, before, after)).rejects.toThrow(/HEAD/);
    expect(await exists(added())).toBe(true);
  });

  it('removes a staged agent addition from both index and disk and accepts a retry', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', added()]);
    const kbAfter = await snapshot();
    await revertKnowledgeBase(repo, KB_PATHSPECS, before, kbAfter);
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, before, kbAfter)).toEqual([]);
    const reroll = knowledgeRunBaseline({ kbBaseline: before, kbAfter }, await snapshot());
    expect(reroll).toEqual(before);
    expect(await exists(added())).toBe(false);
    expect((await exec('git', ['-C', repo, 'status', '--porcelain'])).stdout).toBe('');
    await revertKnowledgeBase(repo, KB_PATHSPECS, before, await snapshot());
  });

  it('resumes a decline interrupted after reset and before clean', async () => {
    await makeRepo(false);
    await git(repo, ['add', '--', added()]);
    const after = await snapshot();
    const interrupted = new Error('ownership check interrupted');
    const assertOwner = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(interrupted);
    await expect(
      revertKnowledgeBase(repo, KB_PATHSPECS, before, after, undefined, assertOwner),
    ).rejects.toBe(interrupted);
    expect((await exec('git', ['-C', repo, 'status', '--porcelain', '-uall'])).stdout).toBe(
      '?? ' + KB_DIR + '/added.md\n',
    );

    const retryOwner = vi.fn<() => Promise<void>>().mockResolvedValue();
    expect(
      await revertKnowledgeBase(repo, KB_PATHSPECS, before, after, undefined, retryOwner),
    ).toEqual([KB_DIR + '/added.md']);
    expect(retryOwner).toHaveBeenCalledTimes(1);
    expect(await exists(added())).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('declines ordinary and ignored additions after a step Retry between reset and clean', async () => {
    await makeRepo(false);
    await writeFile(path.join(repo, '.git/info/exclude'), '*.tmp\n');
    const ignored = path.join(repo, KB_DIR, 'agent.tmp');
    const mine = path.join(repo, KB_DIR, 'personal.tmp');
    await writeFile(ignored, 'proposal');
    await git(repo, ['add', '-f', '--', added(), ignored]);
    const kbAfter = await snapshot();
    await git(repo, ['reset', '--quiet', 'HEAD', '--', added(), ignored]);
    const pickup = await snapshot();
    const retry = knowledgeRunBaseline({ kbBaseline: before, kbAfter }, pickup);
    expect(retry.overlaps).toBeUndefined();
    await writeFile(mine, 'personal');
    const end = await snapshot();
    const reroll = knowledgeRunBaseline({ kbBaseline: retry, kbAfter: end }, end);
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, reroll, end)).toEqual([
      KB_DIR + '/added.md',
      KB_DIR + '/agent.tmp',
    ]);
    expect(await exists(added())).toBe(false);
    expect(await exists(ignored)).toBe(false);
    expect(await readFile(mine, 'utf8')).toBe('personal');
  });

  it('refuses changes to content, mode, kind or index after reset', async () => {
    await makeRepo(false);
    await git(repo, ['add', '--', added()]);
    const after = await snapshot();
    await git(repo, ['reset', '--quiet', 'HEAD', '--', added()]);
    const refuse = () =>
      expect(revertKnowledgeBase(repo, KB_PATHSPECS, before, after)).rejects.toThrow(
        /Personal edits overlap.*added\.md/,
      );

    await writeFile(added(), 'personal');
    await refuse();
    expect(await readFile(added(), 'utf8')).toBe('personal');
    await git(repo, ['add', '--', added()]);
    await writeFile(added(), 'declined new file\n');
    await refuse();
    await git(repo, ['reset', '--quiet', 'HEAD', '--', added()]);
    await chmod(added(), 0o755);
    await refuse();
    await rm(added());
    await symlink('README.md', added());
    await refuse();
  });

  it.each([false, true])(
    'cleans only the force-added ignored file (already reset: %s)',
    async (alreadyReset) => {
      await makeRepo(false, false);
      await writeFile(path.join(repo, '.git/info/exclude'), '*.md\n');
      const mine = path.join(repo, KB_DIR, 'draft1.md');
      const proposal = path.join(repo, KB_DIR, 'draft[1].md');
      const spec = ':(top,literal)' + KB_DIR + '/draft[1].md';
      await writeFile(mine, 'personal');
      const baseline = await snapshot();
      await writeFile(proposal, 'declined');
      await git(repo, ['add', '-f', '--', spec]);
      const after = await snapshot();
      if (alreadyReset) await git(repo, ['reset', '--quiet', 'HEAD', '--', spec]);

      expect(await revertKnowledgeBase(repo, KB_PATHSPECS, baseline, after)).toEqual([
        KB_DIR + '/draft[1].md',
      ]);
      expect(await exists(proposal)).toBe(false);
      expect(await readFile(mine, 'utf8')).toBe('personal');
      expect(await snapshot()).toEqual(baseline);
    },
  );

  it('keeps the original commit failure when an intent-to-add file vanished', async () => {
    await makeRepo(true);
    const other = path.join(repo, KB_DIR, 'other.md');
    await writeFile(other, 'still here');
    await git(repo, ['add', '-N', '--', added(), other]);
    const err = new Error('original commit failure');
    const run = gitExec.gitRun;
    const commit = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1][0] !== 'commit-tree') return run(...args);
      await rm(added());
      throw err;
    });
    const empty = { findFirst: async () => null };
    try {
      await expect(
        commitKnowledgeTrees({
          workspace: repo,
          paths: [KB_DIR + '/tracked.md', KB_DIR + '/added.md', KB_DIR + '/other.md'],
          message: 'sync',
          db: { query: { users: empty, tasks: empty } } as never,
          taskId: 't',
          userId: 'u',
        }),
      ).rejects.toBe(err);
      expect((await exec('git', ['-C', repo, 'diff', '--cached', '--name-only'])).stdout).toBe('');
      expect((await exec('git', ['-C', repo, 'status', '--porcelain', '--', other])).stdout).toBe(
        ' A ' + KB_DIR + '/other.md\n',
      );
      expect(await exists(added())).toBe(false);
    } finally {
      commit.mockRestore();
    }
  });

  const selected = KB_DIR + '/tracked.md';
  const show = async (...args: string[]) => (await exec('git', ['-C', repo, ...args])).stdout;
  const commitSelected = async (message = 'sync') => {
    const empty = { findFirst: async () => null };
    const review = await fingerprintKnowledge(repo, KB_PATHSPECS, 'commit');
    return commitKnowledgeTrees({
      workspace: repo,
      paths: [selected],
      expected: new Map(review.dirty.map((entry) => [entry.path, entry])),
      message,
      db: { query: { users: empty, tasks: empty } } as never,
      taskId: 't',
      userId: 'u',
    });
  };

  it.for(['edit', 'credential'])(
    'commits the scanned blob despite a last-moment %s',
    async (kind, { onTestFinished }) => {
      await makeRepo(true);
      await git(repo, ['add', '--', added()]);
      const late =
        kind === 'edit' ? 'later edit' : 'password = "' + randomBytes(24).toString('hex') + '"';
      const run = gitExec.gitRun;
      let scanned: string | undefined;
      const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (dir, args, env, io) => {
        if (args.includes('--unified=0'))
          scanned = (await run(dir, ['rev-parse', ':' + selected], env)).stdout;
        if (args[0] === 'commit' || args[0] === 'commit-tree') await writeFile(tracked(), late);
        return run(dir, args, env, io);
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const result = await commitSelected();
      expect(result.commitSha).toBe((await show('rev-parse', 'HEAD')).trim());
      expect(await readFile(tracked(), 'utf8')).toBe(late);
      expect(scanned).toBeDefined();
      expect(await show('rev-parse', 'HEAD:' + selected)).toBe(scanned);
      expect(await show('show', 'HEAD:' + selected)).toBe('declined edit\n');
      expect(await show('diff', '--cached', '--name-only')).toBe(KB_DIR + '/added.md\n');
      expect(await show('diff', '--name-only')).toBe(selected + '\n');
    },
  );

  it('refuses a moved HEAD at publication and rolls back only its own staging', async ({
    onTestFinished,
  }) => {
    await makeRepo(true);
    await git(repo, ['add', '--', added()]);
    const run = gitExec.gitRun;
    let moved: string | undefined;
    const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1][0] === 'commit' || args[1][0] === 'update-ref') {
        await git(repo, ['commit', '--allow-empty', '--only', '-qm', 'other']);
        moved = await show('rev-parse', 'HEAD');
      }
      return run(...args);
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    await expect(commitSelected()).rejects.toThrow(/HEAD/);
    expect(await show('rev-parse', 'HEAD')).toBe(moved);
    expect(await show('diff', '--cached', '--name-only')).toBe(KB_DIR + '/added.md\n');
  });

  it('restores a staged version that a competing commit did not take', async ({
    onTestFinished,
  }) => {
    await makeRepo(true);
    // A person staged their own version, then put the file back as HEAD has it.
    await writeFile(tracked(), 'person staged\n');
    await git(repo, ['add', '--', selected]);
    await writeFile(tracked(), 'original\n');
    const run = gitExec.gitRun;
    const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1][0] === 'update-ref')
        await git(repo, ['commit', '--allow-empty', '--only', '-qm', 'other']);
      return run(...args);
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const empty = { findFirst: async () => null };
    const review = await fingerprintKnowledge(repo, KB_PATHSPECS, 'commit');
    await expect(
      commitKnowledgeTrees({
        workspace: repo,
        paths: [selected, KB_DIR + '/added.md'],
        expected: new Map(review.dirty.map((entry) => [entry.path, entry])),
        message: 'sync',
        db: { query: { users: empty, tasks: empty } } as never,
        taskId: 't',
        userId: 'u',
      }),
    ).rejects.toThrow(/HEAD/);
    expect(await show('show', ':' + selected)).toBe('person staged\n');
  });

  it('reopens without staging a revert when a plain commit takes the knowledge entries', async ({
    onTestFinished,
  }) => {
    await makeRepo(true);
    const run = gitExec.gitRun;
    const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1][0] === 'update-ref') await git(repo, ['commit', '-qm', 'other']);
      return run(...args);
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const error = await commitSelected().catch((err: unknown) => err);
    expect.soft(error).toBeInstanceOf(KnowledgeCommitRefusedError);
    expect(await show('log', '-1', '--format=%s')).toBe('other\n');
    expect(await show('show', 'HEAD:' + selected)).toBe('declined edit\n');
    expect(await show('diff', '--cached', '--name-only')).toBe('');
  });

  it('records only the knowledge subject in the reflog', async () => {
    await makeRepo(true);
    await commitSelected('sync knowledge\n\nDetails');
    expect(await show('reflog', '-1', '--format=%gs')).toBe('commit: sync knowledge\n');
  });

  it('cleans knowledge message whitespace and keeps comment lines', async () => {
    await makeRepo(true);
    await commitSelected('sync  \n\n\n# keep \t\n\n\n  body  \n\n');
    expect(await show('log', '-1', '--format=format:%B')).toBe('sync\n\n# keep\n\n  body\n');
  });

  it.for(['write-tree', 'commit-tree', 'update-ref'])(
    'keeps the %s diagnosis for the reviewer and out of logs',
    async (command, { onTestFinished }) => {
      await makeRepo(true);
      const run = gitExec.gitRun;
      const spy = vi
        .spyOn(gitExec, 'gitRun')
        .mockImplementation(async (...args) =>
          args[1].includes(command)
            ? { code: 128, stdout: '', stderr: 'opaque diagnostic' }
            : run(...args),
        );
      onTestFinished(() => {
        spy.mockRestore();
      });
      const error = await commitSelected().catch((err: unknown) => err);
      expect.soft(safeErrorMessage(error)).toContain('opaque diagnostic');
      expect(serializeError(error)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
      expect(await show('diff', '--cached', '--name-only')).toBe('');
    },
  );

  it('verifies a link checked out as a file with core.symlinks=false', async () => {
    await makeRepo(false, false);
    await symlink('old-target', tracked());
    await git(repo, ['add', '--', selected]);
    await git(repo, ['commit', '-qm', 'link']);
    await git(repo, ['config', 'core.symlinks', 'false']);
    await rm(tracked());
    await git(repo, ['checkout', '--', selected]);
    await writeFile(tracked(), 'new-target');
    expect((await commitSelected()).committed).toBe(true);
    expect(await show('ls-tree', 'HEAD', '--', selected)).toMatch(/^120000 blob /);
    expect(await show('show', 'HEAD:' + selected)).toBe('new-target');
  });

  it('scans the captured credential even when the real index is swapped and restored', async ({
    onTestFinished,
  }) => {
    await makeRepo(true);
    const body = 'password = "' + randomBytes(24).toString('hex') + '"';
    await writeFile(tracked(), body);
    const scan = stagedCredentials.scanStagedCredentials;
    const spy = vi
      .spyOn(stagedCredentials, 'scanStagedCredentials')
      .mockImplementationOnce(async (...args) => {
        await git(repo, ['reset', '-q', 'HEAD', '--', selected]);
        const result = await scan(...args);
        await git(repo, ['add', '--', selected]);
        return result;
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    await expect(commitSelected()).rejects.toThrow('credential assignment');
    expect((await show('rev-parse', 'HEAD')).trim()).toBe(before.head);
    expect(await show('diff', '--cached', '--name-only')).toBe('');
  });

  const scanEdits = ['edited', 'recreated', 'staged externally'];
  it.each(scanEdits)('reopens for a file %s during the scan', async (change) => {
    await makeRepo(true);
    if (change === 'recreated') {
      // A tracked path can be ignored once its deletion is staged.
      await writeFile(path.join(repo, '.gitignore'), 'tracked.md\n');
      await rm(tracked());
    }
    const scan = stagedCredentials.scanStagedCredentials;
    const spy = vi
      .spyOn(stagedCredentials, 'scanStagedCredentials')
      .mockImplementationOnce(async (...args) => {
        const result = await scan(...args);
        await writeFile(tracked(), 'written during the scan');
        if (change === 'staged externally') await git(repo, ['add', '--', tracked()]);
        return result;
      });
    const head = async () => (await exec('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout;
    const before = await head();
    const empty = { findFirst: async () => null };
    try {
      await expect(
        commitKnowledgeTrees({
          workspace: repo,
          paths: [KB_DIR + '/tracked.md', KB_DIR + '/added.md'],
          message: 'sync',
          db: { query: { users: empty, tasks: empty } } as never,
          taskId: 't',
          userId: 'u',
        }),
      ).rejects.toMatchObject({
        name: 'ReopenStepFormError',
        notice: true,
        reuseFormValues: true,
        message: expect.stringContaining(KB_DIR + '/tracked.md'),
      });
    } finally {
      spy.mockRestore();
    }
    const cached = await exec('git', ['-C', repo, 'diff', '--cached', '--name-only']);
    if (change === 'staged externally') {
      // Restore our staging of added.md without undoing the later terminal write.
      expect(cached.stdout.trim()).toBe(KB_DIR + '/tracked.md');
      expect((await exec('git', ['-C', repo, 'show', ':' + KB_DIR + '/tracked.md'])).stdout).toBe(
        'written during the scan',
      );
    } else {
      expect(cached.stdout).toBe('');
    }
    expect(await head()).toBe(before);
    expect(await readFile(tracked(), 'utf8')).toBe('written during the scan');
  });

  it('rolls back only its staging on commit failure, including a partially staged personal file', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', tracked()]);
    await writeFile(tracked(), 'unstaged');
    await git(repo, ['add', '-N', '--', added()]);
    const porcelain = async () => (await exec('git', ['-C', repo, 'status', '--porcelain'])).stdout;
    const originalStatus = await porcelain();
    const index = async () => (await exec('git', ['-C', repo, 'ls-files', '-s'])).stdout;
    const original = await index();
    const empty = { findFirst: async () => null };
    shim = await killGit(['commit-tree']);
    await expect(
      commitKnowledgeTrees({
        workspace: repo,
        paths: [KB_DIR + '/tracked.md', KB_DIR + '/added.md'],
        message: 'sync',
        db: { query: { users: empty, tasks: empty } } as never,
        taskId: 't',
        userId: 'u',
      }),
    ).rejects.toThrow(/commit failed/);
    expect(await index()).toBe(original);
    expect(await porcelain()).toBe(originalStatus);
    expect(await readFile(tracked(), 'utf8')).toBe('unstaged');
    expect(await exists(added())).toBe(true);
  });

  it('finishes a second Skip delivery after Git succeeded and the receipt was lost', async () => {
    await makeRepo(true);
    const stepId = '01e-external-kb-sync';
    const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
    const userId = '00000000-0000-4000-8000-000000000001';
    const task = fake.insert(schema.tasks, {
      userId,
      currentStepId: stepId,
      currentRound: 0,
      orchestrationEpoch: 1,
      status: 'running',
      deadAt: null,
    });
    const detectOutput = { worktreePath: repo, kbBaseline: before, kbAfter: await snapshot() };
    const row = fake.insert(schema.taskSteps, {
      taskId: task.id,
      stepId,
      status: 'skipped',
      round: 0,
      rerunGeneration: 2,
      detectOutput,
    });
    const deliver = () =>
      revertSkippedKnowledge(
        fake.db as never,
        { taskId: task.id as string, userId, orchestrationEpoch: 1 },
        row as never,
      );
    expect(await deliver()).toBe(true);
    fake.patch(schema.taskSteps, row.id as string, { detectOutput, summary: null });
    expect(await deliver()).toBe(true);
    expect(fake.rows(schema.taskSteps)[0]).toMatchObject({
      detectOutput: { kbSkipReverted: true },
      summary: 'No proposal files needed reverting.',
    });
    expect(await exists(added())).toBe(false);
  });

  it('skips a restored personal path and still reverts the outstanding proposal', async () => {
    await makeRepo(true, false);
    await writeFile(tracked(), 'mine');
    const baseline = await snapshot();
    await writeFile(tracked(), 'overlap');
    await writeFile(added(), 'proposal');
    const end = await snapshot();
    await writeFile(tracked(), 'mine');
    baseline.overlaps = [KB_DIR + '/tracked.md'];
    expect(await revertKnowledgeBase(repo, KB_PATHSPECS, baseline, end)).toEqual([
      KB_DIR + '/added.md',
    ]);
    expect(await readFile(tracked(), 'utf8')).toBe('mine');
    expect(
      knowledgeRunBaseline({ kbBaseline: baseline, kbAfter: end }, await snapshot()).overlaps,
    ).toBeUndefined();
  });

  it('cleans a skipped 01e once, only while the same generation still owns the task', async () => {
    await makeRepo(true, false);
    const personal = path.join(repo, KB_DIR, 'personal.md');
    await writeFile(personal, 'mine');
    const baseline = await snapshot();
    await writeFile(tracked(), 'proposal');
    await writeFile(added(), 'new');
    const learning = path.join(repo, LEARNINGS_DIR, 'lesson.md');
    await mkdir(path.dirname(learning), { recursive: true });
    await writeFile(learning, 'new learning');
    const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
    const stepId = '01e-external-kb-sync';
    const task = fake.insert(schema.tasks, {
      userId: '00000000-0000-4000-8000-000000000001',
      currentStepId: stepId,
      currentRound: 0,
      orchestrationEpoch: 1,
      status: 'running',
      deadAt: null,
    });
    const row = fake.insert(schema.taskSteps, {
      taskId: task.id,
      stepId,
      status: 'skipped',
      round: 0,
      rerunGeneration: 2,
      detectOutput: {
        repositoryId: 'r',
        hasKbDir: true,
        commits: [{}],
        worktreePath: repo,
        kbBaseline: baseline,
      },
    });
    const ctx = {
      taskId: task.id,
      userId: '00000000-0000-4000-8000-000000000001',
      orchestrationEpoch: 1,
    };
    const skip = (generation: number) =>
      revertSkippedKnowledge(
        fake.db as never,
        ctx as never,
        { ...row, rerunGeneration: generation } as never,
      );
    const step = fake.rows(schema.taskSteps)[0]!;
    expect(await skip(2)).toBe(true);
    expect(await readFile(tracked(), 'utf8')).toBe('proposal');
    expect(await exists(added())).toBe(true);
    const detected = step.detectOutput as object;
    fake.patch(schema.taskSteps, row.id as string, {
      detectOutput: { ...detected, kbBaseline: { ...baseline, openRun: true } },
    });
    await expect(skip(2)).rejects.toThrow(/lesson\.md.*by hand/);
    expect(await exists(added())).toBe(true);
    fake.patch(schema.taskSteps, row.id as string, { detectOutput: detected });
    fake.patch(schema.taskSteps, row.id as string, {
      detectOutput: { ...(step.detectOutput as object), kbAfter: await snapshot() },
    });
    ctx.orchestrationEpoch = 0;
    expect(await skip(2)).toBe(false);
    ctx.orchestrationEpoch = 1;
    expect(await skip(1)).toBe(false);
    expect(await exists(added())).toBe(true);
    const original = gitExec.gitRun;
    const locked: boolean[] = [];
    const gitSpy = vi.spyOn(gitExec, 'gitRun').mockImplementation((...args) => {
      locked.push(
        fake.rowLocked(schema.taskSteps, row.id as string) ||
          fake.rowLocked(schema.tasks, task.id as string),
      );
      return original(...args);
    });
    try {
      expect(await skip(2)).toBe(true);
      expect(locked.length).toBeGreaterThan(0);
      expect(locked).not.toContain(true);
    } finally {
      gitSpy.mockRestore();
    }
    expect(await exists(added())).toBe(false);
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
    expect(await readFile(personal, 'utf8')).toBe('mine');
    expect(await exists(learning)).toBe(false);
    expect(fake.rows(schema.taskSteps)[0]!.summary).toMatch(
      /Reverted.*added.md.*tracked.md.*lesson.md/,
    );
    await writeFile(added(), 'later edit');
    expect(await skip(2)).toBe(true);
    expect(await readFile(added(), 'utf8')).toBe('later edit');
  });

  it('restores a tracked KB when the other reviewed tree is absent', async () => {
    await makeRepo(true);
    await revertKnowledgeBase(repo, KB_PATHSPECS, before, await snapshot());
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
    expect(await exists(added())).toBe(false);
  });

  it('ignores the exit status of a repository with no tracked knowledge base', async () => {
    await makeRepo(false);
    await revertKnowledgeBase(repo, [KB_DIR], before, await fingerprintKnowledge(repo, [KB_DIR]));
    expect(await exists(added())).toBe(false);
  });

  it('rejects when the checkout gave no answer, leaving the edits', async () => {
    await makeRepo(true);
    const after = await snapshot();
    shim = await killGit(['checkout', '-q', before.head]);
    await expect(revertKnowledgeBase(repo, [KB_DIR], before, after)).rejects.toThrow(
      /git gave no answer/,
    );
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
    expect(await exists(added())).toBe(true);
  });

  it('rejects when the clean gave no answer', async () => {
    await makeRepo(true);
    const after = await snapshot();
    shim = await killGit(['clean']);
    await expect(revertKnowledgeBase(repo, [KB_DIR], before, after)).rejects.toThrow(
      /git gave no answer/,
    );
    expect(await exists(added())).toBe(true);
  });
  it('reverts both approved trees, including learnings-only edits', async () => {
    await makeRepo(false);
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });
    const learning = path.join(repo, LEARNINGS_DIR, 'lesson.md');
    await writeFile(learning, 'unapproved learning');
    await revertKnowledgeBase(repo, KB_PATHSPECS, before, await snapshot());
    expect(await exists(learning)).toBe(false);
  });

  it('keeps learnings when the learning gate reverts only the KB', async () => {
    await makeRepo(true);
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });
    const learning = path.join(repo, LEARNINGS_DIR, 'lesson.md');
    await writeFile(learning, 'kept learning');
    await revertKnowledgeBase(repo, [KB_DIR], before, await fingerprintKnowledge(repo, [KB_DIR]));
    expect(await readFile(learning, 'utf8')).toBe('kept learning');
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
  });

  it('rejects when an index lock leaves tracked edits after checkout and clean', async () => {
    await makeRepo(true);
    const after = await snapshot();
    await writeFile(path.join(repo, '.git/index.lock'), 'locked');
    await expect(revertKnowledgeBase(repo, [KB_DIR], before, after)).rejects.toThrow(
      /edits.*remain/i,
    );
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
  });

  it('rejects when the post-revert status cannot be read', async () => {
    await makeRepo(true);
    const after = await snapshot();
    shim = await killGit(['--no-optional-locks', 'status'], { after: 1 });
    await expect(revertKnowledgeBase(repo, [KB_DIR], before, after)).rejects.toThrow(
      /status.*could not be read/i,
    );
  });
});
