import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getTableColumns } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveGitEnv } from '../src/secrets/user-git-identity.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { upgradeCommitStep } from '../src/step-engine/steps/onboarding-upgrade/03-upgrade-commit.js';

vi.mock('../src/secrets/user-git-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/secrets/user-git-identity.js')>();
  return { ...actual, resolveGitEnv: vi.fn(actual.resolveGitEnv) };
});

/** Runs `change` once after the reset record is checked and before the commit: the step reads the
 *  git identity between the two. */
const beforeCommit = (change: () => Promise<void>) =>
  vi.mocked(resolveGitEnv).mockImplementationOnce(async () => {
    await change();
    return {};
  });

const run = promisify(execFile);
const git = async (repo: string, args: string[]): Promise<string> =>
  (await run('git', ['-C', repo, ...args])).stdout;

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const HAS_COLUMN = 'onboardingResetRemovals' in getTableColumns(schema.repositories);
const skill = (name: string) => `.claude/skills/${name}/SKILL.md`;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

type Removal = { path: string; oid: string };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function put(repo: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
  await writeFile(path.join(repo, rel), text);
}

const SKILLS = ['old', 'dropped', 'changed', 'person', 'blocked'];
const tempRepo = () => mkdtemp(path.join(tmpdir(), 'upgrade-commit-removals-'));

/** Built once and copied per test: a repository with every skill committed. */
let template: string;

beforeAll(async () => {
  template = await tempRepo();
  await git(template, ['init', '-q', '-b', 'main']);
  await git(template, ['config', 'user.email', 't@example.com']);
  await git(template, ['config', 'user.name', 'T']);
  await git(template, ['config', 'gc.auto', '0']);
  await put(template, 'README.md', 'r\n');
  for (const name of SKILLS) await put(template, skill(name), `${name} v1\n`);
  await git(template, ['add', '-A']);
  await git(template, ['commit', '-q', '-m', 'seed']);
});

afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

async function seeded(): Promise<string> {
  const repo = await tempRepo();
  dirs.push(repo);
  await cp(template, repo, { recursive: true });
  return repo;
}

const removal = async (repo: string, name: string): Promise<Removal> => ({
  path: skill(name),
  oid: (await git(repo, ['rev-parse', `HEAD:${skill(name)}`])).trim(),
});

function setup(record: Removal[], applyOutput: unknown) {
  const fake = createFakeDb({
    repositories: schema.repositories,
    repoCredentials: schema.repoCredentials,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    onboardingArtifacts: schema.onboardingArtifacts,
    users: schema.users,
    taskEvents: schema.taskEvents,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'repo',
    status: 'ready',
    ...(HAS_COLUMN ? { onboardingResetRemovals: record } : {}),
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    status: 'running',
  });
  fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '02-upgrade-apply',
    stepIndex: 1,
    title: 'apply',
    status: 'done',
    round: 0,
    output: applyOutput,
  });
  return fake;
}

const stored = (fake: ReturnType<typeof setup>): unknown =>
  (fake.rows(schema.repositories)[0] as Record<string, unknown>).onboardingResetRemovals;

async function apply(repo: string, fake: ReturnType<typeof setup>, commit = true) {
  const ctx = {
    repoPath: repo,
    workspacePath: repo,
    userId: USER,
    taskId: TASK,
    taskStepId: '00000000-0000-4000-8000-0000000000d1',
    logger,
    db: fake.db,
  } as unknown as StepContext;
  return upgradeCommitStep.apply(ctx, {
    detected: { hasGit: true } as never,
    formValues: { commit, commitMessage: 'chore: upgrade' },
    iteration: 0,
    previousIterations: [],
  });
}

const headFiles = async (repo: string): Promise<string[]> =>
  (await git(repo, ['ls-tree', '-r', '--name-only', 'HEAD'])).split('\n').filter(Boolean);

describe('03 commits the deletions a reset left', () => {
  it('stages them beside what 02 wrote and deleted, then clears the record', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old'), await removal(repo, 'changed')];
    for (const name of ['old', 'dropped', 'changed', 'person']) {
      await rm(path.join(repo, skill(name)));
    }
    // `changed` got a commit of its own since the reset, so its recorded oid no longer matches.
    await put(repo, skill('changed'), 'changed v2\n');
    await git(repo, ['add', '--', skill('changed')]);
    await git(repo, ['commit', '-q', '-m', 'theirs']);
    await rm(path.join(repo, skill('changed')));
    await put(repo, skill('new'), 'new\n');
    const fake = setup(record, {
      writtenPaths: [skill('new')],
      deletedPaths: [skill('dropped')],
    });

    const out = await apply(repo, fake);

    expect(out.commitPerformed).toBe(true);
    const files = await headFiles(repo);
    expect(files).toContain(skill('new'));
    expect(files).not.toContain(skill('dropped'));
    expect(files).not.toContain(skill('old'));
    expect(await git(repo, ['show', `HEAD:${skill('changed')}`])).toBe('changed v2\n');
    expect(files).toContain(skill('person'));
    expect(stored(fake)).toBeNull();
  });

  it('commits them when 02 wrote and deleted nothing', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old')];
    await rm(path.join(repo, skill('old')));
    const fake = setup(record, { writtenPaths: [], deletedPaths: [] });

    const out = await apply(repo, fake);

    expect(out.commitPerformed).toBe(true);
    expect(await headFiles(repo)).not.toContain(skill('old'));
    expect(stored(fake)).toBeNull();
  });

  it('keeps recording a file it could not check', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old'), await removal(repo, 'blocked')];
    await rm(path.join(repo, skill('old')));
    await rm(path.join(repo, '.claude/skills/blocked'), { recursive: true });
    await put(repo, '.claude/skills/blocked', 'a file now\n');
    const fake = setup(record, { writtenPaths: [], deletedPaths: [] });

    await apply(repo, fake);

    expect(await headFiles(repo)).toContain(skill('blocked'));
    expect(stored(fake)).toEqual([record[1]]);
  });

  it('refuses to commit when HEAD moved after the record was checked', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old')];
    await rm(path.join(repo, skill('old')));
    const fake = setup(record, { writtenPaths: [], deletedPaths: [] });
    beforeCommit(async () => {
      await put(repo, skill('old'), 'committed since the check\n');
      await git(repo, ['add', '--', skill('old')]);
      await git(repo, ['commit', '-q', '-m', 'theirs']);
      await rm(path.join(repo, skill('old')));
    });

    await expect(apply(repo, fake)).rejects.toThrow('HEAD changed');

    expect(await git(repo, ['show', `HEAD:${skill('old')}`])).toBe('committed since the check\n');
    expect(stored(fake)).toEqual(record);
  });

  it('leaves HEAD and the record alone when the person declines the commit', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old')];
    await rm(path.join(repo, skill('old')));
    const fake = setup(record, { writtenPaths: [], deletedPaths: [] });

    await apply(repo, fake, false);

    expect(await headFiles(repo)).toContain(skill('old'));
    expect(stored(fake)).toEqual(HAS_COLUMN ? record : undefined);
  });
});
