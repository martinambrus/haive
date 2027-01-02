import { beforeEach, describe, expect, it, vi } from 'vitest';
import { noEvents } from '../../../../test/support/empty-select.js';

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  // No ConfigService here, so the real read warns on every call and reads as off.
  readGateSignalMode: async () => 'off',
}));

const m = vi.hoisted(() => ({
  loadPreviousStepOutput: vi.fn(),
  getTaskEnvTemplate: vi.fn(),
  resolveDdevWorkspace: vi.fn(),
  hasWorkspaceEntry: vi.fn(),
  ensureDdevWithProgress: vi.fn(),
  ensureAppRunnerStarted: vi.fn(),
  loadAppBootOutput: vi.fn(),
  startBrowserDesktop: vi.fn(),
  restoreRunnerBrowserWindow: vi.fn(),
  runnerExec: vi.fn(),
  ddevPrimaryUrl: vi.fn(),
  ddevMailpitUrls: vi.fn(),
  resolveTaskBrowserView: vi.fn(),
  resolveScreenshotRoot: vi.fn(),
  loadTaskSimilarSites: vi.fn(),
  loadUnactedInsights: vi.fn(),
  startAppBrowserDesktop: vi.fn(),
  restoreAppRunnerBrowserWindow: vi.fn(),
  appRunnerExec: vi.fn(),
  waitForPortInRunner: vi.fn(),
  launchAppInRunner: vi.fn(),
  isInstalledInRunner: vi.fn(),
  installInRunner: vi.fn(),
}));

vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));
vi.mock('../env-replicate/_shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: m.getTaskEnvTemplate,
}));
vi.mock('./_task-meta.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_task-meta.js')>()),
  resolveDdevWorkspace: m.resolveDdevWorkspace,
  loadAppBootOutput: m.loadAppBootOutput,
}));
vi.mock('../../../sandbox/app-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: m.ensureAppRunnerStarted,
  startBrowserDesktop: m.startAppBrowserDesktop,
  restoreAppRunnerBrowserWindow: m.restoreAppRunnerBrowserWindow,
  appRunnerExec: m.appRunnerExec,
  waitForPortInRunner: m.waitForPortInRunner,
  launchAppInRunner: m.launchAppInRunner,
  isInstalledInRunner: m.isInstalledInRunner,
  installInRunner: m.installInRunner,
}));
vi.mock('../../workspace-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace-probe.js')>()),
  hasWorkspaceEntry: m.hasWorkspaceEntry,
}));
vi.mock('./_app-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_app-runtime.js')>()),
  ensureDdevWithProgress: m.ensureDdevWithProgress,
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  startBrowserDesktop: m.startBrowserDesktop,
  restoreRunnerBrowserWindow: m.restoreRunnerBrowserWindow,
  runnerExec: m.runnerExec,
  ddevPrimaryUrl: m.ddevPrimaryUrl,
  ddevMailpitUrls: m.ddevMailpitUrls,
}));
vi.mock('../../../sandbox/_browser-access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/_browser-access.js')>()),
  resolveTaskBrowserView: m.resolveTaskBrowserView,
}));
vi.mock('./_screenshots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_screenshots.js')>()),
  resolveScreenshotRoot: m.resolveScreenshotRoot,
}));
vi.mock('./_similar-sites.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_similar-sites.js')>()),
  loadTaskSimilarSites: m.loadTaskSimilarSites,
}));
vi.mock('./_gate-insights.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_gate-insights.js')>()),
  loadUnactedInsights: m.loadUnactedInsights,
}));
vi.mock('./_verification-stamps.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_verification-stamps.js')>()),
  recordGate2Tree: vi.fn(),
}));
vi.mock('./_fix-test-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_fix-test-store.js')>()),
  loadFixTestRecords: vi.fn(async () => []),
}));

import { ConfigUnavailableError, configService } from '@haive/shared';
import { withDdevBootCancellation } from '../../../sandbox/ddev-boot-cancellation.js';
import { ddevGuardFailure } from '../../../sandbox/ddev-build-guard.js';
import { DDEV_CONFIG_YAML_PREFIX } from '../../../sandbox/ddev-config-yaml-guard.js';
import { findDdevHealthcheckBreakage } from '../../../sandbox/ddev-healthcheck-guard.js';
import { RestoreChanged } from '../../../repo/database-restore.js';
import {
  DdevRestoreRefused,
  DdevRunnerStartError,
  DdevSnapshotRestoreError,
} from '../../../sandbox/ddev-runner.js';
import { RunnerCollisionError, RunnerProbeError } from '../../../sandbox/runner-probe.js';
import { RuntimeAdmissionDeferredError } from '../../../sandbox/runtime-wait.js';

import { TaskCancelledError } from '../../step-definition.js';
import { RuntimeSlotAbortedError } from '../../../sandbox/runtime-admission.js';
import { shellQuote } from '../../../sandbox/shell-quote.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';

const HANDLE = { container: 'haive-ddev-ensured', projectDir: '/repos/u/r' };
const warn = vi.fn();
const stop = new AbortController();
const emitProgress = vi.fn(async () => {});
const ctx = {
  emitProgress,
  taskId: 'task-1',
  signal: stop.signal,
  repoPath: '/repos/u/r',
  round: 0,
  db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
  logger: { info: vi.fn(), warn },
} as never;

const detect = () => gate2VerifyApprovalStep.detect!(ctx);
const successfulNavigation = {
  exitCode: 0,
  output: JSON.stringify({ passed: true, httpStatus: 200, consoleErrors: [], networkErrors: [] }),
};
const rejection = (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (e: unknown) => e,
  );

type Detected = Awaited<ReturnType<typeof detect>>;

function formWithPassingChecks(detected: Detected) {
  const green = { ran: true, passed: true, output: '' };
  return gate2VerifyApprovalStep.form!(ctx, {
    ...detected,
    allPassed: true,
    verify: { test: green, lint: green, typecheck: green },
  })!;
}

const rejectGate = (detected: Detected) =>
  gate2VerifyApprovalStep.apply(ctx, { detected, formValues: { decision: 'reject' } } as never);

async function expectAcquisitionFailure(reason?: string) {
  const detected = await detect();
  expect(detected.liveBrowser).toMatchObject({ available: false, acquisitionFailed: true });
  const form = formWithPassingChecks(detected);
  expect.soft(form.fields.find((field) => field.id === 'decision')).toMatchObject({
    default: 'reject',
  });
  const output = await rejectGate(detected);
  expect(output.runtimeErrors).toBe('');
  if (reason)
    expect(form.infoSections).toContainEqual(
      expect.objectContaining({
        title: 'Live browser unavailable',
        body: expect.stringContaining(reason),
      }),
    );
  return detected.liveBrowser;
}

function navigationControls(exec: typeof m.runnerExec) {
  it('allows the probe to finish after the 30 second goto deadline', async () => {
    await detect();
    expect(exec.mock.lastCall?.[2]).toMatchObject({ timeoutMs: 60_000 });
  });

  it('keeps the document response and real page errors when the page did not settle', async () => {
    exec.mockResolvedValueOnce({
      exitCode: 0,
      output: JSON.stringify({
        navigation: 'timeout',
        passed: false,
        httpStatus: 200,
        consoleErrors: [
          'Navigation failed: Navigation timeout of 30000 ms exceeded',
          'script error',
          'Navigation failed: route /cart not found',
        ],
        networkErrors: ['missing resource'],
      }),
    });
    const detected = await detect();
    expect(detected.liveBrowser).toMatchObject({
      available: true,
      httpStatus: 200,
      probeStatus: 'unsettled',
    });
    const form = formWithPassingChecks(detected);
    expect(form.infoSections?.[0]?.body).toMatch(/HTTP 200.*did not settle/);
    expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
      default: 'approve',
    });
    const { runtimeErrors } = await rejectGate(detected);
    expect(runtimeErrors).toContain('script error');
    expect(runtimeErrors).toContain('missing resource');
    // The app's own line with the same prefix stays; only the probe's marker goes.
    expect(runtimeErrors).toContain('Navigation failed: route /cart not found');
    expect(runtimeErrors).not.toContain('Navigation timeout of 30000 ms exceeded');
  });

  it.each([
    ['no response', { navigation: 'timeout', httpStatus: null }],
    ['legacy timeout marker', { httpStatus: null }],
    ['omitted status', { navigation: 'timeout', consoleErrors: [] }],
  ] as const)(
    'rejects a navigation timeout without a document response (%s)',
    async (_case, report) => {
      exec.mockResolvedValueOnce({
        exitCode: 0,
        output: JSON.stringify({
          passed: false,
          consoleErrors: ['Navigation failed: Navigation timeout of 30000 ms exceeded'],
          ...report,
          networkErrors: ['https://private.invalid/?key=secret'],
        }),
      });
      const detected = await detect();
      expect(detected.liveBrowser).toMatchObject({ available: true, probeStatus: 'failed' });
      const form = formWithPassingChecks(detected);
      const cause = 'no response within the navigation timeout';
      expect(form.infoSections?.[0]?.body).toContain(cause);
      expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
        default: 'reject',
      });
      const { runtimeErrors } = await rejectGate(detected);
      expect(runtimeErrors).toContain(cause);
      expect(runtimeErrors).not.toContain('private.invalid');
    },
  );

  it('keeps the desktop when the exec is killed by its limit', async () => {
    exec.mockResolvedValueOnce({
      exitCode: 1,
      output: 'private detail',
      ...(exec === m.runnerExec ? { killed: true, timedOut: true } : { complete: false }),
    });
    const detected = await detect();
    expect(detected.liveBrowser).toMatchObject({
      available: true,
      appUrl: expect.any(String),
      probeStatus: 'incomplete',
    });
    const form = formWithPassingChecks(detected);
    expect(form.infoSections?.[0]?.body).toContain('did not finish');
    expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
      default: 'approve',
    });
    expect((await rejectGate(detected)).runtimeErrors).toBe('');
    expect(JSON.stringify([detected.liveBrowser, warn.mock.calls])).not.toContain('private detail');
  });

  it.each([true, false])('keeps same-document evidence with passed=%s', async (passed) => {
    const consoleErrors = passed ? [] : ['script error'];
    exec.mockResolvedValueOnce({
      exitCode: 0,
      output: JSON.stringify({ passed, httpStatus: null, consoleErrors, networkErrors: [] }),
    });
    const detected = await detect();
    expect(detected.liveBrowser).toMatchObject({ available: true, consoleErrors });
    const form = formWithPassingChecks(detected);
    expect(form.infoSections).toBeUndefined();
    expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
      default: 'approve',
    });
    if (!passed) expect((await rejectGate(detected)).runtimeErrors).toContain('script error');
  });

  it.each([
    ['refused exec', 1, successfulNavigation.output],
    ['missing report', 0, ''],
    ['thrown error', null, 'private detail'],
    [
      'failed page load',
      0,
      JSON.stringify({
        passed: false,
        httpStatus: null,
        consoleErrors: ['Navigation failed: https://private.invalid/?q=secret'],
        networkErrors: ['private detail'],
      }),
    ],
  ] as const)(
    'keeps the desktop but rejects unusable evidence from a %s',
    async (_case, exitCode, output) => {
      if (exitCode === null) exec.mockRejectedValueOnce(new Error(output));
      else exec.mockResolvedValueOnce({ exitCode, output });
      const detected = await detect();
      const browser = detected.liveBrowser;
      expect(browser).toMatchObject({ available: true, appUrl: expect.any(String) });
      expect(browser?.consoleErrors).toBeUndefined();
      expect(browser?.networkErrors).toBeUndefined();
      const form = formWithPassingChecks(detected);
      expect(form.infoSections?.[0]?.title).toBe('Live browser navigation');
      expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
        default: 'reject',
      });
      expect((await rejectGate(detected)).runtimeErrors).toBe('');
      expect(JSON.stringify([browser, warn.mock.calls])).not.toMatch(
        /private detail|private\.invalid|secret/,
      );
    },
  );

  it.each([undefined, 'failed'])(
    'keeps the load failure code in the gate, log and fix diagnosis (%s)',
    async (navigation) => {
      const code = 'net::ERR_CONNECTION_REFUSED';
      exec.mockResolvedValueOnce({
        exitCode: 0,
        output: JSON.stringify({
          navigation,
          passed: false,
          httpStatus: null,
          consoleErrors: [`Navigation failed: ${code} at https://private.invalid`],
          networkErrors: [],
        }),
      });
      const detected = await detect();
      const form = formWithPassingChecks(detected);
      expect.soft(JSON.stringify(form.infoSections)).toContain(code);
      expect.soft(JSON.stringify(warn.mock.calls)).toContain(code);
      const output = await rejectGate(detected);
      expect.soft(output.runtimeErrors).toContain(code);
      expect.soft(gate2VerifyApprovalStep.restartLoop!.evaluate(output)?.diagnosis).toContain(code);
      expect(JSON.stringify([warn.mock.calls, form.infoSections, output])).not.toContain(
        'private.invalid',
      );
      expect(detected.liveBrowser?.available).toBe(true);
      expect(form.fields.find((field) => field.id === 'decision')).toMatchObject({
        default: 'reject',
      });
    },
  );

  it.each([
    [
      'failed',
      'Navigating frame was detached at https://user:secret@private.invalid/?id=42\nsecond line',
      'Navigating frame was detached',
    ],
    [
      undefined,
      'Protocol error (Page.navigate): Target closed //private.invalid/path ?key=secret\rsecond line',
      'Protocol error',
    ],
    ['failed', 'Protocol error ' + 'x'.repeat(220), 'Protocol error ' + 'x'.repeat(185)],
  ] as const)(
    'keeps a bounded first line without URLs for a load failure (case %#)',
    async (navigation, message, cause) => {
      exec.mockResolvedValueOnce({
        exitCode: 0,
        output: JSON.stringify({
          navigation,
          passed: false,
          httpStatus: null,
          consoleErrors: [`Navigation failed: ${message}`],
          networkErrors: ['https://private.invalid/?id=42'],
        }),
      });
      const detected = await detect();
      const form = formWithPassingChecks(detected);
      const { runtimeErrors } = await rejectGate(detected);
      expect.soft(form.infoSections?.[0]?.body).toContain(cause);
      expect.soft(runtimeErrors).toContain(cause);
      expect(
        JSON.stringify([
          detected.liveBrowser?.reason,
          form.infoSections,
          runtimeErrors,
          warn.mock.calls,
        ]),
      ).not.toMatch(/second line|private\.invalid|secret|\?id=|https:|x{186}/);
    },
  );

  it('names the runner on an ownership collision during navigation', async () => {
    const collision = new RunnerCollisionError('haive-runner-task-1');
    exec.mockRejectedValueOnce(collision);
    await expectAcquisitionFailure(collision.message);
  });

  it('keeps diagnostics when navigation succeeds but the page reports errors', async () => {
    const errors = { consoleErrors: ['script error'], networkErrors: ['missing resource'] };
    exec.mockResolvedValueOnce({
      exitCode: 0,
      output: JSON.stringify({ passed: false, httpStatus: 200, ...errors }),
    });
    expect((await detect()).liveBrowser).toMatchObject({ available: true, ...errors });
  });
}

// The gate renders ordinary bring-up failures in `liveBrowser.reason`. A Stop or
// admission wait must reach the step runner with its original class.
describe('gate-2 live browser bring-up', () => {
  beforeEach(() => {
    m.loadPreviousStepOutput.mockReset().mockResolvedValue(null);
    m.getTaskEnvTemplate
      .mockReset()
      .mockResolvedValue({ status: 'ready', declaredDeps: { browserTesting: true } });
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.resolveDdevWorkspace
      .mockReset()
      .mockResolvedValue({ workspace: '/repos/u/r', repoSubpath: 'u/r' });
    m.hasWorkspaceEntry
      .mockReset()
      .mockImplementation(async (_root: string, rel: string) => rel === '.ddev/config.yaml');
    m.ensureDdevWithProgress.mockReset().mockResolvedValue(HANDLE);
    m.startBrowserDesktop.mockReset().mockResolvedValue(undefined);
    m.restoreRunnerBrowserWindow.mockReset().mockResolvedValue(undefined);
    m.ddevPrimaryUrl.mockReset().mockResolvedValue('https://app.ddev.site');
    m.ddevMailpitUrls.mockReset().mockResolvedValue({ http: 'http://app.ddev.site:8025' });
    m.runnerExec.mockReset().mockResolvedValue(successfulNavigation);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    warn.mockClear();
  });

  navigationControls(m.runnerExec);

  it('treats a killed DDEV exec with a numeric exit code and no timeout flag as incomplete', async () => {
    m.runnerExec.mockResolvedValueOnce({ killed: true, exitCode: 1, output: '' });
    const detected = await detect();
    expect(detected.liveBrowser).toMatchObject({ available: true, probeStatus: 'incomplete' });
    expect(
      formWithPassingChecks(detected).fields.find((field) => field.id === 'decision'),
    ).toMatchObject({
      default: 'approve',
    });
    expect((await rejectGate(detected)).runtimeErrors).toBe('');
  });

  function failBrowserOutput(error: Error) {
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, step) => {
      // The earlier browser role read can use the same step. Fail only the address lookup.
      if (step === '08a-browser-verify' && m.hasWorkspaceEntry.mock.calls.length) throw error;
      return null;
    });
  }

  it.each(['view', 'target', 'output'])(
    'keeps a failed browser state read (%s) out of Reject',
    async (stage) => {
      const error = Object.assign(new Error('private bound value'), {
        code: '08006',
        params: ['private bound value'],
      });
      if (stage === 'view') m.resolveTaskBrowserView.mockRejectedValueOnce(error);
      else if (stage === 'target') m.resolveDdevWorkspace.mockRejectedValueOnce(error);
      else failBrowserOutput(error);
      await expectAcquisitionFailure('Database operation failed');
      expect(m.ensureDdevWithProgress).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith({ errorClass: 'Error', code: '08006' }, expect.any(String));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private bound value');
    },
  );

  it('defers a refusal while reading the browser output', async () => {
    failBrowserOutput(new ConfigUnavailableError('get'));
    await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
  });

  it.each([m.resolveTaskBrowserView, m.ensureDdevWithProgress])(
    'defers a refusal before gate 2 can hand it to the implementer (case %#)',
    async (read) => {
      read.mockRejectedValueOnce(new ConfigUnavailableError('get'));
      await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
      expect(m.startBrowserDesktop).not.toHaveBeenCalled();
    },
  );

  it('defers a Gate 2 database access configuration outage', async () => {
    const read = vi
      .spyOn(configService, 'getBoolean')
      .mockRejectedValueOnce(new ConfigUnavailableError('get'));
    const db = {
      query: { tasks: { findFirst: async () => ({ exposeDbPort: true }) } },
      select: noEvents(),
    };
    try {
      await expect(
        gate2VerifyApprovalStep.detect!({ ...(ctx as object), db } as never),
      ).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    } finally {
      read.mockRestore();
    }
  });

  it('cannot start a browser enabled after admission skipped the slot', async () => {
    await gate2VerifyApprovalStep.detect!({ ...(ctx as object), runtimeAdmitted: false } as never);
    expect(m.ensureDdevWithProgress).not.toHaveBeenCalled();
    expect(m.ensureAppRunnerStarted).not.toHaveBeenCalled();
  });

  it('retains the 01d choice when direct access is off at detect', async () => {
    m.resolveTaskBrowserView.mockResolvedValueOnce({ directChosen: true, directAccess: false });
    expect(await detect()).toMatchObject({ directChosen: true, directAccess: false });
  });

  it('lets a cancel from the runner ensure out as that same cancel, whatever its message', async () => {
    const cancel = new TaskCancelledError('stopped from the task page');
    m.ensureDdevWithProgress.mockRejectedValueOnce(cancel);

    const err = await rejection(detect);

    expect(err, 'the cancel was swallowed into liveBrowser.reason').not.toBeNull();
    expect(err, 'the cancel was replaced by another error').toBe(cancel);
  });

  it('hands the step signal to the app-runner ensure and lets its Stop out as a cancel', async () => {
    m.hasWorkspaceEntry.mockResolvedValue(false);
    m.loadAppBootOutput.mockResolvedValue({
      containerized: true,
      runtimeContainer: 'r',
      port: 3000,
    });
    m.getTaskEnvTemplate.mockResolvedValue({
      status: 'ready',
      imageTag: 'img:tag',
      declaredDeps: { browserTesting: true },
    });
    m.ensureAppRunnerStarted.mockImplementationOnce(async (_task, _path, _image, _port, opts) => {
      opts.onProgress('waiting for a runtime slot');
      throw new RuntimeSlotAbortedError('task-1');
    });

    const err = await rejection(detect);

    expect(err, 'the Stop was swallowed into liveBrowser.reason').toBeInstanceOf(
      TaskCancelledError,
    );
    expect(m.ensureAppRunnerStarted).toHaveBeenCalledWith('task-1', 'u/r', 'img:tag', 3000, {
      onProgress: expect.any(Function),
      signal: stop.signal,
    });
    expect(emitProgress).toHaveBeenCalledWith('waiting for a runtime slot');
  });

  it('brings the live browser up through the handle the ensure returned', async () => {
    const detected = await detect();

    expect(m.startBrowserDesktop).toHaveBeenCalledWith(HANDLE);
    expect(detected.liveBrowser).toMatchObject({
      available: true,
      appUrl: 'https://app.ddev.site',
      mailpitUrl: 'http://app.ddev.site:8025',
    });
  });

  it('quotes an app URL holding a quote when it navigates the browser', async () => {
    const hostile = "http://x'; id; '.ddev.site";
    m.ddevPrimaryUrl.mockResolvedValue(hostile);

    await detect();

    expect(m.runnerExec).toHaveBeenCalledWith(
      HANDLE,
      `node /opt/browser-probe-connect.js ${shellQuote(hostile)}`,
      expect.anything(),
    );
  });

  // 08a's records hold the address its runner published then: the one the setup offered, and the
  // one the test recorded. The browser access may have moved the ports since.
  const recorded = (appUrl: string, offered: string | null | undefined) =>
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: string) => {
        if (id === '08a-browser-verify') return { stepId: id, output: { appUrl } };
        return id === '08a-browser-setup' && offered !== undefined
          ? { detect: { appUrl: offered } }
          : null;
      },
    );

  it.each([
    [
      'the live port, keeping the page 08a recorded',
      'https://app.ddev.site:51111',
      'https://app.ddev.site:51111/admin/reports?x=1#top',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222/admin/reports?x=1#top',
    ],
    [
      'no port once the runner serves on the default one',
      'https://app.ddev.site:51111',
      'https://app.ddev.site:51111',
      'https://app.ddev.site',
      'https://app.ddev.site',
    ],
    [
      'the live port for a page recorded on the default one',
      'https://app.ddev.site',
      'https://app.ddev.site/admin',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222/admin',
    ],
    [
      'the live port for a record with no setup step, which nobody could have typed',
      undefined,
      'https://app.ddev.site:51111/x',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222/x',
    ],
    [
      'the live URL in place of the localhost placeholder',
      null,
      'http://localhost',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222',
    ],
    [
      'the live DDEV router for http://localhost/admin even with an offered address',
      'https://app.ddev.site',
      'http://localhost/admin',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222/admin',
    ],
    [
      'the live DDEV router for https://localhost/admin even with an offered address',
      'https://app.ddev.site',
      'https://localhost/admin',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:60222/admin',
    ],
    [
      'the live host, whatever the recorded path holds',
      'https://app.ddev.site:51111',
      'https://app.ddev.site:51111//elsewhere.example/x',
      'https://app.ddev.site',
      'https://app.ddev.site//elsewhere.example/x',
    ],
    [
      'a host the user typed, as typed',
      'https://app.ddev.site:51111',
      'https://admin.app.ddev.site:51111/x',
      'https://app.ddev.site:60222',
      'https://admin.app.ddev.site:51111/x',
    ],
    [
      "a service's own port the user typed, as typed",
      'https://app.ddev.site:51111',
      'https://app.ddev.site:5173/x',
      'https://app.ddev.site:60222',
      'https://app.ddev.site:5173/x',
    ],
    [
      "a service's high port the user typed, as typed",
      'https://app.ddev.site:51111',
      'https://app.ddev.site:55000/admin',
      'https://app.ddev.site:51111',
      'https://app.ddev.site:55000/admin',
    ],
    [
      'a plain http URL the user typed, as typed',
      'https://app.ddev.site',
      'http://app.ddev.site/x',
      'https://app.ddev.site:60222',
      'http://app.ddev.site/x',
    ],
    [
      'the recorded URL when the live one cannot be read',
      'https://app.ddev.site:51111',
      'https://app.ddev.site:51111/x',
      null,
      'https://app.ddev.site:51111/x',
    ],
  ])('navigates to %s', async (_what, offered, then, live, expected) => {
    recorded(then, offered);
    m.ddevPrimaryUrl.mockResolvedValue(live);

    const detected = await detect();

    expect(detected.liveBrowser).toMatchObject({ available: true, appUrl: expected });
    expect(m.runnerExec).toHaveBeenCalledWith(
      HANDLE,
      `node /opt/browser-probe-connect.js ${shellQuote(expected)}`,
      expect.anything(),
    );
  });

  // Interactive mode skips 08a's test step, so the setup output is the only record of the address.
  const typed = (mode: string, appUrl: string, verified?: string) =>
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: string) => {
        if (id === '08a-browser-verify')
          return verified ? { stepId: id, output: { appUrl: verified } } : null;
        return id === '08a-browser-setup'
          ? { detect: { appUrl: 'https://app.ddev.site:51111' }, output: { mode, appUrl } }
          : null;
      },
    );

  it.each([
    [
      'interactive',
      "a service's URL typed at setup",
      'https://app.ddev.site:5173/x',
      undefined,
      'https://app.ddev.site:5173/x',
    ],
    [
      'direct',
      "a service's URL typed at setup",
      'https://app.ddev.site:5173/x',
      undefined,
      'https://app.ddev.site:5173/x',
    ],
    [
      'interactive',
      'the offered router address, at the live one',
      'https://app.ddev.site:51111',
      undefined,
      'https://app.ddev.site:60222',
    ],
    [
      'interactive',
      'a page typed under the offered router address, at the live one',
      'https://app.ddev.site:51111/admin',
      undefined,
      'https://app.ddev.site:60222/admin',
    ],
    [
      'mcp',
      'the live router after the port moved at both verification and Gate 2',
      'https://app.ddev.site:51111/orders?x=1',
      'https://app.ddev.site:52222/orders?x=1',
      'https://app.ddev.site:60222/orders?x=1',
    ],
    [
      'mcp',
      'the address 08a recorded, not the one typed',
      'https://app.ddev.site:5173/x',
      'https://app.ddev.site:51111/tested',
      'https://app.ddev.site:60222/tested',
    ],
  ])('in %s mode navigates to %s', async (mode, _what, entered, verified, expected) => {
    typed(mode, entered, verified);
    m.ddevPrimaryUrl.mockResolvedValue('https://app.ddev.site:60222');

    const detected = await detect();

    expect(detected.liveBrowser).toMatchObject({ available: true, appUrl: expected });
    expect(m.runnerExec).toHaveBeenCalledWith(
      HANDLE,
      `node /opt/browser-probe-connect.js ${shellQuote(expected)}`,
      expect.anything(),
    );
  });

  it.each([
    'ddev runner nested dockerd did not start',
    'ddev runner failed to start (host-port allocation exhausted)',
    'Could not resume the exited DDEV runner. Nested Docker did not become ready.',
  ])(
    'holds Gate 2 at Reject without assigning a DDEV infrastructure failure to the app (%s)',
    async (reason) => {
      m.ensureDdevWithProgress.mockRejectedValueOnce(new DdevRunnerStartError(reason));
      await expectAcquisitionFailure();
    },
  );

  it('keeps a failed DDEV boot out of the Reject diagnosis when removal also fails', async () => {
    const failure = new DdevRunnerStartError('ddev runner nested dockerd did not start');
    m.ensureDdevWithProgress.mockImplementationOnce(() =>
      withDdevBootCancellation(
        stop.signal,
        async () => {
          throw new Error('removal failed');
        },
        async (scope) => {
          scope.created('new-runner');
          throw failure;
        },
      ),
    );
    await expectAcquisitionFailure(failure.message);
  });

  it.each(['probe-unknown', 'busy'] as const)(
    'keeps a DDEV lifecycle lock refusal (%s) out of the Reject diagnosis',
    async (reason) => {
      m.ensureDdevWithProgress.mockRejectedValueOnce(
        new DdevRestoreRefused(reason, 'Cannot verify the DDEV lifecycle lock. Retry recovery.'),
      );
      await expectAcquisitionFailure();
    },
  );

  it('hands a project configuration failure during warm start to the implementer on Reject', async () => {
    const reason = 'Invalid project configuration in .ddev/config.yaml';
    m.ensureDdevWithProgress.mockRejectedValueOnce(
      Object.assign(new Error('ddev start failed'), { bootSummary: reason }),
    );
    const detected = await detect();
    expect(detected.liveBrowser?.acquisitionFailed).toBeUndefined();
    const output = await gate2VerifyApprovalStep.apply(ctx, {
      detected,
      formValues: { decision: 'reject' },
    } as never);
    expect(output.runtimeErrors).toContain(reason);
    expect(gate2VerifyApprovalStep.restartLoop!.evaluate(output)?.diagnosis).toContain(reason);
  });

  it.each([
    'backup_override_io_failed',
    'snapshot_preparation_failed',
    'restore_lock_unconfirmed',
    'restore_changed_under_lock',
    'restore_changed_during_count',
    'database_not_empty_or_unknown',
    'table_count_failed_after_repair',
  ] as const)('keeps the restore guard %s out of Reject', async (code) => {
    const reason = 'The backup was kept.';
    m.ensureDdevWithProgress.mockRejectedValueOnce(new DdevSnapshotRestoreError(reason, code));
    await expectAcquisitionFailure(reason);
  });

  it('keeps a stale restore receipt out of Reject', async () => {
    m.ensureDdevWithProgress.mockRejectedValueOnce(new RestoreChanged());
    await expectAcquisitionFailure();
  });

  it.each([1, 'restore_unverified', undefined] as const)(
    'keeps a possible project restore failure (%s) in Reject',
    async (code) => {
      const reason = 'The snapshot did not restore the expected tables.';
      m.ensureDdevWithProgress.mockRejectedValueOnce(new DdevSnapshotRestoreError(reason, code));
      const detected = await detect();
      expect(detected.liveBrowser?.acquisitionFailed).toBeUndefined();
      const output = await gate2VerifyApprovalStep.apply(ctx, {
        detected,
        formValues: { decision: 'reject' },
      } as never);
      expect(output.runtimeErrors).toContain(reason);
    },
  );

  it('keeps a restore command exit on a reused runner in Reject', async () => {
    const reason = 'The DDEV database could not be restored. Retry.';
    m.ensureDdevWithProgress.mockRejectedValueOnce(
      new DdevRestoreRefused('restore_failed', reason, 1),
    );
    const detected = await detect();
    expect(detected.liveBrowser?.acquisitionFailed).toBeUndefined();
    expect(detected.liveBrowser?.restoreFailed).toBe(true);
    const output = await gate2VerifyApprovalStep.apply(ctx, {
      detected,
      formValues: { decision: 'reject' },
    } as never);
    expect(output.runtimeErrors).toContain(reason);
    expect(gate2VerifyApprovalStep.restartLoop!.evaluate(output)?.diagnosis).toContain(reason);
  });

  it('keeps a serving refusal without a command exit out of the Reject diagnosis', async () => {
    m.ensureDdevWithProgress.mockRejectedValueOnce(
      new DdevRestoreRefused('restore_failed', 'The DDEV database could not be restored. Retry.'),
    );
    await expectAcquisitionFailure();
  });

  it('keeps an unverified runner on resume out of the Reject diagnosis', async () => {
    m.ensureDdevWithProgress.mockRejectedValueOnce(
      new DdevRestoreRefused('foreign-runner', 'Cannot verify the exited runner and its workspace'),
    );
    await expectAcquisitionFailure();
  });

  it('keeps a runner ownership collision out of the Reject diagnosis', async () => {
    const collision = new RunnerCollisionError('haive-ddev-task-1');
    m.ensureDdevWithProgress.mockRejectedValueOnce(collision);
    await expectAcquisitionFailure(collision.message);
  });

  it('keeps a failed DDEV runner probe out of the Reject diagnosis', async () => {
    m.ensureDdevWithProgress.mockRejectedValueOnce(new RunnerProbeError('ddev', new Error()));
    await expectAcquisitionFailure();
  });

  it('hands the missing /phpstatus guard verdict to the implementer on Reject', async () => {
    const finding = findDdevHealthcheckBreakage({
      webserverType: 'nginx-fpm',
      confs: [{ name: 'nginx-site.conf', content: 'server {}' }],
    })!;
    m.ensureDdevWithProgress.mockRejectedValueOnce(ddevGuardFailure(finding));
    const output = await gate2VerifyApprovalStep.apply(ctx, {
      detected: await detect(),
      formValues: { decision: 'reject' },
    } as never);
    expect(gate2VerifyApprovalStep.restartLoop!.evaluate(output)?.diagnosis).toContain(
      'DDEV health check missing',
    );
  });

  it('preserves a fixable DDEV config cause beyond the VNC limit in the form and Reject diagnosis', async () => {
    const reason = 'project-'.repeat(14) + 'config.yaml: invalid YAML at line 5';
    m.ensureDdevWithProgress.mockRejectedValueOnce(
      ddevGuardFailure({
        problem: `${DDEV_CONFIG_YAML_PREFIX} .ddev/config.yaml cannot be parsed`,
        advice: 'Correct the YAML.',
        bootSummary: reason,
      }),
    );
    const detected = await detect();
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    expect.soft(form.infoSections).toContainEqual(
      expect.objectContaining({
        title: 'Live browser unavailable',
        body: expect.stringContaining(reason),
      }),
    );
    const output = await gate2VerifyApprovalStep.apply(ctx, {
      detected,
      formValues: { decision: 'reject' },
    } as never);
    expect(gate2VerifyApprovalStep.restartLoop!.evaluate(output)?.diagnosis).toContain(reason);
  });

  it('still turns any other ensure failure into liveBrowser.reason, and the gate renders', async () => {
    const boom = new Error('DDEV cannot start: boom');
    m.ensureDdevWithProgress.mockRejectedValueOnce(boom);

    const detected = await detect();

    expect(detected.liveBrowser).toEqual({
      available: false,
      appUrl: null,
      reason: 'DDEV cannot start: boom',
    });
    expect(warn).toHaveBeenCalledWith({ errorClass: 'Error' }, expect.any(String));
    expect(m.startBrowserDesktop).not.toHaveBeenCalled();
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    expect(form.fields.map((f) => f.id)).toContain('decision');
  });

  it('does not take a plain error that only says the task was cancelled for a cancel', async () => {
    m.ensureDdevWithProgress.mockRejectedValueOnce(new Error('task cancelled'));

    const detected = await detect();

    expect(detected.liveBrowser).toEqual({
      available: false,
      appUrl: null,
      reason: 'task cancelled',
    });
  });
});

// The ensure may replace the runner (a changed browser access, the reaper, a restart), and a new one
// comes up without the dev server.
describe('gate-2 live browser on the app-runner', () => {
  const APP = { container: 'haive-apprunner-task-1', projectDir: '/repos/u/r' };

  beforeEach(() => {
    for (const fn of Object.values(m)) fn.mockReset();
    m.loadPreviousStepOutput.mockResolvedValue(null);
    m.getTaskEnvTemplate.mockResolvedValue({
      status: 'ready',
      imageTag: 'img:tag',
      declaredDeps: { browserTesting: true },
    });
    m.resolveTaskBrowserView.mockResolvedValue({ directChosen: false, directAccess: false });
    m.resolveDdevWorkspace.mockResolvedValue({ workspace: '/repos/u/r', repoSubpath: 'u/r' });
    m.hasWorkspaceEntry.mockResolvedValue(false);
    m.resolveScreenshotRoot.mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockResolvedValue({ insights: [], omitted: 0 });
    m.loadAppBootOutput.mockResolvedValue({
      containerized: true,
      runtimeContainer: APP.container,
      port: 3000,
      bootCommand: 'npm run dev',
      appUrl: 'http://localhost:3000',
    });
    m.ensureAppRunnerStarted.mockResolvedValue(APP);
    m.appRunnerExec.mockResolvedValue(successfulNavigation);
    m.launchAppInRunner.mockResolvedValue({ healthy: true, logTail: '' });
    warn.mockClear();
  });

  navigationControls(m.appRunnerExec);

  it.each([new RunnerProbeError('app', new Error()), new Error('docker run failed')])(
    'keeps a runner acquisition error out of the application diagnosis (case %#)',
    async (failure) => {
      m.ensureAppRunnerStarted.mockRejectedValueOnce(failure);
      await expectAcquisitionFailure();
    },
  );

  it('names the colliding app runner without blaming the project on Reject', async () => {
    const collision = new RunnerCollisionError('haive-app-task-1');
    m.ensureAppRunnerStarted.mockRejectedValueOnce(collision);
    await expectAcquisitionFailure(collision.message);
  });

  it('defers an app-runner refusal before offering a decision', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(new ConfigUnavailableError('get'));
    await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    expect(m.launchAppInRunner).not.toHaveBeenCalled();
  });

  it('relaunches the app in a runner that no longer serves it, before pointing the browser at it', async () => {
    m.waitForPortInRunner.mockResolvedValue(false);

    await detect();

    expect(m.launchAppInRunner).toHaveBeenCalledWith(APP, 'npm run dev', 3000, { anyStatus: true });
    expect(m.launchAppInRunner.mock.invocationCallOrder[0]!).toBeLessThan(
      m.appRunnerExec.mock.invocationCallOrder[0]!,
    );
  });

  it('installs the recorded dependencies into a runner that lacks them, before the boot', async () => {
    m.loadAppBootOutput.mockResolvedValue({
      containerized: true,
      runtimeContainer: APP.container,
      port: 3000,
      bootCommand: 'npm run dev',
      installCommand: 'npm ci',
      appUrl: 'http://localhost:3000',
    });
    m.waitForPortInRunner.mockResolvedValue(false);
    m.isInstalledInRunner.mockResolvedValue(false);
    m.installInRunner.mockResolvedValue({ exitCode: 0, output: '' });

    await detect();

    expect(m.installInRunner).toHaveBeenCalledWith(APP, 'npm ci');
    expect(m.installInRunner.mock.invocationCallOrder[0]!).toBeLessThan(
      m.launchAppInRunner.mock.invocationCallOrder[0]!,
    );
  });

  it('does not advertise a live browser when the relaunched app never answers', async () => {
    m.waitForPortInRunner.mockResolvedValue(false);
    m.launchAppInRunner.mockResolvedValue({ healthy: false, logTail: '' });

    const detected = await detect();
    expect(detected.liveBrowser).toEqual({
      available: false,
      appUrl: null,
      reason: expect.stringContaining('did not answer'),
    });
    expect(warn).toHaveBeenCalledWith(
      { errorClass: 'AppDidNotAnswerError', container: APP.container, reason: 'app_unresponsive' },
      'gate-2 live browser bring-up failed',
    );
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    expect(form.infoSections).toContainEqual(
      expect.objectContaining({
        title: 'Live browser unavailable',
        body: expect.stringContaining('did not answer'),
        defaultOpen: true,
      }),
    );
    expect(m.startAppBrowserDesktop).not.toHaveBeenCalled();
    expect(m.appRunnerExec).not.toHaveBeenCalled();
  });

  it('leaves an app that answers with an error status alone', async () => {
    // What the strict probe calls down, the any-status one calls up.
    m.waitForPortInRunner.mockImplementation(
      async (_handle: unknown, _port: number, _ms: number, opts?: { anyStatus?: boolean }) =>
        opts?.anyStatus === true,
    );

    await detect();

    expect(m.launchAppInRunner).not.toHaveBeenCalled();
  });

  it.each([
    ['interactive', 'http://localhost:3000/admin'],
    ['mcp', 'http://localhost:3000'],
  ])('in %s mode navigates to %s after 3000/admin was typed', async (mode, expected) => {
    m.waitForPortInRunner.mockResolvedValue(true);
    m.loadPreviousStepOutput.mockImplementation(async (_db: unknown, _task: unknown, id: string) =>
      id === '08a-browser-setup'
        ? { output: { mode, appUrl: 'http://localhost:3000/admin' } }
        : null,
    );

    const detected = await detect();

    expect(detected.liveBrowser).toMatchObject({ available: true, appUrl: expected });
    expect(m.appRunnerExec).toHaveBeenCalledWith(
      APP,
      `node /opt/browser/browser-probe-connect.js ${shellQuote(expected)}`,
      expect.anything(),
    );
  });

  it.each([
    [
      'mcp',
      'http://localhost:3000/orders?x=1',
      'http://localhost:3000/orders?x=1',
      'http://localhost:3000',
      'http://localhost:3000/orders?x=1',
    ],
    ['mcp', 'http://localhost:5173/admin', 'http://localhost:3000/orders?open=1#latest'],
    ['interactive', 'http://localhost:5173/admin', 'http://localhost:5173/admin'],
    ['interactive', 'http://localhost/admin', 'http://localhost/admin'],
    ['interactive', 'https://localhost/admin', 'https://localhost/admin'],
    ['direct', 'http://localhost:5173/admin', 'http://localhost:5173/admin'],
  ])(
    'opens the chosen page on the app runner in %s mode after %s was typed',
    async (
      mode,
      appUrl,
      expected,
      offered = 'https://app.example:51111',
      tested = 'https://app.example:51111/orders?open=1#latest',
    ) => {
      m.waitForPortInRunner.mockResolvedValue(true);
      m.loadPreviousStepOutput.mockImplementation(
        async (_db: unknown, _task: unknown, id: string) => {
          if (id === '08a-browser-setup')
            return {
              detect: { appUrl: offered },
              output: { mode, appUrl },
            };
          if (id === '08a-browser-verify')
            return {
              stepId: id,
              output: { appUrl: tested },
            };
          return null;
        },
      );

      const detected = await detect();

      expect(detected.liveBrowser).toMatchObject({ available: true, appUrl: expected });
      expect(m.appRunnerExec).toHaveBeenCalledWith(
        APP,
        `node /opt/browser/browser-probe-connect.js ${shellQuote(expected)}`,
        expect.anything(),
      );
    },
  );

  it('leaves an app that still answers alone', async () => {
    m.waitForPortInRunner.mockResolvedValue(true);

    const detected = await detect();

    expect(m.launchAppInRunner).not.toHaveBeenCalled();
    expect(detected.liveBrowser).toMatchObject({ available: true });
  });
});
