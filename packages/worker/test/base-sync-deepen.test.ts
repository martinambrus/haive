import { randomBytes } from 'node:crypto';
import { safeErrorMessage, serializeError } from '@haive/shared/logger';
import { ToolOutputError } from '../src/tool-output-error.js';
import { fastForwardRefusal, fetchOrigin } from '../src/step-engine/base-sync.js';
import { afterEach, expect, it, vi } from 'vitest';
import * as credentials from '../src/repo/credentials.js';
import * as git from '../src/repo/git-push.js';
import { originTrackingArgs } from '../src/repo/git-fetch.js';
import * as fastForward from '../src/step-engine/fast-forward.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

vi.mock('../src/repo/git-workspace.js', () => ({ requireUsableGit: async () => true }));
vi.mock('../src/repo/checkout-head.js', () => ({
  readCheckoutBranch: async () => ({ branch: 'main', error: null }),
}));
vi.mock('../src/step-engine/merge-dir-claim.js', async () =>
  (await import('./merge-dir-claim-fake.js')).mergeDirClaimOverrides(),
);
vi.mock('../src/plan/mirror.js', () => ({ seedPlanBaseFromCheckout: async () => {} }));
vi.mock('../src/project-state/set-aside.js', () => ({
  setAsideHaiveProjections: async () => ({ outcome: 'clean' }),
  restoreProjectionsInTx: async () => ({ outcome: 'clean' }),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  lockRepositoryTasksKey: async () => {},
}));

afterEach(() => vi.restoreAllMocks());

const secret = 'fixture-password';
const ok = { code: 0, stdout: '', stderr: '' };
const before = 'a'.repeat(40);
const refused = {
  code: 128,
  stdout: '',
  stderr: 'fatal: Not possible to fast-forward, aborting.',
  after: before,
};

it.each([
  ["fatal: cannot lock ref 'refs/heads/main': is at abc but expected def", 'ref_moved', /moved/i],
  ["fatal: Unable to create '/private/.git/index.lock': File exists.", 'index_lock', /index/i],
  ['fatal: unknown refusal', 'other', /Check for local changes/],
] as const)('explains a %s refusal without quoting Git', (stderr, reason, message) => {
  const refusal = fastForwardRefusal({ code: 128, stdout: '', stderr });
  expect(refusal.reason).toBe(reason);
  expect(refusal.message).toMatch(message);
  expect(refusal.message).not.toContain(stderr);
});

async function shallowSync(bound: boolean) {
  const warn = vi.fn();
  const repo = {
    credentialsSecretId: bound ? 'credential' : null,
    remoteUrl: 'https://private.example/repo',
  };
  const ctx = {
    repoPath: '/fixture',
    userId: 'owner',
    taskId: 'task',
    taskStepId: 'step',
    logger: { warn },
    db: {
      query: {
        taskSteps: { findFirst: async () => ({ mergeResolveState: null }) },
        tasks: { findFirst: async () => ({ repositoryId: 'repo' }), findMany: async () => [] },
        repositories: { findFirst: async () => repo },
      },
    },
  } as unknown as StepContext;
  const decrypt = vi.spyOn(credentials, 'getDecryptedCredentials').mockResolvedValue({
    username: 'fixture',
    secret,
    host: 'private.example',
  });
  vi.spyOn(git, 'detectOrigin').mockResolvedValue(true);
  const run = vi.spyOn(git, 'gitRun').mockImplementation(async (_, args) => {
    if (args[0] === 'show-ref') return ok;
    if (args[0] === 'rev-list')
      return { ...ok, stdout: args[2]!.startsWith('refs/heads/') ? '1' : '0' };
    if (args[0] === 'symbolic-ref') return { ...ok, stdout: 'refs/heads/main' };
    if (args[0] === 'merge-base') return { ...ok, code: 1 };
    if (args[1] === '--is-shallow-repository') return { ...ok, stdout: 'true' };
    if (args[0] === 'rev-parse')
      return { ...ok, stdout: args[1] === 'HEAD' ? before : 'b'.repeat(40) };
    throw new Error('Unexpected Git command');
  });
  const merge = vi
    .spyOn(fastForward, 'fastForwardCheckout')
    .mockResolvedValueOnce(refused)
    .mockResolvedValue({ ...ok, after: before });
  const fetch = vi.spyOn(git, 'originGitRun').mockResolvedValue(ok);
  const detected = await syncBaseStep.detect!(ctx);
  expect(detected).toMatchObject({ fetchOk: true, behindBy: 1 });
  expect(JSON.stringify(detected)).not.toContain(secret);
  const apply = (base = 'main', context = ctx) =>
    syncBaseStep.apply(context, { detected, formValues: { base } } as never);
  return { ctx, decrypt, fetch, merge, warn, apply, run };
}

it.each([true, false])(
  'uses the first fetch credentials for the deepen (bound: %s)',
  async (bound) => {
    const { ctx, decrypt, fetch, apply } = await shallowSync(bound);
    expect(await apply()).toMatchObject({ synced: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, first, owner, env] = fetch.mock.calls[0]!;
    const prefix = first.slice(0, first.indexOf('fetch'));
    expect(decrypt).toHaveBeenCalledTimes(bound ? 1 : 0);
    if (bound) {
      expect(prefix).toContainEqual(expect.stringMatching(/^credential\.helper=!/));
      expect(env).toMatchObject({
        GIT_HAIVE_PASS: secret,
        GIT_HAIVE_HOST: 'private.example',
        GIT_HAIVE_PROTOCOL: 'https',
      });
    } else {
      expect(prefix).toEqual([]);
    }
    const [dir, argv, guard, deepenEnv] = fetch.mock.calls[1]!;
    expect(dir).toBe(ctx.repoPath);
    expect(guard).toEqual(owner);
    expect(argv).toEqual([...prefix, 'fetch', '--deepen=50', ...originTrackingArgs('main')]);
    expect(deepenEnv).toEqual(bound ? env : undefined);
  },
);

it('keeps the fast-forward refusal and logs only structured details when deepening fails', async () => {
  const { fetch, merge, warn, apply } = await shallowSync(true);
  fetch.mockResolvedValueOnce({
    code: 124,
    stderr: 'private stderr ' + secret,
    stdout: 'private stdout',
  });
  expect(await apply()).toMatchObject({
    synced: false,
    reason: 'fast-forward failed: ' + refused.stderr,
  });
  expect(merge).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'not_fast_forward' }),
    expect.any(String),
  );
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ code: 124 }),
    expect.stringMatching(/deepen/i),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|fixture-password/);
});

it('loads one helper after a form park for the other branch, its deepen and its retry', async () => {
  const { ctx, fetch, decrypt, apply } = await shallowSync(true);
  fetch
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, code: 1, stderr: 'non-fast-forward' });
  expect(await apply('other', { ...ctx })).toMatchObject({ synced: true });
  expect(fetch).toHaveBeenCalledTimes(5);
  // The first fetch of the typed branch may only update the tracking ref.
  expect(fetch.mock.calls[1]![1]).toContain('+refs/heads/other:refs/remotes/origin/other');
  expect(fetch.mock.calls[1]![1]).not.toContain('refs/heads/other:refs/heads/other');
  expect(fetch.mock.calls[2]![1]).toContain('refs/heads/other:refs/heads/other');
  expect(decrypt).toHaveBeenCalledTimes(2);
  const [, first, owner, env] = fetch.mock.calls[0]!;
  for (const [, args, guard, auth] of fetch.mock.calls.slice(1)) {
    expect(args.slice(0, args.indexOf('fetch'))).toEqual(first.slice(0, first.indexOf('fetch')));
    expect(args).not.toContain(secret);
    expect(guard).toEqual(owner);
    expect(auth).toEqual(env);
  }
});

it('retains the original refusal when a resumed deepen cannot load its credential', async () => {
  const { ctx, decrypt, fetch, warn, apply } = await shallowSync(true);
  decrypt.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'UNAVAILABLE' }));
  expect(await apply('main', { ...ctx })).toMatchObject({
    synced: false,
    reason: 'fast-forward failed: ' + refused.stderr,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'UNAVAILABLE' }),
    expect.stringMatching(/deepen/i),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
});

it('names the cause when a resumed branch fetch cannot load its credential', async () => {
  const { ctx, decrypt, fetch, apply, warn } = await shallowSync(true);
  decrypt.mockRejectedValueOnce(
    Object.assign(new Error('Credentials not found'), { code: 'UNAVAILABLE' }),
  );
  const result = await apply('other', { ...ctx });
  expect(result).toMatchObject({ synced: false });
  expect(JSON.stringify(result)).toContain('credential load failed: Credentials not found');
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Error', code: 'UNAVAILABLE', taskId: 'task' }),
    expect.stringMatching(/credential load failed/),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain('Credentials not found');
  // Only detect's fetch ran: without its credential the branch fetch does not start.
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('logs which base failed to fast-forward and why it stayed, without git output', async () => {
  const { fetch, warn, apply } = await shallowSync(true);
  fetch.mockResolvedValueOnce(ok).mockResolvedValueOnce({
    ...ok,
    code: 128,
    stderr: 'Your local changes to the following files would be overwritten by merge: ' + secret,
  });
  await apply('other');
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ base: 'other', unmoved: 'git', reason: 'local_changes' }),
    expect.stringMatching(/fast-forward failed/),
  );
});

it('scrubs an echoed credential from the direct branch failure', async () => {
  const { fetch, warn, apply } = await shallowSync(true);
  fetch
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, code: 128, stderr: 'private stderr ' + secret });
  const result = await apply('other');
  expect(result).toMatchObject({
    synced: false,
    reason: 'fast-forward failed: private stderr ***',
  });
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'other' }),
    expect.stringMatching(/fast-forward failed/),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private stderr|fixture-password/);
});

it('keeps the tool output mark when scrubbing a fetch failure', async () => {
  const { ctx, fetch } = await shallowSync(true);
  const marker = randomBytes(16).toString('hex');
  fetch.mockRejectedValueOnce(new ToolOutputError(`${marker} ${secret}`));
  const error = await fetchOrigin(ctx, 'main', 'repo').catch((err: unknown) => err);
  expect(safeErrorMessage(error)).toBe(`${marker} ***`);
  expect(serializeError(error)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
});

it.each(['fetch-failed', 'compare', 'diverged'] as const)(
  'logs a safe reason when a typed base is skipped for %s',
  async (reason) => {
    const { fetch, run, warn, apply } = await shallowSync(true);
    const failed = { ...ok, code: 128, stderr: 'private stderr ' + secret };
    if (reason === 'fetch-failed') fetch.mockResolvedValueOnce(failed);
    else {
      run.mockResolvedValueOnce(ok);
      if (reason === 'compare') run.mockResolvedValueOnce(failed);
      else {
        const one = { ...ok, stdout: '1' };
        run
          .mockResolvedValueOnce(one)
          .mockResolvedValueOnce(one)
          .mockResolvedValueOnce({ ...ok, stdout: 'false' });
      }
    }
    expect(await apply('other')).toMatchObject({ strategy: 'skipped' });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task', base: 'other', reason }),
      expect.stringMatching(/^sync base:/),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private stderr|fixture-password/);
  },
);

it.each([true, false])(
  'deepens a shallow typed base that looks divergent (success: %s)',
  async (success) => {
    const { fetch, run, apply, warn } = await shallowSync(true);
    const one = { ...ok, stdout: '1' };
    // Only the first comparison sees local commits outside the remote history.
    run.mockResolvedValueOnce(ok).mockResolvedValueOnce(one).mockResolvedValueOnce(one);
    fetch
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce(
        success ? ok : { ...ok, code: 128, stderr: 'private stderr ' + secret },
      );
    const result = await apply('other');
    expect(run).toHaveBeenCalledWith('/fixture', [
      'merge-base',
      'refs/heads/other',
      'refs/remotes/origin/other',
    ]);
    const [, argv, owner, env] = fetch.mock.calls[2]!;
    expect(argv.slice(argv.indexOf('fetch'))).toEqual([
      'fetch',
      '--deepen=50',
      ...originTrackingArgs('other'),
    ]);
    expect(owner).toEqual(fetch.mock.calls[1]![2]);
    expect(env).toEqual(fetch.mock.calls[1]![3]);
    const counts = run.mock.calls.filter(
      ([, args]) => args[0] === 'rev-list' && args[2]?.includes('other'),
    );
    if (success) {
      expect(counts).toHaveLength(4);
      expect(counts.slice(2)).toEqual(counts.slice(0, 2));
      expect(result).toMatchObject({ synced: true, strategy: 'ff', behindBy: 1 });
      expect(fetch.mock.calls[3]![1]).toContain('refs/heads/other:refs/heads/other');
    } else {
      expect(counts).toHaveLength(2);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({
        synced: false,
        strategy: 'skipped',
        reason: 'Could not fetch more history for other.',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private stderr|fixture-password/);
    }
  },
);
