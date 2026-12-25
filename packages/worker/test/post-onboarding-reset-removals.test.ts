import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { eq, getTableColumns } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveGitEnv } from '../src/secrets/user-git-identity.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';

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

const SKILLS = ['old', 'kept', 'changed', 'person', 'restaged', 'blocked', 'restored'];

/** Built once and copied per test: a repository with every skill committed. */
let template: string;
/** The same after a reset took `old`, `kept`, `changed` and `person` off the disk. `changed` then
 *  got a commit of its own and was deleted again, and onboarding rewrote `kept`. `resetRecord`
 *  leaves `person` out. */
let resetTemplate: string;
let resetRecord: Removal[];

const tempRepo = () => mkdtemp(path.join(tmpdir(), 'post-onboarding-removals-'));

async function copyOf(source: string): Promise<string> {
  const repo = await tempRepo();
  await cp(source, repo, { recursive: true });
  return repo;
}

async function seeded(source: string = template): Promise<string> {
  const repo = await copyOf(source);
  dirs.push(repo);
  return repo;
}

const removal = async (repo: string, name: string): Promise<Removal> => ({
  path: skill(name),
  oid: (await git(repo, ['rev-parse', `HEAD:${skill(name)}`])).trim(),
});

function setup(record: Removal[], artifactPaths: string[] = []) {
  const fake = createFakeDb({
    taskEvents: schema.taskEvents,
    repositories: schema.repositories,
    repoCredentials: schema.repoCredentials,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    onboardingArtifacts: schema.onboardingArtifacts,
    cliProviders: schema.cliProviders,
    users: schema.users,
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
    type: 'onboarding',
    status: 'running',
  });
  for (const diskPath of artifactPaths) {
    fake.insert(schema.onboardingArtifacts, { repositoryId: REPO, userId: USER, diskPath });
  }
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
  return postOnboardingStep.apply(ctx, {
    detected: { hasGit: true } as never,
    formValues: { commit, commitMessage: 'chore: onboard' },
    iteration: 0,
    previousIterations: [],
  });
}

const head = async (repo: string): Promise<string> =>
  (await git(repo, ['rev-parse', 'HEAD'])).trim();
const headFiles = async (repo: string): Promise<string[]> =>
  (await git(repo, ['ls-tree', '-r', '--name-only', 'HEAD'])).split('\n').filter(Boolean);
const headText = (repo: string, rel: string) => git(repo, ['show', `HEAD:${rel}`]);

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

  resetTemplate = await copyOf(template);
  resetRecord = await Promise.all(
    ['old', 'kept', 'changed'].map((name) => removal(resetTemplate, name)),
  );
  for (const name of ['old', 'kept', 'changed', 'person']) {
    await rm(path.join(resetTemplate, skill(name)));
  }
  await put(resetTemplate, skill('changed'), 'changed v2\n');
  await git(resetTemplate, ['add', '--', skill('changed')]);
  await git(resetTemplate, ['commit', '-q', '-m', 'theirs']);
  await rm(path.join(resetTemplate, skill('changed')));
  await put(resetTemplate, skill('kept'), 'kept v2\n');
});

afterAll(async () => {
  await Promise.all(
    [template, resetTemplate].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const afterReset = async () => ({ repo: await seeded(resetTemplate), record: resetRecord });

describe('12 commits the deletions a reset left', () => {
  it('removes from HEAD only the recorded files that are still gone and unchanged', async () => {
    const { repo, record } = await afterReset();
    const fake = setup(record, [skill('kept')]);

    const out = await apply(repo, fake);

    expect(out.commitPerformed).toBe(true);
    const files = await headFiles(repo);
    expect(files).not.toContain(skill('old'));
    expect(await headText(repo, skill('kept'))).toBe('kept v2\n');
    expect(await headText(repo, skill('changed'))).toBe('changed v2\n');
    expect(files).toContain(skill('person'));
    expect(await git(repo, ['status', '--porcelain', '--', skill('person')])).toBe(
      ` D ${skill('person')}\n`,
    );
    expect(stored(fake)).toBeNull();
  });

  it('refuses to commit when HEAD moved after the record was checked', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old')];
    await rm(path.join(repo, skill('old')));
    const fake = setup(record);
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

  it('leaves a record another reset stored while the commit was made', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old')];
    await rm(path.join(repo, skill('old')));
    const fake = setup(record);
    const newer = [...record, { path: skill('later'), oid: randomBytes(20).toString('hex') }];
    beforeCommit(async () => {
      // As a new reset would, through the database: `rows()` hands out copies.
      await fake.db
        .update(schema.repositories)
        .set({ onboardingResetRemovals: newer })
        .where(eq(schema.repositories.id, REPO));
    });

    const out = await apply(repo, fake);

    expect(await headFiles(repo)).not.toContain(skill('old'));
    expect(stored(fake)).toEqual(newer);
    expect(out.warnings.join('\n')).toContain('changed while this step ran');
  });

  it('leaves HEAD and the record alone when the person declines the commit', async () => {
    const { repo, record } = await afterReset();
    const fake = setup(record, [skill('kept')]);
    const before = await head(repo);

    await apply(repo, fake, false);

    expect(await head(repo)).toBe(before);
    expect(stored(fake)).toEqual(HAS_COLUMN ? record : undefined);
  });

  it('leaves a path with other content staged there since to the person', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old'), await removal(repo, 'restaged')];
    await rm(path.join(repo, skill('old')));
    await put(repo, skill('restaged'), 'staged since\n');
    await git(repo, ['add', '--', skill('restaged')]);
    await rm(path.join(repo, skill('restaged')));
    const fake = setup(record);

    await apply(repo, fake);

    expect(await headFiles(repo)).not.toContain(skill('old'));
    expect(await headText(repo, skill('restaged'))).toBe('restaged v1\n');
    expect(await git(repo, ['show', `:${skill('restaged')}`])).toBe('staged since\n');
    expect(stored(fake)).toBeNull();
  });

  it('keeps recording a file it could not check', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old'), await removal(repo, 'blocked')];
    await rm(path.join(repo, skill('old')));
    // A file where the skill's directory was: whether the recorded file is gone cannot be told.
    await rm(path.join(repo, '.claude/skills/blocked'), { recursive: true });
    await put(repo, '.claude/skills/blocked', 'a file now\n');
    const fake = setup(record);

    const out = await apply(repo, fake);

    expect(await headFiles(repo)).toContain(skill('blocked'));
    expect(out.warnings.join('\n')).toContain('could not be checked');
    expect(stored(fake)).toEqual([record[1]]);
  });

  it('keeps a recorded file that was restored on disk', async () => {
    const repo = await seeded();
    const record = [await removal(repo, 'old'), await removal(repo, 'restored')];
    for (const name of ['old', 'restored']) await rm(path.join(repo, skill(name)));
    await put(repo, skill('restored'), 'restored by hand\n');
    const fake = setup(record);

    await apply(repo, fake);

    const files = await headFiles(repo);
    expect(files).not.toContain(skill('old'));
    expect(files).toContain(skill('restored'));
  });
});
