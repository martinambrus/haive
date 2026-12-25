import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as gitExec from '../../../repo/git-exec.js';

const m = vi.hoisted(() => ({ loadPreviousStepOutput: vi.fn() }));
vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));

import {
  COMPARE_MAX_BYTES,
  checkReviewerPersonas,
  loadTaskReviewerPersonaCheck,
  reviewerPersonasRow,
} from './_reviewer-persona-edits.js';

// What a person at the gate is told when the change under review touched the persona of a seat that
// judges it. Reviewers read their persona from the fork point, so an edit never applied to this
// review; the row says which files, and which copy judged.

const exec = promisify(execFile);
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', ['-c', 'gc.auto=0', ...args], { cwd, env })).stdout.trim();

const persona = (body: string) => `---\nname: x\ndescription: d\n---\n\n${body}\n`;
const PEER = '.claude/agents/peer-reviewer.md';
const SECURITY = '.claude/agents/security-code-reviewer.md';
const WRITER = '.claude/agents/test-writer.md';

let template: string;
let root: string;
let tree: string;

async function put(rel: string, content: string, base = tree): Promise<void> {
  const abs = join(base, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

// Most controls use this base; only controls about a different fork-point body commit in their copy.
beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), 'haive-persona-edits-template-'));
  await git(template, 'init', '-q', '-b', 'main');
  await put(PEER, persona('BEFORE'), template);
  await put(WRITER, persona('BEFORE'), template);
  await git(template, 'add', '-A');
  await git(template, 'commit', '-qm', 'base');
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

async function changeBase(rel: string, content: string): Promise<void> {
  await put(rel, content, root);
  await git(root, 'add', '--', rel);
  await git(root, 'commit', '-qm', 'different base');
  await git(tree, 'reset', '--hard', 'main');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'haive-persona-edits-'));
  await cp(template, root, { recursive: true });
  tree = join(root, 'wt');
  await git(root, 'worktree', 'add', '-q', '-b', 'feature/x', tree, 'main');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('checkReviewerPersonas', () => {
  it('is unknown without added edits when the fork point resolves but its tree read fails', async () => {
    const realGitRun = gitExec.gitRun;
    const run = vi
      .spyOn(gitExec, 'gitRun')
      .mockImplementation(async (cwd, args, ...rest) =>
        args.includes('ls-tree')
          ? { code: 128, stdout: '', stderr: 'injected tree read failure' }
          : realGitRun(cwd, args, ...rest),
      );
    const check = await checkReviewerPersonas(tree, 'main');
    expect(run.mock.calls.some(([, args]) => args.includes('ls-tree'))).toBe(true);
    expect(check).toEqual({ state: 'unknown' });
    expect(check).not.toHaveProperty('edits');
    const row = reviewerPersonasRow(check);
    expect(row?.statusLabel).toBe('NOT CHECKED');
    expect(row?.body).not.toContain('added');
    expect(row?.detail).toBe('the fork point or its persona files could not be read');
  });

  it('reports nothing when no reviewer persona differs from the fork point', async () => {
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
  });

  it('names an edited reviewer persona, uncommitted or committed', async () => {
    await put(PEER, persona('AFTER'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'edited' }],
    });
    await git(tree, 'add', '-A');
    await git(tree, 'commit', '-qm', 'commit the edit');
    expect(await checkReviewerPersonas(tree, 'main')).toMatchObject({ state: 'edited' });
  });

  it('names a persona the change added, which no review used', async () => {
    await put(SECURITY, persona('ADDED'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'security-code-reviewer', rel: SECURITY, change: 'added' }],
    });
  });

  it('names a persona the change added as a link, without following it', async () => {
    await mkdir(join(tree, '.claude/agents'), { recursive: true });
    await symlink('/etc/hostname', join(tree, SECURITY));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'security-code-reviewer', rel: SECURITY, change: 'added', link: true }],
    });
  });

  it('names a persona whose fork-point copy is too large to compare, never calling it added or unchanged', async () => {
    expect(COMPARE_MAX_BYTES).toBe(1024 * 1024);
    const maxBytes = 64;
    const big = persona('X'.repeat(maxBytes));
    await changeBase(PEER, big);
    expect(await checkReviewerPersonas(tree, 'main', { maxBytes })).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'edited' }],
    });
  });

  it.each([
    ['fork-point', '\r\n', '\n'],
    ['working', '\n', '\r\n'],
  ])(
    'names a persona when only the %s copy is over the size bound',
    async (_label, forkEol, workingEol) => {
      const text = persona('A\nB\nC');
      const maxBytes = Buffer.byteLength(text) + 1;
      expect(Buffer.byteLength(text.replaceAll('\n', '\r\n'))).toBeGreaterThan(maxBytes);
      await changeBase(PEER, text.replaceAll('\n', forkEol));
      await put(PEER, text.replaceAll('\n', workingEol));
      expect(await checkReviewerPersonas(tree, 'main', { maxBytes })).toEqual({
        state: 'edited',
        edits: [{ id: 'peer-reviewer', rel: PEER, change: 'edited' }],
      });
    },
  );

  it('names a persona the change removed', async () => {
    await rm(join(tree, PEER));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'removed' }],
    });
  });

  it('names a persona replaced by a link', async () => {
    await rm(join(tree, PEER));
    await symlink('/etc/hostname', join(tree, PEER));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'edited' }],
    });
  });

  it('does not report the persona of a seat that writes', async () => {
    await put(WRITER, persona('AFTER'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
  });

  it('does not report a change of line endings alone', async () => {
    await changeBase(PEER, persona('A\nB'));
    await put(PEER, persona('A\nB').replaceAll('\n', '\r\n'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
  });

  it('looks in every markdown agents directory', async () => {
    await changeBase('.grok/agents/simplicity-reviewer.md', persona('BEFORE'));
    await put('.grok/agents/simplicity-reviewer.md', persona('AFTER'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [
        {
          id: 'simplicity-reviewer',
          rel: '.grok/agents/simplicity-reviewer.md',
          change: 'edited',
        },
      ],
    });
  });

  it('is unknown when the fork point cannot be found', async () => {
    await put(PEER, persona('AFTER'));
    for (const base of [null, 'gone', '--bad']) {
      expect(await checkReviewerPersonas(tree, base), String(base)).toEqual({ state: 'unknown' });
    }
  });
});

describe('checkReviewerPersonas with persona paths committed as links', () => {
  const DIR = '.claude/agents';
  const SHARED = 'shared-agents';

  /** A base where `link` is a committed link to `target`, checked out in the worktree. */
  async function linkBase(link: string, target: string, ...also: string[]): Promise<void> {
    await rm(join(root, link), { recursive: true, force: true });
    await mkdir(dirname(join(root, link)), { recursive: true });
    await symlink(target, join(root, link));
    await git(root, 'add', '-A', '--', link, ...also);
    await git(root, 'commit', '-qm', 'linked persona path');
    await git(tree, 'reset', '--hard', 'main');
  }

  /** `.claude/agents` linked to a directory of the repository that holds a judging persona. */
  async function linkAgentsDir(): Promise<void> {
    await put(`${SHARED}/peer-reviewer.md`, persona('BEFORE'), root);
    await linkBase(DIR, `../${SHARED}`, SHARED);
  }

  const relink = async (link: string, target: string) => {
    await rm(join(tree, link), { recursive: true, force: true });
    await symlink(target, join(tree, link));
  };

  it('says nothing about a linked agents directory the change left alone', async () => {
    await linkAgentsDir();
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
  });

  it('says nothing about a linked persona file the change left alone', async () => {
    await put(`${SHARED}/peer-reviewer.md`, persona('BEFORE'), root);
    await linkBase(PEER, `../../${SHARED}/peer-reviewer.md`, SHARED);
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
  });

  it.each([
    ['agents directory', () => linkAgentsDir(), DIR],
    [
      'persona file',
      async () => {
        await put(`${SHARED}/peer-reviewer.md`, persona('BEFORE'), root);
        await linkBase(PEER, `../../${SHARED}/peer-reviewer.md`, SHARED);
      },
      PEER,
    ],
  ])(
    'says nothing about a linked %s checked out as a file, as core.symlinks=false does',
    async (_label, link, at) => {
      await link();
      await git(root, 'config', 'core.symlinks', 'false');
      await rm(join(tree, at));
      await git(tree, 'checkout', '--', at);
      expect((await lstat(join(tree, at))).isFile()).toBe(true);
      expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
    },
  );

  it('follows no link out of the repository', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'haive-persona-edits-outside-'));
    try {
      await put('peer-reviewer.md', persona('BEFORE'), outside);
      await linkBase(DIR, outside);
      await put('peer-reviewer.md', persona('AFTER'), outside);
      expect(await checkReviewerPersonas(tree, 'main')).toEqual({ state: 'unchanged' });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('names a linked directory the change points elsewhere, once', async () => {
    await linkAgentsDir();
    await put('other-agents/peer-reviewer.md', persona('AFTER'));
    await relink(DIR, '../other-agents');
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ rel: DIR, change: 'edited', link: true }],
    });
  });

  it('names the link and the new personas when the change puts a directory in its place', async () => {
    await linkAgentsDir();
    await rm(join(tree, DIR));
    await put(PEER, persona('AFTER'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [
        { id: 'peer-reviewer', rel: PEER, change: 'added' },
        { rel: DIR, change: 'edited', link: true },
      ],
    });
  });

  it('names the link and the fork-point copies when the change puts a link over them', async () => {
    await put(`${SHARED}/peer-reviewer.md`, persona('AFTER'));
    await relink(DIR, `../${SHARED}`);
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [
        { id: 'peer-reviewer', rel: PEER, change: 'edited' },
        { rel: DIR, change: 'edited', link: true },
      ],
    });
  });

  it('names a linked directory the change added once, not each persona id', async () => {
    await mkdir(join(tree, '.grok'), { recursive: true });
    await symlink('/etc', join(tree, '.grok/agents'));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ rel: '.grok/agents', change: 'added', link: true }],
    });
  });

  it('names a linked directory the change removed', async () => {
    await linkAgentsDir();
    await rm(join(tree, DIR));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ rel: DIR, change: 'removed', link: true }],
    });
  });

  it('marks a linked persona file the change removed as a link', async () => {
    await put(`${SHARED}/peer-reviewer.md`, persona('BEFORE'), root);
    await linkBase(PEER, `../../${SHARED}/peer-reviewer.md`, SHARED);
    await rm(join(tree, PEER));
    expect(await checkReviewerPersonas(tree, 'main')).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'removed', link: true }],
    });
  });

  it('promises no fork-point copy behind a link, and calls it a path', () => {
    const row = reviewerPersonasRow({
      state: 'edited',
      edits: [{ rel: DIR, change: 'removed', link: true }],
    });
    expect(row?.detail).toBe('1 reviewer persona path differs from the fork point');
    expect(row?.body).toContain(
      '`.claude/agents` (a link): removed. Judging seats follow no link, so nothing behind it judged this change.',
    );
    expect(row?.body).not.toContain('removed. Judging seats receive the fork-point copy');
  });
});

describe('loadTaskReviewerPersonaCheck', () => {
  const warn = vi.fn();
  // The check also reads the task's pinned steps, for the personas of the ones that judge.
  const db = { query: { tasks: { findFirst: async () => ({ customSteps: null }) } } };
  const ctx = { db, taskId: 'task-1', logger: { warn } } as never;
  const recorded = (output: unknown) => m.loadPreviousStepOutput.mockResolvedValue({ output });

  beforeEach(() => {
    m.loadPreviousStepOutput.mockReset();
    warn.mockReset();
  });

  it('compares the worktree 01-worktree-setup recorded with its fork point', async () => {
    await put(PEER, persona('AFTER'));
    recorded({ worktreePath: tree, baseBranch: 'main' });
    expect(await loadTaskReviewerPersonaCheck(ctx)).toMatchObject({ state: 'edited' });
    expect(m.loadPreviousStepOutput).toHaveBeenCalledWith(db, 'task-1', '01-worktree-setup');
  });

  it.each([
    ['no row', null],
    ['no worktree path', { mode: 'root' }],
    ['an empty worktree path', { worktreePath: '' }],
  ])('has nothing to compare with %s', async (_label, output) => {
    m.loadPreviousStepOutput.mockResolvedValue(output === null ? null : { output });
    const check = await loadTaskReviewerPersonaCheck(ctx);
    expect(reviewerPersonasRow(check)?.statusLabel).toBe('NOT CHECKED');
    expect(reviewerPersonasRow(check)?.detail).toContain('no fork point in root mode');
  });

  it('is unknown, never an error, when the base branch is not recorded or the tree is gone', async () => {
    recorded({ worktreePath: tree });
    expect(await loadTaskReviewerPersonaCheck(ctx)).toEqual({ state: 'unknown' });
    recorded({ worktreePath: join(root, 'no-such-tree'), baseBranch: 'main' });
    expect(await loadTaskReviewerPersonaCheck(ctx)).toEqual({ state: 'unknown' });
  });
});

describe('reviewerPersonasRow', () => {
  it('adds no row when nothing was edited or nothing was checked', () => {
    expect(reviewerPersonasRow({ state: 'unchanged' })).toBeNull();
    expect(reviewerPersonasRow(undefined)).toBeNull();
  });

  it('warns, names each file with what happened to it, and says which copy judged', () => {
    const row = reviewerPersonasRow({
      state: 'edited',
      edits: [
        { id: 'peer-reviewer', rel: PEER, change: 'edited' },
        { id: 'security-code-reviewer', rel: SECURITY, change: 'added' },
      ],
    })!;
    expect(row.label).toBe('Reviewer personas');
    expect(row.status).toBe('warn');
    expect(row.statusLabel).toBe('EDITED');
    expect(row.defaultOpen).toBe(true);
    expect(row.detail).toBe('2 reviewer persona files differ from the fork point');
    expect(row.body).toContain(PEER);
    expect(row.body).toContain('edited');
    expect(row.body).toContain(SECURITY);
    expect(row.body).toContain('added');
    expect(row.body).toContain('copy from the commit this task branched from');
    expect(row.body).not.toContain('copy judged this change');
    expect(row.body).not.toContain('copy still judged this change');
    expect(row.body).toContain('when they receive a persona');
  });

  it('says plainly when it could not tell', () => {
    const row = reviewerPersonasRow({ state: 'unknown' })!;
    expect(row.status).toBe('info');
    expect(row.statusLabel).toBe('NOT CHECKED');
    expect(row.body).toContain('fork point');
    expect(row.body).toContain('does not say which persona earlier reviews received');
    expect(row.body).not.toContain('built-in protocol');
  });
});
