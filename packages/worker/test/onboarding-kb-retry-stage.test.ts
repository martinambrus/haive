import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { KB_WRITES_EVENT, logger } from '@haive/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  /** The seeded repository, built once; each test works on its own copy. */
  let seed: string;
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

  const gitIn = async (dir: string, ...args: string[]) =>
    (await run('git', ['-C', dir, ...args])).stdout;
  const git = (...args: string[]) => gitIn(repo, ...args);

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
    fake.patch(schema.taskSteps, context.taskStepId, { output });
    return output;
  };

  /** What a Retry does to the row: the output of the run being discarded goes. */
  const retry = () => fake.patch(schema.taskSteps, rowId, { output: null });

  const commit = (context: StepContext = ctx()) =>
    postOnboardingStep.apply(context, {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);

  const headFiles = async (): Promise<string[]> =>
    (await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  /** Targets of the KB index links that HEAD does not hold. */
  const danglingIndexLinks = async (): Promise<string[]> => {
    const index = await git('show', `HEAD:${KB}/INDEX.md`);
    const held = new Set(await headFiles());
    return [...index.matchAll(/^- (\S+\.md) - /gm)]
      .map((m) => posix.join(KB, m[1]!))
      .filter((p) => !held.has(p));
  };

  beforeAll(async () => {
    seed = await mkdtemp(join(tmpdir(), 'haive-t910-seed-'));
    await gitIn(seed, 'init', '-q');
    await gitIn(seed, 'config', 'user.email', 't@example.com');
    await gitIn(seed, 'config', 'user.name', 'T');
    await gitIn(seed, 'config', 'gc.auto', '0');
    await mkdir(join(seed, KB), { recursive: true });
    await writeFile(join(seed, 'README.md'), 'hi\n');
    await writeFile(join(seed, KB, 'legacy-notes.md'), '# Legacy notes\n');
    await gitIn(seed, 'add', '-A');
    await gitIn(seed, 'commit', '-qm', 'seed');
    // The person's own page, never written by Haive: it must stay out of every commit.
    await writeFile(join(seed, KB, 'personal-notes.md'), '# Mine\n');
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
  });

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t910-'));
    await cp(seed, repo, { recursive: true });
    fake = newDb();
    fake.insert(schema.tasks, { id: taskId, userId, repositoryId: null });
    fake.insert(schema.taskSteps, {
      id: rowId,
      taskId,
      stepId: '08-knowledge-acquisition',
      round: 0,
      output: null,
    });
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

  it('commits a 09_3 edit whose verification failed', async () => {
    const reviewRowId = randomUUID();
    fake.insert(schema.taskSteps, {
      id: reviewRowId,
      taskId,
      stepId: '09_3-qa-review',
      round: 0,
      status: 'running',
      output: null,
    });
    const context = ctx({ taskStepId: reviewRowId });
    const relPath = `${KB}/legacy-notes.md`;
    const review = async (edit: boolean, llmOutput: Record<string, unknown>) => {
      const detected = {
        reviewable: [
          { key: '0', question: 'Where?', answer: 'Old.', source: 'kb', citedFile: relPath },
        ],
        unanswered: [{ key: '0', question: 'Why?', reason: 'not found' }],
        passthrough: [],
      };
      await knowledgeQaReviewStep.llm!.prepareWorkspace!({
        ctx: context,
        detected,
        formValues: {},
      });
      if (edit) await writeFile(join(repo, relPath), '# Legacy notes\n\nCorrected.\n');
      await knowledgeQaReviewStep.apply(context, {
        detected,
        formValues: { review__0: 'Here.', unanswered__0: 'Because.' },
        llmOutput,
      } as never);
    };
    // The agent applies the correction and drops the new answer.
    await expect(review(true, { kbWrites: [] })).rejects.toThrow();
    await review(false, {
      kbWrites: [],
      kbUnchanged: ['Where?', 'Why?'].map((question) => ({
        question,
        relPath,
        reason: 'already correct',
      })),
    });
    expect((await commit()).commitPerformed).toBe(true);
    expect(await git('show', `HEAD:${relPath}`)).toContain('Corrected.');
    expect(await headFiles()).not.toContain(`${KB}/personal-notes.md`);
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

  const reviewRow = () =>
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: '09_3-qa-review',
      round: 0,
      status: 'running',
      output: null,
    }).id as string;

  const newAnswer = {
    reviewable: [],
    unanswered: [{ key: '0', question: 'Why?', reason: 'not found' }],
    passthrough: [],
  };

  it('commits a page a 09_3 agent wrote before the run died, not a later edit of the person', async () => {
    const context = ctx({ taskStepId: reviewRow() });
    const prepare = (invocationId: string) => {
      const args = { ctx: context, detected: { ...newAnswer }, formValues: {}, invocationId };
      return knowledgeQaReviewStep.llm!.prepareWorkspace!(args);
    };
    const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000);
    const agentPage = `${KB}/agent-page.md`;
    const personPage = `${KB}/legacy-notes.md`;
    const invocationId = randomUUID();
    await prepare(invocationId);
    fake.insert(schema.cliInvocations, {
      id: invocationId,
      taskId,
      startedAt: at(60),
      endedAt: null,
      supersededAt: null,
    });
    await writeFile(join(repo, agentPage), '# By the agent\n');
    await utimes(join(repo, agentPage), at(45), at(45));
    fake.patch(schema.cliInvocations, invocationId, { endedAt: at(30), durationMs: 30_000 });
    await writeFile(join(repo, personPage), '# Edited by the person\n');
    await utimes(join(repo, personPage), at(10), at(10));
    // The retry: a fresh dispatch whose baseline already holds both edits.
    await prepare(randomUUID());
    expect((await commit()).commitPerformed).toBe(true);
    expect(await headFiles()).toContain(agentPage);
    expect(await git('show', `HEAD:${personPage}`)).toBe('# Legacy notes\n');
    expect(await headFiles()).not.toContain(`${KB}/personal-notes.md`);
  });

  it('takes nothing from a run whose end a restart stamped', async () => {
    const context = ctx({ taskStepId: reviewRow() });
    const invocationId = randomUUID();
    const args = { ctx: context, detected: { ...newAnswer }, formValues: {}, invocationId };
    await knowledgeQaReviewStep.llm!.prepareWorkspace!(args);
    const personPage = `${KB}/legacy-notes.md`;
    fake.insert(schema.cliInvocations, {
      id: invocationId,
      taskId,
      startedAt: new Date(Date.now() - 60_000),
      endedAt: null,
      supersededAt: null,
      durationMs: null,
    });
    // The worker died, the person edited, and the next boot stamped the run's end.
    await writeFile(join(repo, personPage), '# Edited by the person\n');
    fake.patch(schema.cliInvocations, invocationId, { endedAt: new Date(Date.now() + 1000) });
    await commit();
    expect(await git('show', `HEAD:${personPage}`)).toBe('# Legacy notes\n');
  });

  it('commits the removal of a page the 09_3 agent deleted', async () => {
    const context = ctx({ taskStepId: reviewRow() });
    const detected = { ...newAnswer };
    await knowledgeQaReviewStep.llm!.prepareWorkspace!({ ctx: context, detected, formValues: {} });
    await rm(join(repo, KB, 'legacy-notes.md'));
    await writeFile(join(repo, KB, 'why.md'), '# Why\n');
    await knowledgeQaReviewStep.apply(context, {
      detected,
      formValues: { unanswered__0: 'Because.' },
      llmOutput: { kbWrites: [{ relPath: 'why.md', section: 'Why', question: 'Why?' }] },
    } as never);
    expect((await commit()).commitPerformed).toBe(true);
    expect(await headFiles()).toContain(`${KB}/why.md`);
    expect(await headFiles()).not.toContain(`${KB}/legacy-notes.md`);
  });

  /** A 09_3 run, what happens to the KB before the Retry's dispatch, and the commit. The variants
   *  of that decision are in stage-review-pages.test.ts. */
  const headAfter = async (
    run: { exitCode: number; durationMs: number; endedAt?: Date },
    beforeRetry: () => Promise<unknown>,
  ): Promise<string[]> => {
    const context = ctx({ taskStepId: reviewRow() });
    const dispatch = async () => {
      const invocationId = randomUUID();
      const args = { ctx: context, detected: { ...newAnswer }, formValues: {}, invocationId };
      await knowledgeQaReviewStep.llm!.prepareWorkspace!(args);
      return invocationId;
    };
    const first = await dispatch();
    fake.insert(schema.cliInvocations, {
      id: first,
      taskId,
      startedAt: new Date(Date.now() - 60_000),
      endedAt: new Date(Date.now() - 30_000),
      supersededAt: null,
      ...run,
    });
    await beforeRetry();
    await dispatch();
    await commit();
    return headFiles();
  };

  const failed = { exitCode: 1, durationMs: 30_000 };
  const legacy = () => join(repo, KB, 'legacy-notes.md');
  const remove = () => rm(legacy());
  it('commits the removal of a page a failed 09_3 run deleted', async () => {
    const files = await headAfter(failed, remove);
    expect(files).not.toContain(`${KB}/legacy-notes.md`);
  });

  /** A rename keeps the old write time and only sets ctime, which no test can set back, so the
   *  run window has to hold the moment of the rename. */
  const renameInRun = async (from: string, to: string) => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(join(repo, KB, from), hourAgo, hourAgo);
    return () => rename(join(repo, KB, from), join(repo, KB, to));
  };
  const stillRunning = () => ({ ...failed, endedAt: new Date(Date.now() + 60_000) });

  it('commits both sides of a tracked page a failed 09_3 run renamed', async () => {
    const move = await renameInRun('legacy-notes.md', 'renamed.md');
    const files = await headAfter(stillRunning(), move);
    expect(files).toContain(`${KB}/renamed.md`);
    expect(files).not.toContain(`${KB}/legacy-notes.md`);
  });

  /** An onboarding task of its own with an empty 08 row, `day` days into the month. */
  const newTask = (over: { repositoryId: string; type?: string; day: number }) => {
    const id = randomUUID();
    const taskStepId = randomUUID();
    fake.insert(schema.tasks, {
      id,
      userId,
      repositoryId: over.repositoryId,
      type: over.type ?? 'onboarding',
      createdAt: new Date(Date.UTC(2026, 0, over.day)),
    });
    fake.insert(schema.taskSteps, {
      id: taskStepId,
      taskId: id,
      stepId: '08-knowledge-acquisition',
      round: 0,
      output: null,
    });
    return ctx({ taskId: id, taskStepId });
  };

  it('commits the pages an earlier onboarding of the repository wrote and never committed', async () => {
    const repositoryId = randomUUID();
    const earlier = newTask({ repositoryId, day: 1 });
    const later = newTask({ repositoryId, day: 2 });
    const first = await acquire(firstRun, firstSelected, earlier);
    const second = await acquire(secondRun, secondSelected, later);
    expect((await commit(later)).commitPerformed).toBe(true);
    const files = await headFiles();
    const pages = [...first.written, ...second.written].map((w) =>
      posix.relative(repo, w.filePath),
    );
    expect(files).toEqual(expect.arrayContaining([...pages, `${KB}/INDEX.md`]));
    expect((await danglingIndexLinks()).filter((p) => p !== `${KB}/personal-notes.md`)).toEqual([]);
    expect(files).not.toContain(`${KB}/personal-notes.md`);
    // The earlier run's removal of the page it moved is not taken over.
    expect(files).toContain(`${KB}/legacy-notes.md`);
  });

  it('takes no page of another task or one that does not qualify', async () => {
    const repositoryId = randomUUID();
    const record = (context: StepContext, ...add: string[]) =>
      fake.insert(schema.taskEvents, {
        id: randomUUID(),
        taskId: context.taskId,
        eventType: KB_WRITES_EVENT,
        payload: { add, remove: [] },
        createdAt: new Date(),
      });
    const earlier = newTask({ repositoryId, day: 1 });
    const later = newTask({ repositoryId, day: 2 });
    const linked = ['other-repo', 'not-onboarding', 'later-task', 'gone'];
    for (const name of linked) await writeFile(join(repo, KB, `${name}.md`), `# ${name}\n`);
    record(newTask({ repositoryId: randomUUID(), day: 1 }), `${KB}/other-repo.md`);
    record(newTask({ repositoryId, type: 'workflow', day: 1 }), `${KB}/not-onboarding.md`);
    record(newTask({ repositoryId, day: 3 }), `${KB}/later-task.md`);
    await acquire(secondRun, secondSelected, later);
    const index = await readFile(join(repo, KB, 'INDEX.md'), 'utf8');
    for (const name of linked) expect(index).toContain(`- ${name}.md - `);
    await rm(join(repo, KB, 'gone.md'));
    await writeFile(join(repo, KB, 'unlinked.md'), '# Created after 08 ran\n');
    await writeFile(join(repo, 'outside.md'), '# Outside\n');
    record(earlier, 'outside.md', `${KB}/../../outside.md`, `${KB}/gone.md`, `${KB}/unlinked.md`);
    expect((await commit(later)).commitPerformed).toBe(true);
    const files = await headFiles();
    expect(files).toContain(`${KB}/logging-notes.md`);
    for (const name of [...linked, 'unlinked']) expect(files).not.toContain(`${KB}/${name}.md`);
    expect(files).not.toContain('outside.md');
  });

  /** A 09_3 agent run of `taskId`, `ago` seconds back, cancelled before apply: nothing records its
   *  writes, only the baseline and the run's measured window do. */
  const cancelledReview = async (taskId: string, ago: number, agent: () => Promise<unknown>) => {
    const taskStepId = randomUUID();
    fake.insert(schema.taskSteps, {
      id: taskStepId,
      taskId,
      stepId: '09_3-qa-review',
      round: 0,
      status: 'running',
      output: null,
    });
    const invocationId = randomUUID();
    const args = {
      ctx: ctx({ taskId, taskStepId }),
      detected: { ...newAnswer },
      formValues: {},
      invocationId,
    };
    await knowledgeQaReviewStep.llm!.prepareWorkspace!(args);
    await agent();
    fake.insert(schema.cliInvocations, {
      id: invocationId,
      taskId,
      startedAt: new Date(Date.now() - (ago + 15) * 1000),
      endedAt: new Date(Date.now() - (ago - 15) * 1000),
      durationMs: 30_000,
      exitCode: null,
      supersededAt: new Date(),
    });
  };
  const writeInRun = async (rel: string, text: string, ago: number) => {
    await writeFile(join(repo, rel), text);
    const during = new Date(Date.now() - ago * 1000);
    await utimes(join(repo, rel), during, during);
  };

  it('commits the page an earlier, cancelled 09_3 run wrote and never applied', async () => {
    const repositoryId = randomUUID();
    const earlier = newTask({ repositoryId, day: 1 });
    const later = newTask({ repositoryId, day: 2 });
    const otherRepo = newTask({ repositoryId: randomUUID(), day: 1 });
    await cancelledReview(earlier.taskId, 45, () =>
      writeInRun(`${KB}/agent-page.md`, '# Agent\n', 45),
    );
    await cancelledReview(otherRepo.taskId, 300, () =>
      writeInRun(`${KB}/foreign.md`, '# Foreign\n', 300),
    );
    // A tracked page the person edited after those runs stays theirs.
    await writeFile(join(repo, KB, 'legacy-notes.md'), '# Edited by the person\n');
    await acquire(secondRun, secondSelected, later);
    expect((await commit(later)).commitPerformed).toBe(true);
    const files = await headFiles();
    expect(files).toContain(`${KB}/agent-page.md`);
    expect(files).not.toContain(`${KB}/foreign.md`);
    expect(files).not.toContain(`${KB}/personal-notes.md`);
    expect(await git('show', `HEAD:${KB}/legacy-notes.md`)).toBe('# Legacy notes\n');
    const dangling = await danglingIndexLinks();
    expect(dangling.sort()).toEqual([`${KB}/foreign.md`, `${KB}/personal-notes.md`]);
  });
});
