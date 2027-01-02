import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  git: vi.fn(),
  refresh: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  claim: vi.fn(),
  spec: vi.fn(),
  setup: vi.fn(),
}));
vi.mock('@haive/shared/task-claims', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/task-claims')>()),
  refreshTaskClaim: h.refresh,
  writeTaskClaim: h.write,
}));
vi.mock('@haive/shared/fs-safe', () => ({
  openDirNoFollow: async () => ({ fd: 42, close: h.close }),
  relUnder: () => '.haive/worktrees/task',
}));
vi.mock('../src/repo/git-exec.js', () => ({
  gitExec: h.git,
  // The fork point is read through gitRun; both doubles record into the one call list.
  gitRun: async (cwd: string, args: string[], _env: unknown, io: object) => ({
    code: 0,
    stderr: '',
    ...(await h.git(args, { cwd, ...io })),
  }),
}));
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', () => ({
  loadPreviousStepOutput: async (_db: unknown, _task: string, step: string) =>
    step === '01-worktree-setup' ? h.setup() : h.spec(),
}));
import { CONFIG_KEYS, configService } from '@haive/shared';
import {
  CLAIM_GIT_TIMEOUT_MS,
  refreshClaimActualFiles,
  recordSprintClaim,
} from '../src/step-engine/task-claims.js';
import { TaskCancelledError, type StepContext } from '../src/step-engine/step-definition.js';
import { StepSupersededError } from '../src/step-engine/step-ownership.js';
const context = () =>
  ({
    repoPath: '/fixture',
    workspacePath: '/fixture/.haive/worktrees/task',
    taskId: randomUUID(),
    db: {
      transaction: vi.fn(async () => {}),
      query: {
        taskSteps: { findFirst: h.setup },
        taskClaims: { findFirst: h.claim },
        tasks: {
          findFirst: async () => ({
            type: 'workflow',
            repositoryId: randomUUID(),
            worktreePath: '/fixture/.haive/worktrees/task',
          }),
        },
      },
    },
    logger: { warn: vi.fn() },
    throwIfCancelled() {},
  }) as unknown as StepContext;
beforeEach(() => {
  vi.clearAllMocks();
  h.claim.mockResolvedValue({ taskId: randomUUID() });
  h.spec.mockResolvedValue(null);
  h.setup.mockResolvedValue({ status: 'done', output: { baseBranch: 'main' } });
  vi.spyOn(configService, 'getBoolean').mockImplementation(
    async (key) => key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED,
  );
});

it.each([new TaskCancelledError(), new StepSupersededError(randomUUID())])(
  'never falls back after a fence refusal: %s',
  async (err) => {
    const ctx = context();
    h.write.mockRejectedValueOnce(err);
    const persist = vi.fn();
    await expect(
      recordSprintClaim(
        ctx,
        { mode: 'single', rationale: '', max_parallel: 1, issues: [], levels: [] },
        persist,
      ),
    ).rejects.toBe(err);
    expect(persist).not.toHaveBeenCalled();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  },
);
it.each([new TaskCancelledError(), new StepSupersededError(randomUUID())])(
  'propagates a fence refusal from the plan-only fallback: %s',
  async (err) => {
    const ctx = context();
    h.write.mockRejectedValueOnce(new Error('observation unavailable'));
    ctx.db.transaction = vi.fn(async (work) => work(ctx.db)) as never;
    // The owned step/task fence comes before the plan write.
    const owned = [{ id: 'owned', status: 'running', stepId: '06b-sprint-planning' }];
    ctx.db.select = vi.fn(() => ({
      from: () => ({ where: () => ({ for: async () => owned }) }),
    })) as never;
    const persist = vi.fn().mockRejectedValue(err);
    await expect(
      recordSprintClaim(
        ctx,
        { mode: 'single', rationale: '', max_parallel: 1, issues: [], levels: [] },
        persist,
      ),
    ).rejects.toBe(err);
    expect(persist).toHaveBeenCalledOnce();
  },
);
afterEach(() => {
  vi.restoreAllMocks();
});
describe('actual-file claim refresh', () => {
  it('keeps the previous cache when the hardened git read fails and does not fail the step', async () => {
    h.git.mockRejectedValue(new Error('git read failed'));
    const ctx = context();
    await expect(refreshClaimActualFiles(ctx)).resolves.toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.close).toHaveBeenCalled();
  });
  it('reads committed, dirty and untracked paths through held host Git, with no sandbox', async () => {
    const oid = 'a'.repeat(40);
    h.git
      .mockResolvedValueOnce({ stdout: `${oid}\n` })
      .mockResolvedValueOnce({ stdout: 'src/dirty.ts\0deleted.ts\0' })
      .mockResolvedValueOnce({ stdout: 'new.ts\0' });
    const ctx = context();
    expect(CLAIM_GIT_TIMEOUT_MS).toBe(10_000);
    await refreshClaimActualFiles(ctx, { gitTimeoutMs: 5 });
    expect(h.git.mock.calls.map(([args]) => args)).toEqual([
      ['--no-optional-locks', 'merge-base', '--end-of-options', 'HEAD', 'refs/heads/main'],
      ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', oid, '--'],
      ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'],
    ]);
    expect(
      h.git.mock.calls.every(
        ([, options]) => options.cwd === '/proc/self/fd/42' && options.timeout === 5,
      ),
    ).toBe(true);
    expect(h.refresh).toHaveBeenCalledWith(
      ctx.db,
      ctx.taskId,
      ['src/dirty.ts', 'deleted.ts', 'new.ts'],
      expect.any(Date),
      expect.any(Function),
    );
    expect(h.close).toHaveBeenCalled();
  });
  it('keeps implementation running after a rolled-back fact publication', async () => {
    h.git
      .mockResolvedValueOnce({ stdout: 'a'.repeat(40) })
      .mockResolvedValueOnce({ stdout: 'changed.ts\0' })
      .mockResolvedValueOnce({ stdout: '' });
    h.refresh.mockRejectedValueOnce(new Error('publication refused'));
    const ctx = context();
    await expect(refreshClaimActualFiles(ctx)).resolves.toBeUndefined();
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(ctx.logger.warn).toHaveBeenCalledOnce();
    expect(h.close).toHaveBeenCalledOnce();
  });
  it('does no Git read or cache write with the kill switch off', async () => {
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    await refreshClaimActualFiles(context());
    expect(h.git).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });
  it('does no Git read for a workflow task that has never claimed', async () => {
    h.claim.mockResolvedValue(undefined);
    await refreshClaimActualFiles(context());
    expect(h.git).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });
  it('propagates a cancellation that aborts the git child before logging', async () => {
    h.git.mockRejectedValue(new Error('AbortError'));
    const ctx = context();
    ctx.throwIfCancelled = () => {
      throw new TaskCancelledError(ctx.taskId);
    };
    await expect(refreshClaimActualFiles(ctx)).rejects.toBeInstanceOf(TaskCancelledError);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});

it.each(['disabled', 'non-workflow'])(
  'persists directly with no new transaction or fence when %s',
  async (mode) => {
    const ctx = context();
    const transaction = vi.fn(() => {
      throw new Error('ordinary planning acquired a new transaction');
    });
    ctx.db.transaction = transaction as never;
    if (mode === 'disabled') vi.mocked(configService.getBoolean).mockResolvedValue(false);
    else ctx.db.query.tasks.findFirst = vi.fn().mockResolvedValue({ type: 'onboarding' });
    const persist = vi.fn();
    await recordSprintClaim(
      ctx,
      { mode: 'single', rationale: '', max_parallel: 1, issues: [], levels: [] },
      persist,
    );
    expect(persist).toHaveBeenCalledExactlyOnceWith(ctx.db);
    expect(transaction).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  },
);

describe('malformed named components', () => {
  it.each([null, 'bad', 1, { id: 'bad' }, [null, 1, 'bad', {}, { id: null }]])(
    'still writes a claim for named=%j (case %#)',
    async (named) => {
      h.spec.mockResolvedValue({ output: { affectedComponents: { named } } });
      await recordSprintClaim(
        context(),
        { mode: 'single', rationale: '', max_parallel: 1, issues: [], levels: [] },
        vi.fn(),
      );
      expect(h.write).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ componentIds: [] }),
        expect.any(Function),
      );
    },
  );
  it('keeps valid ids alongside malformed elements', async () => {
    const id = randomUUID();
    h.spec.mockResolvedValue({
      output: { affectedComponents: { named: [null, { id }, false, { id: 2 }] } },
    });
    await recordSprintClaim(
      context(),
      { mode: 'single', rationale: '', max_parallel: 1, issues: [], levels: [] },
      vi.fn(),
    );
    expect(h.write).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ componentIds: [id] }),
      expect.any(Function),
    );
  });
});

describe('claim base-branch validation', () => {
  it.each([
    { status: 'skipped', output: { baseBranch: 'main' } },
    { status: 'done', output: { baseBranch: 'HEAD' } },
    { status: 'done', output: { baseBranch: '--all' } },
    { status: 'done', output: { baseBranch: 1 } },
    { status: 'done', output: null },
    undefined,
  ])('retains the cache without Git for setup %j', async (setup) => {
    h.setup.mockResolvedValue(setup);
    await refreshClaimActualFiles(context());
    expect(h.git).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.close).toHaveBeenCalled();
  });
  it('retains the cache and closes the descriptor when the setup read fails', async () => {
    h.setup.mockRejectedValueOnce(new Error('setup read failed'));
    await refreshClaimActualFiles(context());
    expect(h.git).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.close).toHaveBeenCalled();
  });
});
