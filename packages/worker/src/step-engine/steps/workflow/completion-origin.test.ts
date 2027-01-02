import { fixtureBase, httpOrigin } from '../../../../test/support/git-http.js';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configService, extractFormDefaults, validateFormValues } from '@haive/shared';
import type { StepContext } from '../../step-definition.js';
import * as gitExec from '../../../repo/git-exec.js';
import { OriginUrlError } from '../../../repo/git-push.js';
import * as gitPush from '../../../repo/git-push.js';
import { putBackProjections } from '../../../project-state/branch-revert.js';
import { gate4PushStep } from './11a-gate-4-push.js';
import { worktreeCleanupStep } from './12-worktree-cleanup.js';
import { onboardingPushStep } from '../onboarding/13-onboarding-push.js';

vi.mock('../../../project-state/branch-revert.js', async (original) => ({
  ...(await original<typeof import('../../../project-state/branch-revert.js')>()),
  listBranchProjectionEdits: async () => [],
  projectionRevertNotes: async () => [],
  putBackProjections: vi.fn(async () => []),
  warnStep: async () => undefined,
}));

const exec = promisify(execFile);
const dirs: string[] = [];
async function git(cwd: string, ...args: string[]) {
  return exec('git', args, { cwd });
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(kind: string, presetPush?: boolean, pushRequested = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'completion-origin-'));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare.git');
  const wt = path.join(root, 'wt');
  await mkdir(repo);
  await git(root, 'init', '--bare', '-b', 'main', bare);
  await git(repo, 'init', '-b', 'main');
  await git(
    repo,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.test',
    'commit',
    '--allow-empty',
    '-m',
    'initial',
  );
  await git(repo, 'worktree', 'add', '-b', 'feature', wt);
  const url =
    kind === 'userinfo'
      ? 'git://sensitive-user:sensitive-password@example.test/repo.git?sensitive-query#sensitive-fragment'
      : kind === 'git'
        ? 'git://example.test/repo.git'
        : kind === 'path'
          ? bare
          : 'origin';
  if (kind === 'pushurl-only') await git(repo, 'config', 'remote.origin.pushurl', bare);
  else await git(repo, 'remote', 'add', 'origin', url);
  const output = {
    mode: 'worktree',
    worktreePath: wt,
    branchName: 'feature',
    baseBranch: 'main',
    pushRequested,
  };
  const ctx = {
    repoPath: repo,
    workspacePath: wt,
    userId: 'u',
    taskId: 't',
    taskStepId: 's',
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ orderBy: () => ({ limit: async () => [{ output, iterations: [] }] }) }),
        }),
      }),
      query: {
        tasks: {
          findFirst: async () => ({
            repositoryId: null,
            preAnswers: { [gate4PushStep.metadata.id]: { push: presetPush } },
          }),
        },
        taskSteps: { findFirst: async () => ({ mergeResolveState: null }) },
        // No database restore is owed, so step 12's completion check lets the task finish.
        taskEvents: { findFirst: async () => undefined },
        repoCredentials: { findMany: async () => [] },
      },
    },
  } as unknown as StepContext;
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  return { ctx, bare, reason: new OriginUrlError(url).message };
}

const steps = [gate4PushStep, worktreeCleanupStep, onboardingPushStep] as const;
for (const step of steps) {
  describe(`${step.metadata.id} refused origin completion`, () => {
    it.each(
      ['path', 'git', 'pushurl-only', 'userinfo'].flatMap((kind) =>
        (step === worktreeCleanupStep ? ['keep', 'merge_remove'] : ['keep']).map((action) => ({
          kind,
          action,
        })),
      ),
    )(
      'records the $kind refusal for $action and fails requested onboarding pushes without transport',
      async ({ kind, action }) => {
        const { ctx, bare, reason } = await setup(kind);
        const run = vi.spyOn(gitExec, 'gitRun');
        const originRun = vi.spyOn(gitPush, 'originGitRun');
        const detected = (await step.detect!(ctx)) as never;
        expect(detected).toMatchObject({ hasOrigin: false, originUrl: null, originError: reason });
        const form = await step.form!(ctx, detected);
        expect(form!.fields).toContainEqual(
          expect.objectContaining({
            id: 'originError',
            variant: 'warning',
            body: expect.stringContaining(reason),
          }),
        );
        if (step === worktreeCleanupStep) {
          for (const id of ['pushBase', 'credentialId', 'setUpstream'])
            expect(form!.fields.map((f) => f.id)).not.toContain(id);
        } else {
          expect(
            form!.fields.some(
              (f) =>
                f.id === 'push' ||
                (f.id === 'pushBase' && f.type === 'checkbox' && f.default === true),
            ),
          ).toBe(false);
        }
        const candidate = step === worktreeCleanupStep ? { action } : extractFormDefaults(form!);
        const validated = validateFormValues(form!, candidate);
        expect(validated.success).toBe(true);
        if (!validated.success) throw new Error('expected valid defaults');
        const values = validated.data;
        const applied = step.apply!(ctx, {
          detected,
          formValues: values,
          iteration: 0,
          previousIterations: [],
          llmOutput: null,
        } as never);
        let result;
        if (step === onboardingPushStep) {
          await expect(applied).rejects.toThrow(reason);
          result = await applied.catch((error: Error) => ({ message: error.message }));
        } else {
          result = await applied;
          if (step === gate4PushStep)
            expect(result).toMatchObject({
              pushed: false,
              message: expect.stringContaining(reason),
            });
        }
        expect(
          run.mock.calls.some(([, args]) =>
            args.some((a) => ['push', 'pull', 'fetch', 'ls-remote'].includes(a)),
          ),
        ).toBe(false);
        expect(originRun).not.toHaveBeenCalled();
        if (kind === 'userinfo') {
          for (const text of [
            JSON.stringify(form),
            JSON.stringify(detected),
            JSON.stringify(result),
          ]) {
            for (const secret of [
              'sensitive-user',
              'sensitive-password',
              'sensitive-query',
              'sensitive-fragment',
            ])
              expect(text).not.toContain(secret);
          }
        }
        expect((await git(bare, 'for-each-ref', '--format=%(refname)')).stdout).toBe('');
      },
    );
  });
}

it('explains that a cross-branch merge stays local when an existing origin is refused', async () => {
  const { ctx, reason } = await setup('git');
  const detected = await worktreeCleanupStep.detect!(ctx);
  const form = await worktreeCleanupStep.form!(ctx, { ...detected, parentBranch: 'other' });
  const note = form!.fields.find((f) => f.id === 'branchMismatchNote');
  expect(note).toMatchObject({
    type: 'note',
    variant: 'warning',
    body: expect.stringContaining('origin exists but its URL is refused'),
  });
  expect(note).toHaveProperty('body', expect.stringContaining('Retry this step'));
  expect(note).toHaveProperty('body', expect.stringContaining(reason));
});

it.each([true, false, undefined])(
  'preserves preset push intent %s when an origin refusal form validates to an empty answer',
  async (push) => {
    const { ctx, reason } = await setup('git', push);
    const detected = await gate4PushStep.detect!(ctx);
    const form = await gate4PushStep.form!(ctx, detected);
    expect(form!.fields.some((field) => field.id === 'push')).toBe(false);
    const validated = validateFormValues(form!, { push });
    expect(validated).toEqual({ success: true, data: {} });
    if (!validated.success) throw new Error('expected valid preset');
    const result = gate4PushStep.apply!(ctx, {
      detected,
      formValues: validated.data,
      iteration: 0,
      previousIterations: [],
      llmOutput: null,
    });
    if (push === true) await expect(result).rejects.toThrow(reason);
    else await expect(result).resolves.toMatchObject({ pushed: false, message: reason });
  },
);

it('keeps an unrequested onboarding origin refusal as a skipped push', async () => {
  const { ctx, reason } = await setup('git', undefined, false);
  expect(await onboardingPushStep.shouldRun!(ctx)).toBe(false);
  const detected = await onboardingPushStep.detect!(ctx);
  const form = await onboardingPushStep.form!(ctx, detected);
  const validated = validateFormValues(form!, extractFormDefaults(form!));
  expect(validated.success).toBe(true);
  if (!validated.success) throw new Error('expected valid defaults');
  await expect(
    onboardingPushStep.apply!(ctx, {
      detected,
      formValues: validated.data,
      iteration: 0,
      previousIterations: [],
      llmOutput: null,
    }),
  ).resolves.toMatchObject({ pushed: false, message: reason });
});

it('refuses an existing origin when the task lost its repository', async () => {
  const { ctx } = await setup('path', true);
  const bare = await mkdtemp(path.join(fixtureBase, 'deleted-repo-'));
  await git(bare, 'init', '--bare', '-b', 'main');
  await git(ctx.repoPath, 'remote', 'set-url', 'origin', httpOrigin(bare));
  Object.assign(ctx.db.query, { users: { findFirst: async () => ({ role: 'admin' }) } });
  const detected = await gate4PushStep.detect!(ctx);
  expect(detected).toMatchObject({ repositoryId: null, hasOrigin: true });
  const reason =
    'This task is no longer linked to a repository, so Haive cannot check where a push would go.';
  const form = await gate4PushStep.form!(ctx, detected);
  expect.soft(form!.fields).toContainEqual(expect.objectContaining({ type: 'note', body: reason }));
  expect.soft(form!.fields.some((field) => field.id === 'push')).toBe(false);
  vi.mocked(putBackProjections).mockClear();
  expect(detected.presetPushRequested).toBe(true);
  const validated = validateFormValues(form!, { push: true });
  expect(validated).toEqual({ success: true, data: {} });
  if (!validated.success) throw new Error('expected valid preset');
  await expect(
    gate4PushStep.apply(ctx, {
      detected,
      formValues: validated.data,
      iteration: 0,
      previousIterations: [],
      llmOutput: undefined,
    }),
  ).resolves.toMatchObject({ pushed: false, message: `push skipped: ${reason}` });
  await expect
    .soft(
      gate4PushStep.apply(ctx, {
        detected: { ...detected, baseBranch: 'main', presetPushRequested: false },
        formValues: { push: true },
        iteration: 0,
        previousIterations: [],
        llmOutput: undefined,
      }),
    )
    .rejects.toThrow(reason);
  expect(putBackProjections).not.toHaveBeenCalled();
  expect((await git(bare, 'for-each-ref')).stdout).toBe('');
});
