import { beforeEach, describe, expect, it, vi } from 'vitest';
import { silentAppFailure } from '../../../../test/support/silent-app.js';
import { DdevRestoreRefused } from '../../../sandbox/ddev-runner.js';

const m = vi.hoisted(() => ({
  loadPreviousStepOutput: vi.fn(),
  ensureAppServing: vi.fn(),
  resolveTaskDirectAccess: vi.fn(),
  desktop: vi.fn(),
  ddevExec: vi.fn(),
  appExec: vi.fn(),
  gitWorkspaceStatus: vi.fn(),
  gitRun: vi.fn(),
  pushOriginSnapshot: vi.fn(),
}));

vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));
vi.mock('../workflow/_app-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workflow/_app-runtime.js')>()),
  ensureAppServing: m.ensureAppServing,
}));
vi.mock('../../../repo/checkout-head.js', async (original) => ({
  ...(await original<typeof import('../../../repo/checkout-head.js')>()),
  readCheckoutBranch: async () => ({ branch: 'main', error: null }),
}));
vi.mock('../../../repo/git-workspace.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../repo/git-workspace.js')>()),
  gitWorkspaceStatus: m.gitWorkspaceStatus,
}));
vi.mock('../../../repo/git-push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../repo/git-push.js')>()),
  gitRun: m.gitRun,
  pushOriginSnapshot: m.pushOriginSnapshot,
}));

vi.mock('../../../sandbox/_browser-access.js', () => ({
  resolveTaskDirectAccess: m.resolveTaskDirectAccess,
}));
vi.mock('../../../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/app-runner.js')>()),
  startBrowserDesktop: m.desktop,
  appRunnerExec: m.appExec,
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  ddevMailpitUrls: async () => ({ http: 'http://mail.local' }),
  startBrowserDesktop: m.desktop,
  runnerExec: m.ddevExec,
}));

vi.mock('../../../repo/git-preview.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-preview.js')>()),
  gitPreview: async () => ({ head: 'head', tree: 'tree', paths: [] }),
}));

import { ConfigUnavailableError, configService } from '@haive/shared';
import { RuntimeAdmissionDeferredError } from '../../../sandbox/runtime-wait.js';
import { TaskCancelledError } from '../../step-definition.js';
import { runAppReadyStep, type AppSessionDetectContext } from './99-run-app-ready.js';

const warn = vi.fn();
const readTask = vi.fn(async () => ({ exposeDbPort: false }));
const ctx = {
  taskId: 'task-1',
  workspacePath: '/repos/u/r',
  db: {
    query: { tasks: { findFirst: readTask }, taskEvents: { findMany: async () => [] } },
  },
  logger: { info: vi.fn(), warn },
} as unknown as AppSessionDetectContext;

const detect = () => runAppReadyStep.detect!(ctx);
const rejection = (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (e: unknown) => e,
  );

// The ready gate's runtime bring-up is best-effort, but a Stop is no failure to degrade around: the step
// runner tells it apart only by `instanceof TaskCancelledError`.
describe('run-app ready gate runtime bring-up', () => {
  beforeEach(() => {
    m.loadPreviousStepOutput.mockReset().mockResolvedValue(null);
    m.ensureAppServing.mockReset();
    m.desktop.mockReset().mockResolvedValue(undefined);
    m.ddevExec.mockReset();
    m.appExec.mockReset();
    m.gitWorkspaceStatus.mockReset().mockResolvedValue('absent');
    m.gitRun.mockReset();
    m.pushOriginSnapshot.mockReset().mockResolvedValue({ originUrl: null });
    warn.mockClear();
  });

  describe.each([
    { mode: 'ddev', exec: m.ddevExec },
    { mode: 'app-runner', exec: m.appExec },
  ])('$mode review reopen', ({ mode, exec }) => {
    const url = 'http://app.local';
    const handle = { container: mode };
    const reopen = { ...ctx, appSessionReopen: true, previousBrowserAvailable: true };
    const probe = "exec pgrep -f 'chromium.*remote-debugging-port=9222'";

    beforeEach(() => {
      m.ensureAppServing.mockResolvedValue({ mode, url, handle });
    });

    it.each([true, undefined])(
      'preserves a live Chromium page (previous availability %s)',
      async (previousBrowserAvailable) => {
        await detect();
        expect(exec).toHaveBeenCalledWith(handle, expect.stringContaining(url), expect.anything());
        exec.mockResolvedValueOnce({ exitCode: 0, output: '123' });

        const session = { ...reopen, previousBrowserAvailable };
        const refreshed = await runAppReadyStep.detect!(session);
        expect(refreshed.liveBrowser).toMatchObject({ available: true, appUrl: url });
        expect(m.ensureAppServing).toHaveBeenCalledTimes(2);
        expect(m.desktop).toHaveBeenCalledOnce();
        expect(exec).toHaveBeenCalledTimes(2);
        expect(exec).toHaveBeenLastCalledWith(handle, probe, expect.anything());
      },
    );

    it.each(['Chromium is missing', 'the probe throws'])(
      'opens the app once when %s',
      async (failure) => {
        if (failure === 'Chromium is missing')
          exec.mockResolvedValueOnce({ exitCode: 1, output: '' });
        else exec.mockRejectedValueOnce(new Error('probe failed'));

        const refreshed = await runAppReadyStep.detect!(reopen);
        expect(refreshed.liveBrowser).toMatchObject({ available: true, appUrl: url });
        expect(m.desktop).toHaveBeenCalledExactlyOnceWith(handle);
        expect(exec).toHaveBeenCalledTimes(2);
        expect(exec).toHaveBeenNthCalledWith(1, handle, probe, expect.anything());
        expect(exec).toHaveBeenNthCalledWith(
          2,
          handle,
          expect.stringContaining(url),
          expect.anything(),
        );
        expect(exec.mock.invocationCallOrder[0]).toBeLessThan(
          m.desktop.mock.invocationCallOrder[0]!,
        );
        expect(exec.mock.invocationCallOrder[1]).toBeGreaterThan(
          m.desktop.mock.invocationCallOrder[0]!,
        );
      },
    );
  });

  it.each(['ddev', 'app-runner'])(
    'withholds the live browser after %s desktop startup fails',
    async (mode) => {
      m.ensureAppServing.mockResolvedValueOnce({ mode, url: 'http://app.local', handle: {} });
      m.desktop.mockRejectedValueOnce(new Error('private command'));
      const detected = await detect();
      expect(detected).toMatchObject({
        mode,
        runtimeFailed: false,
        liveBrowser: { available: false },
      });
      expect(runAppReadyStep.form!(ctx, detected)!.description).toContain(
        'browser could not start',
      );
      expect(m.ddevExec).not.toHaveBeenCalled();
      expect(m.appExec).not.toHaveBeenCalled();
    },
  );

  it.each(['ddev', 'app-runner'])(
    'warns until the %s desktop starts on reopen and then navigates to the app',
    async (mode) => {
      m.ensureAppServing.mockResolvedValue({ mode, url: 'http://app.local', handle: {} });
      m.desktop.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
      const first = await detect();
      expect(first.liveBrowser?.available).toBe(false);
      const reopen = {
        ...ctx,
        appSessionReopen: true,
        previousBrowserAvailable: first.liveBrowser!.available,
      };
      const failed = await runAppReadyStep.detect!(reopen);
      expect(failed.liveBrowser?.available).toBe(false);
      expect(runAppReadyStep.form!(ctx, failed)!.description).toContain('browser could not start');
      expect(m.ddevExec).not.toHaveBeenCalled();
      expect(m.appExec).not.toHaveBeenCalled();
      const recovered = await runAppReadyStep.detect!(reopen);
      expect(recovered.liveBrowser?.available).toBe(true);
      expect(runAppReadyStep.form!(ctx, recovered)!.description).not.toContain(
        'browser could not start',
      );
      expect(m.desktop).toHaveBeenCalledTimes(3);
      const exec = mode === 'ddev' ? m.ddevExec : m.appExec;
      expect(exec).toHaveBeenCalledOnce();
      expect(exec).toHaveBeenCalledWith(
        {},
        expect.stringContaining('http://app.local'),
        expect.anything(),
      );
    },
  );

  it('defers a database access configuration outage', async () => {
    readTask.mockResolvedValueOnce({ exposeDbPort: true });
    const read = vi
      .spyOn(configService, 'getBoolean')
      .mockRejectedValueOnce(new ConfigUnavailableError('get'));
    m.ensureAppServing.mockResolvedValueOnce({ mode: 'none', url: null });
    try {
      await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    } finally {
      read.mockRestore();
    }
  });

  it('keeps the desktop available on a navigation error', async () => {
    m.ensureAppServing.mockResolvedValueOnce({
      mode: 'app-runner',
      url: 'http://app.local',
      handle: {},
    });
    m.appExec.mockRejectedValueOnce(new ConfigUnavailableError('get'));
    await expect(detect()).resolves.toMatchObject({
      mode: 'app-runner',
      runtimeFailed: false,
      liveBrowser: { available: true },
    });
    expect(m.appExec).toHaveBeenCalledOnce();
  });

  it('lets a cancel from the app ensure out as that same cancel, whatever its message', async () => {
    const cancel = new TaskCancelledError('stopped from the task page');
    m.ensureAppServing.mockRejectedValueOnce(cancel);

    const err = await rejection(detect);

    expect(m.ensureAppServing, 'the bring-up never reached the app ensure').toHaveBeenCalledTimes(
      1,
    );
    expect(err, 'the cancel was swallowed as a runtime bring-up miss').not.toBeNull();
    expect(err, 'the cancel was replaced by another error').toBe(cancel);
  });

  it('identifies the silent runner in the bring-up warning', async () => {
    m.ensureAppServing.mockRejectedValueOnce(await silentAppFailure());
    await detect();
    expect(warn).toHaveBeenCalledWith(
      {
        errorClass: 'AppDidNotAnswerError',
        taskId: 'task-1',
        container: 'app',
        reason: 'app_unresponsive',
      },
      'run-app-ready: runtime/browser bring-up failed',
    );
  });

  it('still renders the gate without an app when an ordinary error only says the task was cancelled', async () => {
    const boom = new Error('task cancelled');
    m.ensureAppServing.mockRejectedValueOnce(boom);

    const detected = await detect();

    expect(m.ensureAppServing).toHaveBeenCalledTimes(1);
    expect(detected).toMatchObject({
      mode: 'none',
      appUrl: null,
      liveBrowser: null,
      directAccess: false,
      dbAccess: false,
      workspacePath: '/repos/u/r',
      hasGit: false,
    });
    expect(warn).toHaveBeenCalledWith(
      { errorClass: 'Error', taskId: 'task-1' },
      expect.any(String),
    );
    const form = runAppReadyStep.form!(ctx, detected)!;
    expect(form.fields.map((f) => f.id)).toContain('commit');
  });

  it.each([1, 2])(
    'keeps serving and omits the diff when git status fails on call %i',
    async (failedCall) => {
      m.ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://app.local' });
      m.gitWorkspaceStatus.mockResolvedValue('ok');
      let statusCalls = 0;
      m.gitRun.mockImplementation(async (_cwd: string, args: string[]) => {
        if (!args.includes('status')) return { code: 0, stdout: 'main\n', stderr: '' };
        statusCalls += 1;
        return statusCalls === failedCall
          ? { code: 128, stdout: '', stderr: 'fatal: index file corrupt' }
          : { code: 0, stdout: ' M changed.txt\n', stderr: '' };
      });

      const detected = await detect();

      expect(statusCalls).toBe(failedCall);
      expect(detected).toMatchObject({
        mode: 'host',
        appUrl: 'http://app.local',
        diffArtifactPath: null,
      });
      expect(warn).toHaveBeenCalledWith(
        { err: new Error('git status failed in /repos/u/r: fatal: index file corrupt') },
        'run-app-ready: failed to build commit diff artifact',
      );
      expect(runAppReadyStep.form!(ctx, detected)).not.toBeNull();
    },
  );

  describe('the origin read', () => {
    const goodRuntime = () => {
      m.ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://app.local' });
      m.gitWorkspaceStatus.mockResolvedValue('ok');
      m.gitRun.mockImplementation(async (_cwd: string, args: string[]) =>
        args.includes('status')
          ? { code: 0, stdout: '', stderr: '' }
          : { code: 0, stdout: 'main\n', stderr: '' },
      );
    };
    // originError is added to the detect type by the change under test.
    const originError = (d: object) => (d as { originError?: string | null }).originError ?? null;
    const noteFields = (fields: { id: string; type: string; variant?: string }[]) =>
      fields.filter((f) => f.type === 'note');

    it('keeps serving and withholds the push when the origin read fails', async () => {
      goodRuntime();
      m.pushOriginSnapshot.mockRejectedValueOnce(
        new Error('git remote get-url origin failed in /w: boom'),
      );

      const detected = await detect();

      expect(detected).toMatchObject({
        mode: 'host',
        appUrl: 'http://app.local',
        hasOrigin: false,
        originError: expect.stringContaining('git remote get-url origin failed in /w'),
      });
      const fields = runAppReadyStep.form!(ctx, detected)!.fields;
      const notes = noteFields(fields);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        variant: 'warning',
        body: expect.stringContaining('git remote get-url origin failed in /w'),
      });
      expect(fields.map((f) => f.id)).not.toContain('push');
      expect(fields.map((f) => f.id)).toContain('commit');
    });

    it('shows no note and no error when there is simply no origin', async () => {
      goodRuntime();

      const detected = await detect();

      expect(detected.hasOrigin).toBe(false);
      expect(originError(detected)).toBeNull();
      const fields = runAppReadyStep.form!(ctx, detected)!.fields;
      expect(noteFields(fields)).toHaveLength(0);
      expect(fields.map((f) => f.id)).not.toContain('push');
    });

    it('offers the push when origin is readable', async () => {
      goodRuntime();
      m.pushOriginSnapshot.mockResolvedValue({ originUrl: 'https://example.test/repo' });

      const detected = await detect();

      expect(originError(detected)).toBeNull();
      const fields = runAppReadyStep.form!(ctx, detected)!.fields;
      expect(noteFields(fields)).toHaveLength(0);
      expect(fields.map((f) => f.id)).toContain('push');
    });
  });
});

// A parked step never re-detects, so its stored form outlives the runner: a browser-access change
// replaces DDEV on other ports, or none, and an address printed here goes stale. The panels read
// the live one.
describe('run-app ready gate app address', () => {
  beforeEach(() => {
    m.resolveTaskDirectAccess.mockReset().mockResolvedValue(true);
    m.desktop.mockReset().mockResolvedValue(undefined);
    m.ddevExec.mockClear();
    m.appExec.mockClear();
    m.loadPreviousStepOutput
      .mockReset()
      .mockImplementation(async (_db, _taskId, stepId) =>
        stepId === '98-choose-view' ? { output: { viewMode: 'direct' } } : null,
      );
    m.ensureAppServing.mockReset();
    m.gitWorkspaceStatus.mockReset().mockResolvedValue('absent');
    m.gitRun.mockReset();
    m.pushOriginSnapshot.mockReset().mockResolvedValue({ originUrl: null });
  });

  it('defers a direct access configuration outage before starting the runtime', async () => {
    m.resolveTaskDirectAccess.mockRejectedValueOnce(new ConfigUnavailableError('get'));
    await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    expect(m.ensureAppServing).not.toHaveBeenCalled();
  });

  it('shows the owed restore refusal at the run-app gate', async () => {
    const message =
      'The DDEV database could not be restored. Choose Restore or Keep the live database.';
    m.ensureAppServing.mockRejectedValueOnce(new DdevRestoreRefused('restore_failed', message));
    const failed = await detect();
    const { description } = runAppReadyStep.form!(ctx, failed)!;
    expect(description).toContain(message);
    expect(description).not.toContain('The app runtime failed to start.');
  });

  it('distinguishes an unsuccessful ensure from a project with no runtime', async () => {
    m.ensureAppServing.mockRejectedValueOnce(new Error('boot failed'));
    const failed = await detect();
    expect(failed).toMatchObject({ mode: 'none', directAccess: true, runtimeFailed: true });
    expect(failed).toMatchObject({ appUrl: null, liveBrowser: null });
    const { title, description } = runAppReadyStep.form!(ctx, failed)!;
    expect(title).not.toContain('is running');
    expect(runAppReadyStep.metadata.title).not.toContain('is running');
    expect(runAppReadyStep.metadata.description).not.toContain('is up');
    expect(description).toContain('The app runtime failed to start.');
    expect(description).not.toContain('is starting');
    expect(description).not.toContain('No runnable runtime');
    m.ensureAppServing.mockResolvedValueOnce({ mode: 'none', url: null });
    const empty = await detect();
    expect(empty).toMatchObject({ mode: 'none', runtimeFailed: false });
    expect(runAppReadyStep.form!(ctx, empty)!.description).toContain('No runnable runtime');
  });

  it.each(['ddev', 'app-runner'])(
    'opens %s in VNC when direct access was switched off after 98',
    async (mode) => {
      m.resolveTaskDirectAccess.mockResolvedValue(false);
      const url = 'http://app.local';
      m.ensureAppServing.mockResolvedValue({ mode, url, handle: {} });

      expect(await detect()).toMatchObject({
        directChosen: true,
        directAccess: false,
        liveBrowser: { available: true, appUrl: url },
      });
      expect(m.resolveTaskDirectAccess).toHaveBeenCalledWith('task-1');
      expect(m.desktop).toHaveBeenCalledOnce();
      const exec = mode === 'ddev' ? m.ddevExec : m.appExec;
      expect(exec).toHaveBeenCalledWith({}, expect.stringContaining(url), expect.anything());
    },
  );

  it.each([
    ['DDEV with nothing published', 'ddev', 'https://fixture.ddev.site'],
    ['DDEV on published router ports', 'ddev', 'https://fixture.ddev.site:51234'],
    ['the app-runner', 'app-runner', 'http://localhost:3000'],
  ])(
    'keeps the %s address in panel metadata and out of the stored form',
    async (_label, mode, url) => {
      m.ensureAppServing.mockResolvedValue({ mode, url, handle: {} });

      const detected = await detect();

      expect(detected).toMatchObject({
        appUrl: url,
        directAccess: true,
        liveBrowser: {
          available: true,
          appUrl: url,
          mailpitUrl: mode === 'ddev' ? 'http://mail.local' : null,
        },
      });
      const reopen = { ...ctx, appSessionReopen: true, previousBrowserAvailable: true };
      await runAppReadyStep.detect!(reopen);
      expect(m.desktop).not.toHaveBeenCalled();
      expect(m.ddevExec).not.toHaveBeenCalled();
      expect(m.appExec).not.toHaveBeenCalled();
      const form = runAppReadyStep.form!(ctx, detected)!;
      expect(form.description).toContain('The app is running.');
      expect(form.description).not.toContain('://');
    },
  );
});
