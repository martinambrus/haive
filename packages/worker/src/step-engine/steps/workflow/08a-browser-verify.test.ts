import { silentAppFailure, silentHandle } from '../../../../test/support/silent-app.js';
import { rethrowRelaunchFailure } from '../../../sandbox/app-relaunch-error.js';
import * as activity from '../../../sandbox/runner-activity.js';
import * as appRunner from '../../../sandbox/app-runner.js';
import { RunnerAbsentError, RunnerProbeError } from '../../../sandbox/runner-probe.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { git as fixtureGit } from '../../../../test/support/nested-repo.js';
import * as gitExec from '../../../repo/git-exec.js';
import { afterEach, beforeAll, beforeEach, describe, it, expect, onTestFinished, vi } from 'vitest';

const m = vi.hoisted(() => ({
  inspect: vi.fn(async (): Promise<string | null> => 'available'),
  claim: vi.fn(async () => null),
  finish: vi.fn(),
  exit: vi.fn(async () => true),
  replay: vi.fn(),
  runReplay: vi.fn(),
  resolveBrowserRuntime: vi.fn(),
  loadPreviousStepOutput: vi.fn(),
  resolveTaskBrowserView: vi.fn(),
  isStepGuidanceEnabled: vi.fn(),
  resolveApprovedSpec: vi.fn(async () => ''),
  loadTaskMeta: vi.fn(async () => ({ title: '', description: '' })),
  resolveSpecView: vi.fn(),
  collectImplementationFiles: vi.fn(),
  loadPlanImpactContext: vi.fn(),
  ensureAppServing: vi.fn(),
  recordLedgerEntry: vi.fn(),
  resolveScreenshotRoot: vi.fn(),
  buildScreenshotManifest: vi.fn(),
  getTaskEnvTemplate: vi.fn(),
  resolveDdevWorkspace: vi.fn(),
  loadAppBootOutput: vi.fn(),
  runnerExec: vi.fn(),
  failureLogs: vi.fn(async () => ({ tail: '', complete: false })),
}));

vi.mock('./_browser-base-claim.js', () => ({
  inspectReplay: m.inspect,
  claimReplay: m.claim,
  finishReplay: m.finish,
  recordReplayExit: m.exit,
}));
vi.mock('./_browser-base-repro.js', async (original) => ({
  ...(await original<object>()),
  replayFailure: m.runReplay,
}));
vi.mock('./_browser-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_browser-runtime.js')>()),
  resolveBrowserRuntime: m.resolveBrowserRuntime,
}));
vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));
vi.mock('../../../sandbox/_browser-access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/_browser-access.js')>()),
  resolveTaskBrowserView: m.resolveTaskBrowserView,
}));
vi.mock('../../guidance-context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../guidance-context.js')>()),
  isStepGuidanceEnabled: m.isStepGuidanceEnabled,
}));
vi.mock('./_spec-artifact.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_spec-artifact.js')>()),
  resolveApprovedSpec: m.resolveApprovedSpec,
  resolveSpecView: m.resolveSpecView,
}));
vi.mock('./_impl-changes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_impl-changes.js')>()),
  collectImplementationFiles: m.collectImplementationFiles,
}));
vi.mock('./_plan-impact.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_plan-impact.js')>()),
  loadPlanImpactContext: m.loadPlanImpactContext,
}));
vi.mock('./_app-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_app-runtime.js')>()),
  ensureAppServing: m.ensureAppServing,
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  runnerExec: m.runnerExec,
  startBrowserDesktop: vi.fn(),
  ddevMailpitUrls: vi.fn(),
  ddevContainerLogEvidence: m.failureLogs,
}));
vi.mock('./_claim-changes.js', () => ({ loadClaimChangesBlock: async () => '' }));
vi.mock('./_app-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_app-auth.js')>()),
  loginAppBrowser: async () => ({ attempted: false, ok: false, reason: '' }),
}));
vi.mock('../../task-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../task-ledger.js')>()),
  recordLedgerEntry: m.recordLedgerEntry,
}));
vi.mock('./_screenshots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_screenshots.js')>()),
  resolveScreenshotRoot: m.resolveScreenshotRoot,
  buildScreenshotManifest: m.buildScreenshotManifest,
  ensureScreenshotsDir: vi.fn(),
}));

vi.mock('../env-replicate/_shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: m.getTaskEnvTemplate,
}));
vi.mock('./_task-meta.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_task-meta.js')>()),
  loadTaskMeta: m.loadTaskMeta,
  resolveDdevWorkspace: m.resolveDdevWorkspace,
  loadAppBootOutput: m.loadAppBootOutput,
}));

import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { ConfigUnavailableError } from '@haive/shared';
import { RuntimeAdmissionDeferredError } from '../../../sandbox/runtime-wait.js';

import { errorIdentifier, errorSignature } from './_browser-base-repro.js';
import { shellQuote } from '../../../sandbox/shell-quote.js';
import { StepSupersededError, TaskCancelledError } from '../../step-definition.js';
import { CHANGE_UNREAD_AFTER_FIX_LEAD, collectChangeSet } from './_impl-changes.js';
import {
  appHealthFailures,
  browserSummaryInputs,
  browserVerifyStep,
  parseBrowserTestOutput,
  parseFixerOutput,
} from './08a-browser-verify.js';

it('asks for an optional final trace in the one tester report, including on re-test', () => {
  const args = {
    detected: { implementationFiles: [] },
    iteration: 2,
    previousIterations: [],
  } as never;
  for (const prompt of [
    browserVerifyStep.llm!.buildPrompt(args),
    browserVerifyStep.loop!.buildIterationPrompt!(args),
  ]) {
    expect(prompt).toMatch(/"notes".*"trace".*"action".*"target".*"result".*"screenshot"/);
    expect(prompt).toMatch(/optional.*trace/i);
    expect(prompt).toContain('failed attempts and assertions');
    expect(prompt).toContain('typed values, credentials, query strings');
    expect(prompt).toContain('scripts, raw DOM');
  }
});

const damagedTraces = [
  ['cut', ',"trace":[{"action":"click","target":"Save","result":"clicked"}'],
  ['malformed', ', "trace" : [!!!'],
  ['quote-broken', ',"trace":[{"action":"click","target":"the 12" banner","result":"ok"}]}'],
] as const;

describe('parseBrowserTestOutput', () => {
  const draft = '{"passed":true}\n';

  it.each([
    ['unreadable', '{"result":"ok":::}'],
    ['quote-broken', '{"result":"the "wide" "tall" banner"}'],
  ])('recovers a balanced final failure with a %s trace over a passing draft', (_, row) => {
    const final = `{"passed":false,"failures":[{"description":"save failed"}],"visual_verdict":"STYLED","trace":[${row}]}`;
    expect(parseBrowserTestOutput(draft + final)).toMatchObject({
      passed: false,
      failures: [{ description: 'save failed' }],
    });
  });

  it('retries the final report, not a supplementary block after it, over a passing draft', () => {
    const final =
      '{"passed":false,"failures":[{"description":"save failed"}],"visual_verdict":"STYLED","trace":[{"result":"ok":::}]}';
    expect(parseBrowserTestOutput(draft + final + '\n{"screenshots":[]}')).toMatchObject({
      passed: false,
      failures: [{ description: 'save failed' }],
    });
  });

  it.each([
    [
      'a trace before failures',
      '{"passed":false,"trace":[{"result":"ok":::}],"failures":[{"description":"x"}],"visual_verdict":"STYLED"}',
    ],
    [
      'passed after the trace',
      '{"failures":[{"description":"x"}],"visual_verdict":"STYLED","trace":[{"result":"ok":::}],"passed":false}',
    ],
    [
      'no visual verdict',
      '{"passed":false,"failures":[{"description":"x"}],"trace":[{"result":"ok":::}]}',
    ],
  ])('never lets a passing draft stand for an unreadable final report with %s', (_, final) => {
    expect(parseBrowserTestOutput(draft + final)).toBeNull();
  });

  it('lets a later failures-only block supersede a passing report with a valid trace', () => {
    const report =
      '{"passed":true,"failures":[],"visual_verdict":"STYLED","trace":[{"action":"click","target":"Save","result":"saved"}]}';
    expect(
      parseBrowserTestOutput(report + '\n{"failures":[{"description":"save failed"}]}'),
    ).toBeNull();
    expect(parseBrowserTestOutput(report + '\n{"failures":[{"description":"x"')).toBeNull();
  });

  it('does not take a nested passed count after a damaged final report for the report', () => {
    const final =
      '{"passed":false,"failures":[{"description":"x"}],"visual_verdict":"STYLED","trace":[{"result":"ok":::}]}';
    expect(
      parseBrowserTestOutput(draft + final + '\n{"summary":{"passed":3,"failed":1}}'),
    ).toMatchObject({ passed: false, failures: [{ description: 'x' }] });
  });

  it('reads a fenced report with a trace after eight unfinished objects in narration', () => {
    const reply = [
      ...Array.from({ length: 8 }, (_, i) => `Log line ${i + 1}: {"id": ${i + 1}, (cut)`),
      '```json',
      '{"passed":true,"failures":[],"visual_verdict":"STYLED","trace":[{"action":"click","target":"Save","result":"saved"}]}',
      '```',
    ].join('\n');
    expect(parseBrowserTestOutput(reply)).toMatchObject({ passed: true, failures: [] });
  });

  it('reads a fenced report with a trace after narration quoting a cut-off response', () => {
    const reply = [
      'The API answered {"error": "bad request" (cut short)',
      '```json',
      '{"passed":true,"failures":[],"visual_verdict":"STYLED","trace":[{"action":"click","target":"Save","result":"saved"}]}',
      '```',
    ].join('\n');
    expect(parseBrowserTestOutput(reply)).toMatchObject({ passed: true, failures: [] });
  });

  it('rejects an invalid final report after a clean draft', () => {
    expect(parseBrowserTestOutput(draft + '{"passed":false,"failures":[{}]}')).toBeNull();
    expect(parseBrowserTestOutput(draft + '{"failures":[]}')).toBeNull();
  });

  it('uses a valid final report after a clean draft', () => {
    const final = '{"passed":false,"failures":[{"description":"save failed"}]}';
    expect(parseBrowserTestOutput(draft + final)).toMatchObject({
      passed: false,
      failures: [{ description: 'save failed' }],
    });
  });

  it('keeps a valid report when a supplementary block follows it', () => {
    const report = '{"passed":false,"failures":[{"description":"x"}]}';
    expect(parseBrowserTestOutput(report + '\n{"screenshots":[]}')).toMatchObject({
      passed: false,
    });
  });

  it('parses a fenced tester verdict', () => {
    const raw =
      'tested\n```json\n{"passed":false,"failures":[{"description":"button invisible","evidence":"a.tsx:10"}],"visual_verdict":"UNSTYLED","notes":"x"}\n```';
    const p = parseBrowserTestOutput(raw);
    expect(p).not.toBeNull();
    expect(p!.passed).toBe(false);
    expect(p!.failures).toHaveLength(1);
    expect(p!.failures[0]!.evidence).toBe('a.tsx:10');
    expect(p!.visualVerdict).toBe('UNSTYLED');
  });

  it('accepts an already-parsed object (bypass stub shape)', () => {
    const p = parseBrowserTestOutput({
      passed: true,
      failures: [],
      visual_verdict: 'SKIPPED',
      notes: 'bypass stub',
    });
    expect(p).not.toBeNull();
    expect(p!.passed).toBe(true);
    expect(p!.visualVerdict).toBe('SKIPPED');
  });

  it('defaults failures/notes when omitted', () => {
    const p = parseBrowserTestOutput('```json\n{"passed":true}\n```');
    expect(p!.failures).toEqual([]);
    expect(p!.visualVerdict).toBeNull();
  });

  it('returns null on garbled output or a missing verdict (treated as fail by caller)', () => {
    expect(parseBrowserTestOutput('no json here')).toBeNull();
    expect(parseBrowserTestOutput('```json\n{"failures":[]}\n```')).toBeNull(); // no passed
    expect(parseBrowserTestOutput(null)).toBeNull();
  });
});

describe('parseFixerOutput', () => {
  const draft = '{"fixes_made":["guard"]}\n';

  it('discards draft fixes after an invalid final report', () => {
    expect(parseFixerOutput(draft + '{"fixes_made":[42]}')).toEqual({
      fixesMade: [],
      screenshots: [],
      notes: '',
    });
  });

  it('uses a valid notes-only final report after a draft', () => {
    expect(parseFixerOutput(draft + '{"notes":"verified"}')).toEqual({
      fixesMade: [],
      screenshots: [],
      notes: 'verified',
    });
  });

  it('keeps the fixes when a supplementary block follows', () => {
    expect(parseFixerOutput(draft + '{"screenshots":[]}').fixesMade).toEqual(['guard']);
  });

  it('parses a fenced fixer report', () => {
    const p = parseFixerOutput('```json\n{"fixes_made":["added aria-label"],"notes":"ok"}\n```');
    expect(p.fixesMade).toEqual(['added aria-label']);
    expect(p.notes).toBe('ok');
  });

  it('falls back to no-fixes on garbled output', () => {
    expect(parseFixerOutput('nope')).toEqual({ fixesMade: [], screenshots: [], notes: '' });
  });

  it('carries the screenshot captions the fixer reported', () => {
    const p = parseFixerOutput(
      '```json\n{"fixes_made":["fixed contrast"],"screenshots":[{"file":"01-fix-button.webp","caption":"Button after contrast fix","test_case":"T2","result":"pass"}],"notes":""}\n```',
    );
    expect(p.screenshots).toEqual([
      {
        file: '01-fix-button.webp',
        caption: 'Button after contrast fix',
        testCase: 'T2',
        result: 'pass',
      },
    ]);
  });
});

describe('browserVerifyStep.fixLoopOnError', () => {
  const route = (msg: string) => (browserVerifyStep.fixLoopOnError as (m: string) => boolean)(msg);

  it('routes an agent-authored .ddev defect back to implementation', () => {
    // The mcp `prepare` hook does not catch, so this is the difference between a fix
    // round and a dead task — reporting untested work as verified is the alternative.
    expect(
      route(
        'DDEV cannot start: DDEV config is not valid YAML: .ddev/config.yaml cannot be ' +
          'parsed — Nested mappings are not allowed in compact mappings at line 14, column 13.',
      ),
    ).toBe(true);
  });

  it('leaves a reaped runner on the hard-fail path', () => {
    expect(route('ddev restart failed: Error response from daemon: No such container')).toBe(false);
  });
});

describe('appHealthFailures', () => {
  const probe = (over: Record<string, unknown> = {}) =>
    ({
      pageTitle: 'Home',
      httpStatus: 200,
      consoleErrors: [],
      consoleWarnings: [],
      networkErrors: [],
      passed: true,
      ...over,
    }) as never;
  const URL = 'https://app.ddev.site/';
  const FATAL =
    '[23-Aug-2026 18:23:35] WARNING: [pool www] child 1793 said into stderr: "[23-Aug-2026 ' +
    '18:23:35 Etc/UTC] PHP Fatal error:  Allowed memory size of 1073741824 bytes exhausted ' +
    '(tried to allocate 77 bytes) in /var/www/html/error.php on line 54"';

  it('fails a 4xx at the app root and names the status', () => {
    // The measured case: three automated rounds called a 403 root a pre-install state and
    // passed, and the developer met it at the gate.
    const out = appHealthFailures(probe({ httpStatus: 403 }), '', URL);
    expect(out).toHaveLength(1);
    expect(out[0]!.description).toContain('403');
    expect(out[0]!.evidence).toContain('403');
  });

  it('fails a 5xx too', () => {
    expect(appHealthFailures(probe({ httpStatus: 503 }), '', URL)).toHaveLength(1);
  });

  it('fails a fatal in the log even when the page returned 200', () => {
    // The whole reason the log is read rather than the status: a PHP fatal renders inside a 200.
    const out = appHealthFailures(probe({ httpStatus: 200 }), FATAL, URL);
    expect(out).toHaveLength(1);
    expect(out[0]!.evidence).toContain('Allowed memory size');
  });

  it('reports both when the root is dead AND the log has a fatal', () => {
    expect(appHealthFailures(probe({ httpStatus: 500 }), FATAL, URL)).toHaveLength(2);
  });

  it('passes a healthy page with a clean log', () => {
    expect(appHealthFailures(probe(), 'GET / HTTP/1.1 200\nnothing wrong here', URL)).toEqual([]);
  });

  it.each([
    [[], 0],
    [['Navigation failed: Navigation timeout of 30000 ms exceeded'], 0],
    [['Navigation failed: net::ERR_CONNECTION_REFUSED at ' + URL], 1],
  ] as const)('checks navigation evidence for a null status (%j)', (consoleErrors, count) => {
    const report = probe({ httpStatus: null, passed: false, consoleErrors });
    expect(appHealthFailures(report, '', URL)).toHaveLength(count);
  });

  it('distinguishes status zero from a legacy report without a status', () => {
    expect(appHealthFailures(probe({ httpStatus: 0 }), '', URL)).toHaveLength(1);
    expect(appHealthFailures(probe({ httpStatus: undefined }), '', URL)).toEqual([]);
  });

  it('judges nothing when there is no probe', () => {
    // "Could not measure" is not "measured clean" — but it must not invent a failure either;
    // an app the probe cannot reach is already caught by the tester, which cannot test it.
    expect(appHealthFailures(null, '', URL)).toEqual([]);
  });

  it('does not fail on an empty log tail', () => {
    // An unavailable log or an app runner without DDEV logs cannot establish a fatal.
    expect(appHealthFailures(probe(), '', URL)).toEqual([]);
  });

  it('does not fire on prose that merely mentions a fatal error', () => {
    // A CMS page or a changelog can legitimately contain the words; the pattern needs PHP's
    // own shape. This is why the check reads the error channel and not page text.
    const prose = 'INFO: docs/errors.md describes what to do about a fatal error in production';
    expect(appHealthFailures(probe(), prose, URL)).toEqual([]);
  });
});

describe('appHealthFailures: an error page at HTTP 200', () => {
  const URL = 'https://app.ddev.site/';
  const probe = (over: Record<string, unknown> = {}) =>
    ({
      pageTitle: 'Home',
      httpStatus: 200,
      consoleErrors: [],
      consoleWarnings: [],
      networkErrors: [],
      passed: true,
      ...over,
    }) as never;

  // Verbatim from the run that motivated this. HTTP 200, 1558 bytes, no PHP fatal in the log.
  const MEASURED_TITLE = 'An Error Has Occured';
  const MEASURED_BODY =
    'An Error Has Occured There has been a problem found while trying to connect to a database. ' +
    'Error location: File = /var/www/html/database.php Line = 235 Function = Db->Select ' +
    "Extra Message = Table 'db.rs_modules' doesn't exist File Sequence " +
    '/var/www/html/index.php (line 155) /var/www/html/init.php (line 582) ' +
    '/var/www/html/mods.php (line 97) /var/www/html/mods/class_counter.php (line 60)';

  it('fires on the title the app gave itself', () => {
    const out = appHealthFailures(probe({ pageTitle: MEASURED_TITLE }), '', URL);
    expect(out).toHaveLength(1);
    expect(out[0]!.description).toContain('ERROR PAGE');
    // The status is named so nobody re-derives "but it returned 200".
    expect(out[0]!.description).toContain('200');
  });

  it('fires on the rendered trace even when the title says nothing', () => {
    // Language-independent half: a localised app would not match the title vocabulary.
    const out = appHealthFailures(
      probe({ pageTitle: 'Vitajte', bodyText: MEASURED_BODY }),
      '',
      URL,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.description).toContain('stack trace');
  });

  it('reports ONE failure when both triggers fire', () => {
    // The developer has one problem, not two.
    const out = appHealthFailures(
      probe({ pageTitle: MEASURED_TITLE, bodyText: MEASURED_BODY }),
      '',
      URL,
    );
    expect(out).toHaveLength(1);
  });

  it('still fires on the title when the runner reports no bodyText', () => {
    // The DDEV image bakes the probe script, so an existing runner keeps sending the old shape
    // until it is rebuilt. Absence must disable the trace trigger and nothing else.
    const out = appHealthFailures(probe({ pageTitle: MEASURED_TITLE }), '', URL);
    expect(out).toHaveLength(1);
  });

  it('passes a healthy page', () => {
    expect(
      appHealthFailures(probe({ bodyText: 'Welcome to the site. Latest news.' }), '', URL),
    ).toEqual([]);
  });

  it('does not fire on a single incidental line reference', () => {
    // One "(line 12)" is something a page may legitimately say; a SEQUENCE is not.
    const body = 'See the config example at settings.php (line 12) for details.';
    expect(appHealthFailures(probe({ bodyText: body }), '', URL)).toEqual([]);
  });

  it('carries the page text as evidence so the fixer sees what the error said', () => {
    const out = appHealthFailures(
      probe({ pageTitle: MEASURED_TITLE, bodyText: MEASURED_BODY }),
      '',
      URL,
    );
    expect(out[0]!.evidence).toContain("Table 'db.rs_modules' doesn't exist");
  });

  it('adds to the other health failures rather than replacing them', () => {
    // Additive by construction: no path through this can clear a failure already raised.
    const out = appHealthFailures(
      probe({ httpStatus: 500, pageTitle: MEASURED_TITLE }),
      'PHP Fatal error: boom in /x.php on line 1',
      URL,
    );
    expect(out.length).toBeGreaterThanOrEqual(3);
  });
});

const rejection = (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (e: unknown) => e,
  );

// detect's live browser bring-up is best-effort, but a Stop is no failure to degrade around: the step
// runner tells it apart only by `instanceof TaskCancelledError`.
describe('08a live browser bring-up in detect', () => {
  const warn = vi.fn();
  const ctx = {
    taskId: 'task-1',
    workspacePath: '/repos/u/r',
    db: {},
    emitProgress: vi.fn(async () => {}),
    logger: { info: vi.fn(), warn },
  } as never;
  const detect = () => browserVerifyStep.detect!(ctx);

  beforeEach(() => {
    m.resolveBrowserRuntime.mockReset().mockResolvedValue({
      browserTesting: true,
      available: true,
      skipReason: null,
      ddevMode: true,
      appRunnerMode: false,
      appUrl: 'https://app.ddev.site',
      appBooted: true,
      envImageTag: null,
      repoSubpath: 'u/r',
      workspace: '/repos/u/r',
    });
    m.loadPreviousStepOutput.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.isStepGuidanceEnabled.mockReset().mockResolvedValue(false);
    m.resolveSpecView
      .mockReset()
      .mockResolvedValue({ text: 'the spec', spec: 'the spec', condensed: false });
    m.collectImplementationFiles
      .mockReset()
      .mockResolvedValue({ files: [], total: 0, truncated: false });
    m.loadPlanImpactContext.mockReset().mockResolvedValue(null);
    m.ensureAppServing.mockReset();
    warn.mockClear();
  });

  it('defers admission before opening the browser or sending a tester', async () => {
    const refuse = async (_ctx: unknown, onError?: (err: unknown) => never) => {
      const refusal = new ConfigUnavailableError('get');
      if (onError) onError(refusal);
      throw refusal;
    };
    m.ensureAppServing.mockImplementationOnce(refuse);
    await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    m.ensureAppServing.mockResolvedValueOnce({ mode: 'none', url: null });
    const detected = await detect();
    m.ensureAppServing.mockImplementationOnce(refuse);
    await expect(
      browserVerifyStep.llm!.prepare!({ ctx, detected, formValues: {} } as never),
    ).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
  });

  it('defers a browser access configuration outage', async () => {
    m.resolveTaskBrowserView.mockRejectedValueOnce(new ConfigUnavailableError('get'));
    await expect(detect()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
  });

  it('keeps the tester and desktop available to diagnose a silent app', async () => {
    const failure = await silentAppFailure();
    m.ensureAppServing.mockRejectedValue(failure);
    const appUrl = 'http://localhost:3000/orders';
    m.resolveBrowserRuntime.mockResolvedValueOnce({
      browserTesting: true,
      available: true,
      appBooted: true,
      appRunnerMode: true,
      ddevMode: false,
      appUrl,
    });
    const desktop = vi.spyOn(appRunner, 'startBrowserDesktop').mockResolvedValue();
    try {
      const detected = await detect();
      expect.soft(desktop).toHaveBeenCalledWith(silentHandle);
      expect
        .soft(detected.liveBrowser)
        .toMatchObject({ available: true, appUrl: null, probe: null });
      const form = browserVerifyStep.form!(ctx, detected)!;
      expect.soft(form.autoSubmit).toBe(true);
      expect
        .soft(form.infoSections)
        .toContainEqual(
          expect.objectContaining({ body: expect.stringMatching(/desktop.*app did not answer/i) }),
        );
      expect.soft(JSON.stringify(form)).not.toMatch(/could not be brought up|retry the step/i);
      desktop.mockClear();
      const args = { ctx, detected, formValues: {} };
      await browserVerifyStep.llm!.prepare!(args as never);
      expect(desktop).toHaveBeenCalledWith(silentHandle);
      expect(browserVerifyStep.llm!.buildPrompt(args as never)).toContain(appUrl);
      const other = new Error('The app did not answer after relaunch.');
      m.ensureAppServing.mockRejectedValueOnce(other);
      expect((await detect()).liveBrowser?.available).toBe(false);
      m.ensureAppServing.mockRejectedValueOnce(other);
      await expect(browserVerifyStep.llm!.prepare!(args as never)).rejects.toBe(other);
    } finally {
      desktop.mockRestore();
    }
  });

  it('retains the 01d choice when direct access is off at detect', async () => {
    m.resolveTaskBrowserView.mockResolvedValueOnce({ directChosen: true, directAccess: false });
    expect(await detect()).toMatchObject({ directChosen: true, directAccess: false });
  });
  it.each([
    ['https://app.ddev.site:51111', ''],
    ['https://app.ddev.site:51111/orders?x=1#latest', '/orders?x=1#latest'],
    ['https://app.ddev.site:5173/admin', null],
  ])(
    'uses one browser address throughout verification after setup chose %s',
    async (appUrl, page) => {
      m.loadPreviousStepOutput.mockResolvedValue({
        detect: { appUrl: 'https://app.ddev.site:51111' },
        output: { mode: 'mcp', appUrl },
      });
      const handle = { container: 'runner' };
      const serving = (url: string) => ({ mode: 'ddev', handle, url });
      m.ensureAppServing
        .mockResolvedValueOnce(serving('https://app.ddev.site'))
        .mockResolvedValue(serving('https://app.ddev.site:60222'));
      m.runnerExec.mockReset().mockResolvedValue({
        exitCode: 0,
        output: JSON.stringify({ passed: false, httpStatus: 503 }),
      });
      m.resolveScreenshotRoot.mockResolvedValue('/repos/u/r');
      m.buildScreenshotManifest.mockResolvedValue({ artifactPath: null, count: 0 });

      const detected = await detect();
      const initial = page === null ? appUrl : 'https://app.ddev.site' + page;
      expect.soft(detected.appUrl).toBe(initial);
      expect.soft(detected.liveBrowser?.appUrl).toBe(initial);

      // The runner can also be replaced while the form is open.
      const expected = page === null ? appUrl : 'https://app.ddev.site:60222' + page;
      const args = { ctx, detected, formValues: {} };
      await browserVerifyStep.llm!.prepare!(args as never);
      const first = browserVerifyStep.llm!.buildPrompt(args as never);
      const repeat = browserVerifyStep.loop!.buildIterationPrompt!({
        ...args,
        iteration: 2,
        previousIterations: [],
      } as never);
      for (const prompt of [first, repeat])
        expect.soft(prompt).toContain(`Application URL: ${expected}`);

      const result = await browserVerifyStep.apply(ctx, {
        detected,
        formValues: {},
        iteration: 0,
        previousIterations: [],
        llmOutput: { passed: true, failures: [] },
      } as never);
      expect.soft(result.appUrl).toBe(expected);
      expect.soft(result.failures[0]?.evidence).toBe(`HTTP 503 at ${expected}`);
      expect(m.runnerExec.mock.calls.map(([, command]) => command)).toEqual(
        [initial, expected, expected].map(
          (url) => `node /opt/browser-probe-connect.js ${shellQuote(url)}`,
        ),
      );
      // The probe's own navigation timeout starts only after it connects, so the
      // preparation exec needs headroom past it to receive a timed-out report.
      for (const [, , options] of m.runnerExec.mock.calls)
        expect(options).toMatchObject({ timeoutMs: 60_000 });
    },
  );

  it('lets a cancel from the app ensure out as that same cancel, whatever its message', async () => {
    const cancel = new TaskCancelledError('stopped from the task page');
    m.ensureAppServing.mockRejectedValueOnce(cancel);

    const err = await rejection(detect);

    expect(m.ensureAppServing, 'the bring-up never reached the app ensure').toHaveBeenCalledTimes(
      1,
    );
    expect(err, 'the cancel was swallowed into liveBrowser.reason').not.toBeNull();
    expect(err, 'the cancel was replaced by another error').toBe(cancel);
  });

  it('still turns an ordinary error that only says the task was cancelled into liveBrowser.reason', async () => {
    const boom = new Error('task cancelled');
    m.ensureAppServing.mockRejectedValueOnce(boom);

    const detected = await detect();

    expect(m.ensureAppServing).toHaveBeenCalledTimes(1);
    expect(detected.liveBrowser).toEqual({
      available: false,
      appUrl: 'https://app.ddev.site',
      probe: null,
      reason: 'task cancelled',
    });
    expect(warn).toHaveBeenCalledWith({ errorClass: 'Error' }, expect.any(String));
  });
});

// The step runner distinguishes a Stop from a failed probe by the cancellation class.
describe('08a app-health probe after a tester pass', () => {
  const warn = vi.fn();
  const ctx = {
    taskId: 'task-1',
    taskStepId: 'step-1',
    round: 0,
    repoPath: '/repos/u/r',
    workspacePath: '/repos/u/r',
    db: {},
    logger: { info: vi.fn(), warn },
  } as never;
  const apply = (failures: { description: string; evidence: string; kind: string }[] = []) =>
    browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput: JSON.stringify({ passed: true, failures, visual_verdict: 'SKIPPED', notes: '' }),
    } as never);

  beforeEach(() => {
    m.ensureAppServing.mockReset();
    m.recordLedgerEntry.mockReset().mockResolvedValue(undefined);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.buildScreenshotManifest
      .mockReset()
      .mockResolvedValue({ artifactPath: '/repos/u/r/.haive/screenshots.json', count: 1 });
    warn.mockClear();
  });

  it('lets a cancel from the app ensure out as that same cancel, whatever its message', async () => {
    const cancel = new TaskCancelledError('stopped from the task page');
    m.ensureAppServing.mockRejectedValueOnce(cancel);

    const err = await rejection(apply);

    expect(
      m.ensureAppServing,
      'the health probe never reached the app ensure',
    ).toHaveBeenCalledTimes(1);
    expect(err, 'the cancel was swallowed as a health probe that could not run').not.toBeNull();
    expect(err, 'the cancel was replaced by another error').toBe(cancel);
  });

  const action = {
    action: 'click',
    target: 'Save',
    result: 'No confirmation',
    screenshot: '01-save.webp',
  };
  const pass = (llmOutput: unknown, previous: unknown[] = []) =>
    browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      iteration: previous.length,
      previousIterations: previous.map((applyOutput, iteration) => ({ iteration, applyOutput })),
      formValues: {},
      llmOutput,
    } as never);

  it('keeps only the selected tester trace through a fixer and a fresh pass', async () => {
    const failed = {
      passed: false,
      fix_scope: 'trivial',
      failures: [{ description: 'button missing' }],
      trace: [action],
    };
    const later = { action: 'assert', target: 'Save', result: 'Confirmed' };
    const first = await pass(JSON.stringify(failed) + '\n' + JSON.stringify({ trace: [later] }));
    expect(first).toMatchObject({
      passed: false,
      fixScope: 'trivial',
      testerTrace: { status: 'reported', rows: [action], omitted: 0 },
    });
    expect(browserVerifyStep.fixLoop!.evaluate(first)?.diagnosis).not.toContain(action.result);
    const fixer = await pass({ fixes_made: ['button'], trace: [action] }, [first]);
    expect(fixer).not.toHaveProperty('testerTrace');
    expect(fixer).toMatchObject({ source: 'fixer', passed: false, failures: failed.failures });
    m.ensureAppServing.mockResolvedValueOnce({ mode: 'none', url: null });
    const last = await pass({ passed: true, trace: [later] }, [first, fixer]);
    expect(last).toMatchObject({ passed: true, testerTrace: { rows: [later], omitted: 0 } });
    expect(JSON.stringify(m.recordLedgerEntry.mock.calls)).not.toContain(action.result);
  });

  it('keeps the readable final trace after a draft', async () => {
    const final = {
      passed: false,
      failures: [{ description: 'save failed' }],
      visual_verdict: 'STYLED',
      trace: [action],
    };
    const out = await pass('{"passed":true}\n' + JSON.stringify(final));
    expect(out.testerTrace).toMatchObject({ status: 'reported', rows: [action] });
  });

  it.each(damagedTraces)('keeps the same pass when the trace is %s', async (_, tail) => {
    m.ensureAppServing.mockResolvedValue({ mode: 'none', url: null });
    const prefix = '{"passed":true,"failures":[],"visual_verdict":"STYLED","notes":"saved"';
    const complete = await pass(prefix + '}');
    expect(complete).toMatchObject({
      passed: true,
      verificationIncomplete: false,
      testerTrace: { status: 'unavailable', rows: [] },
    });
    const damaged = 'Report:\n```json\n' + prefix + tail;
    expect(await pass(damaged)).toEqual(complete);
    expect(parseBrowserTestOutput(damaged)).toEqual(parseBrowserTestOutput(prefix + '}'));
  });

  it('leaves a pass cut inside an early trace unverified', async () => {
    const raw = '{"passed":true,"trace":[';
    expect(parseBrowserTestOutput(raw)).toBeNull();
    expect(await pass(raw)).toMatchObject({ passed: false, verificationIncomplete: true });
  });

  it('never promotes a pass by losing UNSTYLED after a damaged trace', async () => {
    const raw =
      '{"passed":true,"failures":[],"trace":[{"result":"ok":::}],"visual_verdict":"UNSTYLED"}';
    m.ensureAppServing.mockResolvedValue({ mode: 'none', url: null });
    expect((await pass(raw)).passed).toBe(false);
    expect(m.ensureAppServing).not.toHaveBeenCalled();
  });

  it('keeps the parse failure when a damaged trace precedes the failure list', async () => {
    const raw = '{"passed":false,"visual_verdict":"SKIPPED","trace":[{"result":"ok":::}],"fail';
    expect((await pass(raw)).failures).toContainEqual({
      description: expect.stringContaining('could not be parsed'),
    });
  });

  it('does not promote a draft or an incomplete verdict before a trace', () => {
    for (const raw of [
      '{"passed":true,"failures":[{"description":"partial","trace":[',
      '{"passed":true,"failures":[{}],"trace":[',
      '{"passed":true,"trace":[]}\n{"passed":true,"failures":[',
      '{"quoted":{"passed":true,"trace":[',
    ]) {
      expect(parseBrowserTestOutput(raw)).toBeNull();
    }
  });

  it('records one trace on health replay without accepting a reported screenshot as evidence', async () => {
    const reply = { passed: true, trace: [action], notes: 'one note' };
    m.ensureAppServing
      .mockImplementationOnce(async (_ctx, onError) => {
        const refusal = new ConfigUnavailableError('get');
        if (onError) onError(refusal);
        throw refusal;
      })
      .mockResolvedValueOnce({ mode: 'none', url: null });
    m.buildScreenshotManifest.mockResolvedValueOnce({ count: 0 });
    await expect(pass(reply)).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    const out = await pass(reply);
    expect(out).toMatchObject({
      passed: true,
      verificationIncomplete: true,
      fixScope: null,
      screenshots: [],
      testerTrace: { rows: [action] },
    });
    expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(m.recordLedgerEntry).toHaveBeenCalledOnce();
  });

  it('keeps the trace when the health probe is unavailable', async () => {
    m.ensureAppServing.mockRejectedValueOnce(new Error('unavailable'));
    const out = await pass({ passed: true, trace: [action] });
    expect(out).toMatchObject({
      passed: false,
      verificationIncomplete: true,
      fixScope: null,
      testerTrace: { rows: [action] },
    });
    expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
  });

  it('keeps the local fixer and ledger for a cut failed browser report', async () => {
    const start =
      '{"passed":false,"fix_scope":"trivial","visual_verdict":"STYLED","notes":"button missing","failures":[{"description":"save button"}';
    const out = await browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput: start,
    } as never);
    expect(out).toMatchObject({
      passed: false,
      fixScope: 'trivial',
      visualVerdict: 'STYLED',
      failures: [{ description: 'save button' }],
    });
    expect(out.verificationIncomplete).toBe(false);
    expect(
      browserVerifyStep.loop!.shouldContinue({ iteration: 0, applyOutput: out } as never),
    ).toBe(true);
    expect(m.recordLedgerEntry).toHaveBeenCalledWith(
      expect.anything(),
      'task-1',
      'step-1',
      expect.objectContaining({ text: 'button missing' }),
    );
    expect(parseBrowserTestOutput(start)).toEqual(parseBrowserTestOutput(start + ']}'));
    expect(parseBrowserTestOutput(start + '],}')).toEqual(parseBrowserTestOutput(start + ']}'));
  });

  it.each([',{"kind":"assertion"', '],"screenshots":[{"caption":"unfinished"'])(
    'keeps a cut failure and its local repair scope before an invalid entry (%#)',
    (tail) => {
      const start =
        '{"passed":false,"fix_scope":"trivial","failures":[{"description":"save button"}';
      expect(parseBrowserTestOutput(start + tail)).toMatchObject({
        passed: false,
        fixScope: 'trivial',
        failures: [{ description: 'save button' }],
      });
      expect(parseBrowserTestOutput(start + tail + '}]}')).toBeNull();
    },
  );

  it('redacts credentials in the stored tail of an unreadable tester report', async () => {
    const secret = 'ghp_' + 'a1B2c3'.repeat(6);
    const out = await pass('No report available.\n' + secret);
    expect(out.output).toBe('No report available.\n' + CREDENTIAL_WITHHELD);
  });

  it('keeps the implementation diagnosis when the tester returns no report', async () => {
    const out = await browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput: 'No report available.',
    } as never);
    expect(out).toMatchObject({ passed: false, fixScope: 'implementation' });
    expect(out.verificationIncomplete).toBeUndefined();
    expect(browserVerifyStep.fixLoop!.evaluate(out)?.diagnosis).toContain('could not be parsed');
  });

  it('keeps failures from a cut browser pass without trusting the verdict', async () => {
    const out = await browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput: '{"passed":true,"failures":[{"description":"missing button"}',
    } as never);
    expect(out).toMatchObject({ passed: false, fixScope: 'implementation' });
    expect(out.verificationIncomplete).toBeUndefined();
    expect(browserVerifyStep.fixLoop!.evaluate(out)?.diagnosis).toContain('missing button');
    expect(out.failures).toContainEqual({ description: 'missing button' });
    expect(out.failures).toContainEqual({
      description: expect.stringContaining('could not be parsed'),
    });
    expect(m.ensureAppServing).not.toHaveBeenCalled();
  });

  it('defers a health acquisition refusal before recording the tester notes', async () => {
    m.ensureAppServing.mockImplementationOnce(async (_ctx, onError) => {
      const refusal = new ConfigUnavailableError('get');
      if (onError) onError(refusal);
      throw refusal;
    });
    await expect(apply()).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    expect(m.recordLedgerEntry).not.toHaveBeenCalled();
  });

  it('leaves a refused health check unverified even with screenshots, without requesting a repair', async () => {
    const failure = Object.assign(new Error('private command'), { stderr: 'private output' });
    m.ensureAppServing.mockImplementationOnce(async (_ctx, onError) => {
      if (onError) onError(failure);
      throw failure;
    });
    const out = await apply();
    expect(out).toMatchObject({
      passed: false,
      verificationIncomplete: true,
      fixScope: null,
      failures: [],
      degradedNote: expect.stringMatching(/not verified/i),
    });
    expect(out.screenshotsArtifactPath).toBeTruthy();
    expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(warn).toHaveBeenCalledWith({ errorClass: 'Error' }, expect.any(String));
    expect(JSON.stringify(out)).not.toContain('private');
  });

  it('overrules a tester pass when the relaunched app never answered', async () => {
    m.ensureAppServing.mockRejectedValueOnce(await silentAppFailure());
    const out = await apply();
    expect(out.passed).toBe(false);
    expect(out.fixScope).toBe('implementation');
    expect(out.failures[0]?.evidence).toContain('did not answer');
    expect(warn).toHaveBeenCalledWith(
      {
        errorClass: 'AppDidNotAnswerError',
        container: silentHandle.container,
        reason: 'app_unresponsive',
      },
      'app health check failed during relaunch',
    );
  });

  it('does not let a tester pass override a failed relaunch', async () => {
    m.ensureAppServing.mockImplementationOnce(async () =>
      rethrowRelaunchFailure(new Error('open /repos/u/r/app.js failed'), '/repos/u/r'),
    );
    const out = await apply();
    expect(out.passed).toBe(false);
    expect(out.failures[0]?.evidence).toBe('open app.js failed');
  });

  it('checks the live port when applying a tester pass from an older detect', async () => {
    const appUrl = 'https://app.ddev.site';
    m.loadPreviousStepOutput.mockResolvedValueOnce({
      detect: { appUrl },
      output: { mode: 'mcp', appUrl },
    });
    m.ensureAppServing.mockResolvedValue({ mode: 'ddev', handle: {}, url: appUrl + ':60222' });
    m.runnerExec.mockResolvedValueOnce({
      exitCode: 0,
      output: JSON.stringify({ passed: false, httpStatus: 503 }),
    });

    const out = await apply();

    expect(out.passed).toBe(false);
    expect(out.failures[0]?.evidence).toBe('HTTP 503 at https://app.ddev.site:60222');
    expect(out.fixScope).toBe('implementation');
    expect(browserVerifyStep.fixLoop!.evaluate(out)?.diagnosis).toContain('HTTP 503');
  });

  it.each([
    ['app-runner', new RunnerAbsentError('absent')],
    ['app-runner', new RunnerProbeError('app', new Error())],
    ['app-runner', new activity.RunnerWaitError('wait')],
    ['ddev', new RunnerAbsentError('absent')],
  ] as const)(
    'handles a refused exec during the health probe (%s, case %#)',
    async (mode, error) => {
      m.ensureAppServing.mockResolvedValueOnce({ mode, handle: {}, url: 'http://localhost:3000' });
      if (mode === 'ddev') {
        const actual = await vi.importActual<typeof import('../../../sandbox/ddev-runner.js')>(
          '../../../sandbox/ddev-runner.js',
        );
        m.runnerExec.mockImplementationOnce(actual.runnerExec);
      }
      const busy = vi.spyOn(activity, 'whileRunnerBusy').mockRejectedValueOnce(error);
      try {
        const result = apply();
        if (error instanceof activity.RunnerWaitError) {
          await expect(result).rejects.toMatchObject({
            constructor: RuntimeAdmissionDeferredError,
            cause: error,
          });
          expect(m.recordLedgerEntry).not.toHaveBeenCalled();
        } else {
          const out = await result;
          expect(out).toMatchObject({ passed: false, verificationIncomplete: true, failures: [] });
          expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
        }
        expect(busy).toHaveBeenCalledOnce();
      } finally {
        busy.mockRestore();
      }
    },
  );

  it('keeps tester findings without request hints when the health probe throws', async () => {
    m.ensureAppServing.mockResolvedValueOnce({
      mode: 'ddev',
      handle: {},
      url: 'https://app.ddev.site',
    });
    m.runnerExec.mockRejectedValueOnce(new Error('probe failed'));
    const finding = { description: 'Label overlaps', evidence: 'header.webp' };
    const out = await apply([{ ...finding, kind: 'assertion' }]);
    expect(out.verificationIncomplete).toBe(true);
    expect(out.failures).toEqual([finding]);
    expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
  });

  it('leaves a thrown health probe unverified without deferral or repair after acquisition', async () => {
    const boom = new ConfigUnavailableError('get');
    m.ensureAppServing.mockResolvedValueOnce({
      mode: 'ddev',
      handle: {},
      url: 'https://app.ddev.site',
    });
    m.runnerExec.mockRejectedValueOnce(boom);

    const out = await apply();

    expect(m.ensureAppServing).toHaveBeenCalledTimes(1);
    expect(m.runnerExec).toHaveBeenCalled();
    expect(out).toMatchObject({
      method: 'mcp',
      source: 'tester',
      passed: false,
      verificationIncomplete: true,
      fixScope: null,
      failures: [],
      degradedNote: expect.stringMatching(/not verified/i),
    });
    expect(out.screenshotsArtifactPath).toBeTruthy();
    expect(browserVerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(warn).toHaveBeenCalledWith({ errorClass: 'ConfigUnavailableError' }, expect.any(String));
  });
});

// A row an older install parked in a mode `shouldRun` now refuses resumes at apply without being
// asked again; gate 2 verifies it hands-on, so it is skipped rather than probed into a pass.
describe('08a rows parked by older code in a non-mcp mode', () => {
  const ctx = {
    taskId: 'task-1',
    taskStepId: 'step-1',
    round: 0,
    repoPath: '/repos/u/r',
    workspacePath: '/repos/u/r',
    db: {},
    emitProgress: vi.fn(async () => {}),
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;
  const CLEAN_PROBE = JSON.stringify({
    pageTitle: 'Home',
    httpStatus: 200,
    consoleErrors: [],
    consoleWarnings: [],
    networkErrors: [],
    passed: true,
  });

  beforeEach(() => {
    m.ensureAppServing
      .mockReset()
      .mockResolvedValue({ mode: 'ddev', handle: {}, url: 'https://app.ddev.site' });
    m.runnerExec.mockReset().mockResolvedValue({ output: CLEAN_PROBE });
  });

  it.each(['interactive', 'headless', 'manual'])(
    'skips a %s row instead of probing it into a pass',
    async (mode) => {
      const out = await browserVerifyStep.apply(ctx, {
        detected: { available: true, mode, appUrl: 'https://app.ddev.site' },
        formValues: { decision: 'reject', feedback: 'the logout button does nothing' },
        iteration: 0,
        previousIterations: [],
        llmOutput: null,
      } as never);

      expect(out).not.toHaveProperty('testerTrace');
      expect(out).toMatchObject({ skipped: true, ran: false, passed: false });
      expect(m.ensureAppServing).not.toHaveBeenCalled();
      expect(m.runnerExec).not.toHaveBeenCalled();
      expect(browserVerifyStep.fixLoop!.evaluate(out as never)).toBeNull();
    },
  );
});

describe('browserVerifyStep.shouldRun', () => {
  const ctx = { taskId: 'task-1', repoPath: '/repos/u/r', db: {} } as never;

  beforeEach(() => {
    m.getTaskEnvTemplate
      .mockReset()
      .mockResolvedValue({ status: 'ready', declaredDeps: { browserTesting: true } });
    m.resolveDdevWorkspace.mockReset().mockResolvedValue(null);
    m.loadAppBootOutput.mockReset().mockResolvedValue({ booted: true, skipped: false });
  });

  it.each([
    ['mcp', true],
    ['headless', false],
    ['interactive', false],
    ['direct', false],
    ['manual', false],
    ['skip', false],
  ])('for a setup row with mode %s returns %s', async (mode, expected) => {
    m.loadPreviousStepOutput.mockReset().mockResolvedValue({ output: { mode } });
    expect(await browserVerifyStep.shouldRun!(ctx)).toBe(expected);
  });

  it('treats a missing setup row as mcp', async () => {
    m.loadPreviousStepOutput.mockReset().mockResolvedValue(null);
    expect(await browserVerifyStep.shouldRun!(ctx)).toBe(true);
  });
});

describe('08a fixer prompt', () => {
  const ROOT_CAUSE = [
    'Before you edit anything, state the root cause of what is reported below (why it happens,',
    'not only where it shows), then fix that cause.',
  ].join('\n');
  const testerRecord = {
    iteration: 0,
    llmOutput: '',
    continueRequested: true,
    applyOutput: {
      source: 'tester',
      failures: [{ description: 'The admin page is blank.', evidence: '03-admin.png' }],
      fixesApplied: [],
      screenshots: [],
    },
  };
  const fixerPrompt = (previousIterations: unknown[]) =>
    browserVerifyStep.loop!.buildIterationPrompt!({
      detected: { spec: 'the spec', appUrl: 'http://app.test' } as never,
      formValues: {},
      iteration: 1,
      previousIterations: previousIterations as never,
    });

  it.each([
    ['with a failure list', [testerRecord], 'Failures to fix'],
    ['without one', [], '(the tester reported a failure without a list'],
  ])('asks for the root cause once, above the failures: %s', (_name, previous, failureBlock) => {
    const p = fixerPrompt(previous);
    expect(p.split(ROOT_CAUSE)).toHaveLength(2);
    expect(p.indexOf(failureBlock)).toBeGreaterThan(-1);
    expect(p.indexOf(ROOT_CAUSE)).toBeLessThan(p.indexOf(failureBlock));
  });

  it('keeps the root-cause request out of the tester re-pass', () => {
    const p = browserVerifyStep.loop!.buildIterationPrompt!({
      detected: { spec: 'the spec', appUrl: 'http://app.test' } as never,
      formValues: {},
      iteration: 2,
      previousIterations: [testerRecord] as never,
    });
    expect(p).not.toContain('state the root cause');
  });
});

// A fix pass can add to the change detect listed, so the re-tester is given the change it left.
describe('08a re-test after a fix pass', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

  /** A task branch on which the agent edited a.js and b.js, the two files 07 reported. */
  async function checkout(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'haive-browser-retest-'));
    dirs.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@test.local');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'gc.auto', '0');
    await writeFile(path.join(dir, 'a.js'), 'a\n');
    await writeFile(path.join(dir, 'b.js'), 'b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'checkout', '-q', '-b', 'task');
    await writeFile(path.join(dir, 'a.js'), 'a changed\n');
    await writeFile(path.join(dir, 'b.js'), 'b changed\n');
    return dir;
  }

  const FIXER_REPLY = '```json\n{"fixes_made":["added the icon"],"notes":""}\n```';
  const record = (iteration: number, applyOutput: unknown) => ({
    iteration,
    llmOutput: '',
    continueRequested: true,
    applyOutput,
  });
  const testerOut = {
    source: 'tester',
    failures: [{ description: 'The icon is missing.' }],
    fixesApplied: [],
    screenshots: [],
  };
  const firstPrompt = (detected: unknown) =>
    browserVerifyStep.llm!.buildPrompt({ detected, formValues: {} } as never);
  const retestPrompt = (detected: unknown, previousIterations: unknown[]) =>
    browserVerifyStep.loop!.buildIterationPrompt!({
      detected: detected as never,
      formValues: {},
      iteration: previousIterations.length,
      previousIterations: previousIterations as never,
    });

  beforeEach(async () => {
    const real = await vi.importActual<typeof import('./_impl-changes.js')>('./_impl-changes.js');
    m.collectImplementationFiles.mockReset().mockImplementation(real.collectImplementationFiles);
    m.loadPreviousStepOutput
      .mockReset()
      .mockImplementation(async (_db: unknown, _taskId: string, stepId: string) => {
        if (stepId === '08a-browser-setup') return { output: { mode: 'mcp' } };
        if (stepId === '07-phase-2-implement') {
          return { output: { filesTouched: ['a.js', 'b.js'] } };
        }
        if (stepId === '01-worktree-setup') return { output: { baseBranch: 'main' } };
        return null;
      });
    m.resolveBrowserRuntime.mockReset();
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.isStepGuidanceEnabled.mockReset().mockResolvedValue(false);
    m.resolveSpecView
      .mockReset()
      .mockResolvedValue({ text: 'the spec', spec: 'the spec', condensed: false });
    m.loadPlanImpactContext.mockReset().mockResolvedValue(null);
    m.ensureAppServing.mockReset().mockResolvedValue({ mode: 'none', url: null });
    m.recordLedgerEntry.mockReset().mockResolvedValue(undefined);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.buildScreenshotManifest.mockReset().mockResolvedValue({ artifactPath: null, count: 0 });
  });

  /** detect over that branch, from the DDEV workspace or, for an app on the host, the step's own. */
  async function detectOn(dir: string, runtime: 'ddev' | 'host') {
    m.resolveBrowserRuntime.mockResolvedValue({
      browserTesting: true,
      available: true,
      skipReason: null,
      ddevMode: runtime === 'ddev',
      appRunnerMode: false,
      appUrl: 'https://app.ddev.site',
      appBooted: true,
      envImageTag: null,
      repoSubpath: 'u/r',
      workspace: runtime === 'ddev' ? dir : null,
    });
    const ctx = {
      taskId: 'task-1',
      taskStepId: 'step-1',
      round: 0,
      repoPath: '/repos/u/r',
      workspacePath: runtime === 'ddev' ? '/repos/u/r' : dir,
      db: { query: { tasks: { findFirst: async () => undefined } } },
      emitProgress: vi.fn(async () => {}),
      logger: { info: vi.fn(), warn: vi.fn() },
    } as never;
    return { ctx, detected: await browserVerifyStep.detect!(ctx) };
  }

  const fixPass = (
    ctx: never,
    detected: unknown,
    iteration: number,
    previousIterations: unknown[],
  ) =>
    browserVerifyStep.apply(ctx, {
      detected,
      formValues: {},
      iteration,
      previousIterations,
      llmOutput: FIXER_REPLY,
    } as never);

  it.each([
    ['a DDEV workspace', 'ddev'],
    ['the workspace the step was given', 'host'],
  ] as const)(
    'lists a file the fix pass created in the re-test prompt, beside the files detect took, in %s',
    async (_name, runtime) => {
      const dir = await checkout();
      const { ctx, detected } = await detectOn(dir, runtime);
      await mkdir(path.join(dir, 'images'));
      await writeFile(path.join(dir, 'images', 'icon-check.svg'), '<svg/>\n');

      const fixer = await fixPass(ctx, detected, 1, [record(0, testerOut)]);
      const prompt = retestPrompt(detected, [record(0, testerOut), record(1, fixer)]);

      expect(prompt).toContain('- images/icon-check.svg — new file');
      expect(prompt).toContain('- a.js');
      expect(prompt).toContain('- b.js');
    },
  );

  it('has the fix pass carry the change on its own output and leave detect output as it was', async () => {
    const dir = await checkout();
    const { ctx, detected } = await detectOn(dir, 'ddev');
    await writeFile(path.join(dir, 'c.js'), 'c\n');

    const fixer = await fixPass(ctx, detected, 1, [record(0, testerOut)]);

    expect(fixer.source).toBe('fixer');
    expect(fixer.implementationFiles?.browserScan?.version).toBe(1);
    expect(detected.implementationFiles.browserScan?.version).toBe(1);
    expect(fixer.implementationFiles?.files).toEqual(['a.js', 'b.js', 'c.js']);
    expect(detected.implementationFiles.files).toEqual(['a.js', 'b.js']);
  });

  it('lists the change the latest fix pass left, not the first one', async () => {
    const dir = await checkout();
    const { ctx, detected } = await detectOn(dir, 'ddev');
    await writeFile(path.join(dir, 'c.js'), 'c\n');
    const first = await fixPass(ctx, detected, 1, [record(0, testerOut)]);
    await writeFile(path.join(dir, 'd.js'), 'd\n');
    const earlier = [record(0, testerOut), record(1, first), record(2, testerOut)];
    const second = await fixPass(ctx, detected, 3, earlier);

    const prompt = retestPrompt(detected, [...earlier, record(3, second)]);

    expect(prompt).toContain('- c.js');
    expect(prompt).toContain('- d.js');
  });

  const UNREAD = /\nThe change could not be re-read after the last fix[\s\S]*?what a list names\./;

  it('words the unread notice exactly as it always has, the shared lead included', async () => {
    const dir = await checkout();
    const { detected } = await detectOn(dir, 'ddev');
    const fixer = { source: 'fixer', failures: [], fixesApplied: [], screenshots: [] };

    const prompt = retestPrompt(detected, [record(0, testerOut), record(1, fixer)]);

    expect(prompt.match(UNREAD)![0]).toBe(
      [
        '',
        'The change could not be re-read after the last fix, so files that fix created or changed may be',
        'missing from any list above. Test the fixed behaviour and the flows around it in full, not only',
        'what a list names.',
      ].join('\n'),
    );
    expect(prompt).toContain(CHANGE_UNREAD_AFTER_FIX_LEAD);
  });

  it("gives the re-tester detect's list and the unread notice after a fix pass stored before it collected the change", async () => {
    const dir = await checkout();
    const { detected } = await detectOn(dir, 'ddev');
    const fixer = { source: 'fixer', failures: [], fixesApplied: [], screenshots: [] };

    const prompt = retestPrompt(detected, [record(0, testerOut), record(1, fixer)]);

    expect(prompt).toMatch(UNREAD);
    expect(prompt.replace(UNREAD, '')).toBe(firstPrompt(detected));
  });

  it.each([
    ['whose scan failed', ['a.js']],
    ['whose scan failed and found no file', []],
  ])(
    "gives the re-tester detect's list and says the change could not be re-read after a fix pass %s",
    async (_name, files) => {
      const dir = await checkout();
      const { detected } = await detectOn(dir, 'ddev');
      const implementationFiles = {
        files,
        total: files.length,
        truncated: false,
        scanError: 'git failed',
      };
      const fixer = {
        source: 'fixer',
        failures: [],
        fixesApplied: [],
        screenshots: [],
        implementationFiles,
      };

      const prompt = retestPrompt(detected, [record(0, testerOut), record(1, fixer)]);

      expect(prompt).toMatch(UNREAD);
      expect(prompt.replace(UNREAD, '')).toBe(firstPrompt(detected));
    },
  );

  it('says nothing of an unread change in the first tester prompt or after a fix pass that read it', async () => {
    const dir = await checkout();
    const { ctx, detected } = await detectOn(dir, 'ddev');
    await writeFile(path.join(dir, 'c.js'), 'c\n');
    const fixer = await fixPass(ctx, detected, 1, [record(0, testerOut)]);

    expect(firstPrompt(detected)).not.toMatch(UNREAD);
    expect(retestPrompt(detected, [record(0, testerOut), record(1, fixer)])).not.toMatch(UNREAD);
  });

  it('tells the first tester pass the list may lack files of the change when the scan of it failed', async () => {
    const dir = await checkout();
    const { detected } = await detectOn(dir, 'ddev');
    const failed = { files: ['a.js'], total: 1, truncated: false, scanError: 'git failed' };

    const prompt = firstPrompt({ ...detected, implementationFiles: failed });

    expect(prompt).toContain('COVERAGE: the change could not be read in full');
    expect(prompt).toContain('do NOT report a clean result');
    expect(firstPrompt(detected)).not.toContain('could not be read in full');
  });

  it('tells the first tester pass the change could not be read when the scan failed before it found a file', async () => {
    const dir = await checkout();
    const { detected } = await detectOn(dir, 'ddev');
    const failed = { files: [], total: 0, truncated: false, scanError: 'git failed' };

    const prompt = firstPrompt({ ...detected, implementationFiles: failed });

    expect(prompt).toContain('COVERAGE: the change could not be read in full');
    expect(prompt).toContain('do NOT report a clean result');
  });

  it('collects nothing in a fix pass when the detect output predates the workspace it records', async () => {
    const dir = await checkout();
    const { ctx, detected } = await detectOn(dir, 'ddev');
    await writeFile(path.join(dir, 'c.js'), 'c\n');
    m.collectImplementationFiles.mockClear();

    const fixer = await fixPass(ctx, { ...detected, workspace: undefined }, 1, [
      record(0, testerOut),
    ]);

    expect(m.collectImplementationFiles).not.toHaveBeenCalled();
    expect(fixer).not.toHaveProperty('implementationFiles');
    const prompt = retestPrompt(detected, [record(0, testerOut), record(1, fixer)]);
    expect(prompt).toMatch(UNREAD);
    expect(prompt.replace(UNREAD, '')).toBe(firstPrompt(detected));
  });
});

it('declares the integration-tester only for testing passes, including retests', () => {
  const ids = browserVerifyStep.llm!.personaIds!;
  for (const iteration of [0, 2, 4])
    expect(ids({ detected: {}, formValues: {}, iteration })).toEqual(['integration-tester']);
  for (const iteration of [1, 3])
    expect(ids({ detected: {}, formValues: {}, iteration })).toEqual([]);
});

describe('08a automatic repair for a measured environment failure', () => {
  const ctx = {
    db: {},
    taskId: 'task',
    signal: new AbortController().signal,
    logger: { warn: vi.fn(), info: vi.fn() },
    emitProgress: vi.fn(),
  } as never;
  const url = 'https://app.ddev.site/install?step=1#start';
  const scan = (file = 'README.md') => ({
    files: [file],
    total: 1,
    truncated: false,
    scanError: null,
    changedLines: { [file]: 'lines 1' },
    browserScan: { version: 1, ordinaryEdits: true },
  });
  const project = gitTemplate(async (dir) => {
    await fixtureGit(dir, ['init', '-q', '-b', 'main']);
    await writeFile(path.join(dir, 'CHANGELOG.md'), '# 1.0\n');
    await writeFile(path.join(dir, 'README.md'), 'See CHANGELOG.md\n');
    await writeFile(path.join(dir, 'layout.php'), '<?php echo "1.0";\n');
    await fixtureGit(dir, ['add', '-A']);
    await fixtureGit(dir, ['commit', '-qm', 'base']);
  });
  let workspace: string;
  beforeAll(async () => {
    workspace = (await project.copy()).dir;
  });
  const detect = (implementationFiles: unknown = scan()) => ({
    workspace,
    available: true,
    mode: 'mcp',
    spec: 'test',
    appUrl: url,
    setupUrls: null,
    implementationFiles,
  });
  const blocked = {
    description: 'Installer unavailable',
    evidence: '01-down.webp',
    kind: 'navigation_blocked',
    requested_page: url,
    status: 503,
  };
  const failed = { passed: false, failures: [blocked], fix_scope: 'trivial' };
  const screenshots = [{ file: '01-down.webp', result: 'fail' }];
  const response = (httpStatus: number, bodyText = 'private probe body') => ({
    exitCode: 0,
    output: JSON.stringify({ passed: false, httpStatus, pageTitle: 'Error', bodyText }),
  });
  const prepare = (detected: unknown) =>
    browserVerifyStep.llm!.prepare!({ ctx, detected, formValues: {} } as never);
  const apply = (detected: unknown, report: object | string, previousIterations: unknown[] = []) =>
    browserVerifyStep.apply(ctx, {
      detected,
      llmOutput: typeof report === 'string' ? report : { screenshots, ...report },
      formValues: {},
      previousIterations,
      iteration: previousIterations.length,
    } as never);
  type Out = Awaited<ReturnType<typeof apply>>;
  const local = (applyOutput: Out) =>
    browserVerifyStep.loop!.shouldContinue({ iteration: 0, applyOutput } as never);
  const repair = (out: Out) => browserVerifyStep.fixLoop!.evaluate(out);
  beforeEach(() => {
    m.ensureAppServing
      .mockReset()
      .mockResolvedValue({ mode: 'ddev', handle: {}, url: 'https://app.ddev.site' });
    m.exit.mockClear();
    m.runReplay.mockImplementation(async (ctx, input, acquire) =>
      (await acquire('deadbeef', ctx.signal))
        ? m.replay(ctx, input)
        : { kind: 'inconclusive', reason: 'already claimed' },
    );
    m.runnerExec.mockReset().mockResolvedValue(response(503));
    m.failureLogs
      .mockReset()
      .mockResolvedValue({ tail: 'GET /install HTTP/1.1 503', complete: true });
    m.buildScreenshotManifest.mockResolvedValue({ artifactPath: '/shots.json', count: 1 });
  });

  it('consumes the first tester failure before either loop and never boots on retest or Retry', async () => {
    const d = {
      ...detect(scan('bootstrap.php')),
      appRunnerMode: true,
      preparation: { httpStatus: 503, identifier: 'a'.repeat(64) },
    };
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockResolvedValueOnce({
      kind: 'reproduced',
      baseSha: 'a'.repeat(40),
      httpStatus: 503,
    });
    const report = { ...failed, failures: [{ ...blocked, method: 'GET', read_only: true }] };
    const result = await apply(d, report);
    expect(result.degradedNote).toContain('aaaaaaaa');
    expect(result).toMatchObject({
      passed: false,
      fixScope: null,
      environmentFailure: { reason: 'base_reproduced', failureIndices: [0] },
    });
    expect(await local(result)).toBe(false);
    expect(repair(result)).toBeNull();
    expect(m.finish).toHaveBeenCalledOnce();
    m.runReplay.mockClear();
    for (const previous of [[{}, {}], []]) {
      m.inspect.mockResolvedValueOnce(null);
      const later = await apply(d, report, previous);
      expect(later.environmentFailure).toBeUndefined();
      expect(repair(later)).not.toBeNull();
    }
    expect(m.replay).toHaveBeenCalledOnce();
    expect(m.runReplay).not.toHaveBeenCalled();
  });
  it.each(['short', 'cut', 'split root', 'legacy probe'])(
    'keeps only digests of the original page in preparation (%s)',
    async (kind) => {
      const d = { ...detect(scan('bootstrap.php')), appRunnerMode: true };
      const projectDir = '/repos/task';
      const pageTitle = 'Private title in /repos/task/index.php';
      const prefix = 'DatabaseException: private detail in /repos/task/db.php:5 ';
      const bodyText = prefix + (kind === 'split root' ? '/repos/ta' : '123456789');
      const bodyTextLimit =
        kind === 'legacy probe' ? undefined : bodyText.length + Number(kind === 'short');
      const probe = {
        directGet: true,
        passed: false,
        httpStatus: 503,
        pageTitle,
        bodyText,
        bodyTextLimit,
      };
      m.ensureAppServing.mockResolvedValue({
        mode: 'app-runner',
        handle: { projectDir },
        url: 'http://localhost:3000',
      });
      const desktop = vi.spyOn(appRunner, 'startBrowserDesktop').mockResolvedValue();
      const nav = vi.spyOn(appRunner, 'appRunnerExec').mockResolvedValue({
        exitCode: 0,
        output: JSON.stringify(probe),
      });
      try {
        await prepare(d);
        const rooted = (kind === 'cut' ? prefix : bodyText).replace('/repos/task/', '<root>/');
        const page = {
          digest: errorSignature({ pageTitle, bodyText: rooted }, projectDir),
          length: rooted.length,
          cut: kind === 'cut',
        };
        const aligned = kind === 'short' || kind === 'cut';
        expect(d).toHaveProperty('preparation', {
          httpStatus: 503,
          referencesProse: false,
          identifier: errorIdentifier(probe, projectDir),
          ...(aligned ? { page } : {}),
        });
        expect(JSON.stringify(d)).not.toMatch(/Private title|private detail|DatabaseException/);
        if (aligned) {
          m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
          m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
          await apply(d, { ...failed, failures: [{ ...request, requested_page: d.appUrl }] });
          expect(m.replay.mock.calls[0]?.[1]).toMatchObject({ page });
        }
      } finally {
        desktop.mockRestore();
        nav.mockRestore();
      }
    },
  );
  it('replays the worker health request with a digest and preserves repair on a healthy base', async () => {
    const appUrl = 'http://localhost:3000/install?step=2';
    const d = { ...detect(scan('bootstrap.php')), appUrl, appRunnerMode: true };
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    m.ensureAppServing.mockResolvedValue({
      mode: 'app-runner',
      handle: {},
      url: 'http://localhost:3000',
    });
    const nav = vi.spyOn(appRunner, 'appRunnerExec').mockResolvedValue({
      exitCode: 0,
      output: JSON.stringify({
        directGet: true,
        passed: false,
        httpStatus: 503,
        pageTitle: 'Error',
        bodyText: 'DatabaseException',
        bodyTextLimit: 100,
      }),
    });
    try {
      const result = await apply(d, { passed: true });
      expect(result.environmentFailure).toBeUndefined();
      expect(result.fixScope).toBe('implementation');
      expect(repair(result)).not.toBeNull();
      expect(m.replay.mock.calls[0]?.[1]).toMatchObject({
        url: appUrl,
        status: 503,
        identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
        page: {
          digest: errorSignature({ pageTitle: 'Error', bodyText: 'DatabaseException' }),
          length: 'DatabaseException'.length,
          cut: false,
        },
      });
    } finally {
      nav.mockRestore();
    }
  });
  const request = { ...blocked, method: 'GET', read_only: true };
  const eligible = () => ({
    ...detect(scan('bootstrap.php')),
    appRunnerMode: true,
    preparation: { httpStatus: 503, identifier: 'a'.repeat(64), referencesProse: false },
  });
  it.each([
    ['implementation', 'bootstrap.php', 'base_reproduced'],
    ['trivial', 'README.md', 'prose_only_5xx'],
  ] as const)(
    'requires a complete tester report to stop %s repair (%s, %s)',
    async (scope, file, reason) => {
      const runtime = eligible();
      const detected = {
        ...runtime,
        implementationFiles: scan(file),
        preparation: { ...runtime.preparation, httpStatus: 500 },
      };
      const failure = JSON.stringify({ ...request, status: 500 });
      const fixScope = scope === 'trivial' ? '"fix_scope":"trivial",' : '';
      const start = `{"passed":false,${fixScope}"failures":[${failure}`;
      m.inspect.mockClear();
      m.runReplay.mockClear().mockResolvedValue({
        kind: 'reproduced',
        httpStatus: 500,
        baseSha: 'a'.repeat(40),
      });

      const cut = await apply(detected, start + ',{"kind":"assertion"');
      expect.soft(m.inspect).not.toHaveBeenCalled();
      expect.soft(m.runReplay).not.toHaveBeenCalled();
      expect.soft(cut.environmentFailure).toBeUndefined();
      expect.soft(cut).toMatchObject({
        passed: false,
        fixScope: scope,
        failures: [{ description: blocked.description }],
      });
      expect.soft(await local(cut)).toBe(scope === 'trivial');
      expect.soft(repair(cut)).toMatchObject({
        blocking: true,
        diagnosis: expect.stringContaining(blocked.description),
      });

      m.runReplay.mockClear();
      const prefix = start + '],"visual_verdict":"SKIPPED"';
      const complete = await apply(detected, prefix + '}');
      expect(m.runReplay).toHaveBeenCalledTimes(reason === 'base_reproduced' ? 1 : 0);
      expect(complete.environmentFailure?.reason).toBe(reason);
      expect(await local(complete)).toBe(false);
      expect(repair(complete)).toBeNull();
      for (const [kind, tail] of damagedTraces) {
        m.runReplay.mockClear();
        const damaged = await apply(detected, prefix + tail);
        expect(damaged, kind).toEqual(complete);
        expect(m.runReplay).toHaveBeenCalledTimes(reason === 'base_reproduced' ? 1 : 0);
      }
    },
  );

  it.each([
    'original failure not confirmed',
    'task probe unavailable or original failure not confirmed',
    'recorded app launch unavailable',
    'request is not a safe same-origin GET',
    'base unavailable, boot failed or probe incompatible',
    'base replay deadline exceeded',
  ])('records a pre-boot exit without a claim or diagnostic fields (%s)', async (reason) => {
    m.claim.mockClear();
    m.runReplay.mockResolvedValueOnce({ kind: 'inconclusive', reason, errorClass: 'Error' });
    await apply(eligible(), { ...failed, failures: [request] });
    expect(m.claim).not.toHaveBeenCalled();
    expect(m.exit).toHaveBeenCalledExactlyOnceWith(ctx, { kind: 'inconclusive', reason });
  });
  it.each(['prepare', 'health'])(
    'recognizes eligible DDEV evidence from the %s probe',
    async (phase) => {
      const d = { ...detect(scan('bootstrap.php')), ddevMode: true };
      const bodyText = 'DatabaseException at db.php:5';
      m.runnerExec.mockResolvedValue({
        exitCode: 0,
        output: JSON.stringify({
          passed: false,
          httpStatus: 503,
          bodyText,
          directGet: true,
          bodyTextLimit: 80,
        }),
      });
      if (phase === 'prepare') await prepare(d);
      m.claim.mockClear();
      await apply(d, phase === 'prepare' ? { ...failed, failures: [request] } : { passed: true });
      expect(m.exit).toHaveBeenCalledExactlyOnceWith(ctx, {
        kind: 'skipped',
        reason: expect.stringContaining('DDEV'),
      });
      expect(m.claim).not.toHaveBeenCalled();
      expect(JSON.stringify(d)).not.toContain(bodyText);
    },
  );

  it('records a DDEV skip once across eligible fix rounds only', async () => {
    const d = { ...eligible(), ddevMode: true, appRunnerMode: false };
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    for (const changes of [
      { failures: [] },
      { failures: [request, request] },
      { visual_verdict: 'UNSTYLED' },
      { visual_verdict: 'NEEDS_POLISH' },
      { failures: [{ ...request, method: 'POST' }] },
    ]) {
      await apply(d, { ...failed, failures: [request], ...changes });
    }
    expect.soft(warn).not.toHaveBeenCalledWith(expect.anything(), '08a base replay skipped');
    expect(m.exit).not.toHaveBeenCalled();
    m.exit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await apply(d, { ...failed, failures: [request] });
    await apply(d, { ...failed, failures: [request] }, [{}, {}]);
    expect(m.exit).toHaveBeenCalledWith(ctx, {
      kind: 'skipped',
      reason: expect.stringContaining('DDEV'),
    });
    expect(warn.mock.calls.filter(([, text]) => text === '08a base replay skipped')).toHaveLength(
      1,
    );
    m.exit.mockReset();
  });
  async function replayPass() {
    const runtime = await import('./_app-runtime.js');
    const runner = await import('../../../sandbox/browser-base-runner.js');
    const fork = await import('../../../orchestrator/fork-point-personas.js');
    const tree = await import('./_validation-snapshot.js');
    const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
      './_browser-base-repro.js',
    );
    const appUrl = 'http://localhost:3000/later';
    const bodyText = 'DatabaseException at db.php:5';
    const preparation = {
      httpStatus: 503,
      identifier: errorIdentifier({ bodyText }),
      page: actual.observedPage({ bodyText, bodyTextLimit: 200 }),
    };
    const baseSha = 'a'.repeat(40);
    const taskId = '00000000-0000-4000-8000-000000000001';
    const setup = vi.fn(async () => ({
      status: 'done',
      output: { baseBranch: 'main', baseCommit: baseSha },
    }));
    const pass = {
      ...(ctx as object),
      taskId,
      repoPath: path.dirname(workspace),
      throwIfCancelled: () => {},
      db: { query: { taskSteps: { findFirst: setup } } },
    };
    const spec = {
      mode: 'app-runner',
      workspace,
      port: 3000,
      repoSubpath: 'user/repo/tree',
      bootCommand: 'run',
    };
    const classify = vi.spyOn(runtime, 'classifyRuntime').mockResolvedValue(spec as never);
    const point = vi.spyOn(fork, 'resolveForkPoint').mockResolvedValue(baseSha);
    const snapshot = vi.spyOn(tree, 'readValidationSnapshot').mockResolvedValue({});
    const pin = vi.spyOn(runner, 'pinPrimary').mockImplementation(async (handle, signal) => ({
      primary: { ...handle, pinnedId: 'primary', signal },
      image: 'image',
    }));
    const page = {
      exitCode: 0,
      output: JSON.stringify({
        directGet: true,
        passed: false,
        finalUrl: appUrl,
        comparison: 1,
        httpStatus: 503,
        bodyText,
      }),
    };
    const probe = vi.spyOn(appRunner, 'appRunnerExec').mockResolvedValue(page);
    const release = vi.fn();
    const reservation = {
      caps: { memoryMb: 3000, cpus: 1, pidsLimit: 200 },
      weightMb: 2560,
      release,
    };
    const reserve = vi.fn(async (): Promise<typeof reservation | null> => reservation);
    const create = vi.fn(async () => 'base');
    const withRunner = runner.withBaseRunner;
    const run = vi.spyOn(runner, 'withBaseRunner').mockImplementation((input, use) =>
      withRunner(input, use, {
        reserve,
        create,
        start: vi.fn(),
        remove: vi.fn(),
        close: vi.fn(),
      }),
    );
    const populate = vi.spyOn(runner, 'populateReplay').mockResolvedValue(undefined);
    const launch = vi.spyOn(runtime, 'launchRecordedApp').mockResolvedValue({ answered: true });
    m.runReplay.mockImplementation(actual.replayFailure);
    m.claim.mockClear().mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.finish.mockClear();
    onTestFinished(() => {
      for (const spy of [classify, point, snapshot, pin, probe, run, populate, launch])
        spy.mockRestore();
      m.claim.mockReset();
      m.runReplay.mockReset();
    });
    const check = (round = 0) =>
      browserVerifyStep.apply(
        { ...pass, round } as never,
        {
          detected: { ...eligible(), appUrl, preparation },
          formValues: {},
          iteration: 0,
          previousIterations: [],
          llmOutput: { ...failed, screenshots, failures: [{ ...request, requested_page: appUrl }] },
        } as never,
      );
    const previous = {
      kind: 'reproduced',
      baseSha,
      httpStatus: 503,
      treeDigest: tree.validationSnapshotDigest({}).sha256,
    };
    return { check, point, setup, reserve, create, release, probe, page, previous, pin, snapshot };
  }

  it('records an unconfirmed sample and boots once in a later round of the same START', async () => {
    const { check, probe, create } = await replayPass();
    probe.mockResolvedValueOnce({ exitCode: 1, output: '' });
    expect((await check()).environmentFailure).toBeUndefined();
    expect.soft(m.exit).toHaveBeenCalledWith(expect.anything(), {
      kind: 'inconclusive',
      reason: 'original failure not confirmed',
    });
    expect(m.claim).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect((await check(1)).environmentFailure?.reason).toBe('base_reproduced');
    m.inspect.mockResolvedValueOnce(null);
    await check(2);
    expect(m.claim).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
  });
  it.each(['same', 'changed'])(
    'rechecks a finished match found under the claim lock (%s tree)',
    async (state) => {
      const { check, previous, create } = await replayPass();
      if (state === 'changed') previous.treeDigest = 'stale';
      m.claim.mockReset().mockResolvedValueOnce({ attempt: '12345678', previous } as never);
      const out = await check();
      if (state === 'same') {
        expect(out.environmentFailure?.reason).toBe('base_reproduced');
        expect(repair(out)).toBeNull();
        expect(m.exit).not.toHaveBeenCalled();
      } else {
        expect(out.environmentFailure).toBeUndefined();
        expect(m.exit).toHaveBeenCalledWith(expect.anything(), {
          kind: 'inconclusive',
          reason: 'previous attempt no longer matches',
        });
      }
      expect(create).not.toHaveBeenCalled();
      expect(m.finish).not.toHaveBeenCalled();
    },
  );
  it.each(['named', 'unconfirmed'])(
    'prefers a newly classified DDEV skip over the %s failure',
    async (kind) => {
      const runtime = await import('./_app-runtime.js');
      const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
        './_browser-base-repro.js',
      );
      const classify = vi
        .spyOn(runtime, 'classifyRuntime')
        .mockResolvedValue({ mode: 'ddev' } as never);
      onTestFinished(() => {
        classify.mockRestore();
        m.runReplay.mockReset();
      });
      m.runReplay.mockImplementation(actual.replayFailure);
      m.claim.mockClear();
      if (kind === 'named') m.resolveApprovedSpec.mockResolvedValueOnce('Fix /install');
      await apply(eligible(), { ...failed, failures: [request] });
      expect(classify).toHaveBeenCalledOnce();
      expect(m.exit).toHaveBeenCalledExactlyOnceWith(ctx, actual.DDEV_REPLAY_SKIP);
      expect(m.claim).not.toHaveBeenCalled();
    },
  );
  it('passes only the request to replay after excluding detected DDEV', async () => {
    m.runReplay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    await apply(eligible(), { ...failed, failures: [request] });
    expect(m.runReplay.mock.calls[0]?.[1]).not.toHaveProperty('ddevMode');
  });
  it('cannot claim after the deadline expires during the first sample', async () => {
    const { check, probe, page, create } = await replayPass();
    const { REPLAY_MS } = await import('./_browser-base-repro.js');
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<typeof page>();
    probe.mockImplementationOnce(async () => {
      started.resolve();
      return pending.promise;
    });
    vi.useFakeTimers();
    try {
      const result = check();
      await started.promise;
      await vi.advanceTimersByTimeAsync(REPLAY_MS);
      await result;
      pending.resolve(page);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.claim).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(m.exit).toHaveBeenCalledWith(expect.anything(), {
        kind: 'inconclusive',
        reason: 'base replay deadline exceeded',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['same', 'changed'])(
    'reuses an inspected match only for the same tree (%s)',
    async (state) => {
      const { check, previous, pin, create } = await replayPass();
      if (state === 'changed') previous.baseSha = 'b'.repeat(40);
      m.inspect.mockResolvedValueOnce({ attempt: 'abcdef12', previous } as never);
      const out = await check();
      if (state === 'same') {
        expect(out.environmentFailure?.reason).toBe('base_reproduced');
        expect(repair(out)).toBeNull();
      } else {
        expect(out.environmentFailure).toBeUndefined();
        expect(m.exit).toHaveBeenCalledWith(expect.anything(), {
          kind: 'inconclusive',
          reason: 'previous attempt no longer matches',
        });
      }
      expect(pin).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(m.claim).not.toHaveBeenCalled();
      expect(m.finish).not.toHaveBeenCalled();
    },
  );
  it.each(['base', 'point', 'capacity'])(
    'does not spend a claim on unavailable %s',
    async (failure) => {
      const { check, setup, point, reserve, create, release } = await replayPass();
      if (failure === 'base') setup.mockResolvedValueOnce(null as never);
      if (failure === 'point') point.mockResolvedValueOnce(null);
      if (failure === 'capacity') reserve.mockResolvedValueOnce(null);
      await check();
      expect(m.claim).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      const reason =
        failure === 'capacity'
          ? 'insufficient runtime capacity'
          : 'task fork ' + failure + ' unavailable';
      expect(m.exit).toHaveBeenCalledWith(expect.anything(), { kind: 'inconclusive', reason });
      expect((await check(1)).environmentFailure?.reason).toBe('base_reproduced');
      expect(m.claim).toHaveBeenCalledOnce();
      expect(m.claim).toHaveBeenCalledBefore(create);
      expect(create).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    },
  );
  it('releases reserved capacity when the locked claim write fails', async () => {
    const { check, create, release } = await replayPass();
    // Once eligible, a refused claim write must escape the probe's error handling.
    m.claim.mockReset().mockRejectedValueOnce(new Error('claim failed'));
    await expect(check()).rejects.toThrow('claim failed');
    expect(create).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(m.finish).not.toHaveBeenCalled();
  });
  it('rechecks the tree if a competing delivery finished during admission', async () => {
    const { check, previous, create, release, snapshot } = await replayPass();
    m.claim.mockReset().mockImplementationOnce(async () => {
      snapshot.mockResolvedValue({ 'db.php': 'edited' });
      return { attempt: 'abcdef12', previous } as never;
    });
    expect((await check()).environmentFailure).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('does not turn a failed completion write into a routing result', async () => {
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockResolvedValueOnce({ kind: 'healthy' });
    m.finish.mockRejectedValueOnce(new Error('completion failed'));
    await expect(apply(eligible(), { ...failed, failures: [request] })).rejects.toThrow(
      'completion failed',
    );
  });
  it('claims no replay for a task without an app runtime', async () => {
    m.claim.mockClear();
    await apply(detect(), failed);
    await apply(detect(), { passed: true });
    expect(m.claim).not.toHaveBeenCalled();
  });
  it('warns without claiming a DDEV failure and leaves the next app failure eligible', async () => {
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    const claim = { attempt: 'deadbeef' };
    m.claim.mockClear().mockResolvedValueOnce(claim as never);
    m.finish.mockClear();
    const reason = 'base replay is not available for DDEV projects yet';
    m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    const report = { ...failed, failures: [request] };
    const out = await apply({ ...eligible(), ddevMode: true, appRunnerMode: false }, report);
    expect(repair(out)).not.toBeNull();
    expect.soft(m.claim).not.toHaveBeenCalled();
    expect.soft(m.replay).not.toHaveBeenCalled();
    expect.soft(m.finish).not.toHaveBeenCalled();
    expect.soft(warn).not.toHaveBeenCalledWith(expect.anything(), '08a base replay inconclusive');
    expect
      .soft(warn)
      .toHaveBeenCalledWith(
        expect.objectContaining({ taskId: 'task', reason }),
        '08a base replay skipped',
      );

    await apply(eligible(), report, [{}, {}]);
    expect(m.claim).toHaveBeenCalledExactlyOnceWith(
      ctx,
      2,
      expect.any(String),
      expect.objectContaining({ attempt: 'deadbeef' }),
    );
    expect(m.finish).toHaveBeenCalledExactlyOnceWith(ctx, claim, { kind: 'healthy' });
  });
  it('leaves the claim available when the runtime changed to DDEV after detection', async () => {
    const runtime = await import('./_app-runtime.js');
    const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
      './_browser-base-repro.js',
    );
    const classify = vi
      .spyOn(runtime, 'classifyRuntime')
      .mockResolvedValue({ mode: 'ddev' } as never);
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    m.claim.mockClear().mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.finish.mockClear();
    m.runReplay.mockImplementationOnce(actual.replayFailure);
    try {
      const d = eligible();
      const page = actual.observedPage({ bodyText: 'DatabaseException', bodyTextLimit: 80 });
      await apply(
        { ...d, preparation: { ...d.preparation, page } },
        { ...failed, failures: [request] },
      );
      expect(classify).toHaveBeenCalledOnce();
      expect.soft(m.claim).not.toHaveBeenCalled();
      expect.soft(m.finish).not.toHaveBeenCalled();
      expect.soft(warn).not.toHaveBeenCalledWith(expect.anything(), '08a base replay inconclusive');
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: expect.stringContaining('DDEV') }),
        '08a base replay skipped',
      );
    } finally {
      classify.mockRestore();
      m.claim.mockReset();
      m.replay.mockReset();
    }
  });
  it.each(['app', 'ddev'])(
    'leaves the replay claim unspent after a prose-only verdict on %s',
    async (mode) => {
      const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
      warn.mockClear();
      const claim = { attempt: 'deadbeef' };
      m.claim.mockClear().mockResolvedValueOnce(claim as never);
      m.finish.mockClear();
      m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
      const d = {
        ...eligible(),
        appRunnerMode: mode === 'app',
        ddevMode: mode === 'ddev',
      };
      const report = { ...failed, failures: [request] };
      const out = await apply({ ...d, implementationFiles: scan() }, report);
      expect(out.environmentFailure?.reason).toBe('prose_only_5xx');
      expect.soft(m.claim).not.toHaveBeenCalled();
      expect.soft(m.finish).not.toHaveBeenCalled();
      expect.soft(m.replay).not.toHaveBeenCalled();
      expect.soft(warn).not.toHaveBeenCalledWith(expect.anything(), '08a base replay inconclusive');

      await apply(eligible(), report);
      expect(m.claim).toHaveBeenCalledOnce();
      expect(m.replay).toHaveBeenCalledOnce();
      expect(m.finish).toHaveBeenCalledExactlyOnceWith(ctx, claim, { kind: 'healthy' });
    },
  );
  it('leaves the claim available for a task target identified only in the fresh sample', async () => {
    const runtime = await import('./_app-runtime.js');
    const runner = await import('../../../sandbox/browser-base-runner.js');
    const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
      './_browser-base-repro.js',
    );
    const appUrl = 'http://localhost:3000/later';
    const bodyText = 'DatabaseException at db.php:5\nQueryException at app/Db.php:12';
    const classify = vi.spyOn(runtime, 'classifyRuntime').mockResolvedValue({
      mode: 'app-runner',
      workspace,
      port: 3000,
      repoSubpath: 'user/repo/tree',
      bootCommand: 'run',
    } as never);
    const pin = vi.spyOn(runner, 'pinPrimary').mockImplementation(async (handle, signal) => ({
      primary: { ...handle, pinnedId: 'primary', signal },
      image: 'image',
    }));
    const probe = vi.spyOn(appRunner, 'appRunnerExec').mockResolvedValue({
      exitCode: 0,
      output: JSON.stringify({
        directGet: true,
        passed: false,
        finalUrl: appUrl,
        comparison: 1,
        httpStatus: 503,
        bodyText,
      }),
    });
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    m.claim.mockClear().mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.finish.mockClear();
    m.resolveApprovedSpec.mockResolvedValueOnce('Fix QueryException');
    m.runReplay.mockImplementationOnce(actual.replayFailure);
    try {
      const preparation = {
        httpStatus: 503,
        identifier: errorIdentifier({ bodyText }),
        page: actual.observedPage({ bodyText, bodyTextLimit: 200 }),
      };
      const d = { ...eligible(), appUrl, preparation };
      const report = { ...failed, failures: [{ ...request, requested_page: appUrl }] };
      const out = await apply(d, report);
      expect(probe).toHaveBeenCalledOnce();
      expect(repair(out)).not.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'the task may be meant to fix this failure' }),
        '08a base replay inconclusive',
      );
      expect.soft(m.claim).not.toHaveBeenCalled();
      expect(m.finish).not.toHaveBeenCalled();
    } finally {
      classify.mockRestore();
      pin.mockRestore();
      probe.mockRestore();
      m.claim.mockReset();
      m.replay.mockReset();
    }
  });
  it.each([
    ['Fix /install', '', ''],
    ['', 'Handle the DatabaseException', ''],
    ['', '', 'GET /install?step=1 must succeed'],
    ['', '', 'Do not throw DatabaseException'],
  ])('keeps task targets on the repair path (%s %s %s)', async (title, description, spec) => {
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    const claim = { attempt: 'deadbeef' };
    m.claim.mockClear().mockResolvedValueOnce(claim as never);
    m.replay.mockClear().mockResolvedValue({ kind: 'healthy' });
    m.finish.mockClear();
    const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
      './_browser-base-repro.js',
    );
    m.runReplay.mockImplementationOnce(actual.replayFailure);
    m.loadTaskMeta.mockResolvedValueOnce({ title, description });
    m.resolveApprovedSpec.mockResolvedValueOnce(spec);
    const out = await apply(
      {
        ...eligible(),
        spec: 'Index',
        preparation: {
          httpStatus: 503,
          identifier: errorIdentifier({ bodyText: 'DatabaseException: unavailable' }),
        },
      },
      { ...failed, failures: [request] },
    );
    expect(m.exit).toHaveBeenCalledExactlyOnceWith(ctx, {
      kind: 'inconclusive',
      reason: 'the task may be meant to fix this failure',
    });
    expect(m.replay).not.toHaveBeenCalled();
    expect.soft(m.claim).not.toHaveBeenCalled();
    expect.soft(m.finish).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task',
        reason: 'the task may be meant to fix this failure',
      }),
      '08a base replay inconclusive',
    );
    expect(repair(out)).not.toBeNull();

    m.loadTaskMeta.mockResolvedValueOnce({ title, description });
    m.resolveApprovedSpec.mockResolvedValueOnce(spec);
    const other = {
      ...request,
      requested_page: 'http://localhost:3000/later',
      evidence: 'db.php:5',
    };
    await apply(eligible(), { ...failed, failures: [other] }, [{}, {}]);
    expect(m.claim).toHaveBeenCalledExactlyOnceWith(
      ctx,
      2,
      expect.any(String),
      expect.objectContaining({ attempt: 'deadbeef' }),
    );
    expect(m.replay).toHaveBeenCalledOnce();
    expect(m.finish).toHaveBeenCalledExactlyOnceWith(ctx, claim, { kind: 'healthy' });
  });
  it('logs the reason, class and receiver exit code outside the task event', async () => {
    const claim = { attempt: 'deadbeef' };
    const result = { kind: 'inconclusive', reason: 'base unavailable' };
    const warn = (ctx as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
    warn.mockClear();
    m.claim.mockResolvedValueOnce(claim as never);
    m.finish.mockClear();
    m.replay.mockResolvedValueOnce({
      ...result,
      errorClass: 'ReplayTransferError',
      receiverExitCode: 1,
      receiverReason: 'already_exists',
    });
    await apply(eligible(), { ...failed, failures: [request] });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: result.reason,
        errorClass: 'ReplayTransferError',
        exitCode: 1,
        receiverReason: 'already_exists',
      }),
      expect.any(String),
    );
    expect(m.finish).toHaveBeenCalledExactlyOnceWith(ctx, claim, result);
  });
  it('checks every tester citation even with a preparation identifier', async () => {
    m.claim.mockClear();
    m.replay.mockClear().mockResolvedValue({ kind: 'healthy' });
    const actual = await vi.importActual<typeof import('./_browser-base-repro.js')>(
      './_browser-base-repro.js',
    );
    m.runReplay.mockImplementationOnce(actual.replayFailure);
    m.loadTaskMeta.mockResolvedValueOnce({ title: 'Repair app/Db.php:12', description: '' });
    const result = await apply(eligible(), {
      ...failed,
      failures: [{ ...request, evidence: 'QueryException at app/Db.php(12)' }],
    });
    expect(m.claim).not.toHaveBeenCalled();
    expect(m.replay).not.toHaveBeenCalled();
    expect(repair(result)).not.toBeNull();
  });
  it.each([url, url.replace('app.', 'APP.').replace('#start', '#other')])(
    'never substitutes citations for missing selected-page evidence at %s',
    async (requested_page) => {
      m.claim.mockClear();
      m.replay.mockClear();
      const result = await apply(
        { ...eligible(), preparation: undefined },
        {
          ...failed,
          failures: [{ ...request, requested_page, evidence: 'db.php:5' }],
        },
      );
      expect(m.claim).not.toHaveBeenCalled();
      expect(m.replay).not.toHaveBeenCalled();
      expect(repair(result)).not.toBeNull();
    },
  );
  it.each(['app.ddev.site:8443', 'vendor/shared.php:1', 'core/lib/Db.php:2'])(
    'refuses later navigation with only a weak tester citation %s',
    async (evidence) => {
      m.claim.mockClear();
      m.replay.mockClear();
      const result = await apply(eligible(), {
        ...failed,
        failures: [{ ...request, requested_page: 'http://localhost:3000/later', evidence }],
      });
      expect(m.claim).not.toHaveBeenCalled();
      expect(m.replay).not.toHaveBeenCalled();
      expect(repair(result)).not.toBeNull();
    },
  );
  it('versions the replay claim independently of the baked comparison protocol', async () => {
    const d = eligible();
    const hint = {
      description: request.description,
      evidence: 'app/Db.php:12',
      kind: request.kind,
      method: 'GET',
      read_only: true,
      requested_page: 'http://localhost:3000/later',
      status: 503,
    };
    m.claim.mockClear();
    const out = await apply(d, { ...failed, failures: [hint] });
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          'HAIVE_COMPARE_V3',
          'project-frames-v7',
          d.appUrl,
          d.preparation,
          [hint],
          null,
          null,
          out.failures,
        ]),
      )
      .digest('hex');
    expect(m.claim).toHaveBeenCalledWith(ctx, 0, hash, expect.anything());
  });
  it('passes a later tester navigation citation for confirmation against task frames', async () => {
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    const later = 'http://localhost:3000/later';
    m.resolveApprovedSpec.mockResolvedValueOnce('Fix QueryException');
    await apply(eligible(), {
      ...failed,
      failures: [{ ...request, requested_page: later, evidence: 'db.php:5' }],
    });
    expect(m.replay.mock.calls[0]?.[1]).toMatchObject({
      url: later,
      taskText: expect.stringContaining('Fix QueryException'),
      identifier: errorIdentifier({ bodyText: 'db.php:5' }),
      testerCitations: [expect.stringMatching(/^[a-f0-9]{64}$/)],
      citesException: false,
    });
  });
  it('keeps the preparation sample when the reported page differs only by fragment', async () => {
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    await apply(eligible(), {
      ...failed,
      failures: [{ ...request, requested_page: url.replace('#start', '#other') }],
    });
    expect(m.replay).toHaveBeenCalledOnce();
    expect(m.replay.mock.calls[0]?.[1]).toMatchObject({ identifier: 'a'.repeat(64) });
  });
  it('accepts the unmodified read-only navigation fixture', async () => {
    m.claim.mockResolvedValueOnce({ attempt: 'deadbeef' } as never);
    m.replay.mockClear().mockResolvedValueOnce({ kind: 'healthy' });
    await apply(eligible(), { ...failed, failures: [request] });
    expect(m.replay).toHaveBeenCalledOnce();
  });
  it.each([
    ['unparseable report', { passed: undefined }, {}],
    ['no failures', { failures: [] }, {}],
    ['assertion', { failures: [{ ...request, kind: 'assertion' }] }, {}],
    ['missing method', { failures: [{ ...request, method: undefined }] }, {}],
    ['missing read_only', { failures: [{ ...request, read_only: undefined }] }, {}],
    ['multiple failures', { failures: [request, request] }, {}],
    ['unstyled', { visual_verdict: 'UNSTYLED' }, {}],
    ['needs polish', { visual_verdict: 'NEEDS_POLISH' }, {}],
    ['attempted login', {}, { appLogin: { attempted: true } }],
    ['status mismatch', { failures: [{ ...request, status: 500 }] }, {}],
    ['missing identifier', {}, { preparation: { httpStatus: 503, identifier: null } }],
    ['empty description', { failures: [{ ...request, description: '  ' }] }, {}],
  ] as const)('leaves the replay unclaimed for %s', async (_, report, runtime) => {
    m.claim.mockClear();
    m.replay.mockClear();
    m.finish.mockClear();
    await apply({ ...eligible(), ...runtime }, { ...failed, failures: [request], ...report });
    expect(m.claim).not.toHaveBeenCalled();
    expect(m.replay).not.toHaveBeenCalled();
    expect(m.finish).not.toHaveBeenCalled();
  });
  it('keeps a tester-first matching 503 actionable for a code change', async () => {
    const d = detect(scan('bootstrap.php'));
    await prepare(d);
    const out = await apply(d, failed);
    expect(out.environmentFailure).toBeUndefined();
    expect(await local(out)).toBe(true);
    expect(repair(out)?.diagnosis).toContain(blocked.description);
  });

  it.each(['prepare', 'health'])(
    'propagates StepSupersededError from the %s probe',
    async (phase) => {
      const d = detect();
      const superseded = new StepSupersededError('step');
      m.runnerExec.mockRejectedValueOnce(superseded);
      await expect(phase === 'prepare' ? prepare(d) : apply(d, { passed: true })).rejects.toBe(
        superseded,
      );
    },
  );

  it('clears the previous preparation measurement even on a navigation miss or Stop', async () => {
    const d = detect();
    await prepare(d);
    expect(d).toMatchObject({ preparation: { httpStatus: 503 } });
    expect(JSON.stringify(d)).not.toContain('private probe body');
    m.runnerExec.mockRejectedValueOnce(new Error('miss'));
    await prepare(d);
    expect(d).not.toHaveProperty('preparation');
    expect(repair(await apply(d, failed))).toMatchObject({ blocking: true });
    const stop = new TaskCancelledError('stop');
    m.runnerExec.mockRejectedValueOnce(stop);
    await expect(prepare(d)).rejects.toBe(stop);
  });

  it.each([true, false])(
    'checks a tracked layout for CHANGELOG consumption (reads file: %s)',
    async (reads) => {
      const { dir } = await project.copy();
      if (reads) {
        await writeFile(
          path.join(dir, 'layout.php'),
          '<?php echo version(file_get_contents("CHANGELOG.md"));\n',
        );
        await fixtureGit(dir, ['commit', '-qam', 'read version in layout']);
      }
      await writeFile(path.join(dir, 'CHANGELOG.md'), 'Release 1.1\n');
      const files = await collectChangeSet(
        dir,
        'main',
        new Set(),
        undefined,
        undefined,
        false,
        dir,
        1,
      );
      expect(files.browserScan?.ordinaryEdits).toBe(true);
      const d = { ...detect(files), workspace: dir };
      m.runnerExec.mockResolvedValue(response(500));
      m.failureLogs.mockResolvedValueOnce({
        tail: 'PHP Fatal error in src/Version.php',
        complete: true,
      });
      await prepare(d);
      const out = await apply(d, { ...failed, failures: [{ ...blocked, status: 500 }] });
      expect(out.environmentFailure?.reason).toBe(reads ? undefined : 'prose_only_5xx');
      expect(await local(out)).toBe(reads);
    },
  );

  it('keeps the README verdict with a committed onboarding claim and agent tooling', async () => {
    const { dir } = await project.copy();
    const artifacts = path.join(dir, '.haive-data/state/artifacts');
    await mkdir(artifacts, { recursive: true });
    await writeFile(path.join(artifacts, 'x.json'), '{"path":".claude/agents/README.md"}');
    for (const tooling of ['.haive', '.claude', '.codex', '.gemini', '.agents']) {
      await mkdir(path.join(dir, tooling), { recursive: true });
      await writeFile(path.join(dir, tooling, 'settings.json'), '{"file":"README.md"}');
    }
    await fixtureGit(dir, ['add', '-f', '.']);
    await fixtureGit(dir, ['commit', '-qm', 'onboard repository']);
    await writeFile(path.join(dir, 'README.md'), 'Updated install steps\n');
    const files = await collectChangeSet(
      dir,
      'main',
      new Set(),
      undefined,
      undefined,
      false,
      dir,
      1,
    );
    expect(files.files).toEqual(['README.md']);
    const d = { ...detect(files), workspace: dir };
    await prepare(d);
    expect((await apply(d, failed)).environmentFailure?.httpStatus).toBe(503);
  });

  it('refuses a tracked CHANGELOG consumer marked binary in .gitattributes', async () => {
    const { dir } = await project.copy();
    await writeFile(path.join(dir, '.gitattributes'), 'a.php binary\n');
    await writeFile(path.join(dir, 'a.php'), '<?php echo file_get_contents("CHANGELOG.md");\n');
    await fixtureGit(dir, ['add', '.gitattributes', 'a.php']);
    await fixtureGit(dir, ['commit', '-qm', 'render changelog']);
    const d = { ...detect(scan('CHANGELOG.md')), workspace: dir };
    expect((await apply(d, { passed: true })).environmentFailure).toBeUndefined();
  });

  it('refuses a prose verdict with a gitlink in the index', async () => {
    const { dir } = await project.copy();
    const head = (await fixtureGit(dir, ['rev-parse', 'HEAD'])).trim();
    await fixtureGit(dir, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
    const d = { ...detect(), workspace: dir };
    expect((await apply(d, { passed: true })).environmentFailure).toBeUndefined();
  });

  it('checks every changed basename case-insensitively and ignores prose and untracked mentions', async () => {
    const { dir } = await project.copy();
    for (const name of ['README', 'notes.TXT', 'details.rst', 'example.php']) {
      await writeFile(path.join(dir, name), 'changelog.md\n');
    }
    await fixtureGit(dir, ['add', 'README', 'notes.TXT', 'details.rst']);
    const files = {
      ...scan(),
      files: ['README', 'CHANGELOG.md'],
      total: 2,
      changedLines: { README: 'lines 1', 'CHANGELOG.md': 'lines 2' },
    };
    const d = { ...detect(files), workspace: dir };
    expect((await apply(d, { passed: true })).environmentFailure?.reason).toBe('prose_only_5xx');
    await fixtureGit(dir, ['add', 'example.php']);
    expect((await apply(d, { passed: true })).environmentFailure).toBeUndefined();
  });

  it.each([128, gitExec.GIT_TIMED_OUT, gitExec.GIT_NO_EXIT])(
    'refuses an inconclusive grep (exit %i)',
    async (code) => {
      const grep = vi
        .spyOn(gitExec, 'gitRun')
        .mockResolvedValueOnce({ code, stdout: '', stderr: 'failed' });
      try {
        const out = await apply(detect(), { passed: true });
        expect(out.environmentFailure).toBeUndefined();
        expect(repair(out)).toMatchObject({ blocking: true });
      } finally {
        grep.mockRestore();
      }
    },
  );

  it.each([
    ['prepare', 'partial'],
    ['health', 'partial'],
    ['prepare', 'empty'],
    ['prepare', 'failed'],
    ['health', 'empty'],
    ['health', 'failed'],
  ])('keeps the %s 503 actionable when the DDEV log read is %s', async (source, result) => {
    const d = detect();
    if (result === 'empty') m.failureLogs.mockResolvedValueOnce({ tail: ' ', complete: true });
    else if (result === 'partial')
      m.failureLogs.mockResolvedValueOnce({ tail: 'PHP Fatal error: aborted', complete: false });
    else m.failureLogs.mockRejectedValueOnce(new Error('log read timed out'));
    if (source === 'prepare') {
      await prepare(d);
      expect(d).not.toHaveProperty('preparation');
    }
    const out = await apply(d, source === 'prepare' ? failed : { passed: true });
    if (source === 'health' && result === 'partial') {
      expect(out.failures).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ evidence: expect.stringContaining('HTTP 503') }),
          expect.objectContaining({ evidence: 'PHP Fatal error: aborted' }),
        ]),
      );
    }
    expect(out.passed).toBe(false);
    expect(out.environmentFailure).toBeUndefined();
    expect(repair(out)).toMatchObject({ blocking: true });
  });

  it('keeps a tester-first 500 actionable when the DDEV parse error names README.md', async () => {
    const d = detect();
    m.runnerExec.mockResolvedValueOnce(response(500));
    m.failureLogs.mockResolvedValueOnce({
      tail: 'PHP Parse error: unexpected token in /var/www/html/README.md on line 4',
      complete: true,
    });
    await prepare(d);
    const out = await apply(d, { ...failed, failures: [{ ...blocked, status: 500 }] });
    expect(out.environmentFailure).toBeUndefined();
    expect(await local(out)).toBe(true);
    expect(d).toMatchObject({ preparation: { httpStatus: 500, referencesProse: true } });
    expect(JSON.stringify([d, out])).not.toContain('unexpected token');
  });

  it('asks for request hints while keeping the tester protocols', () => {
    const prompt = browserVerifyStep.llm!.buildPrompt({
      detected: detect(),
      formValues: {},
    } as never);
    for (const text of [
      'navigation_blocked',
      'requested_page',
      'assertion',
      'integration-tester',
      'APP HEALTH',
      'SCREENSHOT EVIDENCE',
    ])
      expect(prompt).toContain(text);
  });

  it.each([
    ['prepare', 500],
    ['health', 500],
    ['prepare', 503],
    ['health', 503],
  ] as const)(
    'keeps the README incident red and stops both loops using %s at HTTP %i',
    async (source, status) => {
      const d = detect();
      m.runnerExec.mockResolvedValue(response(status));
      await prepare(d);
      const report = { ...failed, failures: [{ ...blocked, status }] };
      const out = await apply(d, source === 'prepare' ? report : { passed: true });
      expect(m.runnerExec).toHaveBeenCalledTimes(source === 'prepare' ? 1 : 2);
      expect(out).toMatchObject({
        ran: true,
        skipped: false,
        passed: false,
        verificationIncomplete: false,
        fixScope: null,
        screenshots,
        screenshotsArtifactPath: '/shots.json',
        environmentFailure: {
          reason: 'prose_only_5xx',
          source,
          httpStatus: status,
          failureIndices: source === 'prepare' ? [0] : [0, 1],
        },
      });
      expect(out.failures).toHaveLength(source === 'prepare' ? 1 : 2);
      expect(out.degradedNote).toContain('Automatic repair stopped.');
      if (source === 'prepare')
        expect(out.failures).toEqual([
          { description: blocked.description, evidence: blocked.evidence },
        ]);
      expect(await local(out)).toBe(false);
      expect(repair(out)).toBeNull();
      const legacy = { ...out, environmentFailure: undefined, fixScope: 'trivial' as const };
      expect(await local(legacy)).toBe(true);
      expect(repair(legacy)).toMatchObject({ blocking: true });
    },
  );

  it.each([
    { kind: 'assertion' },
    { requested_page: url + '2' },
    { status: 500 },
    { status: '503' },
    { kind: undefined },
  ])('does not trust an unmatched or malformed hint %j', async (patch) => {
    const d = detect();
    await prepare(d);
    const out = await apply(d, {
      ...failed,
      failures: [{ ...blocked, ...patch }],
      environmentFailure: { reason: 'prose_only_5xx' },
    });
    expect(out.environmentFailure).toBeUndefined();
    expect(await local(out)).toBe(true);
    expect(repair(out)).toMatchObject({ blocking: true });
  });

  it('keeps all mixed evidence and sends only the assertion to either repair path', async () => {
    const d = detect();
    await prepare(d);
    const out = await apply(d, {
      ...failed,
      failures: [blocked, { kind: 'assertion', description: 'button missing' }],
    });
    expect(out.failures).toHaveLength(2);
    expect(out.degradedNote).toBeUndefined();
    expect(await local(out)).toBe(true);
    const prompt = browserVerifyStep.loop!.buildIterationPrompt!({
      detected: d,
      iteration: 1,
      previousIterations: [{ applyOutput: out }],
      formValues: {},
    } as never);
    for (const text of [prompt, repair(out)?.diagnosis]) {
      expect(text).toContain('button missing');
      expect.soft(text).toContain('HTTP 503 (measured environment failure, not for repair)');
      expect(text).not.toContain('Installer unavailable');
    }
  });

  it('keeps the measured 503 when tester prose and screenshot evidence name README', async () => {
    const d = detect();
    await prepare(d);
    const out = await apply(d, {
      ...failed,
      screenshots: [{ file: 'README-down.webp', result: 'fail' }],
      failures: [
        {
          ...blocked,
          description: 'README install steps: page returns 503',
          evidence: 'README.md:12, README-down.webp',
        },
      ],
    });
    expect(out.environmentFailure?.httpStatus).toBe(503);
    expect(await local(out)).toBe(false);
    expect(repair(out)).toBeNull();
  });

  it.each(['consoleErrors', 'networkErrors'])(
    'refuses a tester-first verdict when %s names README',
    async (field) => {
      const d = detect();
      m.runnerExec.mockResolvedValueOnce({
        exitCode: 0,
        output: JSON.stringify({
          passed: false,
          httpStatus: 503,
          [field]: ['Error loading README.md'],
        }),
      });
      await prepare(d);
      expect((await apply(d, failed)).environmentFailure).toBeUndefined();
    },
  );

  it('requires a current measurement, not detect or a later click', async () => {
    const d = { ...detect(), liveBrowser: { probe: { httpStatus: 503 } } };
    m.runnerExec.mockResolvedValueOnce(response(200));
    await prepare(d);
    expect(repair(await apply(d, failed))).toMatchObject({ blocking: true });
  });

  it('keeps contradictory, visual and legacy reports actionable', async () => {
    const d = detect();
    await prepare(d);
    for (const report of [
      { ...failed, passed: true },
      { ...failed, visual_verdict: 'UNSTYLED' },
      { ...failed, failures: [{ description: 'HTTP 503' }] },
    ]) {
      expect(repair(await apply(d, report))).toMatchObject({ blocking: true });
    }
  });

  it.each(['README.md', 'bootstrap.php'])(
    'expires a mixed exclusion until re-testing a fixer edit to %s',
    async (file) => {
      const d = detect();
      await prepare(d);
      const mixed = {
        ...failed,
        failures: [blocked, { kind: 'assertion', description: 'button missing' }],
      };
      const tester = await apply(d, mixed);
      expect(tester.environmentFailure?.failureIndices).toEqual([0]);
      m.collectImplementationFiles.mockResolvedValueOnce(scan(file));
      const previous = [{ applyOutput: tester }];
      const fixer = await apply(d, { fixes_made: ['edited ' + file] }, previous);
      expect.soft(fixer.environmentFailure).toBeUndefined();
      expect.soft(repair(fixer)?.diagnosis).toContain(blocked.description);
      expect(repair(fixer)?.diagnosis).toContain('button missing');
      // A replay of an older fixer row can still have the stale field.
      expect
        .soft(repair({ ...fixer, environmentFailure: tester.environmentFailure })?.diagnosis)
        .toContain(blocked.description);
      await prepare(d);
      const retest = await apply(d, mixed, [...previous, { applyOutput: fixer }]);
      expect(retest.environmentFailure?.failureIndices).toEqual(
        file === 'README.md' ? [0] : undefined,
      );
    },
  );

  it('uses the last rescan, never the older README evidence after a missing or failed scan', async () => {
    const d = detect();
    for (const [implementationFiles, shouldRepair] of [
      [undefined, true],
      [{ ...scan(), scanError: 'failed' }, true],
      [scan('config.php'), true],
      [scan(), false],
    ] as const) {
      const out = await apply(d, { passed: true }, [
        {},
        { applyOutput: { source: 'fixer', implementationFiles } },
      ]);
      expect(repair(out)?.blocking ?? false).toBe(shouldRepair);
    }
  });

  it('does not settle a DDEV log alone, but keeps it beside the measured failure', async () => {
    m.failureLogs
      .mockResolvedValueOnce({ tail: 'PHP Fatal error: aborted', complete: true })
      .mockResolvedValueOnce({ tail: 'PHP Fatal error: aborted', complete: true });
    m.runnerExec.mockResolvedValueOnce({
      exitCode: 0,
      output: JSON.stringify({ passed: true, httpStatus: 200 }),
    });
    const logOnly = await apply(detect(), { passed: true });
    expect(logOnly.failures).toHaveLength(1);
    expect(repair(logOnly)).toMatchObject({ blocking: true });
    const corroborated = await apply(detect(), { passed: true });
    expect(corroborated.failures).toHaveLength(3);
    expect(repair(corroborated)).toBeNull();
  });

  it('matches the app runner preparation without a second navigation', async () => {
    const d = detect();
    m.ensureAppServing.mockResolvedValue({
      mode: 'app-runner',
      handle: {},
      url: 'http://localhost:3000',
    });
    const desktop = vi.spyOn(appRunner, 'startBrowserDesktop').mockResolvedValue();
    const nav = vi.spyOn(appRunner, 'appRunnerExec').mockResolvedValue(response(503));
    try {
      await prepare(d);
      expect(d.appUrl).toBe('http://localhost:3000/install?step=1#start');
      const out = await apply(d, {
        ...failed,
        failures: [{ ...blocked, requested_page: d.appUrl }],
      });
      expect(repair(out)).toBeNull();
      expect(nav).toHaveBeenCalledTimes(1);
    } finally {
      desktop.mockRestore();
      nav.mockRestore();
    }
  });

  it('keeps a different service on the usual repair path', async () => {
    const d = { ...detect(), setupUrls: { offered: 'https://app.ddev.site:8000', selected: url } };
    m.ensureAppServing.mockResolvedValue({
      mode: 'ddev',
      handle: {},
      url: 'https://app.ddev.site:8000',
    });
    await prepare(d);
    expect(repair(await apply(d, failed))).toMatchObject({ blocking: true });
    expect(repair(await apply(d, { passed: true }))).toMatchObject({ blocking: true });
  });

  it('routes code and legacy scans, HTTP errors and references to changed prose to implementation', async () => {
    for (const [files, probe] of [
      [scan('bootstrap.php'), response(503)],
      [{ ...scan(), browserScan: undefined }, response(503)],
      [scan(), response(403)],
      [scan(), response(200, 'vendor/a.php (line 1) vendor/b.php (line 2)')],
      [scan(), response(503, 'Failed to render README.md')],
    ]) {
      m.runnerExec.mockResolvedValueOnce(probe);
      const out = await apply(detect(files), { passed: true });
      expect(out.fixScope).toBe('implementation');
      expect(repair(out)).toMatchObject({ blocking: true });
    }
  });
});

it('keeps its trace out of the step-summary recap through the definition hook', () => {
  expect(browserVerifyStep.summaryInputs).toBe(browserSummaryInputs);
  const raw = '{"passed":true,"notes":"saved","trace":[{"action":"click"}]}';
  const inputs = browserSummaryInputs(
    { passed: true, testerTrace: { rows: [] }, output: 'saved' },
    raw,
  );
  expect(inputs).toEqual({
    output: { passed: true, output: 'saved' },
    rawOutput: JSON.stringify(parseBrowserTestOutput(raw)),
  });
});
