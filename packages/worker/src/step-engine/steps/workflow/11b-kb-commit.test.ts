import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { extractFormDefaults } from '@haive/shared';
import * as database from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { afterAll, beforeAll, afterEach, describe, it, expect, vi } from 'vitest';
import { phase8LearningStep } from './11-phase-8-learning.js';
import * as promotions from '../_global-kb-promote.js';
import { hasKbToCommit, kbCommitStep } from './11b-kb-commit.js';
import {
  ReopenStepFormError,
  type StepContext,
  type StepApplyArgs,
} from '../../step-definition.js';
import { holdReopenedForm } from '../../step-runner.js';
import { fingerprintKnowledge, KB_PATHSPECS } from './_kb-commit.js';
import {
  conversions,
  writeConvertedKnowledge,
} from '../../../../test/support/kb-git-conversion.js';
import * as gitCommit from '../../../repo/git-commit.js';
import * as stagedCredentials from './_staged-credentials.js';
import * as gitExec from '../../../repo/git-exec.js';
import * as warnings from '../../../project-state/branch-revert.js';

const { schema } = database;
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
  await git(dir, ['config', 'gc.auto', '0']);
  await writeFile(path.join(dir, 'README.md'), '# repo\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'initial']);
  return dir;
}

// apply() reaches resolveGitEnv, which skips the repo lookup on a ctx with no taskId and
// reads db.query.users.findFirst; returning undefined makes it fall back to the built-in
// identity, so no git config needed.
const stubCtx = {
  logger: { info: () => {}, warn: () => {} },
  userId: 'u1',
  db: {
    query: {
      users: { findFirst: async () => undefined },
      taskEvents: { findFirst: async () => ({ id: 'human-submit' }) },
    },
  },
} as unknown as StepContext;

function applyArgs(
  detected: Awaited<ReturnType<NonNullable<typeof kbCommitStep.detect>>>,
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

describe('11b knowledge changes', () => {
  const KB = '.haive-data/knowledge_base';
  // What a Retry of the learning step reports when it wrote nothing new.
  const noChange = { written: [], deleted: [], investigationWritten: null, kbSync: null };
  let seed: string;

  const old = '.haive-data/learnings/old.md';
  // Every test copies the same committed page and learning.
  beforeAll(async () => {
    seed = await initRepo();
    await mkdir(path.join(seed, KB), { recursive: true });
    await writeFile(path.join(seed, KB, 'API_REFERENCE.md'), '# API\n', 'utf8');
    await mkdir(path.dirname(path.join(seed, old)), { recursive: true });
    await writeFile(path.join(seed, old), '# Old lesson');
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
    const fake = createFakeDb({
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
      tasks: schema.tasks,
      users: schema.users,
    });
    // Step 11 looks up the writing invocation for learning provenance. The fake cannot
    // answer a relational `with`, and this file tests commits, not provenance.
    (fake.db.query as Record<string, unknown>).cliInvocations = {
      findFirst: async () => undefined,
    };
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
    const ctx = {
      ...stubCtx,
      taskId,
      userId: randomUUID(),
      taskStepId: randomUUID(),
      workspacePath: dir,
      db: fake.db,
    } as unknown as StepContext;
    return { dir, ctx, fake };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });
  const mine = KB + '/API_REFERENCE.md';
  const proposal = KB + '/*.md';
  const revised = KB + '/revised.md';
  const lesson = '.haive-data/learnings/lesson.md';
  const write = (dir: string, file: string, body: string) => writeFile(path.join(dir, file), body);

  async function review(
    onCleanup: (fn: () => Promise<void>) => void,
    status = 'done',
    declined = false,
    inlineEdit = true,
  ) {
    const { dir, ctx, fake } = await setup();
    onCleanup(() => rm(dir, { recursive: true, force: true }));
    await write(dir, KB + '/.draft.haive-tmp-1', 'partial');
    await write(dir, mine, 'personal index');
    await git(dir, ['add', '--', mine]);
    await write(dir, mine, 'personal worktree');
    const kbBaseline = await fingerprintKnowledge(dir, [KB]);
    await write(dir, mine, 'personal worktree plus agent');
    await write(dir, proposal, 'agent');
    await write(dir, revised, 'agent');
    const kbAfter = await fingerprintKnowledge(dir, [KB]);
    if (inlineEdit) await write(dir, revised, 'reviewer');
    await mkdir(path.dirname(path.join(dir, lesson)), { recursive: true });
    await write(dir, lesson, 'learning');
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: '11-phase-8-learning',
      round: 1,
      status,
      detectOutput: { worktreePath: dir, kbBaseline, kbAfter },
      output: {
        written: [lesson],
        knowledgeWriteHashes: { [lesson]: createHash('sha256').update('learning').digest('hex') },
        kbReverted: declined,
      },
    });
    const detected = await kbCommitStep.detect!(ctx);
    const form = kbCommitStep.form!(ctx, detected)!;
    const field = form.fields.find((f) => f.id === 'additionalPaths');
    const options = field?.type === 'multi-select' ? field.options.map((o) => o.value) : [];
    const warn = vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    const apply = (additionalPaths: string[] = [], autoSubmitted?: true) =>
      kbCommitStep.apply(stubCtx, {
        ...applyArgs(detected, { ...extractFormDefaults(form), additionalPaths }),
        autoSubmitted,
      });
    return { dir, form, options, apply, warn, detected, ctx, fake };
  }

  it('parks auto-continue for inline fixes and preselects only the changed proposal on reopen', async ({
    onTestFinished,
  }) => {
    const { detected, apply, form, dir } = await review(onTestFinished);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    expect(extractFormDefaults(form).additionalPaths).toEqual([]);
    await expect(apply([], true)).rejects.toThrow(revised);
    await expect(
      kbCommitStep.apply(stubCtx, {
        ...applyArgs(detected, { commit: false }),
        autoSubmitted: true,
      }),
    ).rejects.toThrow(revised);
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    const ctx = {
      db: { query: { tasks: { findFirst: async () => ({ autoContinue: true }) } } },
    } as unknown as StepContext;
    expect(
      await kbCommitStep.reconcileReusedFormValues!(ctx, detected, { commit: true }),
    ).toMatchObject({ additionalPaths: [revised] });
  });

  it('also pauses for a measured edit made after automatic detection', async ({
    onTestFinished,
  }) => {
    const { dir, apply } = await review(onTestFinished, 'done', false, false);
    await write(dir, revised, 'late correction');
    await expect(apply([], true)).rejects.toThrow(revised);
  });

  it('offers personal paths unticked and keeps them out of auto-continue', async ({
    onTestFinished,
  }) => {
    const { dir, form, options, apply, warn } = await review(onTestFinished, 'done', false, false);
    expect(options).toEqual([mine]);
    expect(extractFormDefaults(form)).toMatchObject({ commit: true, additionalPaths: [] });
    expect(kbCommitStep.humanOnlyFormFields).toContain('additionalPaths');
    const result = await apply([mine], true);
    expect(result.summary).toContain(mine);
    expect(result.summary).not.toContain(revised);
    expect(result.summary).not.toContain(dir);
    expect(warn).toHaveBeenCalledWith(stubCtx, [expect.stringContaining(mine)]);
    expect(
      (await git(dir, ['show', '--format=', '--name-only'])).trim().split('\n').sort(),
    ).toEqual([proposal, lesson, revised].sort());
    expect(await git(dir, ['show', ':' + mine])).toBe('personal index');
    expect(await git(dir, ['diff', '--name-only'])).toContain(mine);
  });

  it('reopens a parked legacy decision before touching the worktree', async ({
    onTestFinished,
  }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await write(dir, mine, 'pending');
    const detected = {
      hasGit: true,
      workspacePath: dir,
      dirtyFiles: [mine],
      statusSummary: 'pending',
      knowledgeDiffArtifactPath: null,
    };
    await expect(
      kbCommitStep.apply(ctx, applyArgs(detected, { commit: true })),
    ).rejects.toMatchObject({ notice: true, reuseFormValues: true });
  });

  async function reopenReview(
    ctx: StepContext,
    args: ReturnType<typeof applyArgs>,
    refusal: Promise<unknown>,
    restart = false,
  ) {
    const fake = createFakeDb({ taskSteps: schema.taskSteps });
    fake.insert(schema.taskSteps, {
      id: ctx.taskStepId,
      taskId: ctx.taskId,
      stepId: '11b-kb-commit',
      status: 'running',
      detectOutput: args.detected,
      formValues: args.formValues,
    });
    const error = await refusal.catch((err) => err);
    if (!(error instanceof ReopenStepFormError)) throw error;
    const retained = await holdReopenedForm(
      fake.db as unknown as StepContext['db'],
      ctx.taskStepId,
      undefined,
      new Date(),
      undefined,
      ctx,
      { error },
    );
    // The restart falls between committing the hold and building the refreshed form.
    let step = kbCommitStep;
    if (restart) {
      // The fake database keys its rows by table object identity.
      vi.resetModules();
      vi.doMock('@haive/database', () => database);
      try {
        step = (await import('./11b-kb-commit.js')).kbCommitStep;
      } finally {
        vi.doUnmock('@haive/database');
      }
    }
    const row = JSON.parse(JSON.stringify(fake.rows(schema.taskSteps)[0]));
    expect(row).toMatchObject({ formValues: null, formSchema: null, pauseFormOnRetry: true });
    expect(retained).toEqual(row.detectOutput);
    const fresh = { ...ctx };
    const next: typeof args.detected = row.detectOutput ?? (await step.detect!(fresh));
    await step.prepareForm?.(fresh, next, null);
    const form = step.form!(fresh, next)!;
    return { next, form, row };
  }

  it.for(conversions)(
    'commits unchanged 11b knowledge under %s',
    async (conversion, { onTestFinished }) => {
      const { dir, ctx } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const checkCommit = await writeConvertedKnowledge(dir, revised, conversion);
      const detected = await kbCommitStep.detect!(ctx);
      await expect(
        kbCommitStep.apply(
          stubCtx,
          applyArgs(detected, { commit: true, additionalPaths: [revised] }),
        ),
      ).resolves.toMatchObject({ committed: true });
      await checkCommit();
    },
  );

  it('refuses a rewrite staged and then restored before the worktree check', async ({
    onTestFinished,
  }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await write(dir, revised, 'reviewed');
    const detected = await kbCommitStep.detect!(ctx);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    const stage = gitCommit.gitStageScopedPaths;
    vi.spyOn(gitCommit, 'gitStageScopedPaths').mockImplementationOnce(async (...args) => {
      await write(dir, revised, 'unreviewed');
      const scope = await stage(...args);
      await write(dir, revised, 'reviewed');
      return scope;
    });
    await expect(
      kbCommitStep.apply(
        stubCtx,
        applyArgs(detected, { commit: true, additionalPaths: [revised] }),
      ),
    ).rejects.toMatchObject({
      name: 'ReopenStepFormError',
      message: expect.stringContaining(revised),
    });
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(dir, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it.for(['rewrite', 'directory', 'fifo'])(
    'reopens review for a %s between staging and the scan',
    async (kind, { onTestFinished }) => {
      const { dir, ctx } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      await write(dir, revised, 'reviewed');
      const detected = await kbCommitStep.detect!(ctx);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      const stage = gitCommit.gitStageScopedPaths;
      vi.spyOn(gitCommit, 'gitStageScopedPaths').mockImplementationOnce(async (...args) => {
        if (kind === 'rewrite') await write(dir, revised, 'unreviewed');
        const scope = await stage(...args);
        const target = path.join(dir, revised);
        await rm(target);
        if (kind === 'directory') await mkdir(target);
        else if (kind === 'fifo') await exec('mkfifo', [target]);
        else await write(dir, revised, 'reviewed');
        return scope;
      });
      if (kind === 'rewrite') {
        // Restore the staged bytes after the identity read so the later drift check sees no change.
        const scan = stagedCredentials.scanStagedCredentials;
        vi.spyOn(stagedCredentials, 'scanStagedCredentials').mockImplementationOnce(
          async (...args) => {
            await write(dir, revised, 'unreviewed');
            return scan(...args);
          },
        );
      }
      await expect(
        kbCommitStep.apply(
          stubCtx,
          applyArgs(detected, { commit: true, additionalPaths: [revised] }),
        ),
      ).rejects.toMatchObject({
        name: 'ReopenStepFormError',
        message: expect.stringContaining(revised),
      });
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await git(dir, ['diff', '--cached', '--name-only'])).toBe('');
    },
  );

  it('reopens 11b for an edit and a recreated deletion just before git add', async ({
    onTestFinished,
  }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await write(dir, mine, 'personal index');
    await git(dir, ['add', '--', mine]);
    await write(dir, mine, 'reviewed');
    await rm(path.join(dir, old));
    await write(dir, revised, 'unchanged');
    const detected = await kbCommitStep.detect!(ctx);
    const args = applyArgs(detected, { commit: true, additionalPaths: [mine, old, revised] });
    const head = await git(dir, ['rev-parse', 'HEAD']);
    const before = await git(dir, ['ls-files', '-s']);
    const scan = vi.spyOn(stagedCredentials, 'scanStagedCredentials');
    const stage = gitCommit.gitStageScopedPaths;
    vi.spyOn(gitCommit, 'gitStageScopedPaths').mockImplementationOnce(async (...args) => {
      await write(dir, mine, 'later edit');
      await write(dir, old, 'recreated');
      return stage(...args);
    });

    const refusal = kbCommitStep.apply(stubCtx, args);
    await expect(refusal).rejects.toThrow(mine);
    await expect(refusal).rejects.toThrow(old);
    await expect(refusal).rejects.not.toThrow('later edit');
    expect(scan).not.toHaveBeenCalled();
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(dir, ['ls-files', '-s'])).toBe(before);
    const { next, form } = await reopenReview(ctx, args, refusal);
    expect(extractFormDefaults(form).additionalPaths).toEqual([revised]);
    vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    await kbCommitStep.apply(stubCtx, applyArgs(next, extractFormDefaults(form)));
    expect((await git(dir, ['show', '--format=', '--name-only'])).trim()).toBe(revised);
  });

  it('refuses a directory staged in place of a reviewed deletion', async ({ onTestFinished }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await rm(path.join(dir, old));
    const detected = await kbCommitStep.detect!(ctx);
    const stage = gitCommit.gitStageScopedPaths;
    vi.spyOn(gitCommit, 'gitStageScopedPaths').mockImplementationOnce(async (...args) => {
      await mkdir(path.join(dir, old));
      await write(dir, old + '/new.md', 'unreviewed');
      return stage(...args);
    });
    await expect(
      kbCommitStep.apply(stubCtx, applyArgs(detected, { commit: true, additionalPaths: [old] })),
    ).rejects.toMatchObject({ name: 'ReopenStepFormError', message: expect.stringContaining(old) });
    expect(await git(dir, ['diff', '--cached', '--name-only'])).toBe('');
    expect(await git(dir, ['show', 'HEAD:' + old])).toBe('# Old lesson');
  });

  it.for(['exceeds the Git output buffer', 'fails'])(
    'warns and commits unchanged bytes when reading the staged patch %s',
    async (fault, { onTestFinished }) => {
      const { dir, ctx } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const file = KB + '/résumé.md';
      await write(dir, file, 'reviewed');
      const detected = await kbCommitStep.detect!(ctx);
      const warn = vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
      const run = gitExec.gitRun;
      vi.spyOn(gitExec, 'gitRun').mockImplementation(async (cwd, args, env, io) => {
        if (args[0] !== 'diff' || !args.includes('--unified=0')) return run(cwd, args, env, io);
        if (fault === 'fails') return { code: 128, stdout: '', stderr: '' };
        return run(cwd, args, env, { ...io, maxBuffer: 4 });
      });
      await kbCommitStep.apply(
        stubCtx,
        applyArgs(detected, { commit: true, additionalPaths: [file] }),
      );
      expect(warn).toHaveBeenCalledWith(stubCtx, [
        expect.stringContaining(fault === 'fails' ? 'unreadable' : 'oversized'),
      ]);
      expect(await git(dir, ['show', 'HEAD:' + file])).toBe('reviewed');
    },
  );

  it('keeps unchanged ticks at 11b across a restart after a write during the scan', async ({
    onTestFinished,
  }) => {
    const { dir, ctx, fake, detected } = await review(onTestFinished);
    const before = await git(dir, ['ls-files', '-s']);
    fake.insert(schema.taskEvents, {
      id: randomUUID(),
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: 'step.form_submitted',
      createdAt: new Date(),
    });
    const scan = stagedCredentials.scanStagedCredentials;
    vi.spyOn(stagedCredentials, 'scanStagedCredentials').mockImplementationOnce(async (...args) => {
      const result = await scan(...args);
      await write(dir, proposal, 'later edit');
      return result;
    });
    const args = applyArgs(detected, { commit: true, additionalPaths: [mine] });
    const refusal = kbCommitStep.apply(ctx, args);
    await expect(refusal).rejects.toMatchObject({
      name: 'ReopenStepFormError',
      notice: true,
      reuseFormValues: true,
    });
    expect(await git(dir, ['ls-files', '-s'])).toBe(before);
    const { next, form, row } = await reopenReview(ctx, args, refusal, true);
    expect(next).toMatchObject({ explicitSelection: true, automatic: [] });
    expect(extractFormDefaults(form).additionalPaths).toEqual([mine, lesson].sort());
    expect(next.priorSubmissionId).toBe(fake.rows(schema.taskEvents)[0]!.id);
    // Boot resets a running step with no agent work, so it must see the held continuation.
    expect(row.status).toBe('waiting_cli');
  });

  it.for(['automatic', 'ticked'])(
    'refuses a credential in the %s file and restores the index',
    async (mode, { onTestFinished }) => {
      const { dir, ctx, fake } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const value = randomBytes(24).toString('hex');
      await write(dir, mine, 'staged personal edit');
      await git(dir, ['add', '--', mine]);
      await write(dir, mine, 'password = "' + value + '"');
      await write(dir, revised, 'clean');
      const automatic = mode === 'automatic';
      fake.insert(schema.taskSteps, {
        id: randomUUID(),
        taskId: ctx.taskId,
        stepId: '11-phase-8-learning',
        round: 1,
        status: 'done',
        output: { written: automatic ? [mine, revised] : [revised] },
      });
      const detected = await kbCommitStep.detect!(ctx);
      const before = await git(dir, ['ls-files', '-s']);
      const personalIndex = await git(dir, ['ls-files', '-s', '--', mine]);
      const head = await git(dir, ['rev-parse', 'HEAD']);
      if (!automatic)
        fake.insert(schema.taskEvents, {
          id: randomUUID(),
          taskId: ctx.taskId,
          taskStepId: ctx.taskStepId,
          eventType: 'step.form_submitted',
          createdAt: new Date(),
        });
      const args = applyArgs(detected, { commit: true, additionalPaths: automatic ? [] : [mine] });
      const result = kbCommitStep.apply(ctx, {
        ...args,
        autoSubmitted: automatic ? true : undefined,
      });
      await expect(result).rejects.toMatchObject({ name: 'ReopenStepFormError', notice: true });
      await expect(result).rejects.toThrow(mine);
      await expect(result).rejects.toThrow('credential assignment');
      await expect(result).rejects.not.toThrow(value);
      expect(await git(dir, ['ls-files', '-s'])).toBe(before);
      expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      const { next, form } = await reopenReview(ctx, args, result, !automatic);
      expect(next).toMatchObject({ explicitSelection: true, automatic: [] });
      expect(extractFormDefaults(form).additionalPaths).toEqual([mine, revised].sort());
      expect(form.fields.find((f) => f.id === 'additionalPaths')).toMatchObject({
        options: expect.arrayContaining([expect.objectContaining({ value: mine })]),
      });
      vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
      await kbCommitStep.apply(
        stubCtx,
        applyArgs(next, { commit: true, additionalPaths: [revised] }),
      );
      expect((await git(dir, ['show', '--format=', '--name-only'])).trim()).toBe(revised);
      expect(await git(dir, ['ls-files', '-s', '--', mine])).toBe(personalIndex);
    },
  );

  it('warns without blocking on incomplete coverage and ignores unrelated staged credentials', async ({
    onTestFinished,
  }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await write(dir, mine, 'password = "' + randomBytes(24).toString('hex') + '"');
    await git(dir, ['add', '--', mine]);
    await write(dir, proposal, 'binary\0content');
    const detected = await kbCommitStep.detect!(ctx);
    const warn = vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    await expect(
      kbCommitStep.apply(
        stubCtx,
        applyArgs(detected, {
          commit: true,
          additionalPaths: [proposal],
        }),
      ),
    ).resolves.toMatchObject({ committed: true });
    expect(warn).toHaveBeenCalledWith(stubCtx, [expect.stringContaining('INCOMPLETE')]);
    expect((await git(dir, ['show', '--format=', '--name-only'])).trim()).toBe(proposal);
  });

  it('commits a ticked path without expanding a measured wildcard filename', async ({
    onTestFinished,
  }) => {
    const { dir, apply } = await review(onTestFinished);
    await apply([revised]);
    const files = (await git(dir, ['show', '--format=', '--name-only'])).trim().split('\n');
    expect(files.sort()).toEqual([lesson, proposal, revised].sort());
    expect(await git(dir, ['show', ':' + mine])).toBe('personal index');
  });

  it('still parks for a corrected proposal on redelivery of saved auto answers', async ({
    onTestFinished,
  }) => {
    const { ctx, fake, form, detected } = await review(onTestFinished);
    const saved = structuredClone(applyArgs(detected, extractFormDefaults(form)));
    await expect(kbCommitStep.apply(ctx, saved)).rejects.toThrow(revised);
    fake.insert(schema.taskEvents, {
      id: randomUUID(),
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: 'step.form_submitted',
      createdAt: new Date(),
    });
    await expect(kbCommitStep.apply(ctx, saved)).resolves.toMatchObject({
      committed: true,
      summary: expect.stringContaining(revised),
    });
  });

  it('recognises a redelivered commit only when the selected bytes landed', async ({
    onTestFinished,
  }) => {
    const { dir, apply } = await review(onTestFinished);
    const first = await apply([revised]);
    expect(first.committed).toBe(true);
    const added = KB + '/late.md';
    await write(dir, added, 'new edit');
    await expect(apply([revised])).resolves.toMatchObject({
      committed: true,
      commitSha: first.commitSha,
      summary: expect.stringContaining(added),
    });
    await expect(apply([revised])).resolves.toMatchObject({
      committed: true,
      commitSha: first.commitSha,
    });
    await write(dir, revised, 'different');
    await git(dir, ['commit', '-m', 'other', '--', revised]);
    await expect(apply([revised])).rejects.toThrow('revised.md');
  });

  it.for([false, true])(
    'keeps unchanged ticks and explicit unticks on reopen (auto=%s)',
    async (autoContinue, { onTestFinished }) => {
      const { dir, ctx, detected } = await review(onTestFinished);
      const context = {
        ...stubCtx,
        db: {
          ...stubCtx.db,
          query: { ...stubCtx.db.query, tasks: { findFirst: async () => ({ autoContinue }) } },
        },
      } as unknown as StepContext;
      const added = KB + '/late.md';
      await write(dir, added, 'new');
      const args = applyArgs(detected, { commit: true, additionalPaths: [mine] });
      const refusal = kbCommitStep.apply(context, args);
      await expect(refusal).rejects.toThrow(added);
      const { next, form } = await reopenReview(ctx, args, refusal);
      expect(extractFormDefaults(form).additionalPaths).toEqual([mine]);
      // The runner strips human-only keys before asking for defaults.
      expect(
        await kbCommitStep.reconcileReusedFormValues!(context, next, { commit: true }),
      ).toMatchObject({ additionalPaths: [mine] });
    },
  );

  it('refuses a tick changed after detect before staging anything', async ({ onTestFinished }) => {
    const { dir, apply } = await review(onTestFinished);
    await write(dir, revised, 'later');
    const before = await git(dir, ['ls-files', '-s']);
    await expect(apply([revised])).rejects.toThrow(/revised.md/);
    expect(await git(dir, ['ls-files', '-s'])).toBe(before);
  });

  it.for(['--assume-unchanged', '--skip-worktree', 'unborn', 'stderr'])(
    'offers visible paths unticked when measurement fails (%s)',
    async (mode, { onTestFinished }) => {
      const { dir, ctx } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      if (mode === 'unborn') await git(dir, ['checkout', '--orphan', 'new']);
      else if (mode === 'stderr') {
        const run = gitExec.gitRun;
        vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
          const result = await run(...args);
          return args[1].includes('status') ? { ...result, stderr: 'private diagnostic' } : result;
        });
      } else await git(dir, ['update-index', mode, '--', mine]);
      await write(dir, revised, 'additional');
      const warn = vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
      const detected = await kbCommitStep.detect!(ctx);
      const form = kbCommitStep.form!(ctx, detected)!;
      expect(detected.automatic).toEqual([]);
      expect(form.fields.find((f) => f.id === 'additionalPaths')).toMatchObject({
        defaults: [],
        options: expect.arrayContaining([expect.objectContaining({ value: revised })]),
      });
      expect(warn).toHaveBeenCalledWith(ctx, [
        expect.stringMatching(mode === 'unborn' ? /HEAD/ : mode === 'stderr' ? /status/ : /hidden/),
      ]);
      expect(JSON.stringify(warn.mock.calls[0]?.[1])).not.toContain('private diagnostic');
      await expect(
        kbCommitStep.apply(stubCtx, {
          ...applyArgs(detected, { commit: true }),
          autoSubmitted: true,
        }),
      ).resolves.toMatchObject({ committed: false, summary: expect.stringContaining(revised) });
      await expect(
        kbCommitStep.apply(
          stubCtx,
          applyArgs(detected, { commit: true, additionalPaths: [revised] }),
        ),
      ).resolves.toMatchObject({ committed: true });
      expect(await git(dir, ['show', '--format=', '--name-only'])).toContain(revised);
    },
  );

  it('leaves a personal-only tree untouched and counts paths omitted from the warning', async ({
    onTestFinished,
  }) => {
    const { dir, ctx } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    for (let i = 0; i < 10; i++) await write(dir, KB + '/mine-' + i + '.md', 'personal');
    const detected = await kbCommitStep.detect!(ctx);
    const form = kbCommitStep.form!(ctx, detected)!;
    const field = form.fields.find((f) => f.id === 'additionalPaths');
    expect(field?.type === 'multi-select' && field.options.map((o) => o.value)).toEqual(
      Array.from({ length: 10 }, (_, i) => KB + '/mine-' + i + '.md'),
    );
    expect(form.description).toContain('2 more');
    expect(form.description).not.toContain('mine-9.md');
    expect(detected.statusSummary).not.toContain('mine-9.md');
    vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    const result = await kbCommitStep.apply(stubCtx, {
      ...applyArgs(detected, extractFormDefaults(form)),
      autoSubmitted: true,
    });
    expect(result.committed).toBe(false);
    expect(result.summary).toContain('and 2 more');
    expect(result.summary).not.toContain('mine-9.md');
    expect(await git(dir, ['diff', '--cached', '--name-only'])).toBe('');
    await kbCommitStep.apply(
      stubCtx,
      applyArgs(detected, {
        commit: true,
        additionalPaths: [KB + '/mine-9.md'],
      }),
    );
    expect((await git(dir, ['show', '--format=', '--name-only'])).trim()).toBe(KB + '/mine-9.md');
  });

  it('reopens a human submit for changed automatic files and new paths', async ({
    onTestFinished,
  }) => {
    const { dir, apply } = await review(onTestFinished);
    await write(dir, proposal, 'later');
    await write(dir, lesson, 'my note');
    await write(dir, KB + '/late.md', 'late');
    const before = await git(dir, ['ls-files', '-s']);
    const decision = apply();
    await expect(decision).rejects.toThrow('late.md');
    await expect(decision).rejects.toThrow(lesson);
    await expect(decision).rejects.toThrow(proposal);
    expect(await git(dir, ['ls-files', '-s'])).toBe(before);
  });

  it.for([
    ['skipped', false],
    ['done', true],
  ] as const)(
    'offers a %s run with decline=%s and respects separate Haive writes',
    async ([status, declined], { onTestFinished }) => {
      const { options } = await review(onTestFinished, status, declined);
      expect(options).toContain(proposal);
      expect(options.includes(lesson)).toBe(status === 'skipped');
    },
  );

  async function applyReplacement(
    onTestFinished: (fn: () => Promise<void>) => void,
    entries: unknown[],
    replay = false,
  ) {
    const { dir, ctx, fake } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const head = await git(dir, ['rev-parse', 'HEAD']);
    vi.spyOn(promotions, 'clearTaskPromotedDrafts').mockResolvedValue(0);
    vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    const learning = {
      ...ctx,
      taskStepId: randomUUID(),
      round: 1,
    };
    const args = {
      detected: { existingLearnings: [], existingSkills: [], isBugFix: false },
      llmOutput: { entries },
      llmInvocationId: randomUUID(),
      formValues: {},
    } as unknown as Parameters<typeof phase8LearningStep.apply>[1];
    if (replay) await phase8LearningStep.apply(learning, args);
    const output = await phase8LearningStep.apply(learning, args);
    fake.insert(schema.taskSteps, {
      id: learning.taskStepId,
      taskId: ctx.taskId,
      stepId: '11-phase-8-learning',
      round: 1,
      status: 'done',
      output,
    });
    const detected = await kbCommitStep.detect!(ctx);
    await kbCommitStep.apply(stubCtx, {
      ...applyArgs(detected, { commit: true }),
      autoSubmitted: true,
    });
    return { dir, head, output };
  }

  const removeOld = { op: 'delete', targetId: 'old' };
  const updateOld = {
    op: 'update',
    targetId: 'old',
    title: 'Replacement',
    body: 'Corrected src/a.ts:9.',
  };

  it('commits a delete then update of the same learning under auto-continue', async ({
    onTestFinished,
  }) => {
    const { dir, output } = await applyReplacement(onTestFinished, [removeOld, updateOld]);
    expect(output).toMatchObject({ written: [old], deleted: [old] });
    const body = await git(dir, ['show', 'HEAD:' + old]);
    expect(body).toContain('Corrected src/a.ts:9.');
    expect(createHash('sha256').update(body).digest('hex')).toBe(
      output.knowledgeWriteHashes?.[old],
    );
  });

  it('commits an update then delete of the same learning under auto-continue', async ({
    onTestFinished,
  }) => {
    const { dir, output } = await applyReplacement(onTestFinished, [updateOld, removeOld]);
    expect(output).toMatchObject({ written: [old], deleted: [old] });
    expect(output.knowledgeWriteHashes?.[old]).toBeNull();
    expect(await git(dir, ['ls-tree', 'HEAD', '--', old])).toBe('');
  });

  it('keeps a replayed deletion and replacement together under auto-continue', async ({
    onTestFinished,
  }) => {
    const { dir, head, output } = await applyReplacement(
      onTestFinished,
      [removeOld, { id: 'lesson', title: 'Replacement', body: 'Corrected src/a.ts:9.' }],
      true,
    );
    expect(output).toMatchObject({ written: [lesson], deleted: [old] });
    const committed = await git(dir, ['diff', '--name-only', head.trim(), 'HEAD']);
    expect(committed.includes(old)).toBe(committed.includes(lesson));
  });

  it('keeps a verified replacement automatic alongside an unhashed replay', async ({
    onTestFinished,
  }) => {
    const { dir, ctx, fake } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const replay = '.haive-data/learnings/replayed.md';
    await write(dir, lesson, 'replacement');
    await write(dir, replay, 'replayed');
    await rm(path.join(dir, old));
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: '11-phase-8-learning',
      round: 1,
      status: 'done',
      output: {
        written: [replay, lesson],
        deleted: [old, lesson],
        knowledgeWriteHashes: {
          [lesson]: createHash('sha256').update('replacement').digest('hex'),
        },
      },
    });
    const detected = await kbCommitStep.detect!(ctx);
    expect(detected.automatic).toEqual([lesson]);
    await write(dir, lesson, 'later edit');
    expect((await kbCommitStep.detect!(ctx)).automatic).toEqual([]);
  });

  it('commits legacy learning replacements, updates and deletions together', async ({
    onTestFinished,
  }) => {
    const { dir, ctx, fake } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const update = '.haive-data/learnings/update.md';
    await mkdir(path.dirname(path.join(dir, lesson)), { recursive: true });
    await write(dir, old, 'old');
    await write(dir, update, 'first');
    await git(dir, ['add', '--', old, update]);
    await git(dir, ['commit', '-m', 'old']);
    await rm(path.join(dir, old));
    await write(dir, update, 'second');
    await write(dir, lesson, 'replacement');
    const investigationWritten = KB + '/investigations/incident.md';
    await mkdir(path.dirname(path.join(dir, investigationWritten)));
    await write(dir, investigationWritten, 'investigation');
    await write(dir, mine, 'personal');
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: '11-phase-8-learning',
      round: 1,
      status: 'done',
      output: { written: [lesson, update], deleted: [old], investigationWritten },
    });
    const detected = await kbCommitStep.detect!(ctx);
    vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    await kbCommitStep.apply(stubCtx, {
      ...applyArgs(detected, { commit: true }),
      autoSubmitted: true,
    });
    expect(
      (await git(dir, ['show', '--format=', '--name-only'])).trim().split('\n').sort(),
    ).toEqual([lesson, old, update, investigationWritten].sort());
  });

  it.for(['before', 'after'])(
    'leaves edits to committed 01e files unticked when committed %s detect',
    async (when, { onTestFinished }) => {
      const { dir, ctx, fake } = await setup();
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const kbBaseline = await fingerprintKnowledge(dir, KB_PATHSPECS);
      await write(dir, mine, 'agent update');
      await write(dir, revised, 'agent addition');
      const kbAfter = await fingerprintKnowledge(dir, KB_PATHSPECS);
      fake.insert(schema.taskSteps, {
        id: randomUUID(),
        taskId: ctx.taskId,
        stepId: '01e-external-kb-sync',
        round: 0,
        status: 'done',
        detectOutput: { worktreePath: dir, kbBaseline, kbAfter },
        output: { decision: 'applied' },
      });
      const earlier = when === 'after' ? await kbCommitStep.detect!(ctx) : undefined;
      await git(dir, ['add', '--', mine, revised]);
      await git(dir, ['commit', '-m', 'approved']);
      await write(dir, mine, 'personal update');
      await write(dir, revised, 'personal edit');
      const detected = earlier ?? (await kbCommitStep.detect!(ctx));
      const form = kbCommitStep.form!(ctx, detected)!;
      if (!earlier) {
        expect(detected.changedProposal).toEqual([]);
        expect(form.fields.find((f) => f.id === 'additionalPaths')).toMatchObject({
          defaults: [],
          options: [{ value: mine }, { value: revised }],
        });
      }
      vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
      await expect(
        kbCommitStep.apply(stubCtx, {
          ...applyArgs(detected, extractFormDefaults(form)),
          autoSubmitted: true,
        }),
      ).resolves.toMatchObject({ committed: false, summary: expect.stringContaining(revised) });
    },
  );

  it('includes an outstanding 01e proposal and leaves later learning edits for review', async ({
    onTestFinished,
  }) => {
    const { dir, ctx, fake } = await setup();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const kbBaseline = await fingerprintKnowledge(dir, KB_PATHSPECS);
    await write(dir, proposal, 'agent');
    const kbAfter = await fingerprintKnowledge(dir, KB_PATHSPECS);
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: '01e-external-kb-sync',
      round: 0,
      status: 'done',
      detectOutput: { worktreePath: dir, kbBaseline, kbAfter },
      output: { decision: 'applied' },
    });
    await mkdir(path.dirname(path.join(dir, lesson)), { recursive: true });
    await write(dir, lesson, 'later');
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: '11-phase-8-learning',
      round: 1,
      status: 'done',
      output: {
        written: [lesson],
        knowledgeWriteHashes: { [lesson]: createHash('sha256').update('learning').digest('hex') },
      },
    });
    const detected = await kbCommitStep.detect!(ctx);
    const form = kbCommitStep.form!(ctx, detected)!;
    expect(form.fields.find((f) => f.id === 'additionalPaths')).toMatchObject({
      options: [{ value: lesson }],
    });
    vi.spyOn(warnings, 'warnStep').mockResolvedValue(undefined);
    await kbCommitStep.apply(stubCtx, applyArgs(detected, extractFormDefaults(form)));
    expect((await git(dir, ['show', '--format=', '--name-only'])).trim()).toBe(proposal);
  });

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
        db: { select: () => chain, query: { taskEvents: { findFirst: async () => undefined } } },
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

      const investigation = '.haive-data/knowledge_base/investigations/null-deref.md';
      const snapshot = await fingerprintKnowledge(dir, KB_PATHSPECS);
      const out = await kbCommitStep.apply(
        stubCtx,
        applyArgs(
          {
            hasGit: true,
            workspacePath: dir,
            dirtyFiles: [investigation],
            statusSummary: '?? ' + investigation,
            knowledgeDiffArtifactPath: null,
            snapshot,
            automatic: [investigation],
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
