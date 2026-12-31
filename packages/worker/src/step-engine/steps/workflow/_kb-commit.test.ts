import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { revertSkippedKnowledge } from '../../../queues/kb-skip.js';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import {
  KB_PATHSPECS,
  commitKnowledgeTrees,
  fingerprintKnowledge,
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
    await revertKnowledgeBase(repo, KB_PATHSPECS, baseline);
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
    const refusal = revertKnowledgeBase(repo, KB_PATHSPECS, baseline);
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

  it('refuses a changed HEAD without touching later work', async () => {
    await makeRepo(true);
    await git(repo, ['commit', '-qm', 'later', '--allow-empty']);
    await expect(revertKnowledgeBase(repo, KB_PATHSPECS, before)).rejects.toThrow(/HEAD/);
    expect(await exists(added())).toBe(true);
  });

  it('removes a staged agent addition from both index and disk and accepts a retry', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', added()]);
    await revertKnowledgeBase(repo, KB_PATHSPECS, before);
    expect(await exists(added())).toBe(false);
    expect((await exec('git', ['-C', repo, 'status', '--porcelain'])).stdout).toBe('');
    await revertKnowledgeBase(repo, KB_PATHSPECS, before);
  });

  it('rolls back only its staging on commit failure, including a partially staged personal file', async () => {
    await makeRepo(true);
    await git(repo, ['add', '--', tracked()]);
    await writeFile(tracked(), 'unstaged');
    const index = async () => (await exec('git', ['-C', repo, 'ls-files', '-s'])).stdout;
    const original = await index();
    const empty = { findFirst: async () => null };
    shim = await killGit(['commit']);
    await expect(
      commitKnowledgeTrees({
        workspace: repo,
        message: 'sync',
        db: { query: { users: empty, tasks: empty } } as never,
        taskId: 't',
        userId: 'u',
      }),
    ).rejects.toThrow(/commit failed/);
    expect(await index()).toBe(original);
    expect(await readFile(tracked(), 'utf8')).toBe('unstaged');
    expect(await exists(added())).toBe(true);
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
    expect(await skip(1)).toBe(false);
    expect(await exists(added())).toBe(true);
    expect(await skip(2)).toBe(true);
    expect(await exists(added())).toBe(false);
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
    expect(await readFile(personal, 'utf8')).toBe('mine');
    expect(await exists(learning)).toBe(false);
    await writeFile(added(), 'later edit');
    expect(await skip(2)).toBe(true);
    expect(await readFile(added(), 'utf8')).toBe('later edit');
  });

  it('restores a tracked KB when the other reviewed tree is absent', async () => {
    await makeRepo(true);
    await revertKnowledgeBase(repo, KB_PATHSPECS, before);
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
    expect(await exists(added())).toBe(false);
  });

  it('ignores the exit status of a repository with no tracked knowledge base', async () => {
    await makeRepo(false);
    await revertKnowledgeBase(repo, [KB_DIR], before);
    expect(await exists(added())).toBe(false);
  });

  it('rejects when the checkout gave no answer, leaving the edits', async () => {
    await makeRepo(true);
    shim = await killGit(['checkout', '-q', before.head]);
    await expect(revertKnowledgeBase(repo, [KB_DIR], before)).rejects.toThrow(/git gave no answer/);
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
    expect(await exists(added())).toBe(true);
  });

  it('rejects when the clean gave no answer', async () => {
    await makeRepo(true);
    shim = await killGit(['clean']);
    await expect(revertKnowledgeBase(repo, [KB_DIR], before)).rejects.toThrow(/git gave no answer/);
    expect(await exists(added())).toBe(true);
  });
  it('reverts both approved trees, including learnings-only edits', async () => {
    await makeRepo(false);
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });
    const learning = path.join(repo, LEARNINGS_DIR, 'lesson.md');
    await writeFile(learning, 'unapproved learning');
    await revertKnowledgeBase(repo, KB_PATHSPECS, before);
    expect(await exists(learning)).toBe(false);
  });

  it('keeps learnings when the learning gate reverts only the KB', async () => {
    await makeRepo(true);
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });
    const learning = path.join(repo, LEARNINGS_DIR, 'lesson.md');
    await writeFile(learning, 'kept learning');
    await revertKnowledgeBase(repo, [KB_DIR], before);
    expect(await readFile(learning, 'utf8')).toBe('kept learning');
    expect(await readFile(tracked(), 'utf8')).toBe('original\n');
  });

  it('rejects when an index lock leaves tracked edits after checkout and clean', async () => {
    await makeRepo(true);
    await writeFile(path.join(repo, '.git/index.lock'), 'locked');
    await expect(revertKnowledgeBase(repo, [KB_DIR], before)).rejects.toThrow(/edits.*remain/i);
    expect(await readFile(tracked(), 'utf8')).toBe('declined edit\n');
  });

  it('rejects when the post-revert status cannot be read', async () => {
    await makeRepo(true);
    shim = await killGit(['--no-optional-locks', 'status'], { after: 1 });
    await expect(revertKnowledgeBase(repo, [KB_DIR], before)).rejects.toThrow(
      /status.*could not be read/i,
    );
  });
});
