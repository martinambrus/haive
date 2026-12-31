import { execFile } from 'node:child_process';
import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import { commitKnowledgeTrees } from '../src/step-engine/steps/workflow/_kb-commit.js';
import { openDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { describe, expect, it } from 'vitest';
import { gitCommitStaged, wholeIndexRefusal } from '../src/repo/git-commit.js';
import { commitGitPreview, gitPreview } from '../src/repo/git-preview.js';
import { commitRecorded } from '../src/step-engine/steps/onboarding/_stage-paths.js';
import { gitTemplate } from './support/git-template.js';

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

const LINKED = '.haive/worktrees/linked';
const PLAN = { add: ['b.md'], remove: [] };

const template = gitTemplate(async (dir) => {
  const commit = async (body: string) => {
    await writeFile(path.join(dir, 'a.md'), `${body}\n`);
    await git(dir, ['add', 'a.md']);
    await git(dir, ['commit', '-q', '-m', body]);
  };
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await git(dir, ['config', 'user.name', 'T']);
  await git(dir, ['config', 'user.email', 't@haive.local']);
  await commit('base');
  await git(dir, ['checkout', '-q', '-b', 'side']);
  await commit('side');
  await git(dir, ['checkout', '-q', 'main']);
  await commit('one');
  await commit('two');
});

async function fixture(): Promise<string> {
  const { dir } = await template.copy();
  await writeFile(path.join(dir, 'b.md'), 'b\n');
  return dir;
}

async function linkedFixture(): Promise<{ root: string; worktree: string }> {
  const root = await fixture();
  await git(root, ['worktree', 'add', '-q', '-b', 'linked', LINKED]);
  const worktree = path.join(root, LINKED);
  await writeFile(path.join(worktree, 'b.md'), 'b\n');
  return { root, worktree };
}

const head = (dir: string) => git(dir, ['rev-parse', 'HEAD']);

/** The call `commitProjectStatePush` makes for a linked worktree. */
async function commitAsPush(root: string, worktree: string): Promise<string[]> {
  const held = await openDirNoFollow(root, LINKED);
  try {
    return await commitRecorded(worktree, PLAN, 'chore: x', GIT_ENV, undefined, undefined, {
      filesystemAnchor: root,
      gitCwd: `/proc/self/fd/${held.fd}`,
    });
  } finally {
    await held.close();
  }
}

it('cleans recorded message whitespace and keeps comment lines', async () => {
  const repo = await fixture();
  await commitRecorded(repo, PLAN, 'recorded  \n\n\n# keep  ', GIT_ENV);
  expect(await git(repo, ['log', '-1', '--format=format:%B'])).toBe('recorded\n\n# keep\n');
});

describe('a partial commit holds while a git operation is open', () => {
  it.each([
    ['merge conflict', 'merge', ['merge', 'side']],
    ['rebase conflict', 'rebase', ['rebase', 'side']],
    ['rebase stopped at an exec', 'rebase', ['rebase', '-x', 'false', 'HEAD~1']],
    ['cherry-pick conflict', 'cherry-pick', ['cherry-pick', 'side']],
    ['revert conflict', 'revert', ['revert', '--no-edit', 'HEAD~1']],
  ])('%s', async (name, word, args) => {
    const repo = await fixture();
    await expect(git(repo, args)).rejects.toThrow();
    if (name === 'rebase stopped at an exec') {
      await expect(access(path.join(repo, '.git', 'REBASE_HEAD'))).rejects.toThrow();
      await access(path.join(repo, '.git', 'rebase-merge'));
    }
    const before = await head(repo);
    await expect(commitRecorded(repo, PLAN, 'chore: x', GIT_ENV)).rejects.toHaveProperty(
      'message',
      `cannot do a partial commit during a ${word}`,
    );
    expect(await head(repo)).toBe(before);
  });

  it('a multi-commit cherry-pick resolved with git commit still holds', async () => {
    const repo = await fixture();
    await expect(git(repo, ['cherry-pick', 'side', 'HEAD'])).rejects.toThrow();
    await git(repo, ['checkout', '--theirs', 'a.md']);
    await git(repo, ['add', 'a.md']);
    await git(repo, ['commit', '-q', '-m', 'resolved']);
    await access(path.join(repo, '.git', 'sequencer'));
    const before = await head(repo);
    await expect(commitRecorded(repo, PLAN, 'chore: x', GIT_ENV)).rejects.toHaveProperty(
      'message',
      'cannot do a partial commit during a cherry-pick or revert',
    );
    expect(await head(repo)).toBe(before);
  });

  it('a branch named MERGE_HEAD is not a merge', async () => {
    const repo = await fixture();
    await git(repo, ['branch', 'MERGE_HEAD']);
    const before = await head(repo);
    expect(await commitRecorded(repo, PLAN, 'chore: x', GIT_ENV)).toEqual(['b.md']);
    expect(await head(repo)).not.toBe(before);
  });

  it('a REBASE_HEAD left by a finished rebase does not hold the commit', async () => {
    const repo = await fixture();
    // Git drops the mark at the next clean pick, so the conflict has to be the last one.
    await git(repo, ['reset', '-q', '--hard', 'HEAD~1']);
    await expect(git(repo, ['rebase', 'side'])).rejects.toThrow();
    await git(repo, ['checkout', '--theirs', 'a.md']);
    await git(repo, ['add', 'a.md']);
    await git(repo, ['-c', 'core.editor=true', 'rebase', '--continue']);
    await access(path.join(repo, '.git', 'REBASE_HEAD'));
    await expect(access(path.join(repo, '.git', 'rebase-merge'))).rejects.toThrow();
    const before = await head(repo);
    expect(await commitRecorded(repo, PLAN, 'chore: x', GIT_ENV)).toEqual(['b.md']);
    expect(await head(repo)).not.toBe(before);
  });

  it('a linked worktree mid-rebase is refused in the push shape', async () => {
    const { root, worktree } = await linkedFixture();
    await expect(git(worktree, ['rebase', '-x', 'false', 'HEAD~1'])).rejects.toThrow();
    const before = await head(worktree);
    await expect(commitAsPush(root, worktree)).rejects.toHaveProperty(
      'message',
      'cannot do a partial commit during a rebase',
    );
    expect(await head(worktree)).toBe(before);
  });

  it('a linked worktree with no operation commits in the push shape', async () => {
    const { root, worktree } = await linkedFixture();
    const before = await head(worktree);
    expect(await commitAsPush(root, worktree)).toEqual(['b.md']);
    expect(await head(worktree)).not.toBe(before);
  });

  it('a linked worktree without its anchor cannot be read, so it is refused', async () => {
    const { worktree } = await linkedFixture();
    const before = await head(worktree);
    await expect(commitRecorded(worktree, PLAN, 'chore: x', GIT_ENV)).rejects.toThrow(
      /^could not check for a merge: .*outside the checkout anchor/,
    );
    expect(await head(worktree)).toBe(before);
  });
});

/** The states a commit path can meet with a readable, resolved index: git itself refuses a partial
 *  commit only during a merge or a cherry-pick, so it would commit in the others. */
const HELD: [name: string, word: string, start: (repo: string) => Promise<void>][] = [
  [
    'a resolved merge',
    'merge',
    async (repo) => {
      await expect(git(repo, ['merge', 'side'])).rejects.toThrow();
      await resolve(repo);
    },
  ],
  [
    'a rebase stopped at an exec',
    'rebase',
    async (repo) => {
      await expect(git(repo, ['rebase', '-x', 'false', 'HEAD~1'])).rejects.toThrow();
    },
  ],
  [
    'a resolved rebase conflict',
    'rebase',
    async (repo) => {
      await expect(git(repo, ['rebase', 'side'])).rejects.toThrow();
      await resolve(repo);
    },
  ],
  [
    'a resolved cherry-pick',
    'cherry-pick',
    async (repo) => {
      await expect(git(repo, ['cherry-pick', 'side'])).rejects.toThrow();
      await resolve(repo);
    },
  ],
  [
    'a revert',
    'revert',
    async (repo) => {
      await git(repo, ['revert', '--no-commit', 'HEAD']);
    },
  ],
  [
    'a multi-commit cherry-pick resolved with git commit',
    'cherry-pick or revert',
    async (repo) => {
      await expect(git(repo, ['cherry-pick', 'side', 'HEAD'])).rejects.toThrow();
      await resolve(repo);
      await git(repo, ['commit', '-q', '-m', 'resolved']);
    },
  ],
  [
    'a merge stopped inside a rebase',
    'rebase',
    async (repo) => {
      await expect(git(repo, ['merge', 'side'])).rejects.toThrow();
      await resolve(repo);
      await git(repo, ['commit', '-q', '-m', 'merged']);
      await expect(git(repo, ['rebase', '-f', '-r', 'HEAD~1'])).rejects.toThrow();
      await access(path.join(repo, '.git', 'MERGE_HEAD'));
      await access(path.join(repo, '.git', 'rebase-merge'));
      await resolve(repo);
    },
  ],
];

async function resolve(repo: string): Promise<void> {
  await git(repo, ['checkout', '--theirs', 'a.md']);
  await git(repo, ['add', 'a.md']);
}

const knowledgeFile = KB_DIR + '/entry.md';

async function commitScoped(repo: string, deletion = false): Promise<boolean> {
  if (!deletion) await writeFileNoFollow(repo, knowledgeFile, 'entry\n', { createParents: true });
  const empty = { findFirst: async () => null };
  const result = await commitKnowledgeTrees({
    workspace: repo,
    paths: [knowledgeFile],
    message: 'chore: x',
    db: { query: { users: empty, tasks: empty } } as never,
    taskId: 't',
    userId: 'u',
  });
  return result.committed;
}

const staged = async (repo: string) =>
  (await git(repo, ['diff', '--cached', '--name-only'])).split('\n');

describe('a scoped commit holds while a git operation is open', () => {
  it.each(HELD)('%s', async (_name, word, start) => {
    const repo = await fixture();
    await start(repo);
    const before = await head(repo);
    await expect(commitScoped(repo)).rejects.toHaveProperty(
      'message',
      `git scoped commit refused during an open ${word}; finish or abort it first`,
    );
    expect(await head(repo)).toBe(before);
    expect(await staged(repo)).not.toContain(knowledgeFile);
  });

  it('holds a staged knowledge deletion during a rebase even when no add is needed', async () => {
    const repo = await fixture();
    await commitScoped(repo);
    await expect(git(repo, ['rebase', '-x', 'false', 'HEAD~1'])).rejects.toThrow();
    await git(repo, ['rm', '--', knowledgeFile]);
    const before = await head(repo);
    await expect(commitScoped(repo, true)).rejects.toThrow(
      'git scoped commit refused during an open rebase',
    );
    expect(await head(repo)).toBe(before);
    expect(await staged(repo)).toContain(knowledgeFile);
  });

  it('commits knowledge on a detached HEAD without moving the branch', async () => {
    const repo = await fixture();
    const before = await head(repo);
    await git(repo, ['checkout', '--detach']);
    expect(await commitScoped(repo)).toBe(true);
    expect(await git(repo, ['rev-parse', 'HEAD^'])).toBe(before);
    expect(await git(repo, ['rev-parse', 'main'])).toBe(before);
    expect(await git(repo, ['show', 'HEAD:' + knowledgeFile])).toBe('entry\n');
  });

  it('a linked worktree mid-rebase is refused', async () => {
    const { worktree } = await linkedFixture();
    await expect(git(worktree, ['rebase', '-x', 'false', 'HEAD~1'])).rejects.toThrow();
    const before = await head(worktree);
    await expect(commitScoped(worktree)).rejects.toThrow(
      'git scoped commit refused during an open rebase',
    );
    expect(await head(worktree)).toBe(before);
  });

  it('a linked worktree with no operation commits', async () => {
    const { worktree } = await linkedFixture();
    const before = await head(worktree);
    expect(await commitScoped(worktree)).toBe(true);
    expect(await head(worktree)).not.toBe(before);
  });

  it.each(['branch', 'tag'])('a %s named MERGE_HEAD is not a merge', async (kind) => {
    const repo = await fixture();
    await git(repo, [kind, 'MERGE_HEAD']);
    const before = await head(repo);
    expect(await commitScoped(repo)).toBe(true);
    expect(await head(repo)).not.toBe(before);
  });

  it.each(['branch', 'tag'])(
    'with nothing staged a %s named MERGE_HEAD leaves a whole-index commit a no-op',
    async (kind) => {
      const repo = await fixture();
      await git(repo, [kind, 'MERGE_HEAD']);
      const before = await head(repo);
      expect(await gitCommitStaged(repo, 'chore: x', GIT_ENV as Record<string, string>)).toBe(
        false,
      );
      expect(await head(repo)).toBe(before);
    },
  );
});

/** What run-app's Finish does with a preview. */
async function commitPreviewed(repo: string): Promise<boolean> {
  const preview = await gitPreview(repo);
  return commitGitPreview(repo, preview, 'chore: x', GIT_ENV as Record<string, string>);
}

describe('a pinned preview commit holds while a git operation is open', () => {
  it.each(HELD)('%s', async (_name, word, start) => {
    const repo = await fixture();
    await start(repo);
    const before = await head(repo);
    await expect(commitPreviewed(repo)).rejects.toHaveProperty(
      'message',
      `Finish or abort the open ${word} before committing session edits.`,
    );
    expect(await head(repo)).toBe(before);
  });

  it.each(['branch', 'tag'])('a %s named MERGE_HEAD is not a merge', async (kind) => {
    const repo = await fixture();
    await git(repo, [kind, 'MERGE_HEAD']);
    const before = await head(repo);
    expect(await commitPreviewed(repo)).toBe(true);
    expect(await head(repo)).not.toBe(before);
  });
});

/** What gate 3 does: `add -A`, then the whole index. Only a lone merge is concluded by it. */
describe('a whole-index commit holds while a rebase, cherry-pick or revert is open', () => {
  it.each(HELD.filter(([name]) => name !== 'a resolved merge'))(
    '%s',
    async (_name, word, start) => {
      const repo = await fixture();
      await start(repo);
      await git(repo, ['add', '-A']);
      const before = await head(repo);
      await expect(
        gitCommitStaged(repo, 'chore: x', GIT_ENV as Record<string, string>),
      ).rejects.toHaveProperty(
        'message',
        `git commit refused during an open ${word}; finish or abort it first`,
      );
      expect(await head(repo)).toBe(before);
    },
  );

  it('names three unmerged paths and counts the rest', async () => {
    const repo = await fixture();
    const write = async (body: string) => {
      for (const name of ['f1', 'f2', 'f3', 'f4']) await writeFile(path.join(repo, name), body);
      await git(repo, ['add', 'f1', 'f2', 'f3', 'f4']);
      await git(repo, ['commit', '-q', '-m', body]);
    };
    await git(repo, ['checkout', '-q', 'side']);
    await write('side');
    await git(repo, ['checkout', '-q', 'main']);
    await write('main');
    await expect(git(repo, ['merge', 'side'])).rejects.toThrow();
    expect(await wholeIndexRefusal(repo)).toBe(
      'git commit refused: 5 unmerged paths ("a.md", "f1", "f2" and 2 more); resolve them first',
    );
  });

  it('a lone resolved merge is concluded', async () => {
    const repo = await fixture();
    await expect(git(repo, ['merge', 'side'])).rejects.toThrow();
    await resolve(repo);
    await git(repo, ['add', '-A']);
    expect(await gitCommitStaged(repo, 'chore: x', GIT_ENV as Record<string, string>)).toBe(true);
    expect(
      (await git(repo, ['rev-list', '--parents', '-1', 'HEAD'])).trim().split(' '),
    ).toHaveLength(3);
  });
});
