import { cp, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { gitRun } from '../src/repo/git-exec.js';
import { commitKnowledgeTrees } from '../src/step-engine/steps/workflow/_kb-commit.js';

const identity = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

describe('knowledge commit with an empty learnings folder', () => {
  let template: string;
  let repo: string;
  async function command(args: string[], cwd = repo): Promise<string> {
    const result = await gitRun(cwd, args, identity);
    if (result.code !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  }
  const commit = () =>
    commitKnowledgeTrees({
      paths: [KB_DIR + '/page.md', LEARNINGS_DIR + '/lesson.md'],
      workspace: repo,
      message: 'knowledge',
      userId: 'u',
      taskId: 't',
      db: {
        query: {
          users: { findFirst: async () => null },
          tasks: { findFirst: async () => ({ repositoryId: null }) },
        },
      } as unknown as StepContext['db'],
    });
  const committed = () => command(['show', '--name-status', '--format=', 'HEAD']);
  const write = (rel: string, body: string, root = repo) =>
    writeFileNoFollow(root, rel, body, { createParents: true });

  beforeAll(async () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    template = await mkdtemp(path.join(tmpdir(), 'haive-kb-empty-template-'));
    await command(['init', '-q', '-b', 'main'], template);
    await write(`${KB_DIR}/entry.md`, 'base\n', template);
    await command(['add', '-A'], template);
    await command(['commit', '-qm', 'base'], template);
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await rm(template, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    repo = await mkdtemp(path.join(tmpdir(), 'haive-kb-empty-'));
    await cp(template, repo, { recursive: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  it('commits the knowledge-base change', async () => {
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });
    await write(`${KB_DIR}/page.md`, 'page\n');

    expect(await commit()).toMatchObject({ committed: true });

    expect(await committed()).toBe(`A\t${KB_DIR}/page.md`);
  });

  it('reports nothing to commit when nothing else changed', async () => {
    await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });

    expect(await commit()).toMatchObject({ committed: false, message: 'nothing to commit' });
  });

  it('commits a new learning together with the knowledge base', async () => {
    await write(`${LEARNINGS_DIR}/lesson.md`, 'lesson\n');
    await write(`${KB_DIR}/page.md`, 'page\n');

    expect(await commit()).toMatchObject({ committed: true });

    expect((await committed()).split('\n').sort()).toEqual(
      [`A\t${KB_DIR}/page.md`, `A\t${LEARNINGS_DIR}/lesson.md`].sort(),
    );
  });

  it.each(['unstaged', 'staged'])(
    'commits the %s removal of every learning when the folder stays',
    async (state) => {
      await write(`${LEARNINGS_DIR}/lesson.md`, 'lesson\n');
      await command(['add', '-A']);
      await command(['commit', '-qm', 'lesson']);
      await unlink(path.join(repo, LEARNINGS_DIR, 'lesson.md'));
      if (state === 'staged') await command(['add', '-A']);
      await mkdir(path.join(repo, LEARNINGS_DIR), { recursive: true });

      expect(await commit()).toMatchObject({ committed: true });

      expect(await committed()).toBe(`D\t${LEARNINGS_DIR}/lesson.md`);
    },
  );
});
