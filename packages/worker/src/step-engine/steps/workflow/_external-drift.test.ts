import { portableSettingsOf } from '@haive/shared/project-state';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { StepContext } from '../../step-definition.js';
import { killGit } from '../../../../test/support/kill-git.js';
import { gitTemplate } from '../../../../test/support/git-template.js';
import {
  externalCommitBlock,
  resolveExternalDrift,
  parseCommitLog,
  resolveBranchPoint,
  type ExternalCommit,
} from './_external-drift.js';

vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: async () => null,
}));
vi.mock('../../../repo/task-worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../repo/task-worktree.js')>()),
  loadTaskWorktreeDecision: async () => ({ kind: 'root' }),
}));

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}

async function commit(dir: string, file: string, body: string, message: string): Promise<string> {
  await writeFile(path.join(dir, file), body, 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', message]);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

async function repo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'ext-drift-'));
  made.push(root);
  await git(root, ['init', '-b', 'main']);
  await commit(root, 'base.txt', 'base\n', 'base');
  return root;
}

/** The exact argv `resolveExternalDrift` runs, so the parser is exercised against real
 *  git output rather than a fixture someone hand-wrote to match the parser. */
async function logRange(dir: string, range: string): Promise<string> {
  return git(dir, ['log', '--format=%x00%H%x1f%s', '--name-only', '-z', '--no-merges', range]);
}

describe('parseCommitLog', () => {
  it('reads real git output back as commits with their own paths', async () => {
    const dir = await repo();
    const from = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const one = await commit(dir, 'a.txt', 'a\n', 'add a');
    const two = await commit(dir, 'b.txt', 'b\n', 'add b');

    const parsed = parseCommitLog(await logRange(dir, `${from}..${two}`));
    expect(parsed.map((p) => p.commit.sha)).toEqual([two, one]);
    expect(parsed.map((p) => p.commit.subject)).toEqual(['add b', 'add a']);
    // Each commit keeps its OWN files — the whole reason this is one `log` call and not a
    // range-wide `diff`, which would attribute every file to every commit.
    expect(parsed.map((p) => p.paths)).toEqual([['b.txt'], ['a.txt']]);
  });

  it('keeps a commit that touched no files', async () => {
    const dir = await repo();
    const from = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await git(dir, ['commit', '--allow-empty', '-m', 'chore: empty']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const parsed = parseCommitLog(await logRange(dir, `${from}..${head}`));
    // Dropping it would under-report the range, and "no files" is a fact about the commit,
    // not a reason to hide that it happened.
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.commit.subject).toBe('chore: empty');
    expect(parsed[0]?.paths).toEqual([]);
  });

  it('survives a subject containing the record separators it is parsed with', async () => {
    const dir = await repo();
    const from = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    // A colon-and-dash subject is ordinary; the point is that nothing in normal prose can
    // forge the NUL/US framing, so the sha and the subject stay whole.
    const sha = await commit(dir, 'c.txt', 'c\n', 'fix(auth): token expiry uses <= not <');

    const parsed = parseCommitLog(await logRange(dir, `${from}..${sha}`));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.commit.sha).toBe(sha);
    expect(parsed[0]?.commit.subject).toBe('fix(auth): token expiry uses <= not <');
  });

  it('keeps a name git would C-quote, and a commit with no files between two that have some', async () => {
    const dir = await repo();
    const from = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await commit(dir, 'a b.txt', 'a\n', 'add spaced');
    await git(dir, ['commit', '--allow-empty', '-m', 'chore: empty']);
    await writeFile(path.join(dir, 'é.txt'), 'e\n', 'utf8');
    await writeFile(path.join(dir, 'q"uote.txt'), 'q\n', 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'add accented']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();

    const parsed = parseCommitLog(await logRange(dir, `${from}..${head}`));
    expect(parsed.map((p) => p.commit.subject)).toEqual([
      'add accented',
      'chore: empty',
      'add spaced',
    ]);
    expect(parsed.map((p) => [...p.paths].sort())).toEqual([
      ['q"uote.txt', 'é.txt'].sort(),
      [],
      ['a b.txt'],
    ]);
  });

  it('returns nothing for an empty range', async () => {
    const dir = await repo();
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(parseCommitLog(await logRange(dir, `${head}..${head}`))).toEqual([]);
  });
});

describe('resolveBranchPoint', () => {
  it('is the fork point, not HEAD, so this task own commits stay out of the range', async () => {
    const dir = await repo();
    const fork = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await git(dir, ['checkout', '-q', '-b', 'feature']);
    const mine = await commit(dir, 'mine.txt', 'mine\n', 'my own work');

    const point = await resolveBranchPoint(dir, 'main');
    expect(point).toBe(fork);
    expect(point).not.toBe(mine);
  });

  it('falls back to HEAD when the base branch is gone', async () => {
    const dir = await repo();
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(await resolveBranchPoint(dir, 'no-such-branch')).toBe(head);
    expect(await resolveBranchPoint(dir, null)).toBe(head);
  });

  it('is null where there is no history to fork from', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ext-drift-empty-'));
    made.push(dir);
    await git(dir, ['init', '-b', 'main']);
    expect(await resolveBranchPoint(dir, 'main')).toBeNull();
  });
});

describe('externalCommitBlock', () => {
  const drift = (over: { commits?: ExternalCommit[]; commitsOmitted?: number }) => ({
    commits: [],
    commitsOmitted: 0,
    ...over,
  });

  it('states the cap instead of silently truncating', () => {
    const block = externalCommitBlock(
      drift({ commits: [{ sha: 'abcdef1234', subject: 'add thing' }], commitsOmitted: 7 }),
    );
    expect(block).toContain('abcdef12 add thing');
    expect(block).toContain('+7 further commit(s) not listed');
  });

  it('says nothing about a cap that did not apply', () => {
    const block = externalCommitBlock(
      drift({ commits: [{ sha: 'abcdef1234', subject: 'add thing' }] }),
    );
    expect(block).toBe('- abcdef12 add thing');
  });
});

describe('resolveExternalDrift watermark check', () => {
  let restore: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await restore?.();
    restore = null;
  });
  const ctxFor = (dir: string, kbSyncedCommit: string): StepContext =>
    ({
      taskId: 't',
      repoPath: dir,
      workspacePath: dir,
      db: {
        query: {
          tasks: {
            findFirst: async () => ({ repositoryId: 'r', worktreeBranch: null, worktreePath: dir }),
          },
          repositories: {
            findFirst: async () => ({ branch: 'main', kbSyncedCommit, planSyncedCommit: null }),
          },
        },
      },
    }) as unknown as StepContext;

  it('a missing watermark cannot mark unseen history reviewed', async () => {
    const dir = await repo();
    const drift = await resolveExternalDrift(ctxFor(dir, 'f'.repeat(40)), 'kb');
    expect(drift.firstRun).toBe(false);
    expect(drift.measured).toBe(false);
  });

  const rangeCtx = (dir: string, since: string) => {
    const ctx = ctxFor(dir, since);
    const query = { from: () => query, where: () => Promise.resolve([]), innerJoin: () => query };
    (ctx.db as unknown as { select: unknown }).select = () => query;
    return ctx;
  };

  it('T122 shared KB progress leaves an empty duplicate-review range', async () => {
    const dir = await repo();
    const old = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const reviewed = await commit(dir, 'reviewed.txt', 'reviewed\n', 'A reviewed this change');
    const settings = portableSettingsOf({
      scopeExcludeGlobs: null,
      rtkEnabled: null,
      rtkVersion: null,
      lspServers: null,
      lspServerVersions: null,
      chromeDevtoolsMcpVersion: null,
      reviewDimensions: null,
      agentRulesOverride: null,
      kbSyncedCommit: reviewed,
    });
    const imported = (settings['review-watermarks'] as { kbSyncedCommit?: string } | undefined)
      ?.kbSyncedCommit;
    const drift = await resolveExternalDrift(rangeCtx(dir, imported ?? old), 'kb');
    expect(drift.commits).toEqual([]);
    expect(drift.measured).toBe(true);
  });

  it('T122 excludes state and plan paths while retaining code and KB from mixed commits', async () => {
    const dir = await repo();
    const old = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await mkdir(path.join(dir, '.haive-data/state/settings'), { recursive: true });
    await commit(dir, '.haive-data/state/settings/review-watermarks.json', '{}\n', 'state only');
    await commit(dir, '.haive-data/plan.json', '{}\n', 'plan only');
    await writeFile(path.join(dir, '.haive-data/plan.md'), '# Plan\n');
    await commit(dir, 'real-code.ts', 'export const code = 1;\n', 'mixed code and projection');
    await mkdir(path.join(dir, '.haive-data/knowledge_base'), { recursive: true });
    await commit(dir, '.haive-data/knowledge_base/overview.md', '# KB\n', 'KB remains real drift');
    const drift = await resolveExternalDrift(rangeCtx(dir, old), 'kb');
    expect(drift.commits.map((c) => c.subject)).toEqual([
      'KB remains real drift',
      'mixed code and projection',
    ]);
    expect(drift.changedPaths.sort()).toEqual(
      ['.haive-data/knowledge_base/overview.md', 'real-code.ts'].sort(),
    );
  });

  it('a watermark check that gave no answer is unmeasured, not a first run', async () => {
    const dir = await repo();
    const old = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const head = await commit(dir, 'a.txt', 'a\n', 'add a');
    restore = (await killGit(['cat-file', '-e'])).restore;
    const drift = await resolveExternalDrift(ctxFor(dir, old), 'kb');
    expect(drift.measured).toBe(false);
    expect(drift.firstRun).toBe(false);
    expect(drift.reason).toBeTruthy();
    expect(drift.branchPoint).toBe(head);
    expect(drift.since).toBe(old);
  });
});

// base, then one and two on `main`; a replace ref or graft on `two` must not change what was landed.
const drifted = gitTemplate(async (dir) => {
  await git(dir, ['init', '-q', '-b', 'main']);
  const base = await commit(dir, 'base.txt', 'base\n', 'base');
  const one = await commit(dir, 'one.txt', 'one\n', 'one');
  const two = await commit(dir, 'two.txt', 'two\n', 'two');
  return { base, one, two };
});

async function driftFixture() {
  const { dir, data } = await drifted.copy();
  made.push(dir);
  return { dir, ...data };
}

async function graft(dir: string, ...commits: string[]): Promise<void> {
  await mkdir(path.join(dir, '.git/info'), { recursive: true });
  await writeFile(path.join(dir, '.git/info/grafts'), `${commits.join(' ')}\n`);
}

/** A commit with the tree of `of` and no parents. */
const orphanOf = async (dir: string, of: string) =>
  (await git(dir, ['commit-tree', `${of}^{tree}`, '-m', 'orphan'])).trim();

describe('resolveExternalDrift reads history from the stored objects', () => {
  const ctxFor = (dir: string, kbSyncedCommit: string): StepContext => {
    const query = { from: () => query, where: () => Promise.resolve([]), innerJoin: () => query };
    return {
      taskId: 't',
      repoPath: dir,
      workspacePath: dir,
      db: {
        query: {
          tasks: {
            findFirst: async () => ({ repositoryId: 'r', worktreeBranch: null, worktreePath: dir }),
          },
          repositories: {
            findFirst: async () => ({ branch: 'main', kbSyncedCommit, planSyncedCommit: null }),
          },
        },
        select: () => query,
      },
    } as unknown as StepContext;
  };

  it.each(['graft', 'replace ref'] as const)(
    'a %s cannot cut a landed commit out of the range',
    async (how) => {
      const { dir, base, one, two } = await driftFixture();
      const orphan = await orphanOf(dir, two);
      if (how === 'graft') await graft(dir, two, orphan);
      else {
        const other = await git(dir, ['commit-tree', `${two}^{tree}`, '-p', orphan, '-m', 'two']);
        await git(dir, ['replace', two, other.trim()]);
      }
      const drift = await resolveExternalDrift(ctxFor(dir, base), 'kb');
      expect(drift.commits.map((c) => c.sha)).toEqual([two, one]);
      expect(drift.measured).toBe(true);
    },
  );

  it("a graft cannot move the branch point onto the task's own commit", async () => {
    const { dir, two } = await driftFixture();
    await git(dir, ['checkout', '-q', '-b', 'feature']);
    const mine = await commit(dir, 'mine.txt', 'mine\n', 'my own work');
    await git(dir, ['checkout', '-q', 'main']);
    const main = await commit(dir, 'main.txt', 'main\n', 'main moved on');
    await git(dir, ['checkout', '-q', 'feature']);
    await graft(dir, main, two, mine);
    expect(await resolveBranchPoint(dir, 'main')).toBe(two);
  });
});
