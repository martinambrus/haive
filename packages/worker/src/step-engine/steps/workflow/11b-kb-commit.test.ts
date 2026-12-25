import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { hasKbToCommit, kbCommitStep } from './11b-kb-commit.js';
import type { StepContext, StepApplyArgs } from '../../step-definition.js';

const exec = promisify(execFile);

// Deterministic identity for the test repo's setup commits (apply() itself uses
// the FALLBACK identity because the stub db returns no user).
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@haive.local',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@haive.local',
};

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}

/** A temp repo with one initial commit, ready for a KB file to be added. */
async function initRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-commit-'));
  await git(dir, ['init', '-b', 'main']);
  await writeFile(path.join(dir, 'README.md'), '# repo\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'initial']);
  return dir;
}

// apply() reaches resolveGitEnv, which skips the repo lookup on a ctx with no taskId and
// reads db.query.users.findFirst; returning undefined makes it fall back to the built-in
// identity, so no git config needed.
const stubCtx = {
  logger: { info: () => {} },
  userId: 'u1',
  db: { query: { users: { findFirst: async () => undefined } } },
} as unknown as StepContext;

function applyArgs(
  detected: {
    hasGit: boolean;
    workspacePath: string;
    dirtyFiles: string[];
    statusSummary: string;
    knowledgeDiffArtifactPath: string | null;
  },
  formValues: Record<string, unknown>,
): StepApplyArgs<typeof detected> {
  return { detected, formValues, iteration: 0, previousIterations: [] };
}

describe('11b hasKbToCommit (shouldRun gate)', () => {
  it('commits deletion-only learning captures', () => {
    expect(hasKbToCommit({ written: [], deleted: ['.haive-data/learnings/obsolete.md'] })).toBe(
      true,
    );
    expect(hasKbToCommit({ written: [], deleted: [] })).toBe(false);
  });

  it('commits accepted KB sync edits even when no learnings were written', () => {
    const output = {
      written: [],
      investigationWritten: null,
      kbSync: { changes: [{ file: '.haive-data/knowledge_base/API_REFERENCE.md', op: 'update' }] },
      kbReverted: false,
    };
    expect(hasKbToCommit(output)).toBe(true);
    expect(hasKbToCommit({ ...output, kbReverted: true })).toBe(false);
    expect(hasKbToCommit({ ...output, kbSync: { changes: [] } })).toBe(false);
  });

  it('is true when learnings were written or a LOCAL investigation file was written', () => {
    expect(hasKbToCommit({ written: ['.haive-data/learnings/x.md'] })).toBe(true);
    expect(
      hasKbToCommit({ investigationWritten: '.haive-data/knowledge_base/investigations/x.md' }),
    ).toBe(true);
  });

  it('is false when nothing was written or the investigation was promoted to global', () => {
    expect(hasKbToCommit({ written: [], investigationWritten: null })).toBe(false);
    // A global promotion writes NO file, so there is nothing on disk to commit.
    expect(hasKbToCommit({ written: [], investigationWritten: 'global-kb:abc123' })).toBe(false);
    expect(hasKbToCommit(null)).toBe(false);
  });
});

describe('11b shouldRun', () => {
  const KB = '.haive-data/knowledge_base';
  // What a Retry of the learning step reports when it wrote nothing new.
  const noChange = { written: [], deleted: [], investigationWritten: null, kbSync: null };
  let seed: string;

  // One committed page, built once; every test copies it.
  beforeAll(async () => {
    seed = await initRepo();
    await mkdir(path.join(seed, KB), { recursive: true });
    await writeFile(path.join(seed, KB, 'API_REFERENCE.md'), '# API\n', 'utf8');
    await git(seed, ['add', '-A']);
    await git(seed, ['commit', '-m', 'seed']);
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
  });

  /** A repository with one committed page, and a task whose worktree it is, unless told otherwise. */
  async function setup(opts: { worktree?: boolean } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'kb-commit-'));
    await cp(seed, dir, { recursive: true });
    const fake = createFakeDb({ taskSteps: schema.taskSteps });
    const taskId = randomUUID();
    const worktree = opts.worktree === false ? {} : { worktreePath: dir };
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: '01-worktree-setup',
      round: 0,
      output: worktree,
    });
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: '11-phase-8-learning',
      round: 0,
      output: noChange,
    });
    const ctx = { ...stubCtx, taskId, workspacePath: dir, db: fake.db } as unknown as StepContext;
    return { dir, ctx };
  }

  const shouldRun = async (
    opts: { worktree?: boolean },
    change: (dir: string) => Promise<void>,
  ): Promise<boolean> => {
    const { dir, ctx } = await setup(opts);
    try {
      await change(dir);
      return await kbCommitStep.shouldRun!(ctx);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it('runs on an edit left in the worktree, though the learning step reports no change', async () => {
    const edited = await shouldRun({}, (dir) =>
      writeFile(path.join(dir, KB, 'API_REFERENCE.md'), '# API\n\nNew.\n', 'utf8'),
    );
    expect(edited).toBe(true);
    const added = await shouldRun({}, async (dir) => {
      await mkdir(path.join(dir, '.haive-data/learnings'), { recursive: true });
      await writeFile(path.join(dir, '.haive-data/learnings/x.md'), '# x\n', 'utf8');
    });
    expect(added).toBe(true);
  });

  it('stays skipped when the knowledge folders are clean', async () => {
    const outside = await shouldRun({}, (dir) =>
      writeFile(path.join(dir, 'README.md'), '# changed\n', 'utf8'),
    );
    expect(outside).toBe(false);
  });

  it('stays skipped, without failing, when the worktree is already gone', async () => {
    const gone = await shouldRun({}, (dir) => rm(dir, { recursive: true, force: true }));
    expect(gone).toBe(false);
  });

  it('leaves the repository root alone when the task has no worktree', async () => {
    const root = await shouldRun({ worktree: false }, (dir) =>
      writeFile(path.join(dir, KB, 'API_REFERENCE.md'), '# Mine\n', 'utf8'),
    );
    expect(root).toBe(false);
  });
});

describe('11b form', () => {
  it('defaults the commit checkbox on when KB files are dirty (auto-continue commits)', () => {
    const schema = kbCommitStep.form!(stubCtx, {
      hasGit: true,
      workspacePath: '/ws',
      dirtyFiles: ['.haive-data/knowledge_base/investigations/x.md'],
      statusSummary: '?? .haive-data/knowledge_base/investigations/x.md',
      knowledgeDiffArtifactPath: null,
    });
    const commit = schema!.fields.find((f) => f.id === 'commit') as { default?: boolean };
    expect(commit.default).toBe(true);
  });

  it('defaults the commit checkbox off when there is nothing to commit', () => {
    const schema = kbCommitStep.form!(stubCtx, {
      hasGit: true,
      workspacePath: '/ws',
      dirtyFiles: [],
      statusSummary: 'No knowledge-base changes pending.',
      knowledgeDiffArtifactPath: null,
    });
    const commit = schema!.fields.find((f) => f.id === 'commit') as { default?: boolean };
    expect(commit.default).toBe(false);
  });
});

describe('11b detect', () => {
  it('reports a name git would C-quote exactly as it is, and a rename by its new name', async () => {
    const dir = await initRepo();
    try {
      const kb = '.haive-data/knowledge_base/investigations';
      await mkdir(path.join(dir, kb), { recursive: true });
      await writeFile(path.join(dir, kb, 'a b.md'), '# a\n', 'utf8');
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-m', 'seed']);
      await git(dir, ['mv', `${kb}/a b.md`, `${kb}/c d.md`]);
      await writeFile(path.join(dir, kb, 'é.md'), '# e\n', 'utf8');
      const chain: Record<string, unknown> = {};
      Object.assign(chain, {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async () => [],
      });
      const ctx = {
        ...stubCtx,
        workspacePath: dir,
        taskId: 't1',
        db: { select: () => chain },
        logger: { info: () => {}, warn: () => {} },
      } as unknown as StepContext;

      const detected = await kbCommitStep.detect!(ctx);
      expect([...detected.dirtyFiles].sort()).toEqual([`${kb}/c d.md`, `${kb}/é.md`]);
      expect(detected.statusSummary).toContain(`R  ${kb}/a b.md -> ${kb}/c d.md`);
      expect(detected.statusSummary).toContain(`?? ${kb}/é.md`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('11b apply', () => {
  it('stages and commits the knowledge-base files in the worktree', async () => {
    const dir = await initRepo();
    try {
      const kbDir = path.join(dir, '.haive-data', 'knowledge_base', 'investigations');
      await mkdir(kbDir, { recursive: true });
      await writeFile(path.join(kbDir, 'null-deref.md'), '# Null deref\n', 'utf8');

      const out = await kbCommitStep.apply(
        stubCtx,
        applyArgs(
          {
            hasGit: true,
            workspacePath: dir,
            dirtyFiles: ['.haive-data/knowledge_base/investigations/null-deref.md'],
            statusSummary: '?? .haive-data/knowledge_base/investigations/null-deref.md',
            knowledgeDiffArtifactPath: null,
          },
          { commit: true, commitMessage: 'docs: kb' },
        ),
      );

      expect(out.committed).toBe(true);
      expect(out.commitSha).toBeTruthy();
      // The KB file is in the new commit on the branch.
      const show = await git(dir, ['show', '--stat', '--name-only', 'HEAD']);
      expect(show).toContain('.haive-data/knowledge_base/investigations/null-deref.md');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not commit when the user unticks commit', async () => {
    const out = await kbCommitStep.apply(
      stubCtx,
      applyArgs(
        {
          hasGit: true,
          workspacePath: '/ws',
          dirtyFiles: ['x'],
          statusSummary: 'x',
          knowledgeDiffArtifactPath: null,
        },
        { commit: false },
      ),
    );
    expect(out.committed).toBe(false);
  });

  it('is a no-op when there is no git repo', async () => {
    const out = await kbCommitStep.apply(
      stubCtx,
      applyArgs(
        {
          hasGit: false,
          workspacePath: '/ws',
          dirtyFiles: [],
          statusSummary: '(no git)',
          knowledgeDiffArtifactPath: null,
        },
        { commit: true },
      ),
    );
    expect(out.committed).toBe(false);
  });
});
