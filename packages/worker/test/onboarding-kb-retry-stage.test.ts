import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { logger } from '@haive/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';

vi.mock('../src/step-engine/steps/_global-kb-promote.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-engine/steps/_global-kb-promote.js')>()),
  clearTaskPromotedDrafts: async () => 0,
  promoteToGlobalKbDraft: async () => null,
}));

import { knowledgeAcquisitionStep } from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';
import { knowledgeQaReviewStep } from '../src/step-engine/steps/onboarding/09_3-qa-review.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';

const run = promisify(execFile);
const KB = '.haive-data/knowledge_base';

/** A Retry of 08 before the onboarding commit (T910): the reset nulls the row's output, and the
 *  second run records only its own writes. 12 must still commit what the first run wrote. */
describe('a Retry of 08 before the onboarding commit', () => {
  let repo: string;
  let fake: ReturnType<typeof newDb>;
  const taskId = randomUUID();
  const userId = randomUUID();
  const rowId = randomUUID();

  function newDb() {
    return createFakeDb({
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
      tasks: schema.tasks,
      cliInvocations: schema.cliInvocations,
      onboardingArtifacts: schema.onboardingArtifacts,
      repositories: schema.repositories,
      cliProviders: schema.cliProviders,
      users: schema.users,
    });
  }

  const git = async (...args: string[]) => (await run('git', ['-C', repo, ...args])).stdout;

  const ctx = (over: Partial<StepContext> = {}): StepContext =>
    ({
      taskId,
      taskStepId: rowId,
      userId,
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      db: fake.db,
      logger: logger.child({ test: 'onboarding-kb-retry-stage' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
      ...over,
    }) as StepContext;

  const page = (id: string) => ({
    id,
    title: id,
    sections: [{ heading: 'Overview', body: `About ${id}.` }],
  });

  const acquire = async (
    llmOutput: Record<string, unknown>,
    selected: string[],
    context: StepContext = ctx(),
  ) => {
    const output = await knowledgeAcquisitionStep.apply(context, {
      iteration: 0,
      previousIterations: [],
      detected: {
        framework: null,
        frameworkMajor: null,
        language: null,
        projectName: 'fixture',
        phpMajor: null,
        nodeMajor: null,
        database: null,
        dbMajor: null,
        packages: [],
        customCode: { include: [], exclude: [] },
      },
      formValues: { selectedTopics: selected, rerouteGlobal: [] },
      llmOutput,
    } as never);
    fake.patch(schema.taskSteps, rowId, { output });
    return output;
  };

  /** What a Retry does to the row: the output of the run being discarded goes. */
  const retry = () => fake.patch(schema.taskSteps, rowId, { output: null });

  const commit = () =>
    postOnboardingStep.apply(ctx(), {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);

  const headFiles = async (): Promise<string[]> =>
    (await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  /** Targets of the KB index links that HEAD does not hold. */
  const danglingIndexLinks = async (): Promise<string[]> => {
    const index = await git('show', `HEAD:${KB}/INDEX.md`);
    const held = new Set(await headFiles());
    return [...index.matchAll(/\]\(([^)]+\.md)\)/g)]
      .map((m) => posix.join(KB, m[1]!))
      .filter((p) => !held.has(p));
  };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t910-'));
    fake = newDb();
    fake.insert(schema.tasks, { id: taskId, userId, repositoryId: null });
    fake.insert(schema.taskSteps, {
      id: rowId,
      taskId,
      stepId: '08-knowledge-acquisition',
      round: 0,
      output: null,
    });
    await git('init', '-q');
    await git('config', 'user.email', 't@example.com');
    await git('config', 'user.name', 'T');
    await git('config', 'gc.auto', '0');
    await mkdir(join(repo, KB), { recursive: true });
    await writeFile(join(repo, 'README.md'), 'hi\n');
    await writeFile(join(repo, KB, 'legacy-notes.md'), '# Legacy notes\n');
    await git('add', '-A');
    await git('commit', '-qm', 'seed');
    // The person's own page, never written by Haive: it must stay out of every commit.
    await writeFile(join(repo, KB, 'personal-notes.md'), '# Mine\n');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const firstRun = {
    entries: [page('deploy-notes'), page('testing-notes')],
    placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }],
  };
  const firstSelected = ['deploy-notes', 'testing-notes'];
  // The second pass offers one of the same topics (its page is preserved, so it is not written
  // again), one new one, and no placement since the first already moved the file.
  const secondRun = { entries: [page('testing-notes'), page('logging-notes')] };
  const secondSelected = ['testing-notes', 'logging-notes'];

  const expectEveryHaivePageCommitted = async (first: string[]) => {
    const files = await headFiles();
    const firstPages = first.map((p) => `${KB}/${p}`);
    expect(files).toEqual(expect.arrayContaining([...firstPages, `${KB}/INDEX.md`, 'README.md']));
    expect(files).not.toContain(`${KB}/legacy-notes.md`);
    expect(files).not.toContain(`${KB}/personal-notes.md`);
    expect((await danglingIndexLinks()).filter((p) => p !== `${KB}/personal-notes.md`)).toEqual([]);
  };

  it('commits the pages and the move of a completed first run', async () => {
    const first = await acquire(firstRun, firstSelected);
    const written = first.written.map((w) => posix.relative(join(repo, KB), w.filePath));
    retry();
    const second = await acquire(secondRun, secondSelected);
    const secondWritten = second.written.map((w) => posix.relative(join(repo, KB), w.filePath));
    expect((await commit()).commitPerformed).toBe(true);
    await expectEveryHaivePageCommitted([...written, ...secondWritten]);
  });

  it('commits the pages and the move of a first run that failed after writing', async () => {
    // The record must already exist when apply is still running: a killed worker runs no cleanup.
    let recordedWhileRunning = 0;
    await expect(
      acquire(
        firstRun,
        firstSelected,
        ctx({
          throwIfCancelled: () => {
            recordedWhileRunning = fake.rows(schema.taskEvents).length;
            throw new Error('later apply failure');
          },
        }),
      ),
    ).rejects.toThrow('later apply failure');
    expect(recordedWhileRunning).toBeGreaterThan(0);
    retry();
    await acquire(secondRun, secondSelected);
    expect((await commit()).commitPerformed).toBe(true);
    const onDisk = ['ARCHITECTURE.md', 'deploy-notes.md', 'testing-notes.md', 'logging-notes.md'];
    await expectEveryHaivePageCommitted(onDisk);
  });

  it('commits the pages a first 09_3 run wrote', async () => {
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: '09_3-qa-review',
      round: 0,
      output: null,
    });
    const row = fake.rows(schema.taskSteps).find((r) => r.stepId === '09_3-qa-review')!;
    const review = async (relPath: string) => {
      const output = await knowledgeQaReviewStep.apply(ctx({ taskStepId: row.id as string }), {
        detected: {
          reviewable: [],
          unanswered: [],
          passthrough: [{ relPath, section: 'Answer', content: 'Because.' }],
        },
        formValues: {},
        llmOutput: { kbWrites: [] },
      } as never);
      fake.patch(schema.taskSteps, row.id as string, { output });
    };
    await review('first-answer.md');
    fake.patch(schema.taskSteps, row.id as string, { output: null });
    await review('second-answer.md');
    expect((await commit()).commitPerformed).toBe(true);
    const files = await headFiles();
    expect(files).toContain(`${KB}/first-answer.md`);
    expect(files).toContain(`${KB}/second-answer.md`);
    expect(files).not.toContain(`${KB}/personal-notes.md`);
  });

  it('keeps the later run intent for a page it moved away', async () => {
    await acquire({ entries: [page('deploy-notes')] }, ['deploy-notes']);
    retry();
    await acquire({ placements: [{ path: 'deploy-notes.md', canonical: 'DEPLOYMENT' }] }, []);
    expect((await commit()).commitPerformed).toBe(true);
    const files = await headFiles();
    expect(files).toContain(`${KB}/DEPLOYMENT.md`);
    expect(files).not.toContain(`${KB}/deploy-notes.md`);
    expect(files).not.toContain(`${KB}/personal-notes.md`);
  });
});
